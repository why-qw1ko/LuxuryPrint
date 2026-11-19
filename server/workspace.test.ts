import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPrintServer } from "./index";

const adminSecret = "workspace-integration-fixture-secret";
const admin = { Authorization: `Bearer ${adminSecret}` };
const password = "workspace-test-password";
const template = { name: "小票模板", text: "打印内容", image_data: null, width: 384, threshold: 160 };
const pixelPng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAAAAgAB4iG8MwAAAABJRU5ErkJggg==";

type Headers = Record<string, string>;
type PrintServer = ReturnType<typeof createPrintServer>;

function client(app: PrintServer) {
  const origin = `http://127.0.0.1:${app.port}`;

  function request(path: string, { method = "GET", headers = {}, body }: { method?: string; headers?: Headers; body?: object } = {}) {
    return fetch(origin + path, {
      method,
      headers: { Origin: origin, ...(body ? { "Content-Type": "application/json" } : {}), ...headers },
      body: body && JSON.stringify(body),
    });
  }

  async function json<T>(path: string, status: number, options?: Parameters<typeof request>[1]): Promise<T> {
    const response = await request(path, options);
    const data = await response.json();
    expect(response.status, `${options?.method ?? "GET"} ${path}`).toBe(status);
    return data as T;
  }

  return {
    request,
    json,
    register(name: string) {
      return json<{ device: { id: string }; operator_key: string }>("/api/devices", 201, { method: "POST", headers: admin, body: { name } });
    },
    async createUser(username: string, device_ids: string[]) {
      const { user } = await json<{ user: { id: string } }>("/api/users", 201, { method: "POST", headers: admin, body: { username, password, device_ids } });
      return user;
    },
    async signIn(username: string, password: string) {
      const response = await request("/api/session", { method: "POST", body: { username, password } });
      expect(response.status).toBe(200);
      const cookie = response.headers.get("set-cookie");
      expect(cookie).toContain("HttpOnly");
      return { Cookie: cookie!.split(";")[0] };
    },
    async print(headers: Headers, device_id: string) {
      const { id } = await json<{ id: string; status: string }>("/api/print", 200, { method: "POST", headers, body: { device_id, content: "Test receipt content" } });
      return id;
    },
    history(headers: Headers) {
      return json<{ id: string; status: string; owner_username?: string | null }[]>("/api/jobs", 200, { headers });
    },
  };
}

async function withWorkspace(verify: (api: ReturnType<typeof client>) => Promise<void>, dbPath = ":memory:") {
  const app = createPrintServer({ adminSecret, dbPath, port: 0, hostname: "127.0.0.1" });
  try {
    await verify(client(app));
  } finally {
    await app.stop();
  }
}

test("account jobs and templates are private on a shared device, including from legacy operator keys", async () => {
  await withWorkspace(async (api) => {
    const { device, operator_key } = await api.register("Shared test device");
    await api.createUser("first-user", [device.id]);
    await api.createUser("second-user", [device.id]);
    const first = await api.signIn("FIRST-USER", password);
    const second = await api.signIn("second-user", password);
    const legacy = { Authorization: `Bearer ${operator_key}` };

    const firstJob = await api.print(first, device.id);
    const secondJob = await api.print(second, device.id);
    const legacyJob = await api.print(legacy, device.id);
    const adminJob = await api.print(admin, device.id);
    expect((await api.history(first)).map(job => job.id)).toEqual([firstJob]);
    expect((await api.history(second)).map(job => job.id)).toEqual([secondJob]);
    expect((await api.history(legacy)).map(job => job.id)).toEqual([legacyJob]);
    expect(await api.history(admin)).toMatchObject([
      { id: adminJob, owner_username: "管理员" }, { id: legacyJob, owner_username: null },
      { id: secondJob, owner_username: "second-user" }, { id: firstJob, owner_username: "first-user" },
    ]);
    await api.json(`/api/jobs/${firstJob}`, 404, { method: "DELETE", headers: second });
    await api.json(`/api/jobs/${firstJob}`, 404, { method: "DELETE", headers: legacy });
    await api.json(`/api/jobs/${adminJob}`, 404, { method: "DELETE", headers: legacy });
    await api.json("/api/users", 403, { headers: first });

    const { template: created } = await api.json<{ template: { id: string } }>("/api/templates", 201, {
      method: "POST", headers: first, body: { ...template, image_data: pixelPng },
    });
    const { templates } = await api.json<{ templates: object[] }>("/api/templates", 200, { headers: first });
    expect(templates).toMatchObject([{ id: created.id, has_image: true }]);
    expect(templates[0]).not.toHaveProperty("image_data");
    const path = `/api/templates/${created.id}`;
    expect(await api.json(path, 200, { headers: first })).toMatchObject({ template: { image_data: pixelPng } });
    await api.json(path, 404, { headers: second });
    await api.json(path, 404, { headers: admin });
    await api.json(path, 404, { method: "PUT", headers: second, body: template });
    await api.json(path, 404, { method: "DELETE", headers: second });
    await api.json("/api/templates", 403, { headers: legacy });
    await api.json("/api/templates", 400, { method: "POST", headers: first, body: { ...template, image_data: "data:image/png;base64,PD4=" } });
    expect(await api.json(path, 200, { method: "PUT", headers: first, body: template })).toMatchObject({ template: { image_data: null } });
  });
});

test("grant removal cancels that device's queued jobs and password reset invalidates prior sessions", async () => {
  await withWorkspace(async (api) => {
    const first = (await api.register("First test device")).device.id;
    const second = (await api.register("Second test device")).device.id;
    const user = await api.createUser("account-user", [first, second]);
    const auth = await api.signIn("account-user", password);
    const jobToCancel = await api.print(auth, first);
    const jobToKeep = await api.print(auth, second);

    const path = `/api/users/${user.id}`;
    expect(await api.json(path, 200, { method: "PUT", headers: admin, body: { device_ids: [second] } }))
      .toMatchObject({ user: { device_ids: [second] } });
    expect(await api.json("/api/devices", 200, { headers: auth })).toMatchObject({ devices: [{ id: second }] });
    await api.json("/api/print", 404, { method: "POST", headers: auth, body: { device_id: first, content: "Denied" } });
    expect(await api.history(auth)).toMatchObject([{ id: jobToKeep, status: "queued" }, { id: jobToCancel, status: "cancelled" }]);

    const replacement = "new-workspace-test-password";
    await api.json(path, 200, { method: "PUT", headers: admin, body: { password: replacement } });
    await api.json("/api/session", 401, { headers: auth });
    await api.json("/api/session", 401, { method: "POST", body: { username: "account-user", password } });
    const resetAuth = await api.signIn("account-user", replacement);
    expect(await api.json("/api/session", 200, { headers: resetAuth })).toMatchObject({ role: "user", user_id: user.id });
  });
});

test("an existing SQLite database migrates before indexing jobs and preserves device and history data", async () => {
  const directory = mkdtempSync(join(tmpdir(), "print-workspace-migration-"));
  const dbPath = join(directory, "legacy.sqlite");
  try {
    const deviceId = crypto.randomUUID();
    const jobId = crypto.randomUUID();
    const now = Date.now();
    const operatorKey = "prtop_" + "a".repeat(43);
    const tokenHash = createHash("sha256").update(operatorKey).digest("hex");
    const legacy = new Database(dbPath);
    try {
      legacy.exec(`
        CREATE TABLE devices (
          id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL,
          printer TEXT NOT NULL DEFAULT '', version TEXT NOT NULL DEFAULT '', last_seen INTEGER,
          device_hash TEXT UNIQUE, operator_hash TEXT UNIQUE, pairing_hash TEXT UNIQUE,
          pairing_expires INTEGER, revoked_at INTEGER
        );
        CREATE TABLE jobs (
          id TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES devices(id), kind TEXT NOT NULL,
          content TEXT, raw_data TEXT, created_at INTEGER NOT NULL, status TEXT NOT NULL, error TEXT
        );
      `);
      legacy.query("INSERT INTO devices (id, name, created_at, operator_hash) VALUES (?, ?, ?, ?)").run(deviceId, "Legacy test device", now, tokenHash);
      legacy.query("INSERT INTO jobs (id, device_id, kind, created_at, status) VALUES (?, ?, 'text', ?, 'acked')").run(jobId, deviceId, now);
    } finally {
      legacy.close();
    }
    await withWorkspace(async (api) => {
      const legacyAuth = { Authorization: `Bearer ${operatorKey}` };
      expect(await api.json("/api/devices", 200, { headers: legacyAuth })).toMatchObject({ devices: [{ id: deviceId }] });
      expect(await api.history(legacyAuth)).toMatchObject([{ id: jobId, status: "acked" }]);
      const user = await api.createUser("migrated-user", [deviceId]);
      const auth = await api.signIn("migrated-user", password);
      expect(await api.history(auth)).toEqual([]);
      const ownedJob = await api.print(auth, deviceId);
      expect(await api.history(admin)).toMatchObject([{ id: ownedJob, owner_username: "migrated-user" }, { id: jobId }]);
      expect(await api.json("/api/session", 200, { headers: auth })).toMatchObject({ user_id: user.id });
    }, dbPath);
  } finally {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) rmSync(dbPath + suffix, { force: true });
    rmdirSync(directory);
  }
});

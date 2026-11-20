import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPrintServer } from "./index";

const adminSecret = "fake-admin-secret-for-print-integration-tests";
const admin = `Bearer ${adminSecret}`;

interface Registration {
  device: { id: string };
  pairing_code: string;
  expires_at: number;
}

interface Credentials {
  device_id: string;
  device_token: string;
}

interface AgentMessage {
  type: string;
  id?: string;
  data?: { id: string; content?: string; raw_data?: string };
}

type PrintServer = Awaited<ReturnType<typeof createPrintServer>>;
type ServerSettings = Partial<Parameters<typeof createPrintServer>[0]>;
type Ack = { id: string; status: "ok" | "error" | "retry" | "uncertain"; error?: string };

async function until<T>(read: () => T | undefined | Promise<T | undefined>, message: string, timeoutMs = 2_000): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await Bun.sleep(10);
  }
  throw new Error(message);
}

class FakeAgent {
  private messages: AgentMessage[] = [];
  private closeEvent?: CloseEvent;

  constructor(private socket: WebSocket) {
    socket.addEventListener("message", ({ data }) => this.messages.push(JSON.parse(data)));
    socket.addEventListener("close", (event) => { this.closeEvent = event; });
  }

  static async connect(url: string, credentials: Credentials, printer: string, resume_ack?: Ack) {
    const socket = new WebSocket(url);
    const agent = new FakeAgent(socket);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve(), { once: true });
      socket.addEventListener("error", () => reject(new Error("Test WebSocket could not connect")), { once: true });
    });
    socket.send(JSON.stringify({ type: "hello", ...credentials, printer, version: "test", resume_ack }));
    return agent;
  }

  next(type: string, timeoutMs?: number): Promise<AgentMessage> {
    return until(() => {
      const message = this.messages.shift();
      if (message) {
        expect(message.type).toBe(type);
        return message;
      }
      if (this.closeEvent) throw new Error(`Test WebSocket closed with code ${this.closeEvent.code}`);
    }, `Timed out waiting for the ${type} message`, timeoutMs);
  }

  acknowledge(id: string, status: Ack["status"] = "ok", error?: string) {
    this.socket.send(JSON.stringify({ type: "ack", id, status, error }));
  }

  close() {
    this.socket.close();
  }

  closed() {
    return until(() => this.closeEvent, "Timed out waiting for a WebSocket close");
  }
}

class TestServer {
  private directory = mkdtempSync(join(tmpdir(), "print-integration-"));
  private dbPath = join(this.directory, "queue.sqlite");
  private server?: PrintServer;

  async start(settings: ServerSettings = {}) {
    this.server = await createPrintServer({ port: 0, hostname: "127.0.0.1", dbPath: this.dbPath, adminSecret, ...settings });
  }

  async stop() {
    if (this.server) {
      await this.server.stop();
      this.server = undefined;
    }
  }

  async dispose() {
    await this.stop();
    for (const suffix of ["", "-wal", "-shm", "-journal"]) rmSync(this.dbPath + suffix, { force: true });
    rmdirSync(this.directory);
  }

  private get origin() {
    return `http://127.0.0.1:${this.server!.port}`;
  }

  request(path: string, options: RequestInit = {}) {
    return fetch(this.origin + path, options);
  }

  post(path: string, body: object, headers: Record<string, string> = {}) {
    return this.request(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: this.origin, ...headers },
      body: JSON.stringify(body),
    });
  }

  async register(name: string): Promise<Registration> {
    const response = await this.post("/api/devices", { name }, { Authorization: admin });
    expect(response.status).toBe(201);
    const registration: Registration = await response.json();
    expect(Object.keys(registration).sort()).toEqual(["device", "expires_at", "pairing_code"]);
    return registration;
  }

  async pair(registration: Registration): Promise<Credentials> {
    const response = await this.post("/api/device/pair", { code: registration.pairing_code });
    expect(response.ok).toBe(true);
    const credentials: Credentials = await response.json();
    expect(credentials.device_id).toBe(registration.device.id);
    expect(credentials.device_token).toEqual(expect.any(String));
    return credentials;
  }

  async accountSession(username: string, device_ids: string[]): Promise<{ Cookie: string }> {
    const password = "fixture-account-password";
    const created = await this.post("/api/users", { username, password, device_ids }, { Authorization: admin });
    expect(created.status).toBe(201);
    const login = await this.post("/api/session", { username, password });
    expect(login.status).toBe(200);
    expect(await login.json()).toMatchObject({ role: "user" });
    const cookie = login.headers.get("set-cookie")!;
    expect(cookie).toMatch(/;\s*HttpOnly/i);
    expect(cookie).toMatch(/;\s*SameSite=Strict/i);
    return { Cookie: cookie.split(";")[0] };
  }

  connect(credentials: Credentials, printer: string, resume?: Ack) {
    return FakeAgent.connect(this.origin.replace(/^http:/, "ws:") + "/ws", credentials, printer, resume);
  }

  async queue(payload: object, headers: Record<string, string> = {}): Promise<{ id: string; status: string; agent_connected: boolean; replayed: boolean }> {
    const response = await this.post("/api/print", payload, { Authorization: admin, ...headers });
    expect(response.ok).toBe(true);
    return response.json();
  }

  async statusOf(id: string, status: string) {
    return until(async () => {
      const response = await this.request("/api/jobs", { headers: { Authorization: admin } });
      expect(response.ok).toBe(true);
      const jobs: { id: string; status: string; attempts: number; error: string | null }[] = await response.json();
      return jobs.find((job) => job.id === id && job.status === status);
    }, `Timed out waiting for job ${id} to reach ${status}`);
  }
}

async function withServer(run: (server: TestServer) => Promise<void>, settings?: ServerSettings) {
  const server = new TestServer();
  try {
    await server.start(settings);
    await run(server);
  } finally {
    await server.dispose();
  }
}

test("concurrent retries share an id, scoped to the submitting principal and device", async () => {
  await withServer(async (server) => {
    const first = await server.register("First keyed device");
    const second = await server.register("Second keyed device");
    const headers = { "Idempotency-Key": "order-1001:receipt" };
    const body = { device_id: first.device.id, content: "Order 1001" };
    const [a, b] = await Promise.all([server.queue(body, headers), server.queue(body, headers)]);
    expect(a.id).toBe(b.id);
    expect([a.replayed, b.replayed].sort()).toEqual([false, true]);

    const rejected = await server.post("/api/print", { ...body, priority: "urgent" }, { Authorization: admin, ...headers });
    expect(rejected.status).toBe(409);
    const anotherDevice = await server.queue({ ...body, device_id: second.device.id }, headers);
    expect(anotherDevice.id).not.toBe(a.id);
    const account = await server.accountSession("idempotency-user", [first.device.id]);
    const accountPrint = await server.post("/api/print", body, { ...account, ...headers });
    expect(accountPrint.ok).toBe(true);
    const ownJob = await accountPrint.json();
    expect(ownJob.id).not.toBe(a.id);
    expect(ownJob.replayed).toBe(false);
    const accountRetry = await server.post("/api/print", body, { ...account, ...headers });
    expect(await accountRetry.json()).toMatchObject({ id: ownJob.id, replayed: true });

    await server.stop();
    await server.start();
    expect(await server.queue(body, headers)).toMatchObject({ id: a.id, replayed: true });
  });
});

test("retryable pre-spool failures back off, yield to a ready job, and stop at three attempts", async () => {
  await withServer(async (server) => {
    const credentials = await server.pair(await server.register("Retry test device"));
    const agent = await server.connect(credentials, "Mock printer");
    await agent.next("welcome");
    const first = await server.queue({ device_id: credentials.device_id, content: "First" });
    expect(await agent.next("print")).toMatchObject({ id: first.id });
    const normal = await server.queue({ device_id: credentials.device_id, content: "Normal" });
    const urgent = await server.queue({ device_id: credentials.device_id, priority: "urgent", test_page: true });
    agent.acknowledge(first.id, "retry", "spool_unavailable");
    expect((await agent.next("print")).data?.raw_data).toBeTruthy();
    agent.acknowledge(urgent.id);
    expect(await agent.next("print")).toMatchObject({ id: normal.id });
    agent.acknowledge(normal.id);
    expect(await server.statusOf(first.id, "queued")).toMatchObject({ attempts: 1 });
    expect(await agent.next("print", 3_000)).toMatchObject({ id: first.id });
    agent.acknowledge(first.id, "retry", "spool_unavailable");
    expect(await server.statusOf(first.id, "queued")).toMatchObject({ attempts: 2 });
    expect(await agent.next("print", 5_000)).toMatchObject({ id: first.id });
    agent.acknowledge(first.id, "retry", "spool_unavailable");
    expect(await server.statusOf(first.id, "error")).toMatchObject({ attempts: 3, error: expect.stringContaining("重试上限") });
  });
}, 12_000);

test("a timed-out job is not resent and only the owning device may reconcile it", async () => {
  await withServer(async (server) => {
    const a = await server.pair(await server.register("Timeout test device"));
    const b = await server.pair(await server.register("Other device"));
    const agent = await server.connect(a, "Mock printer A");
    await agent.next("welcome");
    const first = await server.queue({ device_id: a.device_id, content: "First" });
    expect(await agent.next("print")).toMatchObject({ id: first.id });
    expect((await agent.closed()).code).toBe(1011);
    await server.statusOf(first.id, "timed_out");

    const receipt: Ack = { id: first.id, status: "ok" };
    const wrongAgent = await server.connect(b, "Mock printer B", receipt);
    await wrongAgent.next("welcome");
    await server.statusOf(first.id, "timed_out");

    const next = await server.queue({ device_id: a.device_id, content: "Second" });
    const reconnected = await server.connect(a, "Mock printer A", receipt);
    await reconnected.next("welcome");
    expect(await reconnected.next("print")).toMatchObject({ id: next.id });
    reconnected.acknowledge(next.id);
    expect(await server.statusOf(first.id, "acked")).toMatchObject({ attempts: 1 });
    await server.statusOf(next.id, "acked");
  }, { ackTimeoutMs: 300 });
});

test("local health works and forwarded HTTPS is only accepted when the loopback proxy is trusted", async () => {
  const headers = { Host: "print.example.test", "X-Forwarded-Proto": "https" };
  await withServer(async (server) => {
    expect(await (await server.request("/healthz")).json()).toEqual({ ok: true });
    expect((await server.request("/healthz", { headers })).status).toBe(403);
  });
  await withServer(async (server) => {
    expect((await server.request("/healthz", { headers: { ...headers, "X-Forwarded-Proto": "http" } })).status).toBe(403);
    const health = await server.request("/healthz", { headers });
    expect(health.status).toBe(200);
    expect(health.headers.get("strict-transport-security")).toBe("max-age=31536000");
    const login = await server.post("/api/session", { secret: adminSecret }, { ...headers, Origin: "https://print.example.test" });
    expect(login.status).toBe(200);
    expect(login.headers.get("set-cookie")).toContain("; Secure");
  }, { trustLoopbackProxy: true });
});

test("pairing credentials are agent-only and account access is scoped to granted devices", async () => {
  await withServer(async (server) => {
    expect((await server.request("/api/devices")).status).toBe(401);

    const first = await server.register("Mock kitchen");
    const second = await server.register("Mock counter");
    const firstCredentials = await server.pair(first);
    const secondCredentials = await server.pair(second);
    expect(firstCredentials.device_token).not.toBe(secondCredentials.device_token);
    const reused = await server.post("/api/device/pair", { code: first.pairing_code });
    expect(reused.status).toBe(401);

    const wrongToken = await server.connect({ ...firstCredentials, device_token: secondCredentials.device_token }, "Wrong device credential");
    expect((await wrongToken.closed()).code).toBe(4001);
    for (const secret of [firstCredentials.device_token, first.pairing_code]) {
      expect((await server.post("/api/session", { secret })).status).toBe(401);
      const apiRequest = await server.request("/api/devices", { headers: { Authorization: `Bearer ${secret}` } });
      expect(apiRequest.status).toBe(401);
    }
    const adminLogin = await server.post("/api/session", { secret: adminSecret });
    expect(adminLogin.status).toBe(200);
    expect(await adminLogin.json()).toEqual({ role: "admin" });

    const headers = await server.accountSession("kitchen-user", [first.device.id]);
    const visible = await server.request("/api/devices", { headers });
    expect(await visible.json()).toMatchObject({ devices: [{ id: first.device.id }] });

    const denied = await server.post("/api/print", { device_id: second.device.id, content: "No" }, headers);
    expect(denied.status).toBe(404);
    const deniedAdminAction = await server.post("/api/devices", { name: "Unauthorized" }, headers);
    expect(deniedAdminAction.status).toBe(403);
    const deniedRaw = await server.post("/api/print", { device_id: first.device.id, raw_data: "G0A=" }, headers);
    expect(deniedRaw.status).toBe(403);
    const crossOrigin = await server.post("/api/print", { device_id: first.device.id, content: "No" }, {
      ...headers,
      Origin: "https://unrelated.invalid",
    });
    expect(crossOrigin.status).toBe(403);

    await server.queue({ device_id: second.device.id, content: "Other history" });
    const allowed = await server.post("/api/print", { device_id: first.device.id, content: "Own device" }, headers);
    expect(allowed.ok).toBe(true);
    const job = await allowed.json();
    const history = await server.request("/api/jobs", { headers });
    expect(await history.json()).toMatchObject([{ id: job.id, device_id: first.device.id }]);

    const removed = await server.request(`/api/devices/${first.device.id}`, { method: "DELETE", headers: { Authorization: admin } });
    expect(removed.ok).toBe(true);
    expect((await server.request("/api/session", { headers })).status).toBe(200);
    expect(await (await server.request("/api/devices", { headers })).json()).toEqual({ devices: [] });
    expect(await (await server.request("/api/jobs", { headers })).json()).toMatchObject([{ id: job.id, status: "cancelled" }]);
    const revokedToken = await server.connect(firstCredentials, "Revoked credential");
    expect((await revokedToken.closed()).code).toBe(4001);
  });
});

test("issuing a fresh pairing code replaces only the agent credential", async () => {
  await withServer(async (server) => {
    const registration = await server.register("Mock reconnecting printer");
    const original = await server.pair(registration);
    const originalAgent = await server.connect(original, "Fake before re-pair");
    await originalAgent.next("welcome");
    const account = await server.accountSession("paired-device-user", [registration.device.id]);

    const route = `/api/devices/${registration.device.id}/pairing`;
    expect((await server.post(route, {}, account)).status).toBe(403);
    const rotated = await server.post(route, {}, { Authorization: admin });
    expect(rotated.ok).toBe(true);
    expect((await originalAgent.closed()).code).toBe(4003);
    const staleAgent = await server.connect(original, "Fake stale token");
    expect((await staleAgent.closed()).code).toBe(4001);
    const { pairing_code } = await rotated.json();
    const replacement = await server.pair({ ...registration, pairing_code });
    expect(replacement.device_token).not.toBe(original.device_token);
    const replacementAgent = await server.connect(replacement, "Fake after re-pair");
    await replacementAgent.next("welcome");
    const devices = await server.request("/api/devices", { headers: account });
    expect(devices.status).toBe(200);
    expect(await devices.json()).toMatchObject({ devices: [{ id: registration.device.id, paired: true, online: true }] });
  });
});

test("paired devices receive only their own jobs and acknowledgements", async () => {
  await withServer(async (server) => {
    const first = await server.pair(await server.register("Mock printer A"));
    const second = await server.pair(await server.register("Mock printer B"));
    const agentA = await server.connect(first, "Fake A");
    await agentA.next("welcome");
    const agentB = await server.connect(second, "Fake B");
    await agentB.next("welcome");

    const firstJob = await server.queue({ device_id: first.device_id, content: "Ticket A" });
    const secondJob = await server.queue({ device_id: second.device_id, content: "Ticket B" });
    expect(await agentA.next("print")).toMatchObject({ id: firstJob.id, data: { id: firstJob.id, content: "Ticket A" } });
    expect(await agentB.next("print")).toMatchObject({ id: secondJob.id, data: { id: secondJob.id, content: "Ticket B" } });
    agentA.acknowledge(secondJob.id);
    agentA.acknowledge(firstJob.id);
    await server.statusOf(firstJob.id, "acked");
    await server.statusOf(secondJob.id, "sent");
    agentB.acknowledge(secondJob.id);
    await server.statusOf(secondJob.id, "acked");
  });
});

test("validated bitmaps are converted to the expected ESC/POS raster bytes", async () => {
  await withServer(async (server) => {
    const credentials = await server.pair(await server.register("Mock raster printer"));
    const agent = await server.connect(credentials, "Fake raster printer");
    await agent.next("welcome");

    for (const bitmap of [
      { width: 8, height: 2, data: "gQ==" },
      { width: 577, height: 1, data: "gQ==" },
      { width: 1, height: 1, data: "gQ==" },
      { width: 8, height: 1, data: "!!!!" },
    ]) {
      const response = await server.post("/api/print", { device_id: credentials.device_id, bitmap }, { Authorization: admin });
      expect(response.status).toBe(400);
    }

    const job = await server.queue({ device_id: credentials.device_id, bitmap: { width: 8, height: 1, data: "gQ==" } });
    const print = await agent.next("print");
    expect(print.id).toBe(job.id);
    expect(Array.from(Buffer.from(print.data!.raw_data!, "base64"))).toEqual([
      0x1b, 0x40, 0x1d, 0x76, 0x30, 0x00, 0x01, 0x00, 0x01, 0x00, 0x81,
      0x0a, 0x0a, 0x0a, 0x0a, 0x1d, 0x56, 0x01,
    ]);
    agent.acknowledge(job.id);
    await server.statusOf(job.id, "acked");
  });
});

test("offline jobs survive a server restart and an unconfirmed send is not reprinted", async () => {
  await withServer(async (server) => {
    const credentials = await server.pair(await server.register("Mock offline printer"));
    const first = await server.queue({ device_id: credentials.device_id, content: "Before restart" });
    expect(first.status).toBe("queued");
    expect(first.agent_connected).toBe(false);
    const cancelled = await server.queue({ device_id: credentials.device_id, content: "Cancelled ticket" });
    const cancellation = await server.request(`/api/jobs/${cancelled.id}`, {
      method: "DELETE",
      headers: { Authorization: admin },
    });
    expect(cancellation.ok).toBe(true);

    await server.stop();
    await server.start();
    const originalAgent = await server.connect(credentials, "Fake offline printer");
    await originalAgent.next("welcome");
    expect(await originalAgent.next("print")).toMatchObject({ id: first.id, data: { content: "Before restart" } });
    originalAgent.close();
    await server.statusOf(first.id, "uncertain");

    const second = await server.queue({ device_id: credentials.device_id, content: "Next ticket" });
    const reconnectedAgent = await server.connect(credentials, "Fake offline printer");
    await reconnectedAgent.next("welcome");
    expect(await reconnectedAgent.next("print")).toMatchObject({ id: second.id, data: { content: "Next ticket" } });
    reconnectedAgent.acknowledge(second.id);
    await server.statusOf(second.id, "acked");
    await server.statusOf(first.id, "uncertain");
    await server.statusOf(cancelled.id, "cancelled");
  });
});

test("the Bun host serves compiled assets and direct frontend routes", async () => {
  const directory = mkdtempSync(join(tmpdir(), "print-web-test-"));
  const index = join(directory, "index.html");
  const assets = join(directory, "assets");
  const script = join(assets, "workbench-7isq.js");
  const html = '<!doctype html><div id="app"></div>';
  mkdirSync(assets);
  const server = createPrintServer({ hostname: "127.0.0.1", port: 0, dbPath: ":memory:", adminSecret, webDirectory: directory });
  const request = (path: string, options?: RequestInit) => fetch(`http://127.0.0.1:${server.port}${path}`, options);
  try {
    expect((await request("/")).status).toBe(503);
    writeFileSync(index, html);
    writeFileSync(script, "export const ready = true;");
    for (const page of ["/", "/login", "/templates/new", "/templates/mock-id/edit", "/devices", "/jobs", "/users"]) {
      const response = await request(page);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/html");
      expect(await response.text()).toBe(html);
    }
    const asset = await request("/assets/workbench-7isq.js");
    expect(asset.headers.get("cache-control")).toContain("immutable");
    expect(await asset.text()).toBe("export const ready = true;");
    expect((await request("/assets/missing.js", { headers: { Accept: "text/html" } })).status).toBe(404);
    expect((await request("/api/devices", { headers: { Accept: "text/html" } })).status).toBe(401);
    const missing = await request("/unknown-page", { headers: { Accept: "text/html" } });
    expect(await missing.text()).toBe(html);
  } finally {
    await server.stop();
    rmSync(script, { force: true });
    rmSync(index, { force: true });
    rmdirSync(assets);
    rmdirSync(directory);
  }
});

import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPrintServer } from "./index";

const adminSecret = "fake-admin-secret-for-print-integration-tests";
const admin = `Bearer ${adminSecret}`;

interface Registration {
  device: { id: string };
  pairing_code: string;
  operator_key: string;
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

async function until<T>(read: () => T | undefined | Promise<T | undefined>, message: string): Promise<T> {
  const deadline = performance.now() + 2_000;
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

  static async connect(url: string, credentials: Credentials, printer: string) {
    const socket = new WebSocket(url);
    const agent = new FakeAgent(socket);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve(), { once: true });
      socket.addEventListener("error", () => reject(new Error("Test WebSocket could not connect")), { once: true });
    });
    socket.send(JSON.stringify({ type: "hello", ...credentials, printer, version: "test" }));
    return agent;
  }

  next(type: string): Promise<AgentMessage> {
    return until(() => {
      const message = this.messages.shift();
      if (message) {
        expect(message.type).toBe(type);
        return message;
      }
      if (this.closeEvent) throw new Error(`Test WebSocket closed with code ${this.closeEvent.code}`);
    }, `Timed out waiting for the ${type} message`);
  }

  acknowledge(id: string) {
    this.socket.send(JSON.stringify({ type: "ack", id, status: "ok" }));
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

  async start() {
    this.server = await createPrintServer({ port: 0, hostname: "127.0.0.1", dbPath: this.dbPath, adminSecret });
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
    expect(response.ok).toBe(true);
    return response.json();
  }

  async pair(registration: Registration): Promise<Credentials> {
    const response = await this.post("/api/device/pair", { code: registration.pairing_code });
    expect(response.ok).toBe(true);
    const credentials: Credentials = await response.json();
    expect(credentials.device_id).toBe(registration.device.id);
    expect(credentials.device_token).not.toBe(registration.operator_key);
    return credentials;
  }

  connect(credentials: Credentials, printer: string) {
    return FakeAgent.connect(this.origin.replace(/^http:/, "ws:") + "/ws", credentials, printer);
  }

  async queue(payload: object): Promise<{ id: string; status: string; agent_connected: boolean }> {
    const response = await this.post("/api/print", payload, { Authorization: admin });
    expect(response.ok).toBe(true);
    return response.json();
  }

  async statusOf(id: string, status: string) {
    return until(async () => {
      const response = await this.request("/api/jobs", { headers: { Authorization: admin } });
      expect(response.ok).toBe(true);
      const jobs: { id: string; status: string }[] = await response.json();
      return jobs.find((job) => job.id === id && job.status === status);
    }, `Timed out waiting for job ${id} to reach ${status}`);
  }
}

async function withServer(run: (server: TestServer) => Promise<void>) {
  const server = new TestServer();
  try {
    await server.start();
    await run(server);
  } finally {
    await server.dispose();
  }
}

test("one-time pairing and browser access are scoped to one device", async () => {
  await withServer(async (server) => {
    expect((await server.request("/")).status).toBe(200);
    expect((await server.request("/api/devices")).status).toBe(401);

    const first = await server.register("Mock kitchen");
    const second = await server.register("Mock counter");
    const firstCredentials = await server.pair(first);
    const secondCredentials = await server.pair(second);
    expect(firstCredentials.device_token).not.toBe(secondCredentials.device_token);
    const reused = await server.post("/api/device/pair", { code: first.pairing_code });
    expect(reused.status).toBe(401);

    const wrongToken = await server.connect({ ...firstCredentials, device_token: first.operator_key }, "Wrong credential");
    expect((await wrongToken.closed()).code).toBe(4001);

    const login = await server.post("/api/session", { secret: first.operator_key });
    expect(login.status).toBe(200);
    expect(await login.json()).toMatchObject({ role: "operator", device_id: first.device.id });
    const cookie = login.headers.get("set-cookie")!;
    expect(cookie).toMatch(/;\s*HttpOnly/i);
    expect(cookie).toMatch(/;\s*SameSite=Strict/i);
    const headers = { Cookie: cookie.split(";")[0] };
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
    expect((await server.request("/api/jobs", { headers })).status).toBe(401);
    expect((await server.post("/api/session", { secret: first.operator_key })).status).toBe(401);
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

    const rotated = await server.post(`/api/devices/${registration.device.id}/pairing`, {}, { Authorization: admin });
    expect(rotated.ok).toBe(true);
    expect((await originalAgent.closed()).code).toBe(4003);
    const staleAgent = await server.connect(original, "Fake stale token");
    expect((await staleAgent.closed()).code).toBe(4001);
    const { pairing_code } = await rotated.json();
    const replacement = await server.pair({ ...registration, pairing_code });
    expect(replacement.device_token).not.toBe(original.device_token);
    const replacementAgent = await server.connect(replacement, "Fake after re-pair");
    await replacementAgent.next("welcome");
    const login = await server.post("/api/session", { secret: registration.operator_key });
    expect(await login.json()).toMatchObject({ role: "operator", device_id: registration.device.id });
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

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { ServerWebSocket } from "bun";
import { isRecord, readPrintData } from "./print-data";
import { openStorage, type Device } from "./storage";

const PAIRING_TTL = 15 * 60 * 1000;
const SESSION_TTL = 8 * 60 * 60 * 1000;
const ACK_TIMEOUT = 2 * 60 * 1000;
const COOKIE_NAME = "print_session";
const MAX_DEVICES = 100;
const MAX_QUEUE = 100;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const ASSETS: Record<string, [string, string]> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.css": ["app.css", "text/css; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/bitmap.js": ["bitmap.js", "text/javascript; charset=utf-8"],
  "/icons.svg": ["icons.svg", "image/svg+xml"],
};
const AGENT_DOWNLOAD = "/download/PrintAgent.exe";
const CSP = [
  "default-src 'none'", "script-src 'self'", "style-src 'self'", "font-src 'self'",
  "img-src 'self' data: blob:", "connect-src 'self'", "form-action 'self'",
  "base-uri 'none'", "frame-ancestors 'none'",
].join("; ");

type Principal = { role: "admin" } | { role: "operator"; device_id: string };
type Session = { principal: Principal; expiresAt: number };

interface SocketData {
  authTimer?: ReturnType<typeof setTimeout>;
  deviceId?: string;
  connectedAt?: number;
  lastSeen?: number;
  printer?: string;
  version?: string;
  job?: { id: string; expiresAt: number };
}
type DeviceSocket = ServerWebSocket<SocketData>;

interface ServerOptions {
  adminSecret: string;
  dbPath: string;
  port: number;
  hostname?: string;
}

function digest(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

function matchesDigest(secret: string, hash: string): boolean {
  if (!secret || secret.length > 1024) return false;
  return timingSafeEqual(Buffer.from(digest(secret), "hex"), Buffer.from(hash, "hex"));
}

function newToken(prefix = ""): string {
  return prefix + randomBytes(32).toString("base64url");
}

function csrfAllowed(req: Request): boolean {
  const fetchSite = req.headers.get("sec-fetch-site");
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") return false;
  const origin = req.headers.get("origin");
  if (!origin) return true;
  const target = new URL(req.url);
  return origin === ((isSecure(req) ? "https://" : "http://") + target.host);
}

function isSecure(req: Request): boolean {
  return new URL(req.url).protocol === "https:" || req.headers.get("x-forwarded-proto")?.trim().toLowerCase() === "https";
}

function responseHeaders(req: Request): Headers {
  const headers = new Headers({
    "Cache-Control": "no-store",
    "Content-Security-Policy": CSP,
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "X-Robots-Tag": "noindex",
  });
  if (isSecure(req)) headers.set("Strict-Transport-Security", "max-age=31536000");
  return headers;
}

function sessionCookie(req: Request, value: string, maxAge: number): string {
  const host = new URL(req.url).hostname;
  const local = host === "localhost" || host === "127.0.0.1" || host === "[::1]";
  const security = !local || isSecure(req) ? "; Secure" : "";
  return COOKIE_NAME + "=" + value + "; Path=/; HttpOnly; SameSite=Strict; Max-Age=" + maxAge + security;
}

function sessionToken(req: Request): string | undefined {
  const prefix = COOKIE_NAME + "=";
  return req.headers.get("cookie")?.split(";").map(part => part.trim()).find(part => part.startsWith(prefix))?.slice(prefix.length);
}

async function readBody(req: Request): Promise<Record<string, unknown> | null> {
  if (req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") return null;
  try {
    const data: unknown = await req.json();
    return isRecord(data) ? data : null;
  } catch {
    return null;
  }
}

function boundedLabel(field: unknown, maxLength: number): string | null {
  if (typeof field !== "string") return null;
  const value = field.trim();
  return value.length > maxLength || /[\x00-\x1f\x7f]/.test(value) ? null : value;
}

function createLimiter() {
  const buckets = new Map<string, { count: number; expires: number }>();
  function prune(now: number) {
    for (const [key, bucket] of buckets) {
      if (bucket.expires <= now) buckets.delete(key);
    }
  }
  function accept(key: string, limit: number): boolean {
    const now = Date.now();
    const current = buckets.get(key);
    if (current && current.expires > now) return ++current.count <= limit;
    if (buckets.size >= 2048) prune(now);
    if (buckets.size >= 2048) return false;
    buckets.set(key, { count: 1, expires: now + 60_000 });
    return true;
  }
  return { prune, accept };
}

export function createPrintServer({ adminSecret, dbPath, port, hostname = "0.0.0.0" }: ServerOptions) {
  if (!adminSecret?.trim() || adminSecret.length > 1024 || adminSecret === "change-me") {
    throw new Error("请设置独立且足够长的 PRINT_API_SECRET");
  }

  const adminHash = digest(adminSecret);
  const store = openStorage(dbPath);
  const sockets = new Map<string, DeviceSocket>();
  const sessions = new Map<string, Session>();
  const limiter = createLimiter();

  function identity(secret: string): Principal | null {
    if (matchesDigest(secret, adminHash)) return { role: "admin" };
    if (!/^prtop_[A-Za-z0-9_-]{43}$/.test(secret)) return null;
    const id = store.getOperatorDevice(digest(secret));
    return id ? { role: "operator", device_id: id } : null;
  }

  function getPrincipal(req: Request): Principal | null {
    const header = req.headers.get("authorization");
    if (header !== null) return header.startsWith("Bearer ") ? identity(header.slice(7)) : null;
    const token = sessionToken(req);
    const session = token && token.length === 43 ? sessions.get(digest(token)) : undefined;
    if (!session || session.expiresAt <= Date.now()) return null;
    const principal = session.principal;
    return principal.role === "operator" && !store.getDevice(principal.device_id) ? null : principal;
  }

  function publicDevice(device: Device) {
    return {
      id: device.id, name: device.name, printer: device.printer, version: device.version,
      created_at: device.created_at, last_seen: device.last_seen, online: sockets.has(device.id),
      paired: device.device_hash !== null,
    };
  }

  function issuePairing() {
    const pairingCode = randomBytes(12).toString("hex").toUpperCase();
    return { pairing_code: pairingCode, expires_at: Date.now() + PAIRING_TTL };
  }

  function touchSocket(ws: DeviceSocket) {
    const now = Date.now();
    if (!ws.data.deviceId || (ws.data.lastSeen && now - ws.data.lastSeen < 1000)) return;
    ws.data.lastSeen = now;
    store.seen(ws.data.deviceId, ws.data.printer ?? "", ws.data.version ?? "", now);
  }

  function detachSocket(ws: DeviceSocket) {
    clearTimeout(ws.data.authTimer);
    const id = ws.data.deviceId;
    if (!id || sockets.get(id) !== ws) return;
    sockets.delete(id);
    if (ws.data.job) store.uncertain(id, ws.data.job.id);
    ws.data.job = undefined;
  }

  function disconnectDevice(id: string, code: number, reason: string) {
    const ws = sockets.get(id);
    if (!ws) return;
    detachSocket(ws);
    ws.close(code, reason);
  }

  function dispatch(id: string) {
    const ws = sockets.get(id);
    if (!ws || ws.data.job) return;
    const job = store.nextJob(id);
    if (!job) return;
    if (!store.markSent(job.id).changes) return;

    ws.data.job = { id: job.id, expiresAt: Date.now() + ACK_TIMEOUT };
    try {
      const result = ws.send(JSON.stringify({
        type: "print",
        id: job.id,
        data: { id: job.id, content: job.content ?? undefined, raw_data: job.raw_data ?? undefined },
      }));
      if (result === 0) {
        // Bun explicitly reports dropped messages as zero. Backpressure returns -1 and keeps the message.
        store.requeue(job.id);
        ws.data.job = undefined;
        disconnectDevice(id, 1011, "send failed");
      }
    } catch {
      disconnectDevice(id, 1011, "send failed");
    }
  }

  function handleSocketMessage(ws: DeviceSocket, message: string | Buffer) {
    let msg: unknown;
    try {
      msg = JSON.parse(String(message));
    } catch {
      ws.close(1007, "invalid message");
      return;
    }
    if (!isRecord(msg)) {
      ws.close(1007, "invalid message");
      return;
    }

    if (!ws.data.deviceId) {
      const { device_id, device_token } = msg;
      const device = typeof device_id === "string" && UUID.test(device_id) ? store.getDevice(device_id) : null;
      const printer = boundedLabel(msg.printer, 256);
      const version = boundedLabel(msg.version, 64);
      if (msg.type !== "hello" || !device?.device_hash || typeof device_token !== "string" ||
          !matchesDigest(device_token, device.device_hash) || !printer || version === null) {
        ws.close(4001, "invalid credentials");
        return;
      }
      clearTimeout(ws.data.authTimer);
      disconnectDevice(device.id, 4000, "connection replaced");
      ws.data = { deviceId: device.id, printer, version, connectedAt: Date.now() };
      sockets.set(device.id, ws);
      touchSocket(ws);
      ws.send(JSON.stringify({ type: "welcome" }));
      store.prune();
      dispatch(device.id);
      return;
    }

    const id = ws.data.deviceId;
    if (sockets.get(id) !== ws) return;
    touchSocket(ws);
    if (msg.type !== "ack" || !ws.data.job || msg.id !== ws.data.job.id || (msg.status !== "ok" && msg.status !== "error")) return;
    const success = msg.status === "ok";
    // Only the assigned socket can acknowledge this device's in-flight job.
    const error = success ? null : (boundedLabel(msg.error, 256) || "客户端提交打印任务失败");
    store.finish(id, ws.data.job.id, success ? "acked" : "error", error);
    ws.data.job = undefined;
    store.prune();
    dispatch(id);
  }

  async function handleRequest(req: Request, url: URL, ip: string, headers: Headers) {
    function json(data: unknown, status = 200) {
      return Response.json(data, { status, headers });
    }
    function fail(error: string, status: number) {
      return json({ error }, status);
    }
    const path = url.pathname;
    const method = req.method;
    if (path === AGENT_DOWNLOAD && (method === "GET" || method === "HEAD")) {
      const executable = Bun.file(new URL("../PrintAgent.exe", import.meta.url));
      if (await executable.exists()) {
        headers.set("Content-Type", "application/octet-stream");
        headers.set("Content-Length", String(executable.size));
        headers.set("Content-Disposition", 'attachment; filename="PrintAgent.exe"');
        return new Response(method === "HEAD" ? null : executable, { headers });
      }
    }
    const asset = Object.hasOwn(ASSETS, path) ? ASSETS[path] : undefined;
    if (asset && (method === "GET" || method === "HEAD")) {
      const [filename, contentType] = asset;
      const file = Bun.file(new URL("./public/" + filename, import.meta.url));
      if (await file.exists()) {
        headers.set("Content-Type", contentType);
        return new Response(method === "HEAD" ? null : file, { headers });
      }
    }
    if (!path.startsWith("/api/")) return new Response("页面不存在", { status: 404, headers });

    if (!csrfAllowed(req)) return fail("请求来源不受信任", 403);
    if (path === "/api/session" && method === "POST") {
      if (!limiter.accept("login:" + ip, 20)) return fail("登录尝试过多，请稍后重试", 429);
      const body = await readBody(req);
      if (!body || typeof body.secret !== "string" || body.secret.length > 1024) return fail("请输入访问密钥", 400);
      const principal = identity(body.secret);
      if (!principal) return fail("访问密钥无效", 401);
      const oldToken = sessionToken(req);
      if (oldToken?.length === 43) sessions.delete(digest(oldToken));
      if (sessions.size >= 1024) sessions.delete(sessions.keys().next().value!);
      const token = newToken();
      sessions.set(digest(token), { principal, expiresAt: Date.now() + SESSION_TTL });
      headers.set("Set-Cookie", sessionCookie(req, token, SESSION_TTL / 1000));
      return json(principal);
    }
    if (path === "/api/session" && method === "DELETE") {
      const token = sessionToken(req);
      if (token?.length === 43) sessions.delete(digest(token));
      headers.set("Set-Cookie", sessionCookie(req, "", 0));
      return json({ ok: true });
    }
    if (path === "/api/device/pair" && method === "POST") {
      if (!limiter.accept("pair:" + ip, 20)) return fail("配对尝试过多，请稍后重试", 429);
      const body = await readBody(req);
      const code = typeof body?.code === "string" ? body.code.trim().toUpperCase() : "";
      if (!/^[A-F0-9]{24}$/.test(code)) return fail("配对码格式无效", 400);
      const token = newToken("prtdev_");
      const id = store.pair(digest(code), digest(token), Date.now());
      if (!id) return fail("配对码无效、已使用或已过期", 401);
      return json({ device_id: id, device_token: token });
    }

    const principal = getPrincipal(req);
    if (!principal) return fail("请先登录", 401);
    const ownDevice = principal.role === "operator" ? principal.device_id : undefined;
    if (path === "/api/session" && method === "GET") return json(principal);

    if (path === "/api/devices" && method === "GET") {
      const device = ownDevice ? store.getDevice(ownDevice) : null;
      return json({ devices: (ownDevice ? (device ? [device] : []) : store.getDevices()).map(publicDevice) });
    }
    if (path === "/api/devices" && method === "POST") {
      if (ownDevice) return fail("需要管理员权限", 403);
      const body = await readBody(req);
      const name = boundedLabel(body?.name, 80);
      if (!name) return fail("请输入 1 到 80 个字符的设备名称", 400);
      if (store.getDevices().length >= MAX_DEVICES) return fail("设备数量已达上限", 409);
      const pairing = issuePairing();
      const operatorKey = newToken("prtop_");
      const device = store.createDevice(crypto.randomUUID(), name, Date.now(), digest(operatorKey), digest(pairing.pairing_code), pairing.expires_at);
      return json({ device: publicDevice(device), ...pairing, operator_key: operatorKey }, 201);
    }

    const devicePath = /^\/api\/devices\/([^/]+)(\/pairing)?$/.exec(path);
    if (devicePath && ((devicePath[2] && method === "POST") || (!devicePath[2] && method === "DELETE"))) {
      if (ownDevice) return fail("需要管理员权限", 403);
      const id = devicePath[1];
      if (!UUID.test(id)) return fail("设备不存在", 404);
      if (devicePath[2]) {
        const pairing = issuePairing();
        if (!store.renewPairing(id, digest(pairing.pairing_code), pairing.expires_at)) return fail("设备不存在", 404);
        disconnectDevice(id, 4003, "device pairing reset");
        return json(pairing);
      }
      if (!store.revoke(id, Date.now())) return fail("设备不存在", 404);
      disconnectDevice(id, 4003, "device revoked");
      for (const [token, session] of sessions) {
        if (session.principal.role === "operator" && session.principal.device_id === id) sessions.delete(token);
      }
      return json({ ok: true });
    }

    if (path === "/api/print" && method === "POST") {
      const body = await readBody(req);
      if (!body) return fail("请提交 JSON 格式的任务", 400);
      let id = body.device_id;
      if (id === undefined) {
        const devices = ownDevice ? [ownDevice] : store.getDevices().map(device => device.id);
        if (devices.length !== 1) return fail("请选择打印设备", 400);
        [id] = devices;
      }
      if (typeof id !== "string" || !UUID.test(id) || (ownDevice && id !== ownDevice) || !store.getDevice(id)) {
        return fail("设备不存在", 404);
      }
      const data = readPrintData(body, !ownDevice);
      if ("error" in data) return fail(data.error, data.status);
      store.prune();
      if (store.queueSize(id) >= MAX_QUEUE) return fail("设备队列已满，请等待已有任务处理", 409);
      const jobId = crypto.randomUUID();
      store.enqueue(jobId, id, data, Date.now());
      dispatch(id);
      return json({ id: jobId, status: store.getJob(jobId)!.status, agent_connected: sockets.has(id) });
    }
    if (path === "/api/jobs" && method === "GET") return json(store.getHistory(ownDevice));

    const jobPath = /^\/api\/jobs\/([^/]+)$/.exec(path);
    if (jobPath && method === "DELETE") {
      const id = jobPath[1];
      const job = UUID.test(id) ? store.getJob(id) : null;
      if (!job || (ownDevice && job.device_id !== ownDevice)) return fail("任务不存在", 404);
      if (!store.cancel(id)) return fail("只有排队中的任务可以取消", 409);
      return json({ ok: true });
    }

    if (path === "/api/status" && method === "GET") {
      const visible = ownDevice ? [store.getDevice(ownDevice)!] : store.getDevices();
      const connected = visible.filter(device => sockets.has(device.id));
      const only = connected.length === 1 ? connected[0] : undefined;
      const socket = only ? sockets.get(only.id) : undefined;
      return json({
        agent: only && socket ? {
          connected: true, printer: only.printer, version: only.version,
          connectedAt: socket.data.connectedAt, lastSeen: socket.data.lastSeen,
        } : { connected: connected.length > 0 },
        queue: store.getCounts(ownDevice),
        devices: visible.map(publicDevice),
      });
    }
    return fail("接口不存在", 404);
  }

  const server = Bun.serve<SocketData>({
    port, hostname, maxRequestBodySize: 256 * 1024,
    fetch(req, server) {
      const url = new URL(req.url);
      const headers = responseHeaders(req);
      const ip = server.requestIP(req)?.address ?? "unknown";
      if (url.pathname === "/ws") {
        if (req.method !== "GET" || !csrfAllowed(req)) return new Response("请求来源不受信任", { status: 403, headers });
        if (!limiter.accept("ws:" + ip, 180)) return new Response("连接过于频繁", { status: 429, headers });
        if (server.upgrade(req, { data: {} })) return;
        return new Response("需要 WebSocket 连接", { status: 400, headers });
      }
      return handleRequest(req, url, ip, headers).catch(() => {
        console.error("处理 HTTP 请求时发生内部错误");
        return Response.json({ error: "服务器处理请求失败" }, { status: 500, headers });
      });
    },
    websocket: {
      maxPayloadLength: 4096,
      idleTimeout: 75,
      open(ws) {
        ws.data.authTimer = setTimeout(() => ws.close(4001, "authentication timeout"), 10_000);
      },
      message: handleSocketMessage,
      ping(ws) {
        if (ws.data.deviceId && sockets.get(ws.data.deviceId) === ws) touchSocket(ws);
      },
      pong(ws) {
        if (ws.data.deviceId && sockets.get(ws.data.deviceId) === ws) touchSocket(ws);
      },
      close: detachSocket,
    },
  });

  const maintenance = setInterval(() => {
    const now = Date.now();
    limiter.prune(now);
    for (const [key, session] of sessions) {
      if (session.expiresAt <= now) sessions.delete(key);
    }
    store.prune(now);
    for (const [id, ws] of sockets) {
      if (ws.data.job && ws.data.job.expiresAt <= now) disconnectDevice(id, 1011, "job acknowledgement timeout");
    }
  }, 15_000);
  let stopPromise: Promise<void> | undefined;
  return {
    port: server.port,
    url: server.url,
    stop() {
      return stopPromise ??= (async () => {
        clearInterval(maintenance);
        for (const id of sockets.keys()) disconnectDevice(id, 1001, "server stopping");
        await server.stop(true);
        store.close();
      })();
    },
  };
}

if (import.meta.main) {
  const app = createPrintServer({
    port: Number(process.env.PRINT_SERVER_PORT ?? "9100"),
    hostname: process.env.PRINT_SERVER_HOST,
    dbPath: process.env.PRINT_DB_PATH || "print.sqlite",
    adminSecret: process.env.PRINT_API_SECRET ?? "",
  });
  console.log("打印服务已启动：" + app.url.href);
  function stop() {
    void app.stop().then(() => process.exit(0));
  }
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

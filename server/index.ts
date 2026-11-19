import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { ServerWebSocket } from "bun";
import { isRecord, readPrintData } from "./print-data";
import { readReceiptPreview } from "./receipt";
import { openStorage, type Device } from "./storage";
import { boundedLabel, MAX_DEVICES, normalizedUsername, readBody, TEMPLATE_BODY_LIMIT, UUID, validPassword } from "./request-data";
import { createWorkspaceApi, type Principal } from "./workspace-api";
import { createStaticWeb } from "./web";

const PAIRING_TTL = 15 * 60 * 1000;
const SESSION_TTL = 8 * 60 * 60 * 1000;
const ACK_TIMEOUT = 2 * 60 * 1000;
const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 2_000;
const COOKIE_NAME = "print_session";
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const LOCAL_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,128}$/;
const AGENT_DOWNLOAD = "/download/PrintAgent.exe";
const CSP = [
  "default-src 'none'", "script-src 'self'", "style-src 'self'", "font-src 'self'",
  "img-src 'self' data: blob:", "connect-src 'self'", "form-action 'self'",
  "base-uri 'none'", "frame-ancestors 'none'",
].join("; ");

type Session = { principal: Principal; expiresAt: number };

interface SocketData {
  authTimer?: ReturnType<typeof setTimeout>;
  deviceId?: string;
  connectedAt?: number;
  lastSeen?: number;
  printer?: string;
  version?: string;
  job?: { id: string; attempt: number; timer: ReturnType<typeof setTimeout> };
  dispatchTimer?: ReturnType<typeof setTimeout>;
}
type DeviceSocket = ServerWebSocket<SocketData>;

interface ServerOptions {
  adminSecret: string;
  dbPath: string;
  port: number;
  hostname?: string;
  webDirectory?: string;
  trustLoopbackProxy?: boolean;
  ackTimeoutMs?: number;
}

function audit(event: string, fields: Record<string, string | number> = {}) {
  console.info(JSON.stringify({ time: new Date().toISOString(), event, ...fields }));
}

function actorId(principal: Principal): string {
  return principal.role === "admin" ? "admin" : principal.role === "operator" ? principal.device_id : principal.user_id;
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

function csrfAllowed(req: Request, target: URL, secure: boolean): boolean {
  const fetchSite = req.headers.get("sec-fetch-site");
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") return false;
  const origin = req.headers.get("origin");
  if (!origin) return true;
  return origin === ((secure ? "https://" : "http://") + target.host);
}

function transport(req: Request, url: URL, ip: string, trustLoopbackProxy: boolean): "secure" | "local" | "blocked" {
  if (url.protocol === "https:") return "secure";
  if (!LOCAL_ADDRESSES.has(ip)) return "blocked";
  const forwarded = req.headers.get("x-forwarded-proto");
  if (trustLoopbackProxy && forwarded !== null) return forwarded === "https" ? "secure" : "blocked";
  return LOCAL_HOSTS.has(url.hostname) ? "local" : "blocked";
}

function responseHeaders(secure: boolean): Headers {
  const headers = new Headers({
    "Cache-Control": "no-store",
    "Content-Security-Policy": CSP,
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "X-Robots-Tag": "noindex",
  });
  if (secure) headers.set("Strict-Transport-Security", "max-age=31536000");
  return headers;
}

function sessionCookie(secure: boolean, value: string, maxAge: number): string {
  const security = secure ? "; Secure" : "";
  return COOKIE_NAME + "=" + value + "; Path=/; HttpOnly; SameSite=Strict; Max-Age=" + maxAge + security;
}

function sessionToken(req: Request): string | undefined {
  const prefix = COOKIE_NAME + "=";
  return req.headers.get("cookie")?.split(";").map(part => part.trim()).find(part => part.startsWith(prefix))?.slice(prefix.length);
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

export function createPrintServer({ adminSecret, dbPath, port, hostname = "127.0.0.1", webDirectory,
  trustLoopbackProxy = false, ackTimeoutMs = ACK_TIMEOUT }: ServerOptions) {
  if (!adminSecret?.trim() || adminSecret.length > 1024 || adminSecret === "change-me") {
    throw new Error("请设置独立且足够长的 PRINT_API_SECRET");
  }

  const adminHash = digest(adminSecret);
  const store = openStorage(dbPath);
  const staticWeb = createStaticWeb(webDirectory);
  const sockets = new Map<string, DeviceSocket>();
  const sessions = new Map<string, Session>();
  const limiter = createLimiter();
  const workspace = createWorkspaceApi(store, (id) => {
    for (const [token, session] of sessions) {
      if (session.principal.role === "user" && session.principal.user_id === id) sessions.delete(token);
    }
  });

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

  function visibleDevices(principal: Principal): Device[] {
    if (principal.role === "admin") return store.getDevices();
    if (principal.role === "user") return store.getGrantedDevices(principal.user_id);
    const device = store.getDevice(principal.device_id);
    return device ? [device] : [];
  }

  function issuePairing() {
    const pairingCode = randomBytes(12).toString("hex").toUpperCase();
    return { pairing_code: pairingCode, expires_at: Date.now() + PAIRING_TTL };
  }

  function invalidateDeviceSessions(id: string) {
    for (const [token, session] of sessions) {
      if (session.principal.role === "operator" && session.principal.device_id === id) sessions.delete(token);
    }
  }

  function touchSocket(ws: DeviceSocket) {
    const now = Date.now();
    if (!ws.data.deviceId || (ws.data.lastSeen && now - ws.data.lastSeen < 1000)) return;
    ws.data.lastSeen = now;
    store.seen(ws.data.deviceId, ws.data.printer ?? "", ws.data.version ?? "", now);
  }

  function finish(deviceId: string, jobId: string, status: "acked" | "error" | "uncertain" | "timed_out", error: string | null) {
    if (store.finish(deviceId, jobId, status, error)) audit("job.result", { deviceId, jobId, status });
  }

  function clearJob(ws: DeviceSocket) {
    if (ws.data.job) clearTimeout(ws.data.job.timer);
    ws.data.job = undefined;
  }

  function detachSocket(ws: DeviceSocket) {
    clearTimeout(ws.data.authTimer);
    clearTimeout(ws.data.dispatchTimer);
    const id = ws.data.deviceId;
    if (!id || sockets.get(id) !== ws) return;
    sockets.delete(id);
    if (ws.data.job) finish(id, ws.data.job.id, "uncertain", "连接在确认前中断，打印结果未知");
    clearJob(ws);
    audit("device.offline", { deviceId: id });
  }

  function disconnectDevice(id: string, code: number, reason: string) {
    const ws = sockets.get(id);
    if (!ws) return;
    detachSocket(ws);
    ws.close(code, reason);
  }

  function retry(id: string, jobId: string, attempt: number, reason: string) {
    if (attempt >= MAX_ATTEMPTS) {
      finish(id, jobId, "error", reason + "，已达到重试上限");
    } else {
      const delay = RETRY_DELAY_MS * 2 ** (attempt - 1);
      if (store.requeue(id, jobId, reason, Date.now() + delay)) {
        audit("job.retry", { deviceId: id, jobId, attempt, delayMs: delay });
      }
    }
  }

  function dispatch(id: string) {
    const ws = sockets.get(id);
    if (!ws || ws.data.job) return;
    clearTimeout(ws.data.dispatchTimer);
    ws.data.dispatchTimer = undefined;
    const now = Date.now();
    const job = store.nextJob(id, now);
    if (!job) {
      const next = store.nextDispatchAt(id);
      if (next != null) ws.data.dispatchTimer = setTimeout(() => dispatch(id), Math.max(1, next - now));
      return;
    }
    if (!store.markSent(job.id, now)) return;

    const attempt = job.attempts + 1;
    const timer = setTimeout(() => {
      finish(id, job.id, "timed_out", "等待客户端回执超时，打印结果未知");
      clearJob(ws);
      disconnectDevice(id, 1011, "job acknowledgement timeout");
    }, ackTimeoutMs);
    ws.data.job = { id: job.id, attempt, timer };
    try {
      const result = ws.send(JSON.stringify({
        type: "print",
        id: job.id,
        data: { id: job.id, content: job.content ?? undefined, raw_data: job.raw_data ?? undefined },
      }));
      if (result === 0) {
        // Bun explicitly reports dropped messages as zero. Backpressure returns -1 and keeps the message.
        retry(id, job.id, attempt, "任务未发送到客户端");
        clearJob(ws);
        disconnectDevice(id, 1011, "send failed");
      } else {
        audit("job.sent", { deviceId: id, jobId: job.id, attempt });
      }
    } catch {
      disconnectDevice(id, 1011, "send failed");
    }
  }

  function agentError(code: unknown) {
    switch (code) {
      case "invalid_job": return "客户端拒绝了无效的打印数据";
      case "spool_unavailable": return "客户端未能打开 Windows 打印队列或创建打印作业";
      case "spool_timeout": return "Windows 打印队列提交超时，打印结果未知";
      case "spool_uncertain": return "Windows 打印队列提交中断，打印结果未知";
      case "journal_unavailable": return "客户端无法写入本地打印记录";
      default: return "客户端提交打印任务失败";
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
      audit("device.online", { deviceId: device.id });
      const resume = msg.resume_ack;
      if (isRecord(resume) && typeof resume.id === "string" && UUID.test(resume.id) &&
          (resume.status === "ok" || resume.status === "error")) {
        const status = resume.status === "ok" ? "acked" : "error";
        if (store.reconcile(device.id, resume.id, status, status === "acked" ? null : agentError(resume.error))) {
          audit("job.reconciled", { deviceId: device.id, jobId: resume.id, status });
        }
      }
      ws.send(JSON.stringify({ type: "welcome" }));
      store.prune();
      dispatch(device.id);
      return;
    }

    const id = ws.data.deviceId;
    if (sockets.get(id) !== ws) return;
    touchSocket(ws);
    const job = ws.data.job;
    if (msg.type !== "ack" || !job || msg.id !== job.id) return;
    switch (msg.status) {
      case "ok": finish(id, job.id, "acked", null); break;
      case "error": finish(id, job.id, "error", agentError(msg.error)); break;
      case "uncertain": {
        const status = msg.error === "spool_timeout" ? "timed_out" : "uncertain";
        const reason = msg.error === "journal_unavailable" ? "客户端无法保存回执，打印结果未知"
          : msg.error === "spool_timeout" || msg.error === "spool_uncertain" ? agentError(msg.error) : "客户端无法确认打印结果";
        finish(id, job.id, status, reason);
        break;
      }
      case "retry":
        if (msg.error !== "spool_unavailable" && msg.error !== "journal_unavailable") return;
        retry(id, job.id, job.attempt, agentError(msg.error));
        break;
      default: return;
    }
    clearJob(ws);
    store.prune();
    dispatch(id);
  }

  async function handleRequest(req: Request, url: URL, ip: string, headers: Headers, secure: boolean) {
    function json(data: unknown, status = 200) {
      return Response.json(data, { status, headers });
    }
    function fail(error: string, status: number) {
      return json({ error }, status);
    }
    const path = url.pathname;
    const method = req.method;
    if (path === "/healthz" && (method === "GET" || method === "HEAD")) {
      let ok = false;
      try {
        ok = store.check();
      } catch {
        audit("health.database_unavailable");
      }
      return method === "HEAD" ? new Response(null, { status: ok ? 200 : 503, headers }) : json({ ok }, ok ? 200 : 503);
    }
    if (path === AGENT_DOWNLOAD && (method === "GET" || method === "HEAD")) {
      const executable = Bun.file(new URL("../PrintAgent.exe", import.meta.url));
      if (await executable.exists()) {
        headers.set("Content-Type", "application/octet-stream");
        headers.set("Content-Length", String(executable.size));
        headers.set("Content-Disposition", 'attachment; filename="PrintAgent.exe"');
        return new Response(method === "HEAD" ? null : executable, { headers });
      }
    }
    if (!path.startsWith("/api/")) {
      return await staticWeb(req, path, headers) ?? new Response("页面不存在", { status: 404, headers });
    }

    if (!csrfAllowed(req, url, secure)) return fail("请求来源不受信任", 403);
    if (path === "/api/session" && method === "POST") {
      if (!limiter.accept("login:" + ip, 20)) return fail("登录尝试过多，请稍后重试", 429);
      const body = await readBody(req);
      if (!body) return fail("请输入登录信息", 400);
      let principal: Principal | null;
      if ("secret" in body) {
        if (typeof body.secret !== "string" || body.secret.length > 1024 || "username" in body || "password" in body) {
          return fail("请输入访问密钥", 400);
        }
        principal = identity(body.secret);
        if (!principal) return fail("访问密钥无效", 401);
      } else {
        const username = normalizedUsername(body.username);
        const password = body.password;
        if (!username || !validPassword(password)) return fail("用户名或密码错误", 401);
        if (!limiter.accept("login-user:" + username, 10)) return fail("登录尝试过多，请稍后重试", 429);
        const result = await workspace.authenticate(username, password);
        if (!result) return fail("登录请求过多，请稍后重试", 429);
        const { credentials } = result;
        // A password reset or deletion can finish while password verification is running.
        const current = store.getCredentials(username);
        if (!credentials || current?.id !== credentials.id || current.password_hash !== credentials.password_hash) {
          return fail("用户名或密码错误", 401);
        }
        principal = { role: "user", user_id: credentials.id, username: credentials.username };
      }
      const oldToken = sessionToken(req);
      if (oldToken?.length === 43) sessions.delete(digest(oldToken));
      if (sessions.size >= 1024) sessions.delete(sessions.keys().next().value!);
      const token = newToken();
      sessions.set(digest(token), { principal, expiresAt: Date.now() + SESSION_TTL });
      headers.set("Set-Cookie", sessionCookie(secure, token, SESSION_TTL / 1000));
      return json(principal);
    }
    if (path === "/api/session" && method === "DELETE") {
      const token = sessionToken(req);
      if (token?.length === 43) sessions.delete(digest(token));
      headers.set("Set-Cookie", sessionCookie(secure, "", 0));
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
      audit("device.paired", { deviceId: id });
      return json({ device_id: id, device_token: token });
    }

    const principal = getPrincipal(req);
    if (!principal) return fail("请先登录", 401);
    const isAdmin = principal.role === "admin";
    if (path === "/api/session" && method === "GET") return json(principal);

    if (path === "/api/users" || path.startsWith("/api/users/")) {
      return workspace.users(req, path, principal, json, fail);
    }
    if (path === "/api/templates" || path.startsWith("/api/templates/")) {
      return workspace.templates(req, path, principal, () => getPrincipal(req) !== null, json, fail);
    }
    if (path === "/api/devices" && method === "GET") {
      return json({ devices: visibleDevices(principal).map(publicDevice) });
    }
    if (path === "/api/devices" && method === "POST") {
      if (!isAdmin) return fail("需要管理员权限", 403);
      const body = await readBody(req);
      const name = boundedLabel(body?.name, 80);
      if (!name) return fail("请输入 1 到 80 个字符的设备名称", 400);
      if (store.getDevices().length >= MAX_DEVICES) return fail("设备数量已达上限", 409);
      const pairing = issuePairing();
      const operatorKey = newToken("prtop_");
      const device = store.createDevice(crypto.randomUUID(), name, Date.now(), digest(operatorKey), digest(pairing.pairing_code), pairing.expires_at);
      audit("device.created", { deviceId: device.id, actorId: actorId(principal) });
      return json({ device: publicDevice(device), ...pairing, operator_key: operatorKey }, 201);
    }

    const devicePath = /^\/api\/devices\/([^/]+)(\/pairing|\/operator-key)?$/.exec(path);
    if (devicePath && ((devicePath[2] && method === "POST") || (!devicePath[2] && method === "DELETE"))) {
      if (!isAdmin) return fail("需要管理员权限", 403);
      const id = devicePath[1];
      if (!UUID.test(id)) return fail("设备不存在", 404);
      if (devicePath[2] === "/operator-key") {
        const operatorKey = newToken("prtop_");
        if (!store.rotateOperatorKey(id, digest(operatorKey))) return fail("设备不存在", 404);
        invalidateDeviceSessions(id);
        audit("device.operator_key_rotated", { deviceId: id, actorId: actorId(principal) });
        return json({ operator_key: operatorKey });
      }
      if (devicePath[2] === "/pairing") {
        const pairing = issuePairing();
        if (!store.renewPairing(id, digest(pairing.pairing_code), pairing.expires_at)) return fail("设备不存在", 404);
        disconnectDevice(id, 4003, "device pairing reset");
        audit("device.pairing_reset", { deviceId: id, actorId: actorId(principal) });
        return json(pairing);
      }
      if (!store.revoke(id, Date.now())) return fail("设备不存在", 404);
      disconnectDevice(id, 4003, "device revoked");
      invalidateDeviceSessions(id);
      audit("device.revoked", { deviceId: id, actorId: actorId(principal) });
      return json({ ok: true });
    }

    if (path === "/api/print/preview" && method === "POST") {
      const body = await readBody(req);
      if (!getPrincipal(req)) return fail("请先登录", 401);
      const preview = readReceiptPreview(body?.receipt);
      return "error" in preview ? fail(preview.error, preview.status) : json(preview);
    }

    if (path === "/api/print" && method === "POST") {
      const body = await readBody(req);
      if (!body) return fail("请提交 JSON 格式的任务", 400);
      if (!getPrincipal(req)) return fail("请先登录", 401);
      const devices = visibleDevices(principal);
      let id = body.device_id;
      if (id === undefined) {
        if (devices.length !== 1) return fail("请选择打印设备", 400);
        id = devices[0].id;
      }
      if (typeof id !== "string" || !UUID.test(id) || !devices.some(device => device.id === id)) {
        return fail("设备不存在", 404);
      }
      const key = req.headers.get("Idempotency-Key");
      if (key !== null && !IDEMPOTENCY_KEY.test(key)) return fail("幂等键需为 1 至 128 位字母、数字、点、下划线、冒号或短横线", 400);
      const priority = body.priority === undefined ? "normal" : body.priority;
      if (priority !== "normal" && priority !== "urgent") return fail("任务优先级无效", 400);
      const data = readPrintData(body, isAdmin);
      if ("error" in data) return fail(data.error, data.status);
      store.prune();
      const request = key === null ? undefined : {
        key: digest(JSON.stringify([principal.role, actorId(principal), id, key])),
        hash: digest(JSON.stringify([data.kind, data.content, data.raw_data, priority])),
      };
      const result = store.enqueue(id, data, principal, priority, request);
      if ("error" in result) {
        return fail(result.error === "idempotency_conflict"
          ? "该幂等键已用于不同的打印内容或优先级" : "设备队列已满，请等待已有任务处理", 409);
      }
      const jobId = result.id;
      if (!result.replayed) {
        audit("job.created", { jobId, deviceId: id, actorId: actorId(principal), actorRole: principal.role, kind: data.kind, priority });
      }
      dispatch(id);
      return json({ id: jobId, status: store.getJob(jobId)!.status, agent_connected: sockets.has(id), replayed: result.replayed });
    }
    if (path === "/api/jobs" && method === "GET") return json(store.getHistory(principal));

    const jobPath = /^\/api\/jobs\/([^/]+)$/.exec(path);
    if (jobPath && method === "DELETE") {
      const id = jobPath[1];
      const job = UUID.test(id) ? store.getJob(id) : null;
      if (!job) return fail("任务不存在", 404);
      if (principal.role === "operator" && (job.device_id !== principal.device_id || job.owner_id !== null)) {
        return fail("任务不存在", 404);
      }
      if (principal.role === "user" && job.owner_id !== principal.user_id) return fail("任务不存在", 404);
      if (!store.cancel(id)) return fail("只有排队中的任务可以取消", 409);
      audit("job.cancelled", { jobId: id, deviceId: job.device_id, actorId: actorId(principal), actorRole: principal.role });
      return json({ ok: true });
    }

    if (path === "/api/status" && method === "GET") {
      const visible = visibleDevices(principal);
      const connected = visible.filter(device => sockets.has(device.id));
      const only = connected.length === 1 ? connected[0] : undefined;
      const socket = only ? sockets.get(only.id) : undefined;
      return json({
        agent: only && socket ? {
          connected: true, printer: only.printer, version: only.version,
          connectedAt: socket.data.connectedAt, lastSeen: socket.data.lastSeen,
        } : { connected: connected.length > 0 },
        queue: store.getCounts(principal),
        devices: visible.map(publicDevice),
      });
    }
    return fail("接口不存在", 404);
  }

  const server = Bun.serve<SocketData>({
    port, hostname, maxRequestBodySize: TEMPLATE_BODY_LIMIT,
    fetch(req, server) {
      const url = new URL(req.url);
      const ip = server.requestIP(req)?.address ?? "unknown";
      const security = transport(req, url, ip, trustLoopbackProxy);
      const secure = security === "secure";
      const headers = responseHeaders(secure);
      if (security === "blocked") return new Response("请使用 HTTPS 或 wss 访问打印服务", { status: 403, headers });
      if (url.pathname === "/ws") {
        if (req.method !== "GET" || !csrfAllowed(req, url, secure)) return new Response("请求来源不受信任", { status: 403, headers });
        if (!limiter.accept("ws:" + ip, 180)) return new Response("连接过于频繁", { status: 429, headers });
        if (server.upgrade(req, { data: {} })) return;
        return new Response("需要 WebSocket 连接", { status: 400, headers });
      }
      return handleRequest(req, url, ip, headers, secure).catch(() => {
        audit("http.internal_error", { method: req.method });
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
    webDirectory: process.env.PRINT_WEB_DIST,
    trustLoopbackProxy: process.env.PRINT_TRUST_LOOPBACK_PROXY === "1",
    dbPath: process.env.PRINT_DB_PATH || "print.sqlite",
    adminSecret: process.env.PRINT_API_SECRET ?? "",
  });
  audit("server.started", { url: app.url.href });
  function stop() {
    void app.stop().then(() => process.exit(0));
  }
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

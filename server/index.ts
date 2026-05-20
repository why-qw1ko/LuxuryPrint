/**
 * Print Server — runs on your VPS
 *
 * - WebSocket endpoint for the print agent (supplier's Windows PC)
 * - REST API for submitting print jobs (from your other services)
 *
 * Bun has built-in WebSocket support, no dependencies needed.
 */

const PORT = Number(process.env.PRINT_SERVER_PORT) || 9100;
const API_SECRET = process.env.PRINT_API_SECRET || "change-me";

// ── Types ──

interface PrintJob {
  id: string;
  content?: string;     // plain text
  raw_data?: string;    // base64 ESC/POS
  created_at: number;
  status: "queued" | "sent" | "acked" | "error";
  error?: string;
}

interface AgentState {
  connected: boolean;
  printer: string;
  version: string;
  connectedAt: number;
  lastSeen: number;
  ws: unknown; // ServerWebSocket
}

// ── State ──

const jobs = new Map<string, PrintJob>();
const pendingJobs: PrintJob[] = [];
let agent: AgentState | null = null;
let agentWs: any = null; // Bun ServerWebSocket reference

function log(level: string, msg: string) {
  const ts = new Date().toISOString().slice(11, 19);
  console.log(`[${ts}] ${level.padEnd(5)} ${msg}`);
}

const JOB_TTL_MS = 24 * 60 * 60 * 1000;

function removePendingJob(id: string): boolean {
  const idx = pendingJobs.findIndex((j) => j.id === id);
  if (idx === -1) return false;
  pendingJobs.splice(idx, 1);
  return true;
}

function prunePendingJobs() {
  const cutoff = Date.now() - JOB_TTL_MS;
  let pruned = 0;

  for (let i = pendingJobs.length - 1; i >= 0; i--) {
    const job = pendingJobs[i];
    if (!jobs.has(job.id) || job.created_at < cutoff) {
      pendingJobs.splice(i, 1);
      pruned++;
    }
  }

  if (pruned > 0) log("WARN", `Pruned ${pruned} expired pending job${pruned === 1 ? "" : "s"}`);
}

// ── Send job to agent ──

function trySendNextJob() {
  prunePendingJobs();
  if (!agentWs || pendingJobs.length === 0) return;

  const job = pendingJobs[0];
  if (job.status === "sent") return; // already in-flight, wait for ack
  job.status = "sent";

  const msg = JSON.stringify({
    type: "print",
    id: job.id,
    data: {
      id: job.id,
      content: job.content,
      raw_data: job.raw_data,
    },
  });

  agentWs.send(msg);
  log("INFO", `Sent job ${job.id} to agent`);
}

// ── Bun server ──

Bun.serve({
  port: PORT,

  fetch(req, server) {
    const url = new URL(req.url);

    // ── WebSocket upgrade for agent ──
    if (url.pathname === "/ws") {
      const upgraded = server.upgrade(req);
      if (!upgraded) {
        return new Response("WebSocket upgrade failed", { status: 400 });
      }
      return undefined;
    }

    // ── REST API ──

    // Auth check for API routes
    if (url.pathname.startsWith("/api/")) {
      const auth = req.headers.get("authorization");
      if (auth !== `Bearer ${API_SECRET}`) {
        return Response.json({ error: "unauthorized" }, { status: 401 });
      }
    }

    // POST /api/print — submit a print job
    if (req.method === "POST" && url.pathname === "/api/print") {
      return handlePrintRequest(req);
    }

    // GET /api/status — agent + queue status
    if (req.method === "GET" && url.pathname === "/api/status") {
      return Response.json({
        agent: agent
          ? {
              connected: true,
              printer: agent.printer,
              version: agent.version,
              connectedAt: agent.connectedAt,
              lastSeen: agent.lastSeen,
            }
          : { connected: false },
        queue: {
          pending: pendingJobs.length,
          total: jobs.size,
        },
      });
    }

    // GET /api/jobs — list recent jobs
    if (req.method === "GET" && url.pathname === "/api/jobs") {
      const recent = [...jobs.values()]
        .sort((a, b) => b.created_at - a.created_at)
        .slice(0, 50);
      return Response.json(recent);
    }

    return new Response("Not found", { status: 404 });
  },

  websocket: {
    open(ws) {
      log("INFO", "Agent WebSocket opened, waiting for hello...");
      // Don't accept as agent yet — wait for hello with valid secret
    },

    message(ws, message) {
      let msg: any;
      try {
        msg = JSON.parse(String(message));
      } catch {
        log("WARN", `Invalid message from agent: ${String(message).slice(0, 100)}`);
        return;
      }

      // ── Authentication: hello must be the first message with valid secret ──
      if (msg.type === "hello") {
        if (msg.secret !== API_SECRET) {
          log("ERROR", `Agent rejected: invalid secret`);
          ws.send(JSON.stringify({ type: "error", message: "invalid secret" }));
          ws.close(4001, "invalid secret");
          return;
        }

        // Close previous agent connection if still open
        if (agentWs && agentWs !== ws) {
          log("INFO", "Closing previous agent connection");
          const old = agentWs;
          agentWs = null;
          agent = null;
          old.close(4000, "replaced by new agent");
        }

        log("INFO", `Agent authenticated: printer=${msg.printer} version=${msg.version}`);
        agentWs = ws;
        agent = {
          connected: true,
          printer: msg.printer || "",
          version: msg.version || "",
          connectedAt: Date.now(),
          lastSeen: Date.now(),
          ws,
        };
        ws.send(JSON.stringify({ type: "welcome" }));
        // Reset in-flight jobs back to queued so they can be re-sent
        for (const job of pendingJobs) {
          if (job.status === "sent") job.status = "queued";
        }
        // Flush any queued jobs
        trySendNextJob();
        return;
      }

      // Reject any message from unauthenticated connections
      if (ws !== agentWs) {
        log("WARN", "Message from unauthenticated connection, closing");
        ws.close(4001, "not authenticated");
        return;
      }

      if (agent) agent.lastSeen = Date.now();

      switch (msg.type) {

        case "ack": {
          const removedFromPending = removePendingJob(msg.id);
          const job = jobs.get(msg.id);
          if (job) {
            if (msg.status === "ok") {
              job.status = "acked";
              log("INFO", `Job ${msg.id} printed successfully`);
            } else {
              job.status = "error";
              job.error = msg.error;
              log("ERROR", `Job ${msg.id} failed: ${msg.error}`);
            }
          } else if (removedFromPending) {
            log("WARN", `Ack received for expired job ${msg.id}; removed from pending queue`);
          } else {
            log("WARN", `Ack received for unknown job ${msg.id}`);
          }
          // Send next job
          trySendNextJob();
          break;
        }

        case "pong":
          break;

        case "status":
          if (agent) {
            agent.printer = msg.printer || agent.printer;
          }
          log("INFO", `Agent status: ${msg.status} printer=${msg.printer}`);
          break;

        default:
          log("WARN", `Unknown agent message type: ${msg.type}`);
      }
    },

    close(ws, code, reason) {
      if (ws === agentWs) {
        log("WARN", `Agent disconnected (code=${code} reason=${reason || "none"})`);
        agent = null;
        agentWs = null;
        // Mark in-flight jobs back to queued for next connection
        for (const job of pendingJobs) {
          if (job.status === "sent") job.status = "queued";
        }
      }
    },
  },
});

async function handlePrintRequest(req: Request): Promise<Response> {
  let body: any;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }

  if (!body.content && !body.raw_data) {
    return Response.json(
      { error: "provide 'content' (text) or 'raw_data' (base64 ESC/POS)" },
      { status: 400 },
    );
  }

  const job: PrintJob = {
    id: crypto.randomUUID(),
    content: body.content,
    raw_data: body.raw_data,
    created_at: Date.now(),
    status: "queued",
  };

  jobs.set(job.id, job);
  pendingJobs.push(job);

  log("INFO", `Job ${job.id} queued (${job.content ? "text" : "raw"}, ${agent ? "agent connected" : "agent offline — will send when connected"})`);

  // Try to send immediately
  trySendNextJob();

  return Response.json({
    id: job.id,
    status: job.status,
    agent_connected: !!agent,
  });
}

// ── Periodic cleanup: remove jobs older than 24h ──

setInterval(() => {
  const cutoff = Date.now() - JOB_TTL_MS;
  let cleaned = 0;
  for (const [id, job] of jobs) {
    if (job.created_at < cutoff) {
      jobs.delete(id);
      cleaned++;
    }
  }
  prunePendingJobs();
  if (cleaned > 0) log("INFO", `Cleaned ${cleaned} old jobs`);
}, 60 * 60 * 1000); // every hour

log("INFO", `Print server listening on port ${PORT}`);
log("INFO", `WebSocket: ws://localhost:${PORT}/ws`);
log("INFO", `API: http://localhost:${PORT}/api/print`);

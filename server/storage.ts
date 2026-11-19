import { Database } from "bun:sqlite";
import { ADMIN_OWNER, openWorkspaceStorage } from "./workspace-storage";

export type JobStatus = "queued" | "sent" | "acked" | "error" | "uncertain" | "timed_out" | "cancelled";
type FinishedStatus = Exclude<JobStatus, "queued" | "sent" | "cancelled">;
export type JobPriority = "normal" | "urgent";
export type JobKind = "text" | "bitmap" | "raw";
export type JobScope =
  | { role: "admin" }
  | { role: "operator"; device_id: string }
  | { role: "user"; user_id: string };

export interface Device {
  id: string;
  name: string;
  printer: string;
  version: string;
  created_at: number;
  last_seen: number | null;
  device_hash: string | null;
}

export interface JobInput {
  kind: JobKind;
  content: string | null;
  raw_data: string | null;
}

interface QueuedJob extends JobInput {
  id: string;
  attempts: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const QUEUE_TTL_MS = DAY_MS;
const HISTORY_TTL_MS = 7 * DAY_MS;
const MAX_QUEUE = 100;
const UNCERTAIN_MESSAGE = "连接在确认前中断，打印结果未知";

export function openStorage(path: string) {
  const db = new Database(path, { create: true });
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS devices (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      printer TEXT NOT NULL DEFAULT '',
      version TEXT NOT NULL DEFAULT '',
      last_seen INTEGER,
      device_hash TEXT UNIQUE,
      operator_hash TEXT UNIQUE,
      pairing_hash TEXT UNIQUE,
      pairing_expires INTEGER,
      revoked_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      device_id TEXT NOT NULL REFERENCES devices(id),
      kind TEXT NOT NULL,
      content TEXT,
      raw_data TEXT,
      created_at INTEGER NOT NULL,
      status TEXT NOT NULL,
      error TEXT,
      owner_id TEXT
    );

    CREATE INDEX IF NOT EXISTS jobs_device_queue ON jobs (device_id, status, created_at);
    CREATE INDEX IF NOT EXISTS jobs_history ON jobs (created_at);
  `);
  db.transaction(() => {
    const columns = new Set(db.query<{ name: string }, []>("PRAGMA table_info(jobs)").all().map(({ name }) => name));
    const additions = {
      priority: "TEXT NOT NULL DEFAULT 'normal'",
      attempts: "INTEGER NOT NULL DEFAULT 0",
      available_at: "INTEGER NOT NULL DEFAULT 0",
      updated_at: "INTEGER",
      request_key: "TEXT",
      request_hash: "TEXT",
    };
    for (const [name, type] of Object.entries(additions)) {
      if (!columns.has(name)) db.exec(`ALTER TABLE jobs ADD COLUMN ${name} ${type}`);
    }
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS jobs_request_key ON jobs (request_key) WHERE request_key IS NOT NULL");
  }).immediate();
  const workspace = openWorkspaceStorage(db);

  const findDevice = db.query<Device, [string]>(`
    SELECT id, name, printer, version, created_at, last_seen, device_hash
    FROM devices WHERE id = ? AND revoked_at IS NULL
  `);
  const findDevices = db.query<Device, []>(`
    SELECT id, name, printer, version, created_at, last_seen, device_hash
    FROM devices WHERE revoked_at IS NULL ORDER BY created_at, id
  `);
  const findOperator = db.query<{ id: string }, [string]>(
    "SELECT id FROM devices WHERE operator_hash = ? AND revoked_at IS NULL",
  );
  const insertDevice = db.query(`
    INSERT INTO devices (id, name, created_at, operator_hash, pairing_hash, pairing_expires)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const updatePairing = db.query(`
    UPDATE devices SET pairing_hash = ?, pairing_expires = ?, device_hash = NULL,
      printer = '', version = '', last_seen = NULL
    WHERE id = ? AND revoked_at IS NULL
  `);
  const updateOperatorKey = db.query("UPDATE devices SET operator_hash = ? WHERE id = ? AND revoked_at IS NULL");
  const pairDevice = db.query<{ id: string }, [string, string, number]>(`
    UPDATE devices SET device_hash = ?, pairing_hash = NULL, pairing_expires = NULL
    WHERE pairing_hash = ? AND pairing_expires > ? AND revoked_at IS NULL RETURNING id
  `);
  const updateSeen = db.query(`
    UPDATE devices SET printer = ?, version = ?, last_seen = ? WHERE id = ? AND revoked_at IS NULL
  `);
  const revokeDevice = db.query(`
    UPDATE devices SET revoked_at = ?, device_hash = NULL, operator_hash = NULL,
      pairing_hash = NULL, pairing_expires = NULL
    WHERE id = ? AND revoked_at IS NULL
  `);
  const cancelDeviceQueue = db.query(`
    UPDATE jobs SET status = 'cancelled', error = '设备已撤销', content = NULL, raw_data = NULL, updated_at = ?
    WHERE device_id = ? AND status = 'queued'
  `);
  const expireQueue = db.query(`
    UPDATE jobs SET status = 'cancelled', error = '排队超过 24 小时', content = NULL, raw_data = NULL, updated_at = ?
    WHERE status = 'queued' AND created_at <= ?
  `);
  const deleteHistory = db.query("DELETE FROM jobs WHERE created_at <= ? AND status <> 'sent'");
  const deleteRevokedDevices = db.query(`
    DELETE FROM devices WHERE revoked_at <= ? AND NOT EXISTS (SELECT 1 FROM jobs WHERE device_id = devices.id)
  `);
  const countQueue = db.query<{ total: number }, [string]>(`
    SELECT count(*) AS total FROM jobs WHERE device_id = ? AND status IN ('queued', 'sent')
  `);
  const insertJob = db.query(`
    INSERT INTO jobs (id, device_id, kind, content, raw_data, created_at, status, owner_id, priority, request_key, request_hash)
    VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?)
  `);
  const findRequest = db.query<{ id: string; request_hash: string }, [string]>(
    "SELECT id, request_hash FROM jobs WHERE request_key = ?",
  );
  const nextJob = db.query<QueuedJob, [string, number]>(`
    SELECT id, kind, content, raw_data, attempts FROM jobs
    WHERE device_id = ? AND status = 'queued' AND available_at <= ?
    ORDER BY priority DESC, created_at, rowid LIMIT 1
  `);
  const nextDispatchAt = db.query<{ ready_at: number | null }, [string]>(`
    SELECT min(available_at) AS ready_at FROM jobs WHERE device_id = ? AND status = 'queued'
  `);
  const setSent = db.query(`
    UPDATE jobs SET status = 'sent', error = NULL, attempts = attempts + 1, updated_at = ?
    WHERE id = ? AND status = 'queued'
  `);
  const requeue = db.query(`
    UPDATE jobs SET status = 'queued', error = ?, available_at = ?, updated_at = ?
    WHERE id = ? AND device_id = ? AND status = 'sent'
  `);
  const finishJob = db.query(`
    UPDATE jobs SET status = ?, error = ?, content = NULL, raw_data = NULL, updated_at = ?
    WHERE id = ? AND device_id = ? AND status = 'sent'
  `);
  const reconcileJob = db.query(`
    UPDATE jobs SET status = ?, error = ?, updated_at = ?
    WHERE id = ? AND device_id = ? AND status IN ('uncertain', 'timed_out')
  `);
  const cancelJob = db.query(`
    UPDATE jobs SET status = 'cancelled', content = NULL, raw_data = NULL, updated_at = ?
    WHERE id = ? AND status = 'queued'
  `);
  const findJob = db.query<{ status: JobStatus; device_id: string; owner_id: string | null }, [string]>(
    "SELECT status, device_id, owner_id FROM jobs WHERE id = ?",
  );
  const jobHistory = `
    SELECT jobs.id, device_id, devices.name AS device_name, kind, jobs.created_at, status, jobs.error,
      jobs.attempts, jobs.priority, coalesce(jobs.updated_at, jobs.created_at) AS updated_at
    FROM jobs JOIN devices ON devices.id = jobs.device_id
  `;
  const newest = "ORDER BY jobs.created_at DESC, jobs.rowid DESC LIMIT 100";
  const listAll = db.query(`
    SELECT jobs.id, device_id, devices.name AS device_name, kind, jobs.created_at, status, jobs.error,
      jobs.attempts, jobs.priority, coalesce(jobs.updated_at, jobs.created_at) AS updated_at,
      jobs.owner_id, CASE WHEN jobs.owner_id = ? THEN '管理员' ELSE users.username END AS owner_username
    FROM jobs JOIN devices ON devices.id = jobs.device_id LEFT JOIN users ON users.id = jobs.owner_id
    ${newest}
  `);
  const listByDevice = db.query(`${jobHistory} WHERE device_id = ? AND owner_id IS NULL ${newest}`);
  const listByUser = db.query(`${jobHistory} WHERE owner_id = ? ${newest}`);
  const jobCounts = db.query<{ total: number; pending: number }, []>(`
    SELECT count(*) AS total, count(CASE WHEN status IN ('queued', 'sent') THEN 1 END) AS pending FROM jobs
  `);
  const deviceJobCounts = db.query<{ total: number; pending: number }, [string]>(`
    SELECT count(*) AS total, count(CASE WHEN status IN ('queued', 'sent') THEN 1 END) AS pending
    FROM jobs WHERE device_id = ? AND owner_id IS NULL
  `);
  const userJobCounts = db.query<{ total: number; pending: number }, [string]>(`
    SELECT count(*) AS total, count(CASE WHEN status IN ('queued', 'sent') THEN 1 END) AS pending
    FROM jobs WHERE owner_id = ?
  `);

  db.query(`
    UPDATE jobs SET status = 'uncertain', error = ?, content = NULL, raw_data = NULL, updated_at = ? WHERE status = 'sent'
  `).run(UNCERTAIN_MESSAGE, Date.now());

  const check = db.query("SELECT count(*) FROM (SELECT id FROM devices LIMIT 1)");

  function prune(now = Date.now()) {
    expireQueue.run(now, now - QUEUE_TTL_MS);
    deleteHistory.run(now - HISTORY_TTL_MS);
    deleteRevokedDevices.run(now - HISTORY_TTL_MS);
  }

  prune();
  const revoke = db.transaction((id: string, now: number) => {
    if (!revokeDevice.run(now, id).changes) return false;
    workspace.clearDeviceGrants(id);
    cancelDeviceQueue.run(now, id);
    return true;
  });
  const enqueue = db.transaction((deviceId: string, job: JobInput, scope: JobScope, priority: JobPriority,
    request?: { key: string; hash: string }) => {
    if (request) {
      const existing = findRequest.get(request.key);
      if (existing) return existing.request_hash === request.hash
        ? { id: existing.id, replayed: true } as const : { error: "idempotency_conflict" } as const;
    }
    if (countQueue.get(deviceId)!.total >= MAX_QUEUE) return { error: "queue_full" } as const;
    const id = crypto.randomUUID();
    const owner = scope.role === "user" ? scope.user_id : scope.role === "admin" ? ADMIN_OWNER : null;
    insertJob.run(id, deviceId, job.kind, job.content, job.raw_data, Date.now(), owner, priority, request?.key ?? null, request?.hash ?? null);
    return { id, replayed: false } as const;
  });

  return {
    ...workspace,
    close: () => db.close(),
    check: () => check.get() !== null,
    prune,
    getDevice: (id: string) => findDevice.get(id),
    getDevices: () => findDevices.all(),
    getOperatorDevice: (tokenHash: string) => findOperator.get(tokenHash)?.id,
    createDevice(id: string, name: string, now: number, operatorHash: string, codeHash: string, expiresAt: number) {
      insertDevice.run(id, name, now, operatorHash, codeHash, expiresAt);
      return findDevice.get(id)!;
    },
    renewPairing: (id: string, codeHash: string, expiresAt: number) => updatePairing.run(codeHash, expiresAt, id).changes > 0,
    rotateOperatorKey: (id: string, keyHash: string) => updateOperatorKey.run(keyHash, id).changes > 0,
    pair: (codeHash: string, deviceHash: string, now: number) => pairDevice.get(deviceHash, codeHash, now)?.id,
    seen: (id: string, printer: string, version: string, lastSeen: number) => updateSeen.run(printer, version, lastSeen, id),
    revoke,
    enqueue: enqueue.immediate,
    nextJob: (id: string, now: number) => nextJob.get(id, now),
    nextDispatchAt: (id: string) => nextDispatchAt.get(id)?.ready_at,
    markSent: (id: string, now: number) => setSent.run(now, id).changes > 0,
    requeue: (deviceId: string, id: string, error: string, availableAt: number) => requeue.run(error, availableAt, Date.now(), id, deviceId).changes > 0,
    finish: (deviceId: string, id: string, status: FinishedStatus, error: string | null) => finishJob.run(status, error, Date.now(), id, deviceId).changes > 0,
    reconcile: (deviceId: string, id: string, status: "acked" | "error", error: string | null) => reconcileJob.run(status, error, Date.now(), id, deviceId).changes > 0,
    getJob: (id: string) => findJob.get(id),
    cancel: (id: string) => cancelJob.run(Date.now(), id).changes > 0,
    getHistory(scope: JobScope) {
      if (scope.role === "user") return listByUser.all(scope.user_id);
      if (scope.role === "operator") return listByDevice.all(scope.device_id);
      return listAll.all(ADMIN_OWNER);
    },
    getCounts(scope: JobScope) {
      if (scope.role === "user") return userJobCounts.get(scope.user_id);
      if (scope.role === "operator") return deviceJobCounts.get(scope.device_id);
      return jobCounts.get();
    },
  };
}

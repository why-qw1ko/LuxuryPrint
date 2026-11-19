import { Database } from "bun:sqlite";

export type JobStatus = "queued" | "sent" | "acked" | "error" | "uncertain" | "cancelled";
export type JobKind = "text" | "bitmap" | "raw";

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
}

const DAY_MS = 24 * 60 * 60 * 1000;
const QUEUE_TTL_MS = DAY_MS;
const HISTORY_TTL_MS = 7 * DAY_MS;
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
      error TEXT
    );

    CREATE INDEX IF NOT EXISTS jobs_device_queue ON jobs (device_id, status, created_at);
    CREATE INDEX IF NOT EXISTS jobs_history ON jobs (created_at);
  `);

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
    UPDATE jobs SET status = 'cancelled', error = '设备已撤销', content = NULL, raw_data = NULL
    WHERE device_id = ? AND status = 'queued'
  `);
  const expireQueue = db.query(`
    UPDATE jobs SET status = 'cancelled', error = '排队超过 24 小时', content = NULL, raw_data = NULL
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
    INSERT INTO jobs (id, device_id, kind, content, raw_data, created_at, status)
    VALUES (?, ?, ?, ?, ?, ?, 'queued')
  `);
  const nextJob = db.query<QueuedJob, [string]>(`
    SELECT id, kind, content, raw_data FROM jobs WHERE device_id = ? AND status = 'queued'
    ORDER BY created_at, rowid LIMIT 1
  `);
  const setSent = db.query("UPDATE jobs SET status = 'sent' WHERE id = ? AND status = 'queued'");
  const requeue = db.query("UPDATE jobs SET status = 'queued' WHERE id = ? AND status = 'sent'");
  const finishJob = db.query(`
    UPDATE jobs SET status = ?, error = ?, content = NULL, raw_data = NULL
    WHERE id = ? AND device_id = ? AND status = 'sent'
  `);
  const cancelJob = db.query(`
    UPDATE jobs SET status = 'cancelled', content = NULL, raw_data = NULL WHERE id = ? AND status = 'queued'
  `);
  const findJob = db.query<{ status: JobStatus; device_id: string }, [string]>(
    "SELECT status, device_id FROM jobs WHERE id = ?",
  );
  const jobHistory = `
    SELECT jobs.id, device_id, devices.name AS device_name, kind, jobs.created_at, status, jobs.error
    FROM jobs JOIN devices ON devices.id = jobs.device_id
  `;
  const listAll = db.query(`${jobHistory} ORDER BY jobs.created_at DESC, jobs.rowid DESC LIMIT 100`);
  const listByDevice = db.query(`${jobHistory} WHERE device_id = ? ORDER BY jobs.created_at DESC, jobs.rowid DESC LIMIT 100`);
  const jobCounts = db.query<{ total: number; pending: number }, []>(`
    SELECT count(*) AS total, count(CASE WHEN status IN ('queued', 'sent') THEN 1 END) AS pending FROM jobs
  `);
  const deviceJobCounts = db.query<{ total: number; pending: number }, [string]>(`
    SELECT count(*) AS total, count(CASE WHEN status IN ('queued', 'sent') THEN 1 END) AS pending
    FROM jobs WHERE device_id = ?
  `);

  db.query(`
    UPDATE jobs SET status = 'uncertain', error = ?, content = NULL, raw_data = NULL WHERE status = 'sent'
  `).run(UNCERTAIN_MESSAGE);

  function prune(now = Date.now()) {
    expireQueue.run(now - QUEUE_TTL_MS);
    deleteHistory.run(now - HISTORY_TTL_MS);
    deleteRevokedDevices.run(now - HISTORY_TTL_MS);
  }

  prune();
  const revoke = db.transaction((id: string, now: number) => {
    if (!revokeDevice.run(now, id).changes) return false;
    cancelDeviceQueue.run(id);
    return true;
  });

  return {
    close: () => db.close(),
    prune,
    getDevice: (id: string) => findDevice.get(id),
    getDevices: () => findDevices.all(),
    getOperatorDevice: (tokenHash: string) => findOperator.get(tokenHash)?.id,
    createDevice(id: string, name: string, now: number, operatorHash: string, codeHash: string, expiresAt: number) {
      insertDevice.run(id, name, now, operatorHash, codeHash, expiresAt);
      return findDevice.get(id)!;
    },
    renewPairing: (id: string, codeHash: string, expiresAt: number) => updatePairing.run(codeHash, expiresAt, id).changes > 0,
    pair: (codeHash: string, deviceHash: string, now: number) => pairDevice.get(deviceHash, codeHash, now)?.id,
    seen: (id: string, printer: string, version: string, lastSeen: number) => updateSeen.run(printer, version, lastSeen, id),
    revoke,
    queueSize: (id: string) => countQueue.get(id)!.total,
    enqueue(id: string, deviceId: string, job: JobInput, createdAt: number) {
      insertJob.run(id, deviceId, job.kind, job.content, job.raw_data, createdAt);
    },
    nextJob: (id: string) => nextJob.get(id),
    markSent: (id: string) => setSent.run(id),
    requeue: (id: string) => requeue.run(id),
    finish: (deviceId: string, id: string, status: JobStatus, error: string | null) => finishJob.run(status, error, id, deviceId),
    uncertain: (deviceId: string, id: string) => finishJob.run("uncertain", UNCERTAIN_MESSAGE, id, deviceId),
    getJob: (id: string) => findJob.get(id),
    cancel: (id: string) => cancelJob.run(id).changes > 0,
    getHistory: (id?: string) => id ? listByDevice.all(id) : listAll.all(),
    getCounts: (id?: string) => id ? deviceJobCounts.get(id) : jobCounts.get(),
  };
}

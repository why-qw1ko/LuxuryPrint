import type { Database } from "bun:sqlite";
import type { Device } from "./storage";

export const ADMIN_OWNER = "admin";
const MAX_USERS = 100;
const MAX_TEMPLATES_PER_OWNER = 50;

interface AccountRow {
  id: string;
  username: string;
  created_at: number;
}

export interface Account extends AccountRow {
  device_ids: string[];
}

export interface TemplateInput {
  name: string;
  text: string;
  image_data: string | null;
  width: 384 | 576;
  threshold: number;
}

interface Template extends TemplateInput {
  id: string;
  created_at: number;
  updated_at: number;
}

export function openWorkspaceStorage(db: Database) {
  db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS user_devices (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
        PRIMARY KEY (user_id, device_id)
      );

      CREATE TABLE IF NOT EXISTS templates (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        name TEXT NOT NULL,
        text TEXT NOT NULL,
        image_data TEXT,
        width INTEGER NOT NULL CHECK (width IN (384, 576)),
        threshold INTEGER NOT NULL CHECK (threshold BETWEEN 32 AND 224),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS user_devices_device ON user_devices (device_id);
      CREATE INDEX IF NOT EXISTS templates_owner ON templates (owner_id, updated_at);
    `);
    const jobColumns = db.query<{ name: string }, []>("PRAGMA table_info(jobs)").all();
    if (!jobColumns.some(({ name }) => name === "owner_id")) {
      db.exec("ALTER TABLE jobs ADD COLUMN owner_id TEXT");
    }
    db.exec("CREATE INDEX IF NOT EXISTS jobs_owner ON jobs (owner_id, created_at)");
  }).immediate();

  const listAccounts = db.query<AccountRow, []>("SELECT id, username, created_at FROM users ORDER BY username");
  const findAccount = db.query<AccountRow, [string]>("SELECT id, username, created_at FROM users WHERE id = ?");
  const findCredentials = db.query<{ id: string; username: string; password_hash: string }, [string]>(`
    SELECT id, username, password_hash FROM users WHERE username = ?
  `);
  const insertAccount = db.query(`
    INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(username) DO NOTHING
  `);
  const countAccounts = db.query<{ total: number }, []>("SELECT count(*) AS total FROM users");
  const updatePassword = db.query("UPDATE users SET password_hash = ? WHERE id = ?");
  const deleteAccount = db.query("DELETE FROM users WHERE id = ?");
  const listGrants = db.query<{ user_id: string; device_id: string }, []>("SELECT user_id, device_id FROM user_devices ORDER BY device_id");
  const findGrants = db.query<{ device_id: string }, [string]>("SELECT device_id FROM user_devices WHERE user_id = ? ORDER BY device_id");
  const grantDevice = db.query("INSERT INTO user_devices (user_id, device_id) VALUES (?, ?)");
  const removeUserGrants = db.query("DELETE FROM user_devices WHERE user_id = ?");
  const removeDeviceGrants = db.query("DELETE FROM user_devices WHERE device_id = ?");
  const activeDevice = db.query<{ id: string }, [string]>("SELECT id FROM devices WHERE id = ? AND revoked_at IS NULL");
  const findGrantedDevices = db.query<Device, [string]>(`
    SELECT devices.id, devices.name, devices.printer, devices.version,
      devices.created_at, devices.last_seen, devices.device_hash
    FROM devices JOIN user_devices ON user_devices.device_id = devices.id
    WHERE user_devices.user_id = ? AND devices.revoked_at IS NULL
    ORDER BY devices.created_at, devices.id
  `);
  const cancelJobsForRemovedGrants = db.query(`
    UPDATE jobs SET status = 'cancelled', error = '设备授权已移除', content = NULL, raw_data = NULL, updated_at = ?
    WHERE owner_id = ? AND status = 'queued' AND NOT EXISTS (
      SELECT 1 FROM user_devices WHERE user_id = jobs.owner_id AND device_id = jobs.device_id
    )
  `);
  const cancelAccountJobs = db.query(`
    UPDATE jobs SET status = 'cancelled', error = '提交账号已删除', content = NULL, raw_data = NULL, updated_at = ?
    WHERE owner_id = ? AND status = 'queued'
  `);
  const listTemplates = db.query<Omit<Template, "image_data"> & { has_image: 0 | 1 }, [string]>(`
    SELECT id, name, text, image_data IS NOT NULL AS has_image, width, threshold, created_at, updated_at
    FROM templates WHERE owner_id = ? ORDER BY updated_at DESC, id
  `);
  const findTemplate = db.query<Template, [string, string]>(`
    SELECT id, name, text, image_data, width, threshold, created_at, updated_at
    FROM templates WHERE id = ? AND owner_id = ?
  `);
  const countTemplates = db.query<{ total: number }, [string]>("SELECT count(*) AS total FROM templates WHERE owner_id = ?");
  const insertTemplate = db.query(`
    INSERT INTO templates (id, owner_id, name, text, image_data, width, threshold, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const updateTemplate = db.query(`
    UPDATE templates SET name = ?, text = ?, image_data = ?, width = ?, threshold = ?, updated_at = ?
    WHERE id = ? AND owner_id = ?
  `);
  const deleteTemplate = db.query("DELETE FROM templates WHERE id = ? AND owner_id = ?");
  const deleteAccountTemplates = db.query("DELETE FROM templates WHERE owner_id = ?");

  function getUser(id: string): Account | null {
    const user = findAccount.get(id);
    return user && { ...user, device_ids: findGrants.all(id).map(({ device_id }) => device_id) };
  }

  function getUsers(): Account[] {
    const grants = new Map<string, string[]>();
    for (const { user_id, device_id } of listGrants.all()) {
      let deviceIds = grants.get(user_id);
      if (!deviceIds) {
        deviceIds = [];
        grants.set(user_id, deviceIds);
      }
      deviceIds.push(device_id);
    }
    return listAccounts.all().map(user => ({ ...user, device_ids: grants.get(user.id) ?? [] }));
  }

  function devicesExist(deviceIds: string[]) {
    return deviceIds.every(id => activeDevice.get(id));
  }

  const createUser = db.transaction((username: string, passwordHash: string, deviceIds: string[]) => {
    if (!devicesExist(deviceIds)) return { error: "invalid_device" } as const;
    if (countAccounts.get()!.total >= MAX_USERS) return { error: "user_limit" } as const;
    const id = crypto.randomUUID();
    const createdAt = Date.now();
    if (!insertAccount.run(id, username, passwordHash, createdAt).changes) return { error: "username_taken" } as const;
    for (const deviceId of deviceIds) grantDevice.run(id, deviceId);
    return { user: getUser(id)! } as const;
  });

  const updateUser = db.transaction((id: string, passwordHash: string | undefined, deviceIds: string[] | undefined) => {
    if (!findAccount.get(id)) return { error: "not_found" } as const;
    if (deviceIds && !devicesExist(deviceIds)) return { error: "invalid_device" } as const;
    if (passwordHash) updatePassword.run(passwordHash, id);
    if (deviceIds) {
      removeUserGrants.run(id);
      for (const deviceId of deviceIds) grantDevice.run(id, deviceId);
      cancelJobsForRemovedGrants.run(Date.now(), id);
    }
    return { user: getUser(id)! } as const;
  });

  const removeUser = db.transaction((id: string) => {
    if (!deleteAccount.run(id).changes) return false;
    deleteAccountTemplates.run(id);
    cancelAccountJobs.run(Date.now(), id);
    return true;
  });

  return {
    getUsers,
    getCredentials: (username: string) => findCredentials.get(username),
    getGrantedDevices: (id: string) => findGrantedDevices.all(id),
    clearDeviceGrants: (id: string) => removeDeviceGrants.run(id),
    createUser,
    updateUser,
    removeUser,
    getTemplates: (owner: string) => listTemplates.all(owner).map(template => ({ ...template, has_image: Boolean(template.has_image) })),
    getTemplate: (owner: string, id: string) => findTemplate.get(id, owner),
    createTemplate(owner: string, template: TemplateInput) {
      if (countTemplates.get(owner)!.total >= MAX_TEMPLATES_PER_OWNER) return null;
      const id = crypto.randomUUID();
      const now = Date.now();
      insertTemplate.run(id, owner, template.name, template.text, template.image_data, template.width, template.threshold, now, now);
      return findTemplate.get(id, owner)!;
    },
    updateTemplate(owner: string, id: string, template: TemplateInput) {
      const { name, text, image_data, width, threshold } = template;
      if (!updateTemplate.run(name, text, image_data, width, threshold, Date.now(), id, owner).changes) return null;
      return findTemplate.get(id, owner)!;
    },
    removeTemplate: (owner: string, id: string) => deleteTemplate.run(id, owner).changes > 0,
  };
}

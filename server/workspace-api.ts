import { normalizedUsername, readBody, readDeviceIds, readTemplate, TEMPLATE_BODY_LIMIT, UUID, validPassword } from "./request-data";
import type { JobScope, openStorage } from "./storage";
import { ADMIN_OWNER } from "./workspace-storage";

type UserPrincipal = { role: "user"; user_id: string; username: string };
export type Principal = Exclude<JobScope, { role: "user" }> | UserPrincipal;
type Store = ReturnType<typeof openStorage>;
type Json = (data: unknown, status?: number) => Response;
type Fail = (message: string, status: number) => Response;

const passwordOptions = { algorithm: "argon2id", memoryCost: 32_768, timeCost: 3 } as const;
const USER_ERRORS = {
  invalid_device: { message: "设备选择无效，请刷新设备列表后重试", status: 400 },
  username_taken: { message: "该用户名已存在", status: 409 },
  user_limit: { message: "账号数量已达上限", status: 409 },
  not_found: { message: "账号不存在", status: 404 },
} as const;

export function createWorkspaceApi(store: Store, invalidateUserSessions: (id: string) => void) {
  const dummyHash = Bun.password.hashSync(crypto.randomUUID(), passwordOptions);
  let passwordOperations = 0;

  async function passwordWork<T>(operation: () => Promise<T>): Promise<{ value: T } | null> {
    if (passwordOperations >= 4) return null;
    passwordOperations += 1;
    try {
      return { value: await operation() };
    } finally {
      passwordOperations -= 1;
    }
  }

  async function authenticate(username: string, password: string) {
    const credentials = store.getCredentials(username);
    const hash = credentials?.password_hash ?? dummyHash;
    const result = await passwordWork(() => Bun.password.verify(password, hash));
    if (!result) return null;
    return { credentials: result.value ? credentials : null };
  }

  async function users(req: Request, path: string, principal: Principal, json: Json, fail: Fail) {
    if (principal.role !== "admin") return fail("需要管理员权限", 403);
    const method = req.method;
    if (path === "/api/users" && method === "GET") return json({ users: store.getUsers() });
    if (path === "/api/users" && method === "POST") {
      const body = await readBody(req);
      const username = normalizedUsername(body?.username);
      const password = body?.password;
      const deviceIds = readDeviceIds(body?.device_ids);
      if (!username) return fail("用户名需为 3 至 32 位字母、数字、点、下划线或短横线，首位为字母或数字", 400);
      if (!validPassword(password)) return fail("密码长度需为 12 至 128 个字符", 400);
      if (!deviceIds) return fail("请输入合法且不重复的设备列表", 400);
      const result = await passwordWork(() => Bun.password.hash(password, passwordOptions));
      if (!result) return fail("密码请求过多，请稍后重试", 429);
      const created = store.createUser(username, result.value, deviceIds);
      if (created.error) return fail(USER_ERRORS[created.error].message, USER_ERRORS[created.error].status);
      return json({ user: created.user }, 201);
    }

    const id = path.slice("/api/users/".length);
    if (!UUID.test(id)) return fail("账号不存在", 404);
    if (method === "DELETE") {
      if (!store.removeUser(id)) return fail("账号不存在", 404);
      invalidateUserSessions(id);
      return json({ ok: true });
    }
    if (method !== "PUT") return fail("接口不存在", 404);

    const body = await readBody(req);
    if (!body || !("password" in body || "device_ids" in body)) return fail("请提供新密码或设备列表", 400);
    let deviceIds: string[] | undefined;
    if ("device_ids" in body) {
      const ids = readDeviceIds(body.device_ids);
      if (!ids) return fail("请输入合法且不重复的设备列表", 400);
      deviceIds = ids;
    }
    let passwordHash: string | undefined;
    if ("password" in body) {
      const password = body.password;
      if (!validPassword(password)) return fail("密码长度需为 12 至 128 个字符", 400);
      const result = await passwordWork(() => Bun.password.hash(password, passwordOptions));
      if (!result) return fail("密码请求过多，请稍后重试", 429);
      passwordHash = result.value;
    }
    const updated = store.updateUser(id, passwordHash, deviceIds);
    if (updated.error) return fail(USER_ERRORS[updated.error].message, USER_ERRORS[updated.error].status);
    if (passwordHash) invalidateUserSessions(id);
    return json({ user: updated.user });
  }

  async function templates(req: Request, path: string, principal: Principal, isSignedIn: () => boolean, json: Json, fail: Fail) {
    if (principal.role === "operator") return fail("请使用用户账号登录后管理模板", 403);
    const owner = principal.role === "admin" ? ADMIN_OWNER : principal.user_id;
    const method = req.method;
    const collection = path === "/api/templates";
    if (collection && method === "GET") return json({ templates: store.getTemplates(owner) });

    const id = collection ? null : path.slice("/api/templates/".length);
    if (id !== null && !UUID.test(id)) return fail("模板不存在", 404);
    if (id && method === "GET") {
      const template = store.getTemplate(owner, id);
      return template ? json({ template }) : fail("模板不存在", 404);
    }
    if (id && method === "DELETE") {
      return store.removeTemplate(owner, id) ? json({ ok: true }) : fail("模板不存在", 404);
    }
    if ((collection && method === "POST") || (id && method === "PUT")) {
      const body = await readBody(req, TEMPLATE_BODY_LIMIT);
      if (!isSignedIn()) return fail("请先登录", 401);
      const input = readTemplate(body);
      if (!input) return fail("模板无效，请检查名称、文案和图片大小", 400);
      if (id) {
        const template = store.updateTemplate(owner, id, input);
        return template ? json({ template }) : fail("模板不存在", 404);
      }
      const template = store.createTemplate(owner, input);
      return template ? json({ template }, 201) : fail("模板数量已达上限", 409);
    }
    return fail("接口不存在", 404);
  }

  return { authenticate, users, templates };
}

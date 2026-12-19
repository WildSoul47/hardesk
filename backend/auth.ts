import { createHash, randomBytes } from 'node:crypto';
import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { sql as query } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { authSchema } from './db/project-schema.js';
import { getIdentitySql } from './db/pg.js';

export type ProjectRole = 'member' | 'approver';
export type AccessAction = 'session' | 'read' | 'file' | 'approve' | 'manage';
export interface Viewer { id: string; name: string; email: string; isAdmin: boolean }
export interface Member { id: string; name: string; email: string; role: ProjectRole | null }
interface Credentials { email: string; name: string; password: string }

export class IdentityError extends Error {
  constructor(readonly status: 400 | 401 | 403 | 409, message: string) { super(message); }
}
export class AccessError extends IdentityError {
  constructor(status: 401 | 403) { super(status, status === 401 ? '请先登录' : '没有此操作的权限'); }
}

/** 拒收跨站写请求——即使代理或浏览器带上了会话 cookie（批 5 REST 收口：原 identity-http.ts 的唯一留存件；
 *  认证代理、保留路由的权限闸、tRPC createContext 三处共用。无 Origin 的 curl/CLI 不受影响）。 */
export function isSameSiteMutation(request: Request): boolean {
  const origin = request.headers.get('origin');
  const expected = process.env.HARDESK_AUTH_URL || request.url;
  return request.headers.get('sec-fetch-site') !== 'cross-site' && (origin === null || origin === new URL(expected).origin);
}

const emailInput = z.email().max(254);
const digest = (token: string) => createHash('sha256').update(token).digest('hex');

export function makeIdentity(options: { baseURL?: string; secret?: string } = {}) {
  const sql = getIdentitySql();
  const configuredURL = options.baseURL ?? process.env.HARDESK_AUTH_URL;
  const localURL = 'http://localhost:4319';
  const authBaseURL = configuredURL ?? { allowedHosts: ['localhost', 'localhost:*', '127.0.0.1', '127.0.0.1:*'], fallback: localURL, protocol: 'http' as const };
  const db = drizzle(sql, { schema: authSchema });
  type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
  const makeAuth = (database: typeof db | Tx, secret: string, onReset?: (token: string) => void) => betterAuth({
    baseURL: onReset ? configuredURL ?? localURL : authBaseURL, secret,
    logger: { disabled: true },
    database: drizzleAdapter(database, { provider: 'pg', schema: authSchema }),
    emailAndPassword: {
      enabled: true, autoSignIn: false, minPasswordLength: 8,
      ...(onReset && { sendResetPassword: async ({ token }: { token: string }) => { onReset(token); }, revokeSessionsOnPasswordReset: true }),
    },
  });
  let secretPromise: Promise<string> | undefined;
  function secret() {
    return secretPromise ??= (async () => {
      const explicit = options.secret ?? process.env.HARDESK_AUTH_SECRET;
      if (explicit !== undefined) {
        if (explicit.length < 32) throw new Error('HARDESK_AUTH_SECRET 至少需要 32 个字符');
        return explicit;
      }
      // 每个数据库实例一次，重启不踢掉正常会话；不使用 Better Auth 默认密钥。
      await sql`INSERT INTO public.hardesk_auth_secret(id, secret) VALUES (TRUE, ${randomBytes(48).toString('base64url')}) ON CONFLICT DO NOTHING`;
      const [row] = await sql<{ secret: string }[]>`SELECT secret FROM public.hardesk_auth_secret WHERE id`;
      return row.secret;
    })();
  }
  let authPromise: Promise<ReturnType<typeof makeAuth>> | undefined;
  const auth = () => authPromise ??= secret().then(s => makeAuth(db, s));

  async function provision(tx: Tx, key: string, input: Credentials): Promise<string> {
    const email = input.email.trim().toLowerCase();
    const name = input.name.trim();
    if (!emailInput.safeParse(email).success || !name || name.length > 100 || input.password.length < 8 || input.password.length > 128) {
      throw new IdentityError(400, '请输入有效邮箱、显示名称，以及 8–128 个字符的密码');
    }
    // 所有入组操作都先锁同一事务；Better Auth 的公开接口使用同一连接。
    let resetToken: string | undefined;
    const local = makeAuth(tx, key, token => { resetToken = token; });
    const [existing] = await tx.execute<{ id: string; active: boolean }>(query`
      SELECT u.id, i.user_id IS NOT NULL AS active FROM public."user" u
      LEFT JOIN public.hardesk_identity i ON i.user_id = u.id WHERE lower(u.email) = ${email}`);
    if (existing?.active) throw new IdentityError(409, '账号已启用；请登录或直接在项目中添加该成员');
    if (existing) {
      // 用户 ID/Plane 历史映射保留；只有显式授权后才用库的重置流程替换占位凭据。
      await local.api.requestPasswordReset({ body: { email, redirectTo: configuredURL ?? localURL } });
      if (!resetToken) throw new Error('未能初始化旧账户的密码');
      await local.api.resetPassword({ body: { token: resetToken, newPassword: input.password } });
      return existing.id;
    }
    const result = await local.api.signUpEmail({ body: { email, name, password: input.password } });
    return result.user.id;
  }

  async function viewer(headers: Headers): Promise<Viewer | null> {
    if (!headers.has('cookie')) return null;
    const session = await (await auth()).api.getSession({ headers });
    if (!session) return null;
    const [row] = await sql<{ is_admin: boolean }[]>`SELECT is_admin FROM public.hardesk_identity WHERE user_id = ${session.user.id}`;
    return row ? { id: session.user.id, name: session.user.name, email: session.user.email, isAdmin: row.is_admin } : null;
  }

  async function role(userId: string, schema: string): Promise<ProjectRole | null> {
    const [row] = await sql<{ role: ProjectRole }[]>`
      SELECT role FROM public.hardesk_membership WHERE user_id = ${userId} AND project = ${schema}`;
    return row?.role ?? null;
  }

  async function requireAccess(user: Viewer | null, action: AccessAction, schema?: string): Promise<Viewer> {
    if (!user) throw new AccessError(401);
    if (action === 'session' || (action === 'manage' && user.isAdmin)) return user;
    if (schema && (action === 'read' || action === 'file' || action === 'approve')) {
      const membership = await role(user.id, schema);
      if (membership && (action !== 'approve' || membership === 'approver')) return user;
    }
    throw new AccessError(403);
  }

  async function authHandler(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method !== 'POST' || !['/api/auth/sign-in/email', '/api/auth/sign-out'].includes(url.pathname)) {
      return new Response(null, { status: 404 });
    }
    if (!configuredURL && !['127.0.0.1', 'localhost'].includes(url.hostname)) {
      return Response.json({ error: '远程登录需要配置 HARDESK_AUTH_URL' }, { status: 403 });
    }
    if (url.pathname.endsWith('/sign-in/email')) {
      const data = await request.clone().json().catch(() => null) as { email?: unknown } | null;
      if (typeof data?.email === 'string') {
        const email = data.email.trim().toLowerCase();
        const [active] = await sql`SELECT 1 FROM public.hardesk_identity i JOIN public."user" u ON u.id = i.user_id WHERE lower(u.email) = ${email}`;
        if (!active) return Response.json({ code: 'INVALID_EMAIL_OR_PASSWORD', message: 'Invalid email or password' }, { status: 401 });
      }
    }
    return (await auth()).handler(request);
  }

  async function bootstrap(schema: string, input: Credentials): Promise<void> {
    const key = await secret();
    await db.transaction(async tx => {
      await tx.execute(query`SELECT pg_advisory_xact_lock(94217251)`);
      const [owner] = await tx.execute<{ user_id: string }>(query`SELECT i.user_id FROM public.hardesk_identity i WHERE i.is_admin`);
      if (owner) {
        // 实例已有管理员：仓库挪了位置（或换机器恢复）就是一个新项目，而进项目的其它入口都要求
        // 先有这个项目的权限——没有这一步管理员会被锁在自己实例的新项目外面。
        // 只认这位管理员本人：邮箱对得上、密码验得过，就把他加进当前项目；别人照旧被拒。
        const email = input.email.trim().toLowerCase();
        const [same] = await tx.execute(query`SELECT 1 FROM public."user" u WHERE u.id = ${owner.user_id} AND lower(u.email) = ${email}`);
        if (!same) throw new IdentityError(409, '实例管理员已初始化');
        if (!(await passwordMatches(tx, key, email, input.password))) throw new IdentityError(409, '实例管理员已初始化');
        await tx.execute(query`
          INSERT INTO public.hardesk_membership(user_id, project, role) VALUES (${owner.user_id}, ${schema}, 'approver')
          ON CONFLICT (user_id, project) DO NOTHING`);
        return;
      }
      const id = await provision(tx, key, input);
      await tx.execute(query`INSERT INTO public.hardesk_identity(user_id, is_admin) VALUES (${id}, TRUE)`);
      await tx.execute(query`INSERT INTO public.hardesk_membership(user_id, project, role) VALUES (${id}, ${schema}, 'approver')`);
    });
  }

  /** 邮箱＋密码对不对得上已有的启用账号。用一条会回滚的嵌套事务登录一次：不留会话，也不改最近登录时间。 */
  async function passwordMatches(tx: Tx, key: string, email: string, password: string): Promise<boolean> {
    const verified = Symbol('verified');
    try {
      await tx.transaction(async check => {
        let ok = false;
        try {
          const signed = await makeAuth(check, key).api.signInEmail({ body: { email, password } });
          ok = Boolean(signed?.user?.id);
        } catch {
          ok = false; // 密码错或账号不可登录
        }
        throw ok ? verified : new IdentityError(409, 'verified-failed'); // 两种结果都回滚
      });
    } catch (e) {
      if (e === verified) return true;
      if (e instanceof IdentityError && e.message === 'verified-failed') return false;
      throw e;
    }
    return false;
  }

  async function issueInvite(user: Viewer, schema: string, address: string, membership: ProjectRole): Promise<string> {
    await requireAccess(user, 'manage');
    const email = address.trim().toLowerCase();
    if (!emailInput.safeParse(email).success) throw new IdentityError(400, '请填写有效邮箱');
    const [active] = await sql`SELECT 1 FROM public.hardesk_identity i JOIN public."user" u ON u.id = i.user_id WHERE lower(u.email) = ${email}`;
    if (active) throw new IdentityError(409, '账号已启用，请在项目成员列表中添加');
    const token = randomBytes(32).toString('base64url');
    await sql`INSERT INTO public.hardesk_invite(token_hash, email, project, role, expires_at)
      VALUES (${digest(token)}, ${email}, ${schema}, ${membership}, NOW() + INTERVAL '24 hours')`;
    return token;
  }

  async function acceptInvite(token: string, name: string, password: string): Promise<void> {
    if (!/^[a-zA-Z0-9_-]{43}$/.test(token)) throw new IdentityError(400, '邀请无效或已过期');
    const key = await secret();
    await db.transaction(async tx => {
      await tx.execute(query`SELECT pg_advisory_xact_lock(94217251)`);
      const [invite] = await tx.execute<{ email: string; project: string; role: ProjectRole }>(query`
        SELECT email, project, role FROM public.hardesk_invite
        WHERE token_hash = ${digest(token)} AND expires_at > NOW() AND consumed_at IS NULL FOR UPDATE`);
      if (!invite) throw new IdentityError(400, '邀请无效、已过期或已使用');
      const id = await provision(tx, key, { email: invite.email, name, password });
      await tx.execute(query`INSERT INTO public.hardesk_identity(user_id) VALUES (${id})`);
      await tx.execute(query`INSERT INTO public.hardesk_membership(user_id, project, role) VALUES (${id}, ${invite.project}, ${invite.role})`);
      await tx.execute(query`UPDATE public.hardesk_invite SET consumed_at = NOW() WHERE token_hash = ${digest(token)}`);
    });
  }

  async function members(user: Viewer, schema: string): Promise<Member[]> {
    await requireAccess(user, 'manage');
    return sql<Member[]>`SELECT u.id, u.name, u.email, m.role FROM public.hardesk_identity i
      JOIN public."user" u ON u.id = i.user_id
      LEFT JOIN public.hardesk_membership m ON m.user_id = u.id AND m.project = ${schema} ORDER BY u.name, u.id`;
  }

  async function setRole(user: Viewer, schema: string, userId: string, membership: ProjectRole | null): Promise<void> {
    await requireAccess(user, 'manage');
    if (membership === null) {
      await sql`DELETE FROM public.hardesk_membership WHERE project = ${schema} AND user_id = ${userId}`;
    } else {
      const result = await sql`INSERT INTO public.hardesk_membership(user_id, project, role)
        SELECT user_id, ${schema}, ${membership} FROM public.hardesk_identity WHERE user_id = ${userId}
        ON CONFLICT (user_id, project) DO UPDATE SET role = EXCLUDED.role RETURNING user_id`;
      if (!result.length) throw new IdentityError(400, '没有此本地账号');
    }
  }

  return { viewer, role, require: requireAccess, authHandler, bootstrap, issueInvite, acceptInvite, members, setRole };
}

export type Identity = ReturnType<typeof makeIdentity>;

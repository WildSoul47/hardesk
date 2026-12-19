import { createHash, randomBytes } from 'node:crypto';
import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { getIdentityDb, type IdentityDb } from './db/pg.js';
import { authSchema, instanceSchema, type ProjectRole } from './db/project-schema.js';

export type { ProjectRole };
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

// 实例级句柄绑定了认证四表和身份七表（pg.ts 的 instanceSchema）：Better Auth 的适配器和下面身份表的读写
// 走同一个实例——同一个事务里两边都能用。批 6 起身份表全部走查询构造器；只有 advisory 锁与 lower() 留作 sql 片段。
export function makeIdentity(options: { baseURL?: string; secret?: string } = {}) {
  const db = getIdentityDb();
  type Tx = Parameters<Parameters<IdentityDb['transaction']>[0]>[0];
  // 认证用户表叫 account：auth.ts 里到处是名为 user 的「当前查看者」参数，不能重名
  const { hardesk_auth_secret: secretRow, hardesk_identity: identity, hardesk_membership: memberOf, hardesk_invite: invite, user: account } = instanceSchema;

  const configuredURL = options.baseURL ?? process.env.HARDESK_AUTH_URL;
  const localURL = 'http://localhost:4319';
  const authBaseURL = configuredURL ?? { allowedHosts: ['localhost', 'localhost:*', '127.0.0.1', '127.0.0.1:*'], fallback: localURL, protocol: 'http' as const };
  const makeAuth = (database: IdentityDb | Tx, secret: string, onReset?: (token: string) => void) => betterAuth({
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
      await db.insert(secretRow).values({ id: true, secret: randomBytes(48).toString('base64url') }).onConflictDoNothing();
      const [row] = await db.select({ secret: secretRow.secret }).from(secretRow).where(eq(secretRow.id, true));
      return row!.secret;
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
    const [existing] = await tx.select({ id: account.id, active: sql<boolean>`(${identity.user_id}) IS NOT NULL` }).from(account)
      .leftJoin(identity, eq(identity.user_id, account.id)).where(sql`lower(${account.email}) = ${email}`);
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
    const [row] = await db.select({ is_admin: identity.is_admin }).from(identity).where(eq(identity.user_id, session.user.id));
    return row ? { id: session.user.id, name: session.user.name, email: session.user.email, isAdmin: row.is_admin } : null;
  }

  async function role(userId: string, schema: string): Promise<ProjectRole | null> {
    const [row] = await db.select({ role: memberOf.role }).from(memberOf)
      .where(and(eq(memberOf.user_id, userId), eq(memberOf.project, schema)));
    return row?.role ?? null;
  }

  async function requireAccess(user: Viewer | null, action: AccessAction, schema?: string): Promise<Viewer> {
    if (!user) throw new AccessError(401);
    if (action === 'session' || (action === 'manage' && user.isAdmin)) return user;
    if (schema && (action === 'read' || action === 'file' || action === 'approve')) {
      const current = await role(user.id, schema);
      if (current && (action !== 'approve' || current === 'approver')) return user;
    }
    throw new AccessError(403);
  }

  /** 这个邮箱是不是已启用的本地账号（登录前的闸与发邀请共用） */
  async function enabledAccount(email: string): Promise<boolean> {
    const found = await db.select({ user_id: identity.user_id }).from(identity)
      .innerJoin(account, eq(account.id, identity.user_id)).where(sql`lower(${account.email}) = ${email}`);
    return found.length > 0;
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
        if (!(await enabledAccount(data.email.trim().toLowerCase()))) {
          return Response.json({ code: 'INVALID_EMAIL_OR_PASSWORD', message: 'Invalid email or password' }, { status: 401 });
        }
      }
    }
    return (await auth()).handler(request);
  }

  async function bootstrap(schema: string, input: Credentials): Promise<void> {
    const key = await secret();
    await db.transaction(async tx => {
      await tx.execute(sql`select pg_advisory_xact_lock(94217251)`);
      const [owner] = await tx.select({ user_id: identity.user_id }).from(identity).where(eq(identity.is_admin, true));
      if (owner) {
        // 实例已有管理员：仓库挪了位置（或换机器恢复）就是一个新项目，而进项目的其它入口都要求
        // 先有这个项目的权限——没有这一步管理员会被锁在自己实例的新项目外面。
        // 只认这位管理员本人：邮箱对得上、密码验得过，就把他加进当前项目；别人照旧被拒。
        const email = input.email.trim().toLowerCase();
        const [same] = await tx.select({ id: account.id }).from(account)
          .where(and(eq(account.id, owner.user_id), sql`lower(${account.email}) = ${email}`));
        if (!same) throw new IdentityError(409, '实例管理员已初始化');
        if (!(await passwordMatches(tx, key, email, input.password))) throw new IdentityError(409, '实例管理员已初始化');
        await tx.insert(memberOf).values({ user_id: owner.user_id, project: schema, role: 'approver' }).onConflictDoNothing();
        return;
      }
      const id = await provision(tx, key, input);
      await tx.insert(identity).values({ user_id: id, is_admin: true });
      await tx.insert(memberOf).values({ user_id: id, project: schema, role: 'approver' });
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
    if (await enabledAccount(email)) throw new IdentityError(409, '账号已启用，请在项目成员列表中添加');
    const token = randomBytes(32).toString('base64url');
    await db.insert(invite).values({
      token_hash: digest(token), email, project: schema, role: membership, expires_at: sql`now() + interval '24 hours'`,
    });
    return token;
  }

  async function acceptInvite(token: string, name: string, password: string): Promise<void> {
    if (!/^[a-zA-Z0-9_-]{43}$/.test(token)) throw new IdentityError(400, '邀请无效或已过期');
    const key = await secret();
    await db.transaction(async tx => {
      await tx.execute(sql`select pg_advisory_xact_lock(94217251)`);
      const [found] = await tx.select({ email: invite.email, project: invite.project, role: invite.role }).from(invite)
        .where(and(eq(invite.token_hash, digest(token)), sql`${invite.expires_at} > now()`, isNull(invite.consumed_at)))
        .for('update');
      if (!found) throw new IdentityError(400, '邀请无效、已过期或已使用');
      const id = await provision(tx, key, { email: found.email, name, password });
      await tx.insert(identity).values({ user_id: id });
      await tx.insert(memberOf).values({ user_id: id, project: found.project, role: found.role });
      await tx.update(invite).set({ consumed_at: sql`now()` }).where(eq(invite.token_hash, digest(token)));
    });
  }

  async function members(user: Viewer, schema: string): Promise<Member[]> {
    await requireAccess(user, 'manage');
    return db.select({ id: account.id, name: account.name, email: account.email, role: memberOf.role }).from(identity)
      .innerJoin(account, eq(account.id, identity.user_id))
      .leftJoin(memberOf, and(eq(memberOf.user_id, account.id), eq(memberOf.project, schema)))
      .orderBy(asc(account.name), asc(account.id));
  }

  async function setRole(user: Viewer, schema: string, userId: string, membership: ProjectRole | null): Promise<void> {
    await requireAccess(user, 'manage');
    if (membership === null) {
      await db.delete(memberOf).where(and(eq(memberOf.project, schema), eq(memberOf.user_id, userId)));
    } else {
      // 一条语句：只给已启用的本地账号建/改成员关系（插入…选择，选择不到人就没有行返回）。
      // 子查询里的 sql 片段必须起别名，否则构造器不知道给它哪个目标列
      const result = await db.insert(memberOf).select(qb => qb
        .select({ user_id: identity.user_id, project: sql<string>`${schema}`.as('project'), role: sql<ProjectRole>`${membership}`.as('role') })
        .from(identity).where(eq(identity.user_id, userId)))
        .onConflictDoUpdate({ target: [memberOf.user_id, memberOf.project], set: { role: sql`excluded.role` } })
        .returning({ user_id: memberOf.user_id });
      if (!result.length) throw new IdentityError(400, '没有此本地账号');
    }
  }

  return { viewer, role, require: requireAccess, authHandler, bootstrap, issueInvite, acceptInvite, members, setRole };
}

export type Identity = ReturnType<typeof makeIdentity>;

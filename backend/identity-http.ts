import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { AccessError, IdentityError, type Identity } from './auth.js';
import type { ProjectCtx } from './serve.js';

const projectRole = z.enum(['member', 'approver']);
const projectName = z.string().min(1).max(200);
const inviteInput = z.object({ project: projectName, email: z.email().max(254), role: projectRole });
const acceptInput = z.object({ token: z.string().length(43), name: z.string().trim().min(1).max(100), password: z.string().min(8).max(128) });
const membershipInput = z.object({ project: projectName, userId: z.string().min(1).max(200), role: projectRole.nullable() });

export function mountIdentity<E extends import('hono').Env>(app: Hono<E>, identity: Identity, projects: ReadonlyMap<string, ProjectCtx>, multi = false) {
  function schema(alias: string) {
    const project = projects.get(alias);
    if (!project) throw new IdentityError(400, '找不到该项目');
    return project.db.schema;
  }
  const route = (action: (c: Context<E>) => Promise<Response>) => async (c: Context<E>) => {
    try {
      if (c.req.method !== 'GET' && !isSameSiteMutation(c.req.raw)) throw new AccessError(403);
      const result = await action(c);
      result.headers.set('Cache-Control', 'no-store');
      return result;
    } catch (error) {
      if (error instanceof IdentityError) return c.json({ error: error.message }, error.status, { 'Cache-Control': 'no-store' });
      if (error instanceof z.ZodError || error instanceof SyntaxError) return c.json({ error: '输入不符合要求' }, 400);
      return c.json({ error: '无法完成身份操作，请检查服务端配置' }, 500, { 'Cache-Control': 'no-store' });
    }
  };
  app.get('/api/identity/me', route(async c => {
    const user = await identity.require(await identity.viewer(c.req.raw.headers), 'session');
    const entries = await Promise.all([...projects].map(async ([alias, ctx]) => {
      const role = await identity.role(user.id, ctx.db.schema);
      return [alias, { read: role !== null, approve: role === 'approver' }] as const;
    }));
    return c.json({ user, multi, projects: Object.fromEntries(entries.filter(([, p]) => user.isAdmin || p.read)) });
  }));
  app.get('/api/identity/members', route(async c => {
    const user = await identity.require(await identity.viewer(c.req.raw.headers), 'manage');
    return c.json({ users: await identity.members(user, schema(projectName.parse(c.req.query('project')))) });
  }));
  app.put('/api/identity/members', route(async c => {
    const user = await identity.require(await identity.viewer(c.req.raw.headers), 'manage');
    const data = membershipInput.parse(await c.req.json());
    await identity.setRole(user, schema(data.project), data.userId, data.role);
    return c.json({ ok: true });
  }));
  app.post('/api/identity/invite', route(async c => {
    const user = await identity.require(await identity.viewer(c.req.raw.headers), 'manage');
    const data = inviteInput.parse(await c.req.json());
    return c.json({ token: await identity.issueInvite(user, schema(data.project), data.email, data.role) });
  }));
  app.post('/api/identity/accept', route(async c => {
    const data = acceptInput.parse(await c.req.json());
    await identity.acceptInvite(data.token, data.name, data.password);
    return c.json({ ok: true });
  }));
}

/** Reject cross-site writes even if a proxy or a browser attaches a session cookie. */
export function isSameSiteMutation(request: Request): boolean {
  const origin = request.headers.get('origin');
  const expected = process.env.HARDESK_AUTH_URL || request.url;
  return request.headers.get('sec-fetch-site') !== 'cross-site' && (origin === null || origin === new URL(expected).origin);
}

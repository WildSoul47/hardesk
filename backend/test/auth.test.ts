import { eq, sql } from 'drizzle-orm';
import { type PgTable } from 'drizzle-orm/pg-core';
import { afterAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { makeIdentity } from '../auth.js';
import { insertEvent, openDb } from '../db.js';
import { createTask, transitionTask } from '../engine.js';
import { DATABASE_URL, getIdentityDb, shutdownPool } from '../db/pg.js';
import { identitySchema, instanceSchema } from '../db/project-schema.js';
import { createHardeskServer } from '../serve.js';
import { countRows } from './db-fixture.js';

const baseURL = 'http://localhost:4319';
const password = 'only-for-isolated-tests';

afterAll(shutdownPool);

/** 夹具用固定 ID（old-user 等），假定公共身份表是空的。库名闸（仅 hardesk_identity_test）保证这些表只属于一次性库，
 *  所以开跑前清一遍：同一个库连跑两次（本地照 CI 环境复跑）不会再撞 user_pkey。
 *  按外键的子表在先：成员/邀请引用身份表，身份表引用认证用户表。 */
async function resetIdentityTables() {
  const db = getIdentityDb();
  const tables: PgTable[] = [identitySchema.hardesk_invite, identitySchema.hardesk_membership, identitySchema.hardesk_identity,
    instanceSchema.session, instanceSchema.account, instanceSchema.verification, instanceSchema.user];
  for (const table of tables) await db.delete(table);
}

// 此测试必须独占一次性数据库；首位管理员及公共认证表不能用项目 schema 隔离。
describe.skipIf(process.env.HARDESK_IDENTITY_TEST !== '1')('本地身份', () => {
  it('只允许初始化一次，受邀人只能审批获授项目', async () => {
    if (new URL(DATABASE_URL).pathname !== '/hardesk_identity_test') throw new Error('仅在一次性 hardesk_identity_test 数据库运行');
    const dirs: string[] = [];
    const servers: Server[] = [];
    function makeRepo() {
      const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-auth-'));
      dirs.push(repo);
      mkdirSync(path.join(repo, '.git'));
      return repo;
    }
    const repoA = makeRepo(), repoB = makeRepo();
    const a = await openDb(path.join(repoA, '.hardesk', 'state.db'));
    const b = await openDb(path.join(repoB, '.hardesk', 'state.db'));
    await resetIdentityTables(); // 建表的 DDL 由上面两次开库幂等带起，之后才清得动
    try {
      const identity = makeIdentity({ baseURL });
      const idb = getIdentityDb();
      const oldEmail = 'former-plane@example.test';
      // 一个只有占位凭据的旧账号（Plane token 登录时代的存量）：没有 hardesk_identity 行＝未启用
      const now = new Date();
      await idb.insert(instanceSchema.user).values({ id: 'old-user', name: '旧账号', email: oldEmail, planeUserId: 'plane-user', planeRole: 20, createdAt: now, updatedAt: now });
      await idb.insert(instanceSchema.account).values({ id: 'old-account', accountId: 'old-user', userId: 'old-user', providerId: 'credential', password: 'plane-token-login', createdAt: now, updatedAt: now });
      const candidates = ['owner@example.test', 'other@example.test'];
      const results = await Promise.allSettled(candidates.map(email => identity.bootstrap(a.schema, { email, name: '部署者', password })));
      expect(results.filter(r => r.status === 'fulfilled'), results.map(r => r.status === 'rejected' ? r.reason?.stack ?? String(r.reason) : '').join('\n')).toHaveLength(1);
      const login = async (email: string) => {
        const response = await identity.authHandler(new Request(`${baseURL}/api/auth/sign-in/email`, {
          method: 'POST', headers: { origin: baseURL, 'content-type': 'application/json' }, body: JSON.stringify({ email, password }),
        }));
        expect(response.status).toBe(200);
        const cookie = response.headers.getSetCookie()[0]?.split(';')[0];
        expect(cookie).toBeTruthy();
        const viewer = await identity.viewer(new Headers({ cookie: cookie! }));
        expect(viewer).not.toBeNull();
        return viewer!;
      };
      const owner = await login(candidates[results.findIndex(r => r.status === 'fulfilled')]);
      expect(owner.isAdmin).toBe(true);
      await expect(identity.require(owner, 'approve', a.schema)).resolves.toEqual(owner);
      // 仓库挪了位置＝新项目：进项目的其它入口（邀请、改角色）都要求先有该项目的权限，
      // 所以管理员本人再跑一次初始化命令应当被加进新项目；别人或密码不对都不行；重复执行无副作用。
      const ownerEmail = candidates[results.findIndex(r => r.status === 'fulfilled')];
      const { session: sess, hardesk_identity: ident } = instanceSchema;
      const adminSessions = async () => (await idb.select({ n: sql<number>`count(*)::int` }).from(sess)
        .innerJoin(ident, eq(ident.user_id, sess.userId)).where(eq(ident.is_admin, true)))[0]!.n;
      const sessionsBefore = await adminSessions();
      expect(await identity.role(owner.id, b.schema)).toBeNull();
      await identity.bootstrap(b.schema, { email: ownerEmail.toUpperCase(), name: '部署者', password });
      expect(await identity.role(owner.id, b.schema)).toBe('approver');
      await identity.bootstrap(b.schema, { email: ownerEmail, name: '部署者', password });
      expect(await identity.role(owner.id, b.schema)).toBe('approver');
      await expect(identity.bootstrap(b.schema, { email: ownerEmail, name: '部署者', password: 'not-the-password' })).rejects.toMatchObject({ status: 409 });
      await expect(identity.bootstrap(b.schema, { email: 'stranger@example.test', name: '路人', password })).rejects.toMatchObject({ status: 409 });
      expect(await countRows(idb, ident, eq(ident.is_admin, true))).toBe(1); // 实例只能有一位管理员
      expect(await adminSessions(), '验密码不应留下会话').toBe(sessionsBefore);
      const oldAttempt = await identity.authHandler(new Request(`${baseURL}/api/auth/sign-in/email`, {
        method: 'POST', headers: { origin: baseURL, 'content-type': 'application/json' }, body: JSON.stringify({ email: oldEmail, password: 'plane-token-login' }),
      }));
      expect(oldAttempt.status).toBe(401);
      const legacyInvite = await identity.issueInvite(owner, a.schema, oldEmail, 'member');
      await identity.acceptInvite(legacyInvite, '旧账号', password);
      expect(await login(oldEmail)).toMatchObject({ id: 'old-user', isAdmin: false });
      const signUp = await identity.authHandler(new Request(`${baseURL}/api/auth/sign-up/email`, { method: 'POST' }));
      expect(signUp.status).toBe(404);
      const expired = await identity.issueInvite(owner, a.schema, 'expired@example.test', 'member');
      const { hardesk_invite: invites } = instanceSchema;
      await idb.update(invites).set({ expires_at: sql`now() - interval '1 second'` }).where(eq(invites.email, 'expired@example.test'));
      await expect(identity.acceptInvite(expired, '过期邀请', password)).rejects.toMatchObject({ status: 400 });
      const token = await identity.issueInvite(owner, a.schema, 'reviewer@example.test', 'approver');
      await identity.acceptInvite(token, '负责人', password);
      await expect(identity.acceptInvite(token, '其他身份', password)).rejects.toMatchObject({ status: 400 });
      const reviewer = await login('reviewer@example.test');
      await expect(identity.require(reviewer, 'approve', a.schema)).resolves.toEqual(reviewer);
      await expect(identity.require(reviewer, 'read', b.schema)).rejects.toMatchObject({ status: 403 });
      await expect(identity.require(reviewer, 'manage')).rejects.toMatchObject({ status: 403 });
      const app = await createHardeskServer({ db: a, cfg: { repoRoot: repoA, baseBranch: 'master', checks: [] }, registry: [{ name: 'alpha', repoRoot: repoA }, { name: 'beta', repoRoot: repoB }] });
      servers.push(app);
      await new Promise<void>(resolve => app.listen(0, '127.0.0.1', resolve));
      const local = `http://127.0.0.1:${(app.address() as { port: number }).port}`;
      const signIn = await fetch(`${local}/api/auth/sign-in/email`, { method: 'POST', headers: { origin: local, 'content-type': 'application/json' }, body: JSON.stringify({ email: reviewer.email, password }) });
      expect(signIn.status, await signIn.clone().text()).toBe(200);
      const cookie = signIn.headers.getSetCookie()[0].split(';')[0];
      const get = (p: string, cookies = cookie) => fetch(local + p, { headers: cookies ? { cookie: cookies } : {} });
      const post = (p: string, data: object) => fetch(local + p, { method: 'POST', headers: { cookie, origin: local, 'content-type': 'application/json' }, body: JSON.stringify(data) });
      // 批 5 REST 收口：数据面只有 tRPC 一条通道（原 REST 与 tRPC 的成对断言并成一条）
      const trpc = (procedure: string, input: object) => `/trpc/${procedure}?input=${encodeURIComponent(JSON.stringify(input))}`;
      const data = async (p: string) => (await (await get(p)).json()).result.data;
      expect((await get(trpc('board', { project: 'alpha' }), '')).status).toBe(401);
      expect((await get(trpc('board', { project: 'alpha' }))).status).toBe(200);
      expect((await get(trpc('board', { project: 'beta' }))).status).toBe(403);
      expect((await get(trpc('identityMembers', { project: 'alpha' }))).status).toBe(403);
      expect((await post('/trpc/harnessKeyPut', { project: 'alpha', env: 'TEST_ONLY', value: 'disposable-test' })).status).toBe(403);
      expect((await data(trpc('identityMe', {}))).projects).toEqual({ alpha: { read: true, approve: true } });
      async function readyTask() {
        const task = await createTask(a, '需人工裁决', '人工签收后才出现');
        await transitionTask(a, task.id, 'planning');
        await transitionTask(a, task.id, 'awaiting_human');
        return task.id;
      }
      const taskId = await readyTask();
      expect((await post('/trpc/resume', { project: 'beta', id: taskId, note: 'x' })).status).toBe(403);
      expect((await post('/trpc/resume', { project: 'alpha', id: taskId, note: '定向：补 X' })).status).toBe(200); // resume=审批权；带 actor 落 human_decision 审计行
      const eventStream = JSON.stringify(await data(trpc('events', { project: 'alpha', id: taskId })));
      expect(eventStream).toContain('human_decision');
      expect(eventStream).toContain(reviewer.id);
      await identity.setRole(owner, a.schema, reviewer.id, 'member');
      await expect(identity.require(reviewer, 'approve', a.schema)).rejects.toMatchObject({ status: 403 });
      expect((await post('/trpc/resume', { project: 'alpha', id: 'unknown', note: 'x' })).status).toBe(403); // resume=审批权：降级为成员后 403
    } finally {
      for (const server of servers) await new Promise<void>(resolve => server.close(() => resolve()));
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    }
    // 一条用例里起好几个服务、走完初始化与邀请审批全流程：机器被别的会话挤满时 30 秒不够（2026-12-22 合并闸里超时一次，
    // 而且它一超时，没跑完的数据库会话还攥着引导锁，后面的用例跟着超时）——放宽到 60 秒，与其余重用例一致
  }, 60_000);
});

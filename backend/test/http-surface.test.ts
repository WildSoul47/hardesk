// HTTP 层（批 5 REST 收口）：页面与测试都走 tRPC 之后，仍只有 HTTP 面才测得出的东西集中在这里——
//   ① 未登录 401（tRPC 与保留的 REST 文件合同同一个会话闸）；
//   ② 跨站写入被拒（非 GET 一律 same-site 校验；GET 不卡；无 Origin 的 curl/CLI 不受影响）；
//   ③ 错误码到 HTTP 状态的映射（tRPC 的码表 + 保留 REST 的服务层状态码；两个面对同一份错误回同一句人话）。
// 另收留从原 REST 用例挪来的断言：坏 JSON / 超限请求体 / no-store 响应头 / 兜底 404 的人话；
// 以及「REST 只留 12 条」的机器守卫：63 条删掉的路由逐条打过去必须 404。
// 业务断言不在这里——那部分已迁到 createCaller（见各 *.test.ts）。
import { afterAll, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AccessError, makeIdentity, type AccessAction, type Viewer } from '../auth.js';
import { openDb, insertEvent, type DB } from '../db.js';
import { shutdownPool } from '../db/pg.js';
import { patchTask } from './db-fixture.js';
import { createTask } from '../engine.js';
import { acquireMergeLease } from '../merge-lock.js';
import { createHardeskServer, type ServeOpts } from '../serve.js';
import { emptyArConfig, readyArConfig } from './ar-config-fixture.js';

const servers: Server[] = [];
const dirs: string[] = [];
afterAll(async () => {
  for (const s of servers) await new Promise<void>(resolve => s.close(() => resolve()));
  await shutdownPool();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** 临时仓：.git（resolveCfg 只探存在性）+ 一份最小配置与一条合法流程（已有文件的保存不经过三支柱就绪闸） */
function tmpRepo(): string {
  const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-http-surface-'));
  dirs.push(repo);
  mkdirSync(path.join(repo, '.git'), { recursive: true });
  writeFileSync(path.join(repo, 'hardesk.json'), JSON.stringify({ agents: [], harnesses: { pi: { providers: { local: { baseURL: 'https://example.test/v1', apiKeyEnv: 'LIB_TEST_KEY', models: ['m'] } } } } }, null, 2));
  mkdirSync(path.join(repo, 'workflows'), { recursive: true });
  writeFileSync(path.join(repo, 'workflows', 'dev.json'), JSON.stringify(doc('dev')));
  return repo;
}
const doc = (name: string, description?: string) => ({
  ...(description ? { description } : {}),
  name,
  nodes: [
    { name: '进件', type: 'hardesk.station.intake', typeVersion: 1, position: [0, 0], parameters: {} },
    { name: '完成', type: 'hardesk.station.done', typeVersion: 1, position: [300, 0], parameters: {} },
  ],
  connections: { 进件: { main: [[{ node: '完成', type: 'main', index: 0 }]] } },
});
/** 合同校验不过的文档：节点缺必填的 name（服务层一次回全部问题） */
const badDoc = (name: string) => ({ name, nodes: [{ type: 'hardesk.station.intake', typeVersion: 1, position: [0, 0], parameters: {} }], connections: {} });

/** x-test-role 头 → 会话身份（admin 以外都不是实例管理员；没有头=未登录） */
const viewerOf = (role: string | null): Viewer | null => (role ? { id: role, name: role, email: `${role}@example.test`, isAdmin: role === 'admin' } : null);

async function boot(opts: { registry?: ServeOpts['registry']; arConfig?: ServeOpts['arConfig']; db?: DB } = {}): Promise<{ base: string; db: DB }> {
  const db = opts.db ?? await openDb(':memory:');
  const identity = makeIdentity({ secret: 'test-only-not-a-real-secret-for-http-surface' });
  const app = await createHardeskServer({
    db, cfg: { repoRoot: opts.registry?.[0]?.repoRoot ?? tmpRepo(), baseBranch: 'master', checks: [] },
    // arConfig 已是「每项目一个存储」的工厂（2026-12-20 项目化）：夹具按项目各给一份就绪的内存实现
    registry: opts.registry, arConfig: opts.arConfig ?? (() => readyArConfig()),
    identity: {
      ...identity,
      viewer: async headers => viewerOf(headers.get('x-test-role')),
      // 权限闸只换掉成员表这一步（真闸去库里查 public.hardesk_membership）：admin 与 member 都算本项目成员、
      // outsider 不是；会话闸、manage 只认 isAdmin、approve 须审批员——判定次序与 auth.ts 的 requireAccess 逐条一致。
      role: async (userId: string) => (userId === 'outsider' ? null : userId === 'member' ? 'member' : 'approver'),
      require: requireAsMember,
    },
  });
  servers.push(app);
  await new Promise<void>(resolve => app.listen(0, '127.0.0.1', resolve));
  return { base: `http://127.0.0.1:${(app.address() as { port: number }).port}`, db };
}
async function requireAsMember(user: Viewer | null, action: AccessAction, schema?: string): Promise<Viewer> {
  if (!user) throw new AccessError(401);
  if (action === 'session') return user;
  if (action === 'manage') {
    if (user.isAdmin) return user;
    throw new AccessError(403); // 实例级：项目成员身份不够
  }
  if (schema && user.id !== 'outsider' && (action !== 'approve' || user.id !== 'member')) return user;
  throw new AccessError(403);
}

interface CallOpts { role?: string; origin?: string | null; body?: string }
/** 直打 HTTP：role → x-test-role 头；origin 缺省=同站，传 null=不带 Origin（curl/CLI 形态） */
async function call(base: string, method: string, urlPath: string, opts: CallOpts = {}): Promise<Response> {
  const { role, origin = base, body } = opts;
  return fetch(base + urlPath, {
    method,
    headers: {
      ...(role ? { 'x-test-role': role } : {}),
      ...(origin === null ? {} : { origin }),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body,
  });
}
const trpcQuery = (proc: string, input: unknown) => `/trpc/${proc}?input=${encodeURIComponent(JSON.stringify(input))}`;
/** tRPC 线格式的错误体：{ error: { message, code（JSON-RPC 数字码）, data: { code（错误码名）, httpStatus, ...附加数据 } } } */
async function trpcError(res: Response): Promise<{ message: string; code: string; data: Record<string, any> }> {
  return trpcErrorOf(await res.text());
}
function trpcErrorOf(text: string): { message: string; code: string; data: Record<string, any> } {
  const body = JSON.parse(text) as { error: { message: string; code: number; data: Record<string, any> } };
  return { message: body.error.message, code: body.error.data.code, data: body.error.data };
}
const json = async (res: Response) => (await res.json()) as Record<string, any>;

describe('HTTP 层①：未登录 401（tRPC 与保留的 REST 文件合同同一个会话闸）', () => {
  it('匿名访问数据面：tRPC 与保留路由都 401，且不泄露项目数据', async () => {
    const repoA = tmpRepo(), repoB = tmpRepo();
    const { base } = await boot({ registry: [{ name: 'alpha', repoRoot: repoA }, { name: 'beta', repoRoot: repoB }] });
    // tRPC：未登录一律 401（先于别名解析与入参之外的一切——不向匿名探测者泄露「哪些项目别名存在」）
    for (const [method, p, body] of [
      ['GET', trpcQuery('board', { project: 'alpha' }), undefined],
      ['GET', trpcQuery('board', {}), undefined],
      ['GET', trpcQuery('identityMe', {}), undefined], // compose 冒烟的就绪探测就靠它
      ['POST', '/trpc/putWorkflow', JSON.stringify({ project: 'nosuch', doc: doc('x') })],
      ['POST', '/trpc/arCreate', JSON.stringify({ project: 'alpha', input: { goal: 'g', name: 'n' } })],
    ] as const) {
      const res = await call(base, method, p, { body });
      expect(res.status, `${method} ${p}`).toBe(401);
      const err = await trpcError(res);
      expect(err.code, `${method} ${p}`).toBe('UNAUTHORIZED');
      expect(err.message, `${method} ${p}`).toBe('请先登录');
    }
    // 保留的 REST 文件合同：同一道闸，同一个人话回包
    for (const [method, p] of [['GET', '/api/workflows'], ['GET', '/api/workflow'], ['PUT', '/api/workflow'], ['POST', '/api/workflow/validate'], ['GET', '/api/config'], ['PUT', '/api/config']] as const) {
      const res = await call(base, method, `/api/p/alpha${p.slice('/api'.length)}`, { body: method === 'GET' ? undefined : '{}' });
      expect(res.status, `${method} ${p}`).toBe(401);
      expect(await json(res), `${method} ${p}`).toEqual({ error: '请先登录' });
    }
    // 成员够得着读、够不着管理面；不是成员的连读都不行
    expect((await call(base, 'GET', trpcQuery('board', { project: 'alpha' }), { role: 'member' })).status).toBe(200);
    for (const [method, p, body] of [
      ['GET', '/api/p/alpha/config', undefined],
      ['PUT', '/api/p/alpha/workflow', JSON.stringify(doc('dev', '改'))],
    ] as const) {
      const res = await call(base, method, p, { role: 'member', body });
      expect(res.status, `${method} ${p}`).toBe(403);
      expect((await json(res)).error, `${method} ${p}`).toBe('没有此操作的权限');
    }
    const memberConfig = await call(base, 'GET', trpcQuery('config', { project: 'alpha' }), { role: 'member' });
    expect(memberConfig.status).toBe(403);
    expect((await trpcError(memberConfig)).code).toBe('FORBIDDEN');
    const outsider = await call(base, 'GET', trpcQuery('board', { project: 'alpha' }), { role: 'outsider' });
    expect(outsider.status).toBe(403);
  });
});

describe('HTTP 层②：跨站写入被拒', () => {
  it('带会话的跨站写请求：tRPC 变更、保留路由写入、认证登出都 403；GET 不卡；无 Origin 的 curl/CLI 照常', async () => {
    const repo = tmpRepo();
    const before = readFileSync(path.join(repo, 'workflows', 'dev.json'), 'utf8');
    const { base } = await boot({ registry: [{ name: 'alpha', repoRoot: repo }] });
    const foreign = 'https://foreign.invalid';

    const trpcWriteErr = await trpcError(await call(base, 'POST', '/trpc/putWorkflow', { role: 'admin', origin: foreign, body: JSON.stringify({ project: 'alpha', doc: doc('dev', '跨站改') }) }));
    expect(trpcWriteErr.code).toBe('FORBIDDEN');
    expect(trpcWriteErr.message).toContain('跨站');
    expect(trpcWriteErr.data.httpStatus).toBe(403);

    for (const [method, p, body] of [
      ['PUT', '/api/p/alpha/workflow', JSON.stringify(doc('dev', '跨站改'))],
      ['POST', '/api/p/alpha/workflow/validate', JSON.stringify(doc('dev'))],
      ['PUT', '/api/p/alpha/config', JSON.stringify({ agents: [] })],
      ['POST', '/api/auth/sign-out', '{}'],
    ] as const) {
      const res = await call(base, method, p, { role: 'admin', origin: foreign, body });
      expect(res.status, `${method} ${p}`).toBe(403);
      expect((await json(res)).error, `${method} ${p}`).toContain('跨站');
    }
    // sec-fetch-site=cross-site 同样算跨站（即使 Origin 头被代理剥掉）
    const fetchSite = await fetch(`${base}/api/p/alpha/workflow`, { method: 'PUT', headers: { 'x-test-role': 'admin', 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' }, body: JSON.stringify(doc('dev', '跨站改')) });
    expect(fetchSite.status).toBe(403);
    const fetchSiteTrpc = await fetch(`${base}/trpc/putWorkflow`, { method: 'POST', headers: { 'x-test-role': 'admin', 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' }, body: JSON.stringify({ project: 'alpha', doc: doc('dev', '跨站改') }) });
    expect(fetchSiteTrpc.status).toBe(403);
    expect(readFileSync(path.join(repo, 'workflows', 'dev.json'), 'utf8')).toBe(before); // 被拒的写入零落盘

    // GET 查询不卡 same-site（跨站读拿不到响应体，由浏览器同源策略管）
    expect((await call(base, 'GET', trpcQuery('board', { project: 'alpha' }), { role: 'admin', origin: foreign })).status).toBe(200);
    // 无 Origin 的 curl/CLI 形态照常可写
    expect((await call(base, 'POST', '/trpc/putWorkflow', { role: 'admin', origin: null, body: JSON.stringify({ project: 'alpha', doc: doc('dev', 'CLI 改') }) })).status).toBe(200);
    expect((await call(base, 'PUT', '/api/p/alpha/workflow', { role: 'admin', origin: null, body: JSON.stringify(doc('dev', 'CLI 经 REST 改')) })).status).toBe(200);
  });
});

describe('HTTP 层③：错误码到 HTTP 状态的映射', () => {
  it('tRPC：400 / 401 / 403 / 404 / 409 / 413——响应状态与 error.data.httpStatus 一致，附加数据随错带回', async () => {
    const repo = tmpRepo();
    const { base } = await boot({ registry: [{ name: 'alpha', repoRoot: repo }] });
    // 聚合模式下每个项目自己开库（按仓路径派生 schema）：按同一路径拿到的是服务端用的那一只
    const db = await openDb(path.join(repo, '.hardesk', 'state.db'));
    const cases: { label: string; status: number; code: string; send: () => Promise<Response> }[] = [
      { label: 'BAD_REQUEST：合同校验不过', status: 400, code: 'BAD_REQUEST', send: () => call(base, 'POST', '/trpc/putWorkflow', { role: 'admin', body: JSON.stringify({ project: 'alpha', doc: badDoc('bad') }) }) },
      { label: 'BAD_REQUEST：入参不合 schema', status: 400, code: 'BAD_REQUEST', send: () => call(base, 'POST', '/trpc/putWorkflow', { role: 'admin', body: JSON.stringify({ project: 'alpha' }) }) },
      { label: 'UNAUTHORIZED：未登录', status: 401, code: 'UNAUTHORIZED', send: () => call(base, 'GET', trpcQuery('board', { project: 'alpha' })) },
      { label: 'FORBIDDEN：成员进管理面', status: 403, code: 'FORBIDDEN', send: () => call(base, 'GET', trpcQuery('config', { project: 'alpha' }), { role: 'member' }) },
      { label: 'NOT_FOUND：不存在的建线会话', status: 404, code: 'NOT_FOUND', send: () => call(base, 'POST', '/trpc/arAct', { role: 'admin', body: JSON.stringify({ project: 'alpha', id: 'no-such-session', input: { action: 'round', revision: 1 } }) }) },
      { label: 'CONFLICT：合并进行中', status: 409, code: 'CONFLICT', send: async () => {
        // 三闸绿、停在待签，另有一端持有合并租约（如 CLI 进程/另一浏览器）
        const t = await createTask(db, '合并中', '验收');
        for (const gate of ['self_check', 'rerun', 'review']) {
          await insertEvent(db, t.id, 'gate_result', { gate, passed: true });
        }
        await patchTask(db, t.id, { status: 'awaiting_merge' });
        const release = await acquireMergeLease(db, t.id);
        try { return await call(base, 'POST', '/trpc/merge', { role: 'admin', body: JSON.stringify({ project: 'alpha', id: t.id }) }); }
        finally { await release(); }
      } },
      { label: 'PAYLOAD_TOO_LARGE：AR 请求体超 1 MiB', status: 413, code: 'PAYLOAD_TOO_LARGE', send: () => call(base, 'POST', '/trpc/arCreate', { role: 'admin', body: JSON.stringify({ project: 'alpha', input: { goal: '中'.repeat(400_000) } }) }) },
    ];
    for (const c of cases) {
      const res = await c.send();
      const text = await res.text();
      expect(res.status, `${c.label} → ${text.slice(0, 300)}`).toBe(c.status);
      const err = await trpcErrorOf(text);
      expect(err.code, c.label).toBe(c.code);
      expect(err.data.httpStatus, c.label).toBe(c.status); // 前端 toApiError 读的就是它
    }
    // 附加数据按固定键随错带回（前端据此逐条定位 / 打开三支柱配置）
    const bad = await trpcError(await call(base, 'POST', '/trpc/validateWorkflow', { role: 'admin', body: JSON.stringify({ project: 'alpha', doc: badDoc('bad') }) }));
    expect(bad.data.errors).toEqual([expect.stringContaining('缺必填字段 name')]);
    // 已登录者问不存在的别名：人话 400（同一个问题匿名问是 401，见①——不向匿名探测者泄露）
    const unknownProject = await call(base, 'GET', trpcQuery('board', { project: 'nosuch' }), { role: 'admin' });
    expect(unknownProject.status).toBe(400);
    expect((await trpcError(unknownProject)).message).toContain('nosuch');
  });

  it('保留的 REST 文件合同：同一份服务层错误回同样的状态与人话（与 tRPC 逐字对齐）', async () => {
    const repo = tmpRepo();
    const locked = tmpRepo();
    const { base } = await boot({ registry: [{ name: 'alpha', repoRoot: repo }, { name: 'locked', repoRoot: locked }], arConfig: () => emptyArConfig() });

    // 400：合同校验不过（覆盖已有文件，不经过就绪闸）——{ error: 连成一串, errors: 逐条 }，与 tRPC 的 message / data.errors 同文
    const restBad = await call(base, 'PUT', '/api/p/alpha/workflow', { role: 'admin', body: JSON.stringify(badDoc('dev')) });
    expect(restBad.status).toBe(400);
    const restBadBody = await json(restBad);
    expect(restBadBody.errors).toEqual([expect.stringContaining('缺必填字段 name')]);
    expect(restBadBody.error).toBe(restBadBody.errors.join('；'));
    const trpcBadErr = await trpcError(await call(base, 'POST', '/trpc/putWorkflow', { role: 'admin', body: JSON.stringify({ project: 'alpha', doc: badDoc('dev') }) }));
    expect(trpcBadErr.message).toBe(restBadBody.error);
    expect(trpcBadErr.data.errors).toEqual(restBadBody.errors);

    // 409：新建工作流、三支柱未就绪——REST 给 code（合同书旧名）与 reason（与 tRPC 的 error.data 同名）
    const restLocked = await call(base, 'PUT', '/api/p/locked/workflow', { role: 'admin', body: JSON.stringify(doc('locked')) });
    expect(restLocked.status).toBe(409);
    const lockedBody = await json(restLocked);
    expect(lockedBody.code).toBe('ar_not_ready');
    expect(lockedBody.reason).toBe('ar_not_ready');
    expect(lockedBody.problems).toEqual([expect.objectContaining({ text: '尚未配置并启用 AR 三支柱' })]);
    const trpcLockedErr = await trpcError(await call(base, 'POST', '/trpc/putWorkflow', { role: 'admin', body: JSON.stringify({ project: 'locked', doc: doc('locked') }) }));
    expect(trpcLockedErr.code).toBe('CONFLICT');
    expect(trpcLockedErr.message).toBe(lockedBody.error);
    expect(trpcLockedErr.data.reason).toBe('ar_not_ready');
    expect(trpcLockedErr.data.problems).toEqual(lockedBody.problems);

    // 400：请求体不是对象 / 不是合法 JSON / 配置校验不过——都是人话，不进 500
    const nonObject = await call(base, 'PUT', '/api/p/alpha/workflow', { role: 'admin', body: '[1,2]' });
    expect(nonObject.status).toBe(400);
    expect(await json(nonObject)).toMatchObject({ error: '请求体不符合要求', errors: expect.any(Array) });
    const malformed = await call(base, 'PUT', '/api/p/alpha/workflow', { role: 'admin', body: '{"fakeSensitiveMarker":' });
    expect(malformed.status).toBe(400);
    expect(await json(malformed)).toEqual({ error: '请求体必须是有效的 JSON' });
    // 配置的形状错（schema 层）：同「请求体不符合要求」的回包，errors 里点名到那一项
    const misshapenConfig = await call(base, 'PUT', '/api/p/alpha/config', { role: 'admin', body: JSON.stringify({ checks: 'pnpm typecheck' }) });
    expect(misshapenConfig.status).toBe(400);
    expect(await json(misshapenConfig)).toMatchObject({ error: '请求体不符合要求', errors: expect.arrayContaining([expect.stringContaining('checks')]) });
    // 形状对、语义错（relations.json 端点不在库里）：写后全链校验不过 → 回滚，服务层的人话原样回出
    writeFileSync(path.join(repo, 'relations.json'), JSON.stringify([{ type: 'reports_to', from: 'ghost', to: 'human' }]));
    const badConfig = await call(base, 'PUT', '/api/p/alpha/config', { role: 'admin', body: JSON.stringify({ baseBranch: 'main' }) });
    expect(badConfig.status).toBe(400);
    const badConfigBody = await json(badConfig);
    expect(badConfigBody.error).toContain('配置校验未过，已回滚未落盘');
    expect(badConfigBody.error).toContain('ghost');

    // tRPC 面的坏 JSON：同样 400，且不带内部细节
    const trpcMalformed = await call(base, 'POST', '/trpc/putWorkflow', { role: 'admin', body: '{"fakeSensitiveMarker":' });
    expect(trpcMalformed.status).toBe(400);
    expect(await trpcMalformed.text()).not.toContain('fakeSensitiveMarker');
  });

  it('兜底 404 的人话：单仓、多项目命名空间、未知项目、方法不对', async () => {
    const single = await boot({});
    const noSuch = await call(single.base, 'GET', '/api/no-such', { role: 'admin' });
    expect(noSuch.status).toBe(404);
    expect((await json(noSuch)).error).toContain('无此路由');

    const multi = await boot({ registry: [{ name: 'alpha', repoRoot: tmpRepo() }] });
    const noProject = await call(multi.base, 'GET', '/api/p/nosuch/workflow', { role: 'admin' });
    expect(noProject.status).toBe(404);
    expect((await json(noProject)).error).toContain('无此项目 nosuch');
    const namespaced = await call(multi.base, 'GET', '/api/p/alpha/no-such', { role: 'admin' });
    expect(namespaced.status).toBe(404);
    expect((await json(namespaced)).error).toContain('无此路由 GET /api/no-such'); // 消息里的路径按归一后的 /api/<route> 写
    const wrongMethod = await call(multi.base, 'DELETE', '/api/p/alpha/workflow', { role: 'admin' });
    expect(wrongMethod.status).toBe(404);
    expect((await json(wrongMethod)).error).toContain('无此路由 DELETE');
    const bare = await call(multi.base, 'GET', '/api/workflow', { role: 'admin' });
    expect(bare.status).toBe(404); // 多项目模式下裸路径不提供
    expect((await json(bare)).error).toContain('/api/p/');
  });
});

describe('REST 只留 12 条（机器守卫）', () => {
  it('留下的都在：认证代理 1 + 文件合同 6 + Agent 库 5（多项目命名空间与单仓各走一遍）', async () => {
    const namespaced = await boot({ registry: [{ name: 'alpha', repoRoot: tmpRepo() }] });
    const single = await boot({});
    for (const [base, prefix] of [[namespaced.base, '/api/p/alpha'], [single.base, '/api']] as const) {
      expect((await call(base, 'GET', `${prefix}/workflows`, { role: 'admin' })).status, prefix).toBe(200);
      expect((await call(base, 'GET', `${prefix}/workflow?name=dev`, { role: 'admin' })).status, prefix).toBe(200);
      expect((await call(base, 'PUT', `${prefix}/workflow`, { role: 'admin', body: JSON.stringify(doc('dev', '改已有')) })).status, prefix).toBe(200);
      expect((await call(base, 'POST', `${prefix}/workflow/validate`, { role: 'admin', body: JSON.stringify(doc('dev')) })).status, prefix).toBe(200);
      expect((await call(base, 'GET', `${prefix}/config`, { role: 'admin' })).status, prefix).toBe(200);
      // Agent 库（2026-12-21 甲档）：清单、保存、读、版本历史、归档
      expect((await call(base, 'GET', `${prefix}/agents`, { role: 'admin' })).status, prefix).toBe(200);
      {
        const put = await call(base, 'PUT', `${prefix}/agents/lib-writer`, { role: 'admin', body: JSON.stringify({ agent: { name: '库里的撰稿', harness: 'pi', mode: 'plan', model: { id: 'm' } } }) });
        expect(put.status, `${prefix} ${JSON.stringify(await json(put))}`).toBe(200);
      }
      expect((await call(base, 'GET', `${prefix}/agents/lib-writer`, { role: 'admin' })).status, prefix).toBe(200);
      expect((await call(base, 'GET', `${prefix}/agents/lib-writer/versions`, { role: 'admin' })).status, prefix).toBe(200);
      expect((await call(base, 'POST', `${prefix}/agents/lib-writer/archive`, { role: 'admin' })).status, prefix).toBe(200);
      expect((await call(base, 'PUT', `${prefix}/config`, { role: 'admin', body: JSON.stringify({ agents: [] }) })).status, prefix).toBe(200);
      // 认证代理：只认登录登出两个端点，其余 /api/auth/* 一律 404
      expect((await call(base, 'POST', '/api/auth/sign-up/email', { body: '{}' })).status, prefix).toBe(404);
    }
  });

  it('删掉的 63 条逐条 404：项目子应用 43 + 实例级 15 + 身份管理 5', async () => {
    const multi = await boot({ registry: [{ name: 'alpha', repoRoot: tmpRepo() }] });
    const single = await boot({});
    const x = encodeURIComponent('x');
    const projectRoutes: [string, string][] = [
      ['GET', '/board'], ['GET', '/legion'], ['GET', '/ports'], ['GET', '/proposals'], ['GET', '/proposer'],
      ['POST', '/proposer/pause'], ['POST', '/proposer/resume'], ['POST', '/loop/stop'], ['GET', '/ops/insights'], ['POST', '/hr/analyze'],
      ['GET', '/hr/proposals'], ['POST', `/hr/proposal/1/resolve`], ['GET', '/briefs'], ['POST', `/briefs/1/resolve`], ['POST', `/abandon/${x}`],
      ['POST', `/archive/${x}`], ['POST', '/harness/probe'], ['POST', '/harness/providers'], ['PUT', '/harness/key'], ['DELETE', '/harness/key'],
      ['GET', '/harness/list'], ['GET', '/knowledge'], ['GET', '/stats'], ['GET', '/digest'], ['GET', '/gitgraph'], ['GET', `/events/${x}`],
      ['GET', `/tasks/${x}/artifacts`], ['GET', '/artifacts/1'], ['POST', '/ask'], ['POST', '/tasks'], ['POST', `/tasks/${x}/materials`],
      ['GET', '/ar'], ['POST', '/ar'], ['POST', `/ar/${x}`], ['GET', '/skills'], ['GET', `/decompose/${x}`], ['POST', `/decompose/${x}`],
      ['POST', `/novel/${x}`], ['POST', `/merge/${x}`], ['POST', `/retry-merge/${x}`], ['POST', `/resume/${x}`], ['POST', `/signoff/${x}`], ['POST', `/revert/${x}`],
    ];
    const instanceRoutes: [string, string][] = [
      ['GET', '/api/mcp'], ['POST', '/api/mcp'], ['PUT', '/api/mcp/x'], ['POST', '/api/mcp/x/discover'], ['POST', '/api/mcp/x/approve'],
      ['POST', '/api/mcp/x/emergency-disable'], ['GET', '/api/ar-config'], ['PUT', '/api/ar-config/draft'], ['POST', '/api/ar-config/check'],
      ['POST', '/api/ar-config/enable'], ['POST', '/api/ar-providers'], ['DELETE', '/api/ar-providers/x'], ['POST', '/api/ar-providers/probe'],
      ['GET', '/api/projects'], ['GET', '/api/ports'],
    ];
    const identityRoutes: [string, string][] = [
      ['GET', '/api/identity/me'], ['GET', '/api/identity/members'], ['PUT', '/api/identity/members'], ['POST', '/api/identity/invite'], ['POST', '/api/identity/accept'],
    ];
    // 计数守卫：三份清单与盘点对得上（REST 原 71 条 = 保留 12 + 删除 63；Agent 库的 GET /agents 是 2026-12-21 新留的）
    expect(projectRoutes.length).toBe(43);
    expect(instanceRoutes.length).toBe(15);
    expect(identityRoutes.length).toBe(5);
    expect(projectRoutes.length + instanceRoutes.length + identityRoutes.length).toBe(63);
    // 多项目模式下：命名空间里的 43 条逐条 404（人话带归一后的路径）；裸路径一概落到「多项目模式」提示
    for (const [method, p] of projectRoutes) {
      const res = await call(multi.base, method, `/api/p/alpha${p}`, { role: 'admin', body: method === 'GET' ? undefined : '{}' });
      expect(res.status, `${method} /api/p/alpha${p}`).toBe(404);
      expect((await json(res)).error, `${method} /api/p/alpha${p}`).toContain('无此路由');
      const bare = await call(multi.base, method, `/api${p}`, { role: 'admin', body: method === 'GET' ? undefined : '{}' });
      expect(bare.status, `${method} /api${p}`).toBe(404);
      expect((await json(bare)).error, `${method} /api${p}`).toContain('/api/p/');
    }
    // 单仓模式下：项目子应用的 43 条、实例级 15 条、身份 5 条，挂在 /api 下一律 404
    for (const [method, p] of [...projectRoutes.map(([m, p]) => [m, `/api${p}`] as [string, string]), ...instanceRoutes, ...identityRoutes]) {
      const res = await call(single.base, method, p, { role: 'admin', body: method === 'GET' || method === 'DELETE' ? undefined : '{}' });
      expect(res.status, `${method} ${p}`).toBe(404);
      const error = (await json(res)).error as string;
      expect(error, `${method} ${p}`).toContain('无此路由');
      expect(error, `${method} ${p}`).toContain('其余走 /trpc'); // 人话指路：数据面在 tRPC
    }
  });
});

describe('响应头', () => {
  it('认证后的数据一律 no-store：保留路由与 tRPC 面（成功与拒绝回包）都带；Referrer-Policy 全站 no-referrer', async () => {
    // 2026-12-19 修过一个回归：响应头曾在下游跑完之前设，handler 直接返回的 Response 带不上——tRPC 面因此一度没有 no-store
    const { base } = await boot({ registry: [{ name: 'alpha', repoRoot: tmpRepo() }] });
    const responses: [string, Promise<Response>][] = [
      ['GET workflows', call(base, 'GET', '/api/p/alpha/workflows', { role: 'admin' })],
      ['GET workflow 坏文件 400', call(base, 'GET', '/api/p/alpha/workflow?name=散架', { role: 'admin' })],
      ['PUT workflow', call(base, 'PUT', '/api/p/alpha/workflow', { role: 'admin', body: JSON.stringify(doc('dev', '改')) })],
      ['PUT workflow 校验不过 400', call(base, 'PUT', '/api/p/alpha/workflow', { role: 'admin', body: JSON.stringify(badDoc('dev')) })],
      ['POST validate', call(base, 'POST', '/api/p/alpha/workflow/validate', { role: 'admin', body: JSON.stringify(doc('dev')) })],
      ['GET config', call(base, 'GET', '/api/p/alpha/config', { role: 'admin' })],
      ['PUT config', call(base, 'PUT', '/api/p/alpha/config', { role: 'admin', body: JSON.stringify({ agents: [] }) })],
      ['config 未登录 401', call(base, 'GET', '/api/p/alpha/config')],
      ['config 成员 403', call(base, 'GET', '/api/p/alpha/config', { role: 'member' })],
      ['跨站写 403', call(base, 'PUT', '/api/p/alpha/config', { role: 'admin', origin: 'https://foreign.invalid', body: '{}' })],
      ['tRPC 查询', call(base, 'GET', trpcQuery('board', { project: 'alpha' }), { role: 'admin' })],
      ['tRPC 变更', call(base, 'POST', '/trpc/validateWorkflow', { role: 'admin', body: JSON.stringify({ project: 'alpha', doc: doc('dev') }) })],
      ['tRPC 未登录 401', call(base, 'GET', trpcQuery('board', { project: 'alpha' }))],
      ['tRPC 校验不过 400', call(base, 'POST', '/trpc/validateWorkflow', { role: 'admin', body: JSON.stringify({ project: 'alpha', doc: badDoc('bad') }) })],
      ['兜底 404', call(base, 'GET', '/api/p/alpha/no-such', { role: 'admin' })],
    ];
    for (const [label, pending] of responses) {
      const res = await pending;
      expect(res.headers.get('cache-control'), label).toBe('no-store');
      expect(res.headers.get('referrer-policy'), label).toBe('no-referrer');
    }
  });
});

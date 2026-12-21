// AR 三支柱的接口面：项目级配置接口的权限闸、验证并启用的三步流、新建工作流的就绪闸（REST 与 tRPC 同源）。
// 批 5 REST 收口：原 /api/ar-config*、/api/ar 的 REST 路由已删，调用经 call() 转 createCaller
// （身份照 x-test-user 规则构造；未登录/越权仍由真闸判定）；/workflow 是保留的 REST 文件合同，照旧走 HTTP。
// 跨站写入被拒属 HTTP 层，归 http-surface.test.ts。
// 支柱模型的项目供应商走真路径：临时仓根写 hardesk.json（readProjectHarnessConfig 读它）——
// 「供应商没了」这类运行条件变化也用改文件模拟，与生产改配置同效。
// 2026-12-21 起三支柱各是库里一份带版本的 Agent：三份先经真产道 saveLibraryAgent 存进临时仓的 agents/，
// 草稿只存库引用，启用把验证过的版本钉进 enabled；解析走真 resolver（项目库 + agents/ 文件）。
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createTRPCProxyClient, httpBatchLink } from '@trpc/client';
import { makeIdentity, type Viewer } from '../auth.js';
import { openDb, type DB } from '../db.js';
import { shutdownPool } from '../db/pg.js';
import { createHardeskServer } from '../serve.js';
import { createArConfigStore, type ArConfigPort, type ArConfigStore } from '../ar-config.js';
import { saveLibraryAgent } from '../agents-library.js';
import type { ArRun } from '../ar.js';
import type { AppRouter } from '../trpc/router.js';
import { callerOf, rest } from './serve-fixture.js';
import { memoryArConfigPort, testPillars } from './ar-config-fixture.js';

const root = mkdtempSync(path.join(tmpdir(), 'hardesk-ar-config-http-'));
const vault = path.join(root, '.vault', 'credentials.json');
const relayKeyEnv = 'HARDESK_PI_KEY_RELAY_TEST'; // hardesk.json 里 relay 供应商的键引用：这里用环境变量给值
const servers: Server[] = [];
let app: Server;
let base: string;
let db: DB;
let port: ArConfigPort;
let store: ArConfigStore;
const checked: { role: string; model: string }[] = [];
let failRole: string | null = null;
const checkRun: ArRun = async (role, _input, pillar) => {
  checked.push({ role, model: pillar.modelRef });
  if (role === failRole) throw new Error('boom');
  return JSON.stringify({ message: `${role} 的验证结论` });
};
/** 三份支柱 Agent 经真产道存进临时仓的 agents/（id 固定，模型各用 relay 供应商里的一个） */
const savePillarAgents = async () => {
  const pillars = [
    { id: 'arbp', name: 'ARBP · Business Partner', model: 'm-arbp' },
    { id: 'coe', name: 'Agent CoE', model: 'm-coe' },
    { id: 'ssc', name: 'SSC', model: 'm-services' },
  ] as const;
  for (const { id, name, model } of pillars) {
    await saveLibraryAgent({ repoRoot: root, db, patch: { id, name, model: { id: model }, harness: 'pi', mode: 'ask', tools: [], system: `职责（${id}）` }, actor: 'admin', via: 'test' });
  }
};
/** 项目 hardesk.json 的 harnesses.pi.providers： relay 有=三根可解析；没了=运行条件缺失 */
const writeProviders = (models: string[]) => {
  writeFileSync(path.join(root, 'hardesk.json'), JSON.stringify(models.length
    ? { harnesses: { pi: { providers: { relay: { baseURL: 'https://example.test/v1', apiKeyEnv: relayKeyEnv, models } } } } }
    : {}, null, 2));
};
/** x-test-user 头 → 会话身份（member 以外都是实例管理员；没有头=未登录） */
const viewerOf = (user?: string): Viewer | null => (user ? { id: user, name: 'Same display name', email: `${user}@example.test`, isAdmin: user !== 'member' } : null);

const listen = async (server: Server) => {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
};
const close = (server: Server) => new Promise<void>(resolve => server.close(() => resolve()));
type Caller = ReturnType<typeof callerOf>;
/** 原 REST 路由 → procedure（调用点的 route 字符串不动） */
const PROCEDURES: Record<string, (c: Caller, body: any) => Promise<unknown>> = {
  '/ar-config': c => c.arConfig(),
  '/ar-config/draft': (c, body) => c.arConfigDraft({ config: body.config, revision: body.revision }),
  '/ar-config/check': (c, body) => c.arConfigCheck({ role: body.role }),
  '/ar-config/enable': (c, body) => c.arConfigEnable({ revision: body.revision }),
  '/ar': (c, body) => c.arCreate({ input: body }),
};
/** 调用形状照旧返回 { status, json }：tRPC 路由经 createCaller（status 由码表折出，失败 json={ error, ...附加数据 }——
 *  未就绪的键是 reason，与 tRPC error.data 同名）；/workflow 走保留的 REST。 */
async function call(route: string, method: string, user?: string, body?: unknown): Promise<{ status: number; json: () => Promise<any> }> {
  if (route === '/workflow') {
    const res = await fetch(`${base}/api${route}`, { method, headers: { origin: base, 'x-test-user': user ?? '', 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, json: () => res.json() };
  }
  const c = callerOf(app, viewerOf(user));
  const invoke = PROCEDURES[route]
    ?? (/^\/ar\/[^/]+$/.test(route) ? (cl: Caller, b: unknown) => cl.arAct({ id: route.slice('/ar/'.length), input: b as never }) : undefined);
  if (!invoke) throw new Error(`无此调用 ${method} ${route}`);
  const r = await rest(invoke(c, body));
  return { status: r.status, json: () => r.json() };
}
const doc = (name: string) => ({ name, nodes: [
  { name: '进件', type: 'hardesk.station.intake', typeVersion: 1, position: [0, 0], parameters: {} },
  { name: '完成', type: 'hardesk.station.done', typeVersion: 1, position: [300, 0], parameters: {} },
], connections: { 进件: { main: [[{ node: '完成', type: 'main', index: 0 }]] } } });

beforeAll(async () => {
  // 真实环境探针 + 重定向的凭据库：key 的读取走真路径，但不碰人的 vault。
  vi.stubEnv('HARDESK_CREDENTIALS', vault);
  vi.stubEnv(relayKeyEnv, 'test-relay-key');
  mkdirSync(path.join(root, '.git'), { recursive: true });
  const identity = makeIdentity({ secret: 'fake-test-only-ar-config-session-secret' });
  db = await openDb(':memory:');
  // 端口带上项目句柄：默认 env 的库 Agent 解析走真 resolver（agents/ 文件 + 项目库快照）
  port = memoryArConfigPort({}, db);
  store = createArConfigStore(port, root); // 真实环境探针：供应商从临时仓的 hardesk.json 现读
  app = await createHardeskServer({
    db, cfg: { repoRoot: root, baseBranch: 'main', checks: [] },
    identity: {
      ...identity,
      viewer: async headers => viewerOf(headers.get('x-test-user') ?? undefined),
    },
    arConfig: () => store, arCheckRun: checkRun,
  });
  servers.push(app);
  base = await listen(app);
});

afterAll(async () => {
  vi.unstubAllEnvs();
  for (const server of servers) await close(server);
  await shutdownPool();
  rmSync(root, { recursive: true, force: true });
});

it('project-scoped routes: anonymous 401, member 403, and no model call behind a closed gate', async () => {
  expect((await call('/ar-config', 'GET')).status).toBe(401);
  expect((await call('/ar-config', 'GET', 'member')).status).toBe(403);
  const view = await call('/ar-config', 'GET', 'admin');
  expect(view.status).toBe(200);
  // 内置职责文案随配置下发：界面据此预填「高级」里的职责说明，并提供恢复默认
  expect(await view.json()).toMatchObject({ responsibilities: { arbp: expect.stringContaining('业务伙伴') } });
  for (const [route, method, body] of [
    ['/ar-config/draft', 'PUT', { config: testPillars(), revision: 1 }],
    ['/ar-config/check', 'POST', { role: 'arbp' }],
    ['/ar-config/enable', 'POST', { revision: 1 }],
  ] as const) {
    // 匿名调用也带合法请求体：tRPC 先校验入参再进 procedure，不带体的请求会先报 400——这里测的是闸本身
    expect((await call(route, method, undefined, body)).status).toBe(401);
    expect((await call(route, method, 'member', body)).status).toBe(403);
  }
  expect(checked).toEqual([]);
});

it('new workflows stay locked until the pillars are enabled; existing ones stay editable', async () => {
  const locked = await call('/workflow', 'PUT', 'admin', doc('locked'));
  expect(locked.status).toBe(409);
  expect(await locked.json()).toMatchObject({ code: 'ar_not_ready', reason: 'ar_not_ready', problems: [{ text: '尚未配置并启用 AR 三支柱' }] });
  expect(existsSync(path.join(root, 'workflows', 'locked.json'))).toBe(false);
  const session = await call('/ar', 'POST', 'admin', { goal: '新线', name: 'locked' });
  expect(session.status).toBe(409);
  expect(await session.json()).toMatchObject({ reason: 'ar_not_ready' });
  // 已有的工作流不归这道门槛管
  mkdirSync(path.join(root, 'workflows'));
  writeFileSync(path.join(root, 'workflows', 'dev.json'), JSON.stringify(doc('dev')));
  expect((await call('/workflow', 'PUT', 'admin', { ...doc('dev'), description: '改已有流程' })).status).toBe(200);
});

it('verifies each pillar on its own model and enables only after all three pass', async () => {
  expect((await call('/ar-config/enable', 'POST', 'admin', { revision: 1 })).status).toBe(409); // 还没存草稿
  let state = (await (await call('/ar-config/draft', 'PUT', 'admin', { config: testPillars(), revision: 1 })).json()).state;
  expect(state).toMatchObject({ revision: 2, draft: testPillars(), enabled: null, checks: {} });
  // 项目还没有供应商时不调模型，直接指出缺什么（去哪里配）
  const missing = await call('/ar-config/check', 'POST', 'admin', { role: 'arbp' });
  // 每记一次验证（包括没通过的那次）版本号前进一格
  expect(await missing.json()).toEqual({ ok: false, message: '本项目还没有配任何模型供应商——到项目设置的「模型」分区配一个（名字、API 地址、模型列表、钥匙）', revision: 3 });
  expect(checked).toEqual([]);
  expect((await call('/ar-config/check', 'POST', 'admin', { role: 'nope' })).status).toBe(400);
  writeProviders(['m-arbp', 'm-coe', 'm-services']);
  await savePillarAgents(); // 草稿引用的三份 Agent 存进临时仓的 agents/（第 1 版）
  failRole = 'coe';
  expect(await (await call('/ar-config/check', 'POST', 'admin', { role: 'arbp' })).json()).toMatchObject({ ok: true, message: 'arbp 的验证结论', revision: 4 });
  expect(await (await call('/ar-config/check', 'POST', 'admin', { role: 'coe' })).json()).toMatchObject({ ok: false, message: '规划执行器未返回有效结果' });
  expect(await (await call('/ar-config/check', 'POST', 'admin', { role: 'services' })).json()).toMatchObject({ ok: true, message: 'services 的验证结论' });
  expect(checked.map(c => [c.role, c.model])).toEqual([['arbp', 'm-arbp'], ['coe', 'm-coe'], ['services', 'm-services']]);
  state = (await (await call('/ar-config', 'GET', 'admin')).json()).state;
  expect(state.checks).toMatchObject({ arbp: { ok: true, message: 'arbp 的验证结论' }, coe: { ok: false }, services: { ok: true } });
  const early = await call('/ar-config/enable', 'POST', 'admin', { revision: state.revision });
  expect(early.status).toBe(409);
  expect((await early.json()).error).toBe('还有支柱没有验证通过：Agent CoE');
  expect((await call('/ar-config/enable', 'POST', 'admin', { revision: 1 })).status).toBe(409); // 旧版本号：有人先改过
  failRole = null;
  await call('/ar-config/check', 'POST', 'admin', { role: 'coe' });
  const view = (await (await call('/ar-config', 'GET', 'admin')).json()).state;
  const enabled = await call('/ar-config/enable', 'POST', 'admin', { revision: view.revision });
  expect(enabled.status).toBe(200);
  const enabledBody = await enabled.json();
  // 启用即钉版：草稿没写版本，enabled 里写的是验证过的第 1 版
  const pinned = { arbp: { id: 'arbp', version: 1 }, coe: { id: 'coe', version: 1 }, services: { id: 'ssc', version: 1 } };
  expect(enabledBody).toMatchObject({ state: { enabled: { version: 1, pillars: pinned, verifiedBy: 'admin' } }, readiness: { ready: true, version: 1 } });
  // 就绪之后：新建工作流、开建线会话都放行
  expect((await call('/workflow', 'PUT', 'admin', doc('locked'))).status).toBe(200);
  const session = await call('/ar', 'POST', 'admin', { goal: '新线', name: 'after' });
  expect(session.status).toBe(200);
  const { session: created } = await session.json();
  expect(created.configVersion).toBe(1);
  // 改草稿不动已启用的那套，旧验证随之作废（这次给 arbp 钉住第 1 版）
  const next = { ...testPillars(), arbp: { id: 'arbp' as const, version: 1 } };
  state = (await (await call('/ar-config/draft', 'PUT', 'admin', { config: next, revision: enabledBody.state.revision })).json()).state;
  expect(state).toMatchObject({ draft: next, enabled: { version: 1 }, checks: {} });
  expect((await (await call('/ar-config', 'GET', 'admin')).json()).readiness).toEqual({ ready: true, version: 1 });
  // 启用中的配置缺了运行条件（项目供应商没了，改 hardesk.json 模拟）：新建重新上锁并指路项目设置；已有工作流和草稿照旧
  writeProviders([]);
  const lost = (await (await call('/ar-config', 'GET', 'admin')).json()).readiness;
  expect(lost.ready).toBe(false);
  expect(lost.problems).toEqual([{ text: '本项目还没有配任何模型供应商——到项目设置的「模型」分区配一个（名字、API 地址、模型列表、钥匙）' }]);
  const againLocked = await call('/workflow', 'PUT', 'admin', doc('locked-again'));
  expect(againLocked.status).toBe(409);
  expect((await againLocked.json()).problems).toHaveLength(1);
  expect((await call('/workflow', 'PUT', 'admin', { ...doc('dev'), description: '还能改' })).status).toBe(200);
  const round = await call(`/ar/${created.id}`, 'POST', 'admin', { action: 'round', revision: created.revision });
  expect(round.status).toBe(409);
  expect(await round.json()).toMatchObject({ reason: 'ar_not_ready' });
  const saved = await call(`/ar/${created.id}`, 'POST', 'admin', { action: 'save', revision: created.revision, doc: { ...doc('after'), connections: {} } });
  expect(saved.status).toBe(200);
});

it('keeps the tRPC write path on the same gate', async () => {
  const client = createTRPCProxyClient<AppRouter>({ links: [httpBatchLink({ url: `${base}/trpc`, headers: { origin: base, 'x-test-user': 'admin' } })] });
  await expect(client.putWorkflow.mutate({ doc: doc('trpc-locked') })).rejects.toThrow(/AR 三支柱未就绪/);
  expect(existsSync(path.join(root, 'workflows', 'trpc-locked.json'))).toBe(false);
  writeProviders(['m-arbp', 'm-coe', 'm-services']);
  expect(await client.putWorkflow.mutate({ doc: { ...doc('dev'), description: 'tRPC 改已有' } })).toMatchObject({ saved: true });
  expect(await client.putWorkflow.mutate({ doc: doc('trpc-open') })).toMatchObject({ saved: true, name: 'trpc-open' });
});

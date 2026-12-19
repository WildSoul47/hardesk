// AR 三支柱的接口面：实例级配置接口的权限闸、验证并启用的三步流、新建工作流的就绪闸（REST 与 tRPC 同源）。
// 批 5 REST 收口：原 /api/ar-config*、/api/ar-providers*、/api/ar 的 REST 路由已删，调用经 call() 转 createCaller
// （身份照 x-test-user 规则构造；未登录/越权仍由真闸判定）；/workflow 是保留的 REST 文件合同，照旧走 HTTP。
// 跨站写入被拒属 HTTP 层，归 http-surface.test.ts。
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createTRPCProxyClient, httpBatchLink } from '@trpc/client';
import { makeIdentity, type Viewer } from '../auth.js';
import { openDb } from '../db.js';
import { shutdownPool } from '../db/pg.js';
import { createHardeskServer } from '../serve.js';
import { createArConfigStore, type ArConfigPort, type ArConfigStore } from '../ar-config.js';
import type { ArRun, ResolvedPillar } from '../ar.js';
import type { AppRouter } from '../trpc/router.js';
import { callerOf, rest } from './serve-fixture.js';
import { memoryArConfigPort, providerRow, testPillars } from './ar-config-fixture.js';

const root = mkdtempSync(path.join(tmpdir(), 'hardesk-ar-config-http-'));
const vault = path.join(root, '.vault', 'credentials.json');
const relayKeyEnv = 'HARDESK_PI_KEY_RELAY_TEST'; // providerRow('relay') 的键引用：这里用环境变量给值
const servers: Server[] = [];
let app: Server;
let base: string;
let port: ArConfigPort;
let store: ArConfigStore;
const checked: { role: string; model: string; provider: string }[] = [];
let failRole: string | null = null;
const checkRun: ArRun = async (role, _input, pillar: ResolvedPillar) => {
  checked.push({ role, model: pillar.modelRef, provider: pillar.provider.name });
  if (role === failRole) throw new Error('boom');
  return JSON.stringify({ message: `${role} 的验证结论` });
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
  '/ar-providers': (c, body) => c.arProviderUpsert({ body }),
  '/ar-providers/probe': (c, body) => c.arProviderProbe({ body }),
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
    ?? (/^\/ar\/[^/]+$/.test(route) ? (cl: Caller, b: unknown) => cl.arAct({ id: route.slice('/ar/'.length), input: b as never }) : undefined)
    ?? (/^\/ar-providers\/[^/]+$/.test(route) ? (cl: Caller) => cl.arProviderDelete({ name: route.slice('/ar-providers/'.length) }) : undefined);
  if (!invoke) throw new Error(`无此调用 ${method} ${route}`);
  const r = await rest(invoke(c, body));
  return { status: r.status, json: () => r.json() };
}
const doc = (name: string) => ({ name, nodes: [
  { name: '进件', type: 'hardesk.station.intake', typeVersion: 1, position: [0, 0], parameters: {} },
  { name: '完成', type: 'hardesk.station.done', typeVersion: 1, position: [300, 0], parameters: {} },
], connections: { 进件: { main: [[{ node: '完成', type: 'main', index: 0 }]] } } });

beforeAll(async () => {
  // 真实环境探针 + 重定向的凭据库：key 的读写与「已存 key 只发已存地址」都走真路径，但不碰人的 vault。
  vi.stubEnv('HARDESK_CREDENTIALS', vault);
  vi.stubEnv(relayKeyEnv, 'test-relay-key');
  mkdirSync(path.join(root, '.git'), { recursive: true });
  const identity = makeIdentity({ secret: 'fake-test-only-ar-config-session-secret' });
  port = memoryArConfigPort();
  store = createArConfigStore(port);
  app = await createHardeskServer({
    db: await openDb(':memory:'), cfg: { repoRoot: root, baseBranch: 'main', checks: [] },
    identity: {
      ...identity,
      viewer: async headers => viewerOf(headers.get('x-test-user') ?? undefined),
    },
    arConfig: store, arCheckRun: checkRun,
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

it('instance-wide routes: anonymous 401, member 403, and no model call behind a closed gate', async () => {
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
    ['/ar-providers', 'POST', { name: 'relay', baseURL: 'https://example.test/v1', models: ['m'], apiKey: 'k' }],
    ['/ar-providers/relay', 'DELETE', undefined],
    ['/ar-providers/probe', 'POST', { baseURL: 'https://example.test/v1', apiKey: 'k' }],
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
  // 没有实例级供应商时不调模型，直接指出缺什么
  const missing = await call('/ar-config/check', 'POST', 'admin', { role: 'arbp' });
  // 每记一次验证（包括没通过的那次）版本号前进一格
  expect(await missing.json()).toEqual({ ok: false, message: 'ARBP：模型「m-arbp」没有对应的供应商', revision: 3 });
  expect(checked).toEqual([]);
  expect((await call('/ar-config/check', 'POST', 'admin', { role: 'nope' })).status).toBe(400);
  await port.upsertProviderRow(providerRow('relay', ['m-arbp', 'm-coe', 'm-services']));
  failRole = 'coe';
  expect(await (await call('/ar-config/check', 'POST', 'admin', { role: 'arbp' })).json()).toMatchObject({ ok: true, message: 'arbp 的验证结论', revision: 4 });
  expect(await (await call('/ar-config/check', 'POST', 'admin', { role: 'coe' })).json()).toMatchObject({ ok: false, message: '规划执行器未返回有效结果' });
  expect(await (await call('/ar-config/check', 'POST', 'admin', { role: 'services' })).json()).toMatchObject({ ok: true, message: 'services 的验证结论' });
  expect(checked.map(c => [c.role, c.model, c.provider])).toEqual([['arbp', 'm-arbp', 'relay'], ['coe', 'm-coe', 'relay'], ['services', 'm-services', 'relay']]);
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
  expect(enabledBody).toMatchObject({ state: { enabled: { version: 1, pillars: testPillars(), verifiedBy: 'admin' } }, readiness: { ready: true, version: 1 } });
  // 就绪之后：新建工作流、开建线会话都放行
  expect((await call('/workflow', 'PUT', 'admin', doc('locked'))).status).toBe(200);
  const session = await call('/ar', 'POST', 'admin', { goal: '新线', name: 'after' });
  expect(session.status).toBe(200);
  const { session: created } = await session.json();
  expect(created.configVersion).toBe(1);
  // 改草稿不动已启用的那套，旧验证随之作废
  const next = { ...testPillars(), arbp: { harness: 'pi' as const, modelRef: 'm-coe' } };
  state = (await (await call('/ar-config/draft', 'PUT', 'admin', { config: next, revision: enabledBody.state.revision })).json()).state;
  expect(state).toMatchObject({ draft: next, enabled: { version: 1 }, checks: {} });
  expect((await (await call('/ar-config', 'GET', 'admin')).json()).readiness).toEqual({ ready: true, version: 1 });
  // 启用中的配置缺了运行条件：新建重新上锁并指出哪根支柱；已有工作流和草稿照旧
  await port.deleteProviderRow('relay');
  const lost = (await (await call('/ar-config', 'GET', 'admin')).json()).readiness;
  expect(lost.ready).toBe(false);
  expect(lost.problems.map((p: { role: string }) => p.role)).toEqual(['arbp', 'coe', 'services']);
  const againLocked = await call('/workflow', 'PUT', 'admin', doc('locked-again'));
  expect(againLocked.status).toBe(409);
  expect((await againLocked.json()).problems).toHaveLength(3);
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
  await port.upsertProviderRow(providerRow('relay', ['m-arbp', 'm-coe', 'm-services']));
  expect(await client.putWorkflow.mutate({ doc: { ...doc('dev'), description: 'tRPC 改已有' } })).toMatchObject({ saved: true });
  expect(await client.putWorkflow.mutate({ doc: doc('trpc-open') })).toMatchObject({ saved: true, name: 'trpc-open' });
});

it('manages instance providers without exposing or mis-sending keys', async () => {
  const upstream = createServer((req, res) => {
    if (req.url === '/v1/models' && req.headers.authorization === 'Bearer secret-relay-key') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'found-model' }] }));
    } else res.writeHead(401).end();
  });
  const upstreamBase = await listen(upstream);
  try {
    const body = { name: 'relay2', baseURL: upstreamBase, models: ['m-relay'], apiKey: 'secret-relay-key' };
    expect((await call('/ar-providers', 'POST', 'admin', { ...body, apiKey: '' })).status).toBe(400);
    expect((await call('/ar-providers', 'POST', 'admin', { ...body, baseURL: `${upstreamBase}/anthropic` })).status).toBe(400);
    const created = await call('/ar-providers', 'POST', 'admin', body);
    expect(created.status).toBe(200);
    const { provider } = await created.json();
    expect(provider).toMatchObject({ name: 'relay2', baseURL: upstreamBase, keySource: 'file', keyConfigured: true, keyMasked: 'secr****-key' });
    expect(JSON.stringify(provider)).not.toContain('secret-relay-key');
    expect(JSON.parse(readFileSync(vault, 'utf8'))[provider.apiKeyEnv]).toBe('secret-relay-key');
    // 已存的 key 只发往已存的地址；地址没换才用已存的 key
    const foreign = await call('/ar-providers/probe', 'POST', 'admin', { name: 'relay2', baseURL: 'https://foreign.invalid/v1' });
    expect(await foreign.json()).toMatchObject({ status: 'auth_error', detail: expect.stringContaining('已保存的 key 不发往未保存的 baseURL') });
    expect(await (await call('/ar-providers/probe', 'POST', 'admin', { name: 'relay2' })).json()).toEqual({ status: 'connected', models: ['found-model'] });
    // 同一模型只能属于一家实例级供应商
    const clash = await call('/ar-providers', 'POST', 'admin', { name: 'other', baseURL: upstreamBase, models: ['m-relay'], apiKey: 'another-key-1' });
    expect(clash.status).toBe(400);
    expect((await clash.json()).error).toContain('模型已属于其他供应商');
    expect((await call('/ar-providers/relay2', 'DELETE', 'admin')).status).toBe(200);
    expect(JSON.parse(readFileSync(vault, 'utf8'))[provider.apiKeyEnv]).toBeUndefined();
    expect((await call('/ar-providers/relay2', 'DELETE', 'admin')).status).toBe(404);
  } finally {
    await close(upstream);
  }
});

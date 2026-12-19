// tRPC 批 2 用例：24 个新 procedure（身份 5、MCP 写 5、AR 会话 3、三支柱配置 7、模型供应商 2、补交材料 1、validateWorkflow）
// + 错误附加数据端到端（FailCause → errorFormatter → 客户端 data.errors/reason/problems）
// + AR 请求体 1 MiB 上限 + projects 管理员全量语义合并。
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { createTRPCProxyClient, httpBatchLink, type TRPCClientError } from '@trpc/client';
import { eq } from 'drizzle-orm';
import { openDb, type DB } from '../db.js';
import { getIdentityDb, shutdownPool } from '../db/pg.js';
import { identitySchema } from '../db/project-schema.js';
import { createTask } from '../engine.js';
import { createHardeskServer, testAppRouterOf } from '../serve.js';
import { makeIdentity, IdentityError, type Identity, type Viewer } from '../auth.js';
import { createTestServer } from './serve-fixture.js';
import { readyArConfig, emptyArConfig, testPillars } from './ar-config-fixture.js';
import type { AppRouter } from '../trpc/router.js';
import type { ProviderSaveBody } from '../../shared/schemas/provider.js';

const N_CARDS = 8;
const VIEWER: Viewer = { id: 'test-operator', name: 'test-operator', email: 'operator@example.test', isAdmin: true };
const servers: Server[] = [];
const tmps: string[] = [];

afterAll(async () => {
  for (const s of servers) s.close();
  for (const t of tmps) { try { rmSync(t, { recursive: true, force: true }); } catch { /* 容忍残留 */ } }
  await shutdownPool();
});

async function memDb(): Promise<DB> {
  const db: DB = await openDb(':memory:');
  return db;
}

function memOpts(db: DB, over: Record<string, unknown> = {}) {
  return {
    db,
    cfg: { repoRoot: '/nonexistent', baseBranch: 'master', checks: [] },
    policy: { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 20000, pm: 'agent-1' },
    overrides: {},
    ...over,
  } as any;
}

function callerOf(server: Server, viewer: Viewer | null = VIEWER) {
  const router = testAppRouterOf(server);
  if (!router) throw new Error('测试环境应把 appRouter 挂在 server 上');
  return router.createCaller({ viewer });
}

async function boot(opts: any) {
  const s = await createTestServer(opts);
  servers.push(s);
  await new Promise<void>(r => s.listen(0, '127.0.0.1', () => r()));
  const port = (s.address() as { port: number }).port;
  const client = createTRPCProxyClient<AppRouter>({ links: [httpBatchLink({ url: `http://127.0.0.1:${port}/trpc` })] });
  return { server: s, client };
}

/** workflow.test.ts 的最小合法骨架（SCHEMA.md 样例） */
function minimalDoc(): Record<string, unknown> {
  return {
    name: 'demo',
    nodes: [
      { name: '进件', type: 'hardesk.station.intake', typeVersion: 1, position: [0, 0], parameters: {} },
      { name: '施工', type: 'hardesk.station.implementer', typeVersion: 1, position: [240, 0], parameters: { card: 'implementer' } },
      { name: '评审', type: 'hardesk.station.reviewer', typeVersion: 1, position: [480, 0], parameters: { outputs: ['flow:通过', 'reject:打回'] } },
      { name: '便签', type: 'hardesk.note.sticky', typeVersion: 1, position: [0, 200], parameters: { content: '最小骨架', width: 200, height: 100, color: 1 } },
    ],
    connections: {
      进件: { main: [[{ node: '施工', type: 'main', index: 0 }]] },
      施工: { main: [[{ node: '评审', type: 'main', index: 0 }]] },
      评审: { main: [[{ node: '施工', type: 'main', index: 0 }], [{ node: '施工', type: 'main', index: 0 }]] },
    },
  };
}

describe('tRPC 身份面（5 个新 procedure）', () => {
  it('me/members/setRole/invite/accept：走注入的身份桩，accept 无需登录，IdentityError 按 status 映射', async () => {
    const db = await memDb();
    const calls: Record<string, unknown> = {};
    const identity: Identity = {
      ...makeIdentity(),
      viewer: async () => VIEWER,
      role: async () => 'approver',
      require: async () => VIEWER,
      members: async () => [{ id: 'u1', name: '甲', email: 'a@example.test', role: 'member' }],
      setRole: async (_u, schema, userId, role) => { calls.setRole = { schema, userId, role }; },
      issueInvite: async (_u, schema, email, role) => {
        if (email === 'busy@example.test') throw new IdentityError(409, '账号已启用');
        calls.invite = { schema, email, role };
        return 't'.repeat(43);
      },
      acceptInvite: async (token, name, password) => { calls.accept = { token, name, password }; },
    };
    const server = await createHardeskServer({ ...memOpts(db), identity, arConfig: readyArConfig() });
    servers.push(server);
    const caller = callerOf(server);

    const me = await caller.identityMe();
    expect(me.user.id).toBe(VIEWER.id);
    expect(me.multi).toBe(false);
    expect(me.projects).toEqual({ default: { read: true, approve: true } });

    const members = await caller.identityMembers({ project: 'default' });
    expect(members.users[0]!.name).toBe('甲');

    expect(await caller.identitySetRole({ project: 'default', userId: 'u1', role: 'member' })).toEqual({ ok: true });
    expect(calls.setRole).toEqual({ schema: db.schema, userId: 'u1', role: 'member' });

    const inv = await caller.identityInvite({ project: 'default', email: 'x@example.test', role: 'approver' });
    expect(inv.token).toHaveLength(43);
    await expect(caller.identityInvite({ project: 'default', email: 'busy@example.test', role: 'member' }))
      .rejects.toMatchObject({ code: 'CONFLICT', message: '账号已启用' });

    // accept：未登录（viewer=null）也能调；Zod 已 trim 姓名
    const anon = callerOf(server, null);
    expect(await anon.identityAccept({ token: 'a'.repeat(43), name: ' 乙 ', password: '12345678' })).toEqual({ ok: true });
    expect(calls.accept).toEqual({ token: 'a'.repeat(43), name: '乙', password: '12345678' });

    await expect(caller.identityMembers({ project: 'nope' })).rejects.toMatchObject({ code: 'BAD_REQUEST', message: '找不到该项目' });
  });
});

describe('tRPC AR 三支柱配置（7 个新 procedure）', () => {
  it('读配置/存草稿/校验/启用/供应商增删测：错误按 status 映射，校验桩注入不触网', async () => {
    const db = await memDb();
    const server = await createTestServer({ ...memOpts(db), arConfig: readyArConfig(), arCheckRun: async () => { throw new Error('boom'); } } as any);
    servers.push(server);
    const caller = callerOf(server);

    const cfg = await caller.arConfig();
    expect(cfg.state.revision).toBe(1);
    expect(cfg.providers[0]!.name).toBe('main');
    expect(cfg.readiness).toEqual({ ready: true, version: 1 });
    expect(typeof cfg.responsibilities.arbp).toBe('string');

    await expect(caller.arConfigDraft({ config: testPillars(), revision: 99 }))
      .rejects.toMatchObject({ code: 'CONFLICT', message: '三支柱配置已被更新，请刷新后重试' });
    const saved = await caller.arConfigDraft({ config: testPillars(['a', 'b', 'c']), revision: 1 });
    expect(saved.state.revision).toBe(2);

    // 入参类型已由 tRPC 给出（规则在 shared/schemas/ar.ts 与 provider.ts）：下面故意传坏值测校验，显式标明
    await expect(caller.arConfigCheck({ role: 'nope' as never }))
      .rejects.toMatchObject({ code: 'BAD_REQUEST', message: '支柱须为 arbp、coe 或 services' });
    const checked = await caller.arConfigCheck({ role: 'arbp' });
    expect(checked.ok).toBe(false); // 注入的执行器抛错 → 记录未通过而不是 500
    expect(typeof checked.message).toBe('string');

    await expect(caller.arConfigEnable({ revision: 99 }))
      .rejects.toMatchObject({ code: 'CONFLICT', message: '三支柱配置已被更新，请刷新后重试' });

    // 批 8：入参走 Zod，一次列全（原先只报第一条）
    await expect(caller.arProviderUpsert({ body: {} as never }))
      .rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'body 缺 name（provider id）；body 缺 baseURL' });
    await expect(caller.arProviderDelete({ name: 'nope' }))
      .rejects.toMatchObject({ code: 'NOT_FOUND', message: '未找到该供应商' });
    await expect(caller.arProviderProbe({ body: {} })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });
});

describe('tRPC AR 会话（3 个新 procedure）', () => {
  it('列表空/坏入参人话/请求体 1 MiB 上限/坏动作人话', async () => {
    const db = await memDb();
    const server = await createTestServer({ ...memOpts(db), arConfig: readyArConfig() } as any);
    servers.push(server);
    const caller = callerOf(server);

    expect(await caller.arList()).toEqual({ sessions: [] });
    await expect(caller.arCreate({ input: {} as never })).rejects.toMatchObject({ code: 'BAD_REQUEST', message: '请填写目标和有效的流程名' });
    await expect(caller.arCreate({ input: { goal: 'x'.repeat(1024 * 1024 + 16) } as never }))
      .rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE', message: 'AR 请求体过大（上限 1 MiB）' });
    await expect(caller.arAct({ id: 's1', input: {} as never })).rejects.toMatchObject({ code: 'BAD_REQUEST', message: '建线操作的数据无效' });
  });
});

describe('tRPC 设置面新 procedure（harness 2 + MCP 写 5 + 补交材料 1）', () => {
  it('harnessList：默认配置下也能列出 harnesses；harnessProvidersSave 坏 body → 400 人话', async () => {
    const db = await memDb();
    const server = await createTestServer(memOpts(db));
    servers.push(server);
    const caller = callerOf(server);
    const list = await caller.harnessList();
    expect(list.harnesses.some(h => h.name === 'pi')).toBe(true);
    expect(Array.isArray(list.harnesses.find(h => h.name === 'pi')!.providers)).toBe(true);
    await expect(caller.harnessProvidersSave({ body: null as unknown as ProviderSaveBody }))
      .rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'body 须为 JSON 对象 {name, baseURL, models, apiKey}' });
  });

  it('MCP 写 5 个：创建/重复 409/坏地址 400/更新/未找到 404/审批坏 body 400/紧急停用；行清理', async () => {
    const db = await memDb();
    const server = await createTestServer(memOpts(db));
    servers.push(server);
    const caller = callerOf(server);
    const id = `t2-${randomUUID()}`.slice(0, 40);
    const entry = { id, name: 'MCP t2', url: 'https://not-contacted.invalid/mcp', enabled: true };
    let created = false;
    try {
      const made = await caller.mcpCreate({ body: entry });
      created = true;
      expect(made.server.id).toBe(id);
      await expect(caller.mcpCreate({ body: entry })).rejects.toMatchObject({ code: 'CONFLICT', message: 'MCP ID 已存在' });
      await expect(caller.mcpCreate({ body: { ...entry, id: `x-${randomUUID()}`.slice(0, 40), url: 'ftp://bad.test/mcp' } }))
        .rejects.toMatchObject({ code: 'BAD_REQUEST' });
      const upd = await caller.mcpUpdate({ id, body: { name: 'MCP t2 改', url: entry.url, enabled: false } });
      expect(upd.server.name).toBe('MCP t2 改');
      await expect(caller.mcpDiscover({ id: 'nope-404' })).rejects.toMatchObject({ code: 'NOT_FOUND', message: '未找到该 MCP 连接' });
      await expect(caller.mcpApprove({ id, body: {} as never })).rejects.toMatchObject({ code: 'BAD_REQUEST', message: '必须明确核实只读行为并选择发现的工具' });
      expect(await caller.mcpEmergencyDisable({ id })).toEqual({ ok: true });
      const after = await caller.mcp();
      expect(after.servers.find(s => s.id === id)!.enabled).toBe(false);
    } finally {
      if (created) await getIdentityDb().delete(identitySchema.hardesk_mcp_server).where(eq(identitySchema.hardesk_mcp_server.id, id));
    }
  });

  it('addMaterials：找不到任务/坏材料/成功补交', async () => {
    const db = await memDb();
    const server = await createTestServer(memOpts(db));
    servers.push(server);
    const caller = callerOf(server);
    await expect(caller.addMaterials({ id: 'nope', materials: [] })).rejects.toMatchObject({ code: 'BAD_REQUEST', message: '找不到任务' });
    const tk = await createTask(db, '补交测试', '验收标准');
    await expect(caller.addMaterials({ id: tk.id, materials: [{ name: '', content: 'x' }] }))
      .rejects.toMatchObject({ code: 'BAD_REQUEST' });
    const r = await caller.addMaterials({ id: tk.id, materials: [{ name: '材料A', content: '内容' }] });
    expect(r).toEqual({ added: ['材料A'], resumed: false });
  });
});

describe('tRPC 工作流校验与错误附加数据（HTTP 端到端）', () => {
  it('validateWorkflow：好文档 { ok: true }；坏文档 BAD_REQUEST + data.errors[]（error=issues.join(；)）', async () => {
    const db = await memDb();
    const { client } = await boot(memOpts(db));
    expect(await client.validateWorkflow.mutate({ doc: minimalDoc() })).toEqual({ ok: true });

    const bad = minimalDoc();
    (bad.nodes as any[])[1].type = 'hardesk.nope';
    const err = await client.validateWorkflow.mutate({ doc: bad }).then(() => null, (e: TRPCClientError<any>) => e);
    expect(err).not.toBeNull();
    expect(err!.data.httpStatus).toBe(400);
    expect(Array.isArray(err!.data.errors)).toBe(true);
    expect(err!.data.errors.length).toBeGreaterThan(0);
    expect(err!.message).toBe(err!.data.errors.join('；'));
  });

  it('putWorkflow：三支柱未就绪 → CONFLICT + data.reason=ar_not_ready + problems；坏文档 → errors[]', async () => {
    const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-t2-wf-'));
    tmps.push(repo);
    mkdirSync(path.join(repo, '.git'), { recursive: true });
    const db = await memDb();

    // 未就绪：新文件被闸住
    const { client: notReady } = await boot(memOpts(db, { cfg: { repoRoot: repo, baseBranch: 'master', checks: [] }, arConfig: emptyArConfig() }));
    const gate = await notReady.putWorkflow.mutate({ doc: { ...minimalDoc(), name: 't2-new' } }).then(() => null, (e: TRPCClientError<any>) => e);
    expect(gate).not.toBeNull();
    expect(gate!.data.code).toBe('CONFLICT');
    expect(gate!.data.httpStatus).toBe(409);
    expect(gate!.data.reason).toBe('ar_not_ready');
    expect(Array.isArray(gate!.data.problems)).toBe(true);
    expect(gate!.data.problems.length).toBeGreaterThan(0);

    // 就绪：坏文档一次回全 errors[]
    const { client: ready } = await boot(memOpts(db, { cfg: { repoRoot: repo, baseBranch: 'master', checks: [] }, arConfig: readyArConfig() }));
    const bad = minimalDoc();
    (bad.nodes as any[])[1].type = 'hardesk.nope';
    const err = await ready.putWorkflow.mutate({ doc: { ...bad, name: 't2-new' } }).then(() => null, (e: TRPCClientError<any>) => e);
    expect(err).not.toBeNull();
    expect(err!.data.httpStatus).toBe(400);
    expect(Array.isArray(err!.data.errors)).toBe(true);
    expect(err!.message).toBe(err!.data.errors.join('；'));
  });
});

describe('tRPC projects 语义合并（多项目）', () => {
  it('管理员拿到全量 registry（与 REST GET /api/projects 同语义）', async () => {
    const repoA = mkdtempSync(path.join(tmpdir(), 'hardesk-t2-a-'));
    const repoB = mkdtempSync(path.join(tmpdir(), 'hardesk-t2-b-'));
    tmps.push(repoA, repoB);
    mkdirSync(path.join(repoA, '.git'), { recursive: true });
    mkdirSync(path.join(repoB, '.git'), { recursive: true });
    const db = await memDb();
    const server = await createTestServer({
      db,
      cfg: { repoRoot: repoA, baseBranch: 'master', checks: [] },
      registry: [{ name: 'alpha', repoRoot: repoA }, { name: 'beta', repoRoot: repoB }],
    } as any);
    servers.push(server);
    const caller = callerOf(server);
    const list = await caller.projects();
    expect(list.map(e => e.name).sort()).toEqual(['alpha', 'beta']);
  });
});

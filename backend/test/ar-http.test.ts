import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { makeIdentity, type Viewer } from '../auth.js';
import { openDb } from '../db.js';
import { dropPg, schemaKeyOfPath, shutdownPool } from '../db/pg.js';
import { createHardeskServer, type ServeOpts } from '../serve.js';
import type { WorkflowDoc } from '../workflow.js';
import { publishNewWorkflow, workflowRuntimeIssues } from '../workflow-project.js';
import { callerOf, rest } from './serve-fixture.js';
import { readyArConfig } from './ar-config-fixture.js';

// AR 会话接口（批 5 REST 收口后只剩 tRPC arList / arCreate / arAct）：权限闸、归属只认稳定用户 ID、项目命名空间。
// 坏 JSON / 超限请求体 / no-store 头属 HTTP 层，见 http-surface.test.ts；发布与运行条件是纯函数，原样保留。

const servers: Server[] = [];
const projectRoots: string[] = [];
let opts: ServeOpts;
let app: Server;
let repoRoot: string | undefined;
/** x-test-user 头 → 会话身份（member 以外都是实例管理员；没有头=未登录） */
const viewerOf = (user?: string): Viewer | null => (user ? { id: user, name: 'Same display name', email: `${user}@example.test`, isAdmin: user !== 'member' } : null);

async function boot(config: ServeOpts): Promise<Server> {
  const server = await createHardeskServer(config);
  servers.push(server);
  return server;
}

beforeAll(async () => {
  repoRoot = mkdtempSync(path.join(tmpdir(), 'hardesk-ar-http-'));
  const identity = makeIdentity({ secret: 'fake-test-only-ar-http-session-secret' });
  opts = {
    db: await openDb(':memory:'),
    cfg: { repoRoot, baseBranch: 'main', checks: [] },
    arConfig: () => readyArConfig(),
    identity: {
      ...identity,
      viewer: async headers => viewerOf(headers.get('x-test-user') ?? undefined),
    },
  };
  app = await boot(opts);
});

afterAll(async () => {
  try {
    for (const server of servers) await new Promise<void>(resolve => server.close(() => resolve()));
    for (const root of projectRoots) await dropPg(schemaKeyOfPath(path.join(root, '.hardesk', 'state.db')));
  } finally {
    await shutdownPool();
    if (repoRoot) rmSync(repoRoot, { recursive: true, force: true });
  }
});

it('gates AR listing, creation and updates with existing manage permissions', async () => {
  const anonymous = callerOf(app, null);
  const member = callerOf(app, viewerOf('member'));
  for (const [proc, input] of [
    ['arList', {}],
    ['arCreate', { input: { goal: 'Draft a workflow', name: 'ar-http' } }],
    ['arAct', { id: 'missing', input: { action: 'round', revision: 1 } }],
  ] as const) {
    expect((await rest((anonymous as any)[proc](input))).status).toBe(401);
    expect((await rest((member as any)[proc](input))).status).toBe(403);
  }
});

const starter: WorkflowDoc = {
  name: 'ar-http',
  nodes: [
    { name: 'Intake', type: 'hardesk.station.intake', typeVersion: 1, position: [0, 0], parameters: {} },
    { name: 'Done', type: 'hardesk.station.done', typeVersion: 1, position: [150, 0], parameters: {} },
  ],
  connections: { Intake: { main: [[{ node: 'Done', type: 'main', index: 0 }]] } },
};

it('lists and updates a draft only for its stable creator ID, even with matching administrator display names', async () => {
  const created = await rest(callerOf(app, viewerOf('admin-a')).arCreate({ input: { goal: 'Draft a workflow', name: starter.name } }));
  expect(created.status).toBe(200);
  const { session } = await created.json();
  expect(session).toMatchObject({ name: starter.name, goal: 'Draft a workflow', configVersion: 1 });
  const save = { action: 'save' as const, revision: session.revision, doc: starter };

  expect(await callerOf(app, viewerOf('admin-a')).arList()).toEqual({ sessions: [session] });
  expect(await callerOf(app, viewerOf('admin-b')).arList()).toEqual({ sessions: [] });
  expect((await rest(callerOf(app, viewerOf('admin-b')).arAct({ id: session.id, input: save }))).status).toBe(404);
  const saved = await rest(callerOf(app, viewerOf('admin-a')).arAct({ id: session.id, input: save }));
  expect(saved.status).toBe(200);
  expect(await saved.json()).toMatchObject({ session: { id: session.id, revision: session.revision + 1, doc: starter } });
  expect((await rest(callerOf(app, viewerOf('admin-a')).arAct({ id: session.id, input: save }))).status).toBe(409);
});

it('keeps the same administrator’s sessions in their project namespace', async () => {
  const registry = ['alpha', 'beta'].map(name => {
    const root = path.join(opts.cfg.repoRoot, name);
    mkdirSync(path.join(root, '.git'), { recursive: true });
    projectRoots.push(root);
    return { name, repoRoot: root };
  });
  const multi = await boot({ ...opts, registry });
  const admin = callerOf(multi, viewerOf('admin-a'));
  // 多项目模式下不带 project：人话 400（旧 REST 是命名空间外的 404——同一个「没有全局入口」的意思）
  const bare = await rest(admin.arList());
  expect(bare.status).toBe(400);
  expect(((await bare.json()) as { error: string }).error).toContain('project');
  const { session } = await admin.arCreate({ project: 'alpha', input: { goal: 'Alpha only', name: starter.name } });
  expect(await admin.arList({ project: 'alpha' })).toEqual({ sessions: [session] });
  expect(await admin.arList({ project: 'beta' })).toEqual({ sessions: [] });
  expect((await rest(admin.arAct({ project: 'beta', id: session.id, input: { action: 'confirm', revision: session.revision } }))).status).toBe(404);
});

it('rejects an input that is not a session request with a human-readable error', async () => {
  // 入参类型已由 tRPC 给出：故意传不合类型的值去测校验，须显式标明
  const invalid = await rest(callerOf(app, viewerOf('admin')).arCreate({ input: {} as never }));
  expect(invalid.status).toBe(400);
  expect(await invalid.json()).toEqual({ error: expect.any(String) });
});

it('publishes a complete new workflow, never replaces it, and rejects unsafe names', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'hardesk-ar-publish-'));
  try {
    for (const invalid of ['', '../escaped', 'nested\\escape', 'path\0suffix', 'NUL', 'name\n']) {
      expect(() => publishNewWorkflow(root, invalid, starter)).toThrow(expect.objectContaining({ code: 'EINVAL' }));
    }
    expect(readdirSync(root)).toEqual([]);
    publishNewWorkflow(root, starter.name, starter);
    const dir = path.join(root, 'workflows');
    const dest = path.join(dir, `${starter.name}.json`);
    const original = readFileSync(dest, 'utf8');
    expect(JSON.parse(original)).toEqual(starter);
    expect(() => publishNewWorkflow(root, starter.name, { ...starter, description: 'Would overwrite' })).toThrow(expect.objectContaining({ code: 'EEXIST' }));
    expect(readFileSync(dest, 'utf8')).toBe(original);
    expect(readdirSync(dir)).toEqual([`${starter.name}.json`]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('requires the structural contract, exactly one intake, and existing project references', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'hardesk-ar-runtime-'));
  try {
    expect(await workflowRuntimeIssues(root, opts.db, starter)).toEqual([]);
    expect(await workflowRuntimeIssues(root, opts.db, { ...starter, nodes: [] })).toEqual([expect.stringContaining('nodes')]);
    const done = starter.nodes[1];
    expect(await workflowRuntimeIssues(root, opts.db, { ...starter, nodes: [done], connections: {} })).toEqual([expect.stringContaining('hardesk.station.intake')]);
    expect(await workflowRuntimeIssues(root, opts.db, { ...starter, nodes: [...starter.nodes, { ...starter.nodes[0], name: 'Second intake' }] })).toEqual([expect.stringContaining('hardesk.station.intake')]);
    const script: WorkflowDoc = {
      ...starter,
      nodes: [...starter.nodes, { name: 'Smoke test', type: 'hardesk.gate.script', typeVersion: 1, position: [300, 0], parameters: { command: 'unregistered-ar-smoke', outputs: ['flow:Pass', 'reject:Fail'] } }],
    };
    expect(await workflowRuntimeIssues(root, opts.db, script)).toEqual([expect.stringContaining('unregistered-ar-smoke')]);
    // 工具闸已拆（2026-12-15）：带权限的 Agent 与登记过的脚本命令不再是运行条件问题；未登记的引用照旧拦
    writeFileSync(path.join(root, 'hardesk.json'), JSON.stringify({
      commands: [{ name: 'ar-smoke-build', command: 'echo built' }],
      harnesses: { pi: { providers: { main: { apiKeyEnv: 'AR_HTTP_TEST_KEY', baseURL: 'http://127.0.0.1:9', models: ['m'] } } } },
    }));
    vi.stubEnv('AR_HTTP_TEST_KEY', 'fixture-key');
    const writer = { name: 'Writer', type: 'hardesk.station.agent', typeVersion: 1, position: [200, 0] as [number, number],
      parameters: { instruction: 'Write', delivers: [{ name: 'Draft', kind: 'doc' as const }],
        agent: { type: 'inline', name: 'Writer', model: { id: 'm' }, harness: 'pi', mode: 'implement', tools: [{ type: 'builtin' }] } } };
    const build = { name: 'Build', type: 'hardesk.gate.script', typeVersion: 1, position: [300, 0] as [number, number],
      parameters: { command: 'ar-smoke-build', outputs: ['flow:Pass', 'reject:Fail'] } };
    expect(await workflowRuntimeIssues(root, opts.db, { ...starter, nodes: [...starter.nodes, writer, build] })).toEqual([]);
    expect(await workflowRuntimeIssues(root, opts.db, { ...starter, nodes: [...starter.nodes, writer, { ...build, parameters: { ...build.parameters, command: 'still-unregistered' } }] }))
      .toEqual([expect.stringContaining('still-unregistered')]);
    // MCP 与内置工具不再互斥，但引用的 MCP 须已登记并启用：未登记的引用照旧拦
    const mcpAgent = { ...writer, parameters: { ...writer.parameters, agent: { ...(writer.parameters as { agent: Record<string, unknown> }).agent, tools: [{ type: 'mcp', server: 'ghost-ar-mcp' }] } } };
    expect(await workflowRuntimeIssues(root, opts.db, { ...starter, nodes: [...starter.nodes, mcpAgent] }))
      .toEqual([expect.stringContaining('ghost-ar-mcp')]);
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});

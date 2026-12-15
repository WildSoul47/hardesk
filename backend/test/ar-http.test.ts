import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { request as nodeRequest, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { makeIdentity } from '../auth.js';
import { openDb } from '../db.js';
import { dropPg, schemaKeyOfPath, shutdownPool } from '../db/pg.js';
import { createHardeskServer, type ServeOpts } from '../serve.js';
import type { WorkflowDoc } from '../workflow.js';
import { publishNewWorkflow, workflowRuntimeIssues } from '../workflow-project.js';
import { readyArConfig } from './ar-config-fixture.js';

const servers: Server[] = [];
const projectRoots: string[] = [];
let opts: ServeOpts;
let base: string;
let repoRoot: string | undefined;

async function boot(config: ServeOpts): Promise<string> {
  const app = await createHardeskServer(config);
  servers.push(app);
  await new Promise<void>(resolve => app.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(app.address() as { port: number }).port}`;
}

beforeAll(async () => {
  repoRoot = mkdtempSync(path.join(tmpdir(), 'hardesk-ar-http-'));
  const identity = makeIdentity({ secret: 'fake-test-only-ar-http-session-secret' });
  opts = {
    db: await openDb(':memory:'),
    cfg: { repoRoot, baseBranch: 'main', checks: [] },
    arConfig: readyArConfig(),
    identity: {
      ...identity,
      viewer: async headers => {
        const id = headers.get('x-test-user');
        return id ? { id, name: 'Same display name', email: `${id}@example.test`, isAdmin: id !== 'member' } : null;
      },
    },
  };
  base = await boot(opts);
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

function request(route: string, method: 'GET' | 'POST', user?: string, body?: string, origin?: string, target = base) {
  return fetch(`${target}/api${route}`, {
    method,
    headers: { origin: origin ?? target, ...(user ? { 'x-test-user': user } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body,
  });
}

it('gates AR listing, creation and updates with existing manage permissions and same-site writes', async () => {
  for (const [method, route] of [['GET', '/ar'], ['POST', '/ar'], ['POST', '/ar/missing']] as const) {
    expect((await request(route, method)).status).toBe(401);
    expect((await request(route, method, 'member')).status).toBe(403);
    if (method === 'POST') expect((await request(route, method, 'admin', '{}', 'https://foreign.invalid')).status).toBe(403);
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
  const create = await request('/ar', 'POST', 'admin-a', JSON.stringify({ goal: 'Draft a workflow', name: starter.name }));
  expect(create.status).toBe(201);
  expect(create.headers.get('cache-control')).toBe('no-store');
  const { session } = await create.json();
  expect(session).toMatchObject({ name: starter.name, goal: 'Draft a workflow', configVersion: 1 });
  const route = `/ar/${session.id}`;
  const save = JSON.stringify({ action: 'save', revision: session.revision, doc: starter });

  expect(await (await request('/ar', 'GET', 'admin-a')).json()).toEqual({ sessions: [session] });
  expect(await (await request('/ar', 'GET', 'admin-b')).json()).toEqual({ sessions: [] });
  expect((await request(route, 'POST', 'admin-b', save)).status).toBe(404);
  const saved = await request(route, 'POST', 'admin-a', save);
  expect(saved.status).toBe(200);
  expect(await saved.json()).toMatchObject({ session: { id: session.id, revision: session.revision + 1, doc: starter } });
  expect((await request(route, 'POST', 'admin-a', save)).status).toBe(409);
});

it('keeps the same administrator’s sessions in their project namespace', async () => {
  const registry = ['alpha', 'beta'].map(name => {
    const root = path.join(opts.cfg.repoRoot, name);
    mkdirSync(path.join(root, '.git'), { recursive: true });
    projectRoots.push(root);
    return { name, repoRoot: root };
  });
  const multi = await boot({ ...opts, registry });
  const send = (route: string, method: 'GET' | 'POST', body?: unknown) => request(route, method, 'admin-a', JSON.stringify(body), undefined, multi);
  expect((await send('/ar', 'GET')).status).toBe(404);
  const create = await send('/p/alpha/ar', 'POST', { goal: 'Alpha only', name: starter.name });
  expect(create.status).toBe(201);
  const { session } = await create.json();
  expect(await (await send('/p/alpha/ar', 'GET')).json()).toEqual({ sessions: [session] });
  expect(await (await send('/p/beta/ar', 'GET')).json()).toEqual({ sessions: [] });
  expect((await send(`/p/beta/ar/${session.id}`, 'POST', { action: 'confirm', revision: session.revision })).status).toBe(404);
});

it('returns sanitized JSON errors for malformed, invalid, and oversized requests', async () => {
  const malformed = await request('/ar', 'POST', 'admin', '{"fakeSensitiveMarker":');
  expect(malformed.status).toBe(400);
  expect(await malformed.json()).toEqual({ error: 'AR 请求体必须是有效的 JSON' });
  const invalid = await request('/ar', 'POST', 'admin', '{}');
  expect(invalid.status).toBe(400);
  expect(await invalid.json()).toEqual({ error: expect.any(String) });
  expect((await request('/ar', 'POST', 'admin', JSON.stringify('中'.repeat(400_000)))).status).toBe(413);

  // node:http sends this body with chunked transfer encoding and no Content-Length.
  await expect(new Promise<number | undefined>((resolve, reject) => {
    const req = nodeRequest(`${base}/api/ar/missing`, { method: 'POST', headers: { 'x-test-user': 'admin' } }, res => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.write('"');
    req.end('x'.repeat(1024 * 1024));
  })).resolves.toBe(413);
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
    expect(await workflowRuntimeIssues(root, starter)).toEqual([]);
    expect(await workflowRuntimeIssues(root, { ...starter, nodes: [] })).toEqual([expect.stringContaining('nodes')]);
    const done = starter.nodes[1];
    expect(await workflowRuntimeIssues(root, { ...starter, nodes: [done], connections: {} })).toEqual([expect.stringContaining('hardesk.station.intake')]);
    expect(await workflowRuntimeIssues(root, { ...starter, nodes: [...starter.nodes, { ...starter.nodes[0], name: 'Second intake' }] })).toEqual([expect.stringContaining('hardesk.station.intake')]);
    const script: WorkflowDoc = {
      ...starter,
      nodes: [...starter.nodes, { name: 'Smoke test', type: 'hardesk.gate.script', typeVersion: 1, position: [300, 0], parameters: { command: 'unregistered-ar-smoke', outputs: ['flow:Pass', 'reject:Fail'] } }],
    };
    expect(await workflowRuntimeIssues(root, script)).toEqual([expect.stringContaining('unregistered-ar-smoke')]);
    // 工具闸已拆（2026-12-15）：带权限的 Agent 与登记过的脚本命令不再是运行条件问题；未登记的引用照旧拦
    writeFileSync(path.join(root, 'hardesk.json'), JSON.stringify({
      commands: [{ name: 'ar-smoke-build', command: 'echo built' }],
      harnesses: { pi: { providers: { main: { apiKeyEnv: 'AR_HTTP_TEST_KEY', baseURL: 'http://127.0.0.1:9', models: ['m'] } } } },
    }));
    vi.stubEnv('AR_HTTP_TEST_KEY', 'fixture-key');
    const writer = { name: 'Writer', type: 'hardesk.station.agent', typeVersion: 1, position: [200, 0] as [number, number],
      parameters: { instruction: 'Write', modelRef: 'm', access: 'write' as const, delivers: [{ name: 'Draft', kind: 'doc' as const }] } };
    const build = { name: 'Build', type: 'hardesk.gate.script', typeVersion: 1, position: [300, 0] as [number, number],
      parameters: { command: 'ar-smoke-build', outputs: ['flow:Pass', 'reject:Fail'] } };
    expect(await workflowRuntimeIssues(root, { ...starter, nodes: [...starter.nodes, writer, build] })).toEqual([]);
    expect(await workflowRuntimeIssues(root, { ...starter, nodes: [...starter.nodes, writer, { ...build, parameters: { ...build.parameters, command: 'still-unregistered' } }] }))
      .toEqual([expect.stringContaining('still-unregistered')]);
    const mcpAgent = { ...writer, parameters: { ...writer.parameters, access: 'none', mcps: ['ghost-ar-mcp'] } };
    expect(await workflowRuntimeIssues(root, { ...starter, nodes: [...starter.nodes, mcpAgent] }))
      .toEqual([expect.stringContaining('ghost-ar-mcp')]);
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});

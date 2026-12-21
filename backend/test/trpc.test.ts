// tRPC 数据面冒烟（批 4）：createHardeskServer 真 listen(0)，@trpc/client httpBatchLink 打活口。
// 只走查询路径（stats/board/agents/projects）+ project 输入语义（单仓缺省 default/未知名人话），
// 断言镜像 serve.test.ts 的内存库种子数字（8 张种子卡）。变更面走引擎单测+REST 轨，这里不重复。
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import { createTRPCProxyClient, httpBatchLink } from '@trpc/client';
import { openDb, DB } from '../db.js';
import { createTask } from '../engine.js';
import { acquireMergeLease } from '../merge-lock.js';
import { patchTask } from './db-fixture.js';
import { createTestServer } from './serve-fixture.js';
import { shutdownPool } from '../db/pg.js';
import type { AppRouter } from '../trpc/router.js';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

async function memOpts(over: any = {}) {
  const db: DB = await openDb(':memory:');
  return {
    db,
    cfg: { repoRoot: '/nonexistent', baseBranch: 'master', checks: [] },
    policy: { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 20000 },
    overrides: {},
    ...over,
  };
}

const servers: Server[] = [];
async function boot(opts: any) {
  const s = await createTestServer(opts);
  servers.push(s);
  await new Promise<void>(r => s.listen(0, '127.0.0.1', () => r()));
  const port = (s.address() as { port: number }).port;
  return createTRPCProxyClient<AppRouter>({ links: [httpBatchLink({ url: `http://127.0.0.1:${port}/trpc` })] });
}

afterAll(async () => {
  for (const s of servers) s.close();
  await shutdownPool();
});

describe('tRPC 查询面冒烟', () => {
  it('stats：镜像口径（merged=0、projectName 兜底目录名；卡表计数随卡层退役）', async () => {
    const opts = await memOpts();
    const c = await boot(opts);
    const stats = await c.stats.query();
    expect(stats.merged).toBe(0);
    expect(stats.projectName).toBe('nonexistent'); // path.basename('/nonexistent')
    expect(stats).not.toHaveProperty('agentCards');
  });

  it('board：任务形状齐（gates + 执行位置；父子挂接随 PM 拆单退役）', async () => {
    const opts = await memOpts();
    const t = await createTask(opts.db, '示例', '验收');
    await patchTask(opts.db, t.id, { status: 'implementing', station: '干活' });
    const c = await boot(opts);
    const board = await c.board.query();
    expect(board).toHaveLength(1);
    expect(board[0].gates).toHaveProperty('self_check');
    expect(board[0]).toMatchObject({ station: '干活' });
  });

  it('projects 单仓=空清单', async () => {
    const opts = await memOpts();
    const c = await boot(opts);
    const projects = await c.projects.query();
    expect(projects).toEqual([]);
  });

  it('project 输入语义：单仓显式 default 可用；未知名 BAD_REQUEST 人话', async () => {
    const opts = await memOpts();
    const c = await boot(opts);
    const ok = await c.stats.query({ project: 'default' });
    expect(ok.projectName).toBe('nonexistent');
    await expect(c.stats.query({ project: 'no-such' })).rejects.toThrow(/无此项目 no-such/);
  });

  it('板面统一轨（桥退役）：行无 project 判别字段、无 external_ref 泄露；stats 无 bridgeLastTick', async () => {
    const opts = await memOpts();
    const legacy = await createTask(opts.db, '旧桥进件单', '验收');
    await patchTask(opts.db, legacy.id, { external_ref: 'plane:legacy-i1' }); // 存量行：来源指针留库溯源
    await patchTask(opts.db, legacy.id, { status: 'implementing' });
    const c = await boot(opts);
    const board = await c.board.query();
    expect(board).toHaveLength(1);
    for (const row of board as any[]) {
      expect(row).not.toHaveProperty('project');
      expect(row).not.toHaveProperty('external_ref');
    }
    expect(JSON.stringify(board)).not.toContain('plane:');
    const stats = await c.stats.query();
    expect(stats).not.toHaveProperty('bridgeLastTick');
    expect(stats.projectName).toBe('nonexistent'); // path.basename('/nonexistent')
  });
});

describe('tRPC 变更面：合并幂等闸（2026-11-13 案）', () => {
  it('merge 撞闸 → CONFLICT（HTTP 409 语义）+ 人话「合并中」（与 REST 轨同形）', async () => {
    const opts = await memOpts();
    const t = await createTask(opts.db, '示例', '验收');
    const c = await boot(opts);
    const release = await acquireMergeLease(opts.db, t.id);
    await expect(c.merge.mutate({ id: t.id })).rejects.toMatchObject({ data: { code: 'CONFLICT' } });
    await expect(c.merge.mutate({ id: t.id })).rejects.toThrow(/合并中/);
    await release();
  });
});

describe('tRPC 变更面：工作流保存守卫（批 D，与 REST 同源 serve.ts）', () => {
  it('putWorkflow：在途单停着的工位被删 → BAD_REQUEST 人话不落盘；保留 → saved', async () => {
    const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-trpc-wf-'));
    mkdirSync(path.join(repo, '.git'), { recursive: true });
    mkdirSync(path.join(repo, 'workflows'), { recursive: true });
    const devDoc = {
      name: 'dev',
      nodes: [
        { name: '进件', type: 'hardesk.station.intake', typeVersion: 1, position: [0, 0], parameters: {} },
        { name: '施工', type: 'hardesk.station.agent', typeVersion: 1, position: [240, 0], parameters: { agent: { type: 'inline', model: { id: 'm1' }, harness: 'pi', mode: 'ask', tools: [] }, instruction: '干', delivers: [{ name: '施工稿', kind: 'doc' }] } },
        { name: '完成', type: 'hardesk.station.done', typeVersion: 1, position: [480, 0], parameters: {} },
      ],
      connections: {
        进件: { main: [[{ node: '施工', type: 'main', index: 0 }]] },
        施工: { main: [[{ node: '完成', type: 'main', index: 0 }]] },
      },
    };
    writeFileSync(path.join(repo, 'hardesk.json'), JSON.stringify({ harnesses: { pi: { providers: { test: { apiKeyEnv: 'TEST_PROVIDER_KEY', baseURL: 'http://127.0.0.1:9/v1', models: ['m1'] } } } } }));
    writeFileSync(path.join(repo, 'workflows', 'dev.json'), JSON.stringify(devDoc));
    const opts = await memOpts({ cfg: { repoRoot: repo, baseBranch: 'master', checks: [] } });
    const t = await createTask(opts.db, '在途单', '验收', 'dev'); // 守卫按任务点名流程对账（不再缺省 dev）
    await patchTask(opts.db, t.id, { status: 'implementing', station: '施工' });
    const c = await boot(opts);
    const removed = {
      name: 'dev',
      nodes: [devDoc.nodes[0], devDoc.nodes[2]],
      connections: { 进件: { main: [[{ node: '完成', type: 'main', index: 0 }]] } },
    };
    await expect(c.putWorkflow.mutate({ doc: removed })).rejects.toThrow(new RegExp(`工位「施工」.*${t.id.slice(0, 8)}`));
    expect(readFileSync(path.join(repo, 'workflows', 'dev.json'), 'utf8')).toContain('施工'); // 零接触
    await expect(c.putWorkflow.mutate({ doc: devDoc })).resolves.toMatchObject({ saved: true, name: 'dev', nodes: 3 });
  });
});

// —— tRPC harnessProbe（本地假上游）：项目 hardesk.json harnesses[harness] 覆盖生效（provider config
// mismatch 修复）+ 表单假 key 先测后存 + HTML 不算 connected。零外联、零真钥（vault 指到不存在的临时路径）。
describe('tRPC harnessProbe（本地假上游）', () => {
  const DUMMY = 'dummy-key-trpc-456';
  let credPrev: string | undefined;
  let probeEnvPrev: string | undefined;

  beforeAll(() => {
    credPrev = process.env.HARDESK_CREDENTIALS;
    process.env.HARDESK_CREDENTIALS = path.join(tmpdir(), 'hardesk-trpc-probe-credentials.json'); // 不存在=空 vault：绝不读写真凭据
    probeEnvPrev = process.env.HARDESK_PROBE_TEST_KEY;
    delete process.env.HARDESK_PROBE_TEST_KEY; // storedKey=undefined：探针只认表单假 key
  });
  afterAll(() => {
    if (credPrev === undefined) delete process.env.HARDESK_CREDENTIALS; else process.env.HARDESK_CREDENTIALS = credPrev;
    if (probeEnvPrev !== undefined) process.env.HARDESK_PROBE_TEST_KEY = probeEnvPrev;
  });

  function tmpHarnessRepo(baseURL: string): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'hardesk-trpc-harness-'));
    mkdirSync(path.join(dir, '.git'), { recursive: true });
    writeFileSync(path.join(dir, 'hardesk.json'), JSON.stringify({
      harnesses: { pi: { providers: { local: { apiKeyEnv: 'HARDESK_PROBE_TEST_KEY', baseURL, models: ['probe-a'] } } } },
    }, null, 2));
    return dir;
  }

  /** 本地假上游（与 serve.test.ts 同款）：'models'=只认精确 GET /v1/models；'html'=一律 200 HTML */
  function fakeUpstream(mode: 'models' | 'html'): { server: Server; hits: { url: string; auth: string }[] } {
    const hits: { url: string; auth: string }[] = [];
    const server = createServer((req, res) => {
      hits.push({ url: req.url ?? '', auth: String(req.headers.authorization ?? '') });
      if (mode === 'html') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<html><body>gateway landing page</body></html>');
        return;
      }
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'probe-a' }, { id: 'probe-b' }] }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `no route ${req.url}` } }));
    });
    return { server, hits };
  }

  async function listenUpstream(server: Server): Promise<number> {
    await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
    return (server.address() as { port: number }).port;
  }

  it('本地 OpenAI 兼容上游 + 表单假 key → connected 带模型（项目覆盖 baseURL 生效，裸根补 /v1）', async () => {
    const up = fakeUpstream('models');
    const port = await listenUpstream(up.server);
    try {
      const repo = tmpHarnessRepo(`http://127.0.0.1:${port}`); // provider 'local' 只存在于项目配置：读到即证明 mismatch 修复
      const opts = await memOpts({ cfg: { repoRoot: repo, baseBranch: 'master', checks: [] } });
      const c = await boot(opts);
      const r = await c.harnessProbe.mutate({ harness: 'pi', provider: 'local', apiKey: DUMMY });
      expect(r.status).toBe('connected');
      expect((r as { models?: string[] }).models).toEqual(['probe-a', 'probe-b']); // union 含 auth_error 分支：收窄后取 models
      expect(up.hits.some(h => h.url === '/v1/models' && h.auth === `Bearer ${DUMMY}`)).toBe(true); // 假 key 只进本地假上游
    } finally { up.server.close(); }
  });

  it('上游 200 回 HTML（非模型清单）→ 不算 connected（unreachable 人话）', async () => {
    const up = fakeUpstream('html');
    const port = await listenUpstream(up.server);
    try {
      const repo = tmpHarnessRepo(`http://127.0.0.1:${port}`);
      const opts = await memOpts({ cfg: { repoRoot: repo, baseBranch: 'master', checks: [] } });
      const c = await boot(opts);
      const r = await c.harnessProbe.mutate({ harness: 'pi', provider: 'local', apiKey: DUMMY });
      expect(r.status).toBe('unreachable'); // HTML 欢迎页 200 也绝不报 connected
      expect(r.detail).toBeTruthy();
    } finally { up.server.close(); }
  });

  it('换 baseURL 不带 key → auth_error 且零外发（已存 key 不发往临时地址守卫不回归）', async () => {
    const up = fakeUpstream('models');
    const port = await listenUpstream(up.server);
    try {
      const repo = tmpHarnessRepo(`http://127.0.0.1:${port}`);
      const opts = await memOpts({ cfg: { repoRoot: repo, baseBranch: 'master', checks: [] } });
      const c = await boot(opts);
      const r = await c.harnessProbe.mutate({ harness: 'pi', provider: 'local', baseURL: 'http://127.0.0.1:1' });
      expect(r.status).toBe('auth_error'); // 无 stored key、无表单 key → 人话拒绝
      expect(up.hits).toHaveLength(0); // 一发都没发
    } finally { up.server.close(); }
  });
});

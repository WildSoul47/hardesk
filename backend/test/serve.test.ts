// 观察窗 serve（M5a）测试：只读路由形状 / merge 守卫 / ask 选卡泛化（fake harness）/
// 直进件 / 静态托管回退。listen(0) 临时口，fetch 直打。
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import { openDb, syncAgentCards, DB, recordOp } from '../db.js';
import { createTask, transitionTask } from '../engine.js';
import { acquireMergeLease } from '../merge-lock.js';
import { createTestServer } from './serve-fixture.js';
import { makeIdentity } from '../auth.js';
import { createHardeskServer } from '../serve.js';
import { getIdentitySql, shutdownPool } from '../db/pg.js';
import { createServer, type Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import path from 'node:path';

const execP = promisify(execFile);

async function memOpts(over: any = {}) {
  const db: DB = await openDb(':memory:');
  await syncAgentCards(db, [{ slug: 'planner', name: '规划', role: 'planner', modelRef: 'glm-5.3-flash' }, { slug: 'reviewer', name: '评审', role: 'reviewer', modelRef: 'glm-5.3-flash' }]);
  return {
    db,
    cfg: { repoRoot: '/nonexistent', baseBranch: 'master', checks: [] },
    policy: { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 20000, pm: 'planner' as never },
    overrides: {},
    ...over,
  };
}

const servers: Server[] = [];
async function boot(opts: any): Promise<string> {
  const s = await createTestServer(opts);
  servers.push(s);
  await new Promise<void>(r => s.listen(0, '127.0.0.1', () => r()));
  const addr = s.address() as { port: number };
  return `http://127.0.0.1:${addr.port}`;
}

afterAll(async () => {
  for (const s of servers) s.close();
  await shutdownPool();
});

describe('serve 只读路由', () => {
  it('GET /api/board：任务数组含三闸与父子字段', async () => {
    const opts = await memOpts();
    const parent = await createTask(opts.db, '父单', '验收');
    await opts.db.sql`UPDATE tasks SET status=${'blocked'} WHERE id=${parent.id}`;
    await createTask(opts.db, '子单', '验收A', parent.id);
    const base = await boot(opts);
    const r = await (await fetch(`${base}/api/board`)).json();
    expect(Array.isArray(r)).toBe(true);
    expect(r.some((t: any) => t.parent === parent.id)).toBe(true);
    expect(r[0].gates).toHaveProperty('self_check');
  });

  it('GET /api/board：整合判定书随行（最近一份 integration_verdict 事件→integration 字段，板面可见）', async () => {
    const { insertEvent } = await import('../db.js');
    const opts = await memOpts();
    const t = await createTask(opts.db, 'roles.ts 碰撞', '①并集②全绿');
    await insertEvent(opts.db, t.id, 'integration_verdict', {
      strategy: 'union', intents: { base: '主线修 reviewer 解析', branch: '本支修 pm 解析' },
      safety: '逐条对照两单验收：两修正不同函数可共存', verification: '双分支基线绿→并集 pnpm test 全绿', resolution: '取超集',
    });
    const base = await boot(opts);
    const r = await (await fetch(`${base}/api/board`)).json();
    const row = r.find((x: any) => x.id === t.id);
    expect(row.integration).toBeTruthy();
    expect(row.integration.strategy).toBe('union');
    expect(row.integration.intents.base).toContain('reviewer 解析');
    expect(row.integration.verification).toContain('pnpm test');
    // 无判定书的单不碍眼：字段为 null 不炸
    const t2 = await createTask(opts.db, '无冲突单', '验收');
    const r2 = await (await fetch(`${base}/api/board`)).json();
    expect(r2.find((x: any) => x.id === t2.id).integration).toBeNull();
  });

  it('GET /api/agents 与 /api/stats 与 /api/digest：形状齐', async () => {
    const opts = await memOpts();
    const base = await boot(opts);
    const agents = await (await fetch(`${base}/api/agents`)).json();
    expect(agents.some((a: any) => a.slug === 'reviewer')).toBe(true);
    const stats = await (await fetch(`${base}/api/stats`)).json();
    expect(stats).toHaveProperty('agentCards');
    expect(stats).toHaveProperty('heartbeat');
    const digest = await (await fetch(`${base}/api/digest`)).json();
    expect(digest).toHaveProperty('report');
  });
});

it('MCP 全局登记：管理员同站写入，无项目名单；仅新加的 Agent 选择须已启用', async () => {
  const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-mcp-registry-'));
  const secondRepo = mkdtempSync(path.join(tmpdir(), 'hardesk-mcp-registry-'));
  const id = `test-${randomUUID()}`;
  let created = false;
  let app: Server | undefined;
  try {
    mkdirSync(path.join(repo, '.git'));
    const config = { agents: [{ slug: 'planner', name: '规划', role: 'planner', modelRef: 'glm-5.3-flash', mcps: ['old-unregistered'] }] };
    writeFileSync(path.join(repo, 'hardesk.json'), JSON.stringify(config));
    mkdirSync(path.join(secondRepo, '.git'));
    writeFileSync(path.join(secondRepo, 'hardesk.json'), JSON.stringify({ agents: [{ ...config.agents[0], mcps: [] }] }));
    const identity = makeIdentity({ secret: 'test-only-not-a-real-secret-for-mcp' });
    app = await createHardeskServer({
      ...await memOpts(),
      registry: [{ name: 'alpha', repoRoot: repo }, { name: 'beta', repoRoot: secondRepo }],
      identity: {
        ...identity,
        viewer: async headers => {
          const role = headers.get('x-test-role');
          return role ? { id: role, name: role, email: `${role}@example.test`, isAdmin: role === 'admin' } : null;
        },
      },
    });
    const server = app;
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const mcp = '/api/mcp';
    const endpoint = 'https://not-contacted.invalid/mcp';
    const entry = { id, name: 'MCP test', url: endpoint, enabled: true };
    const req = (p: string, method = 'GET', body?: unknown, role = 'admin', origin = base) => fetch(`${base}${p}`, {
      method, headers: { 'x-test-role': role, origin, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const putConfig = (mcps: string[]) => req('/api/p/alpha/config', 'PUT', { agents: [{ ...config.agents[0], mcps }] });

    expect((await req(mcp, 'GET', undefined, '')).status).toBe(401);
    expect((await req('/trpc/mcp', 'GET', undefined, 'member')).status).toBe(403);
    expect((await req(mcp, 'GET', undefined, 'member')).status).toBe(403);
    expect((await req(mcp, 'POST', entry, 'member')).status).toBe(403);
    expect((await req(`${mcp}/${id}`, 'PUT', { name: entry.name, url: entry.url, enabled: false }, 'member')).status).toBe(403);
    for (const action of ['discover', 'approve', 'emergency-disable']) {
      expect((await req(`${mcp}/${id}/${action}`, 'POST', {}, 'member')).status).toBe(403);
      expect((await req(`${mcp}/${id}/${action}`, 'POST', {}, 'admin', 'https://foreign.invalid')).status).toBe(403);
    }
    expect((await req(mcp, 'POST', entry, 'admin', 'https://foreign.invalid')).status).toBe(403);
    expect((await req('/api/p/alpha/mcp')).status).toBe(404);
    expect((await req(mcp, 'GET')).status).toBe(200);
    for (const url of ['ftp://example.test/mcp', 'https://user:secret@example.test/mcp', `${endpoint}?`, `${endpoint}#`]) {
      const bad = await req(mcp, 'POST', { ...entry, url });
      expect(bad.status).toBe(400);
      expect((await bad.text())).not.toContain('user:secret');
    }
    const added = await req(mcp, 'POST', entry);
    expect(added.status).toBe(201);
    created = true;
    expect((await req(mcp, 'POST', entry)).status).toBe(409);
    const view = { ...entry, transport: 'streamable-http' };
    const listed = await (await req(mcp)).json();
    expect(listed.servers.find((s: { id: string }) => s.id === id)).toEqual(view);
    expect((await (await req('/trpc/mcp')).json()).result.data).toEqual(listed);
    expect((await (await req('/trpc/mcp?input=%7B%22project%22%3A%22ignored%22%7D')).json()).result.data).toEqual(listed);

    expect((await putConfig(['old-unregistered', id])).status).toBe(200);
    const beta = (await (await req('/api/p/beta/config')).json()).config;
    expect(beta.agents[0].mcps).toEqual([]); // 共用全局清单，不共享 Agent 选择
    beta.agents[0].mcps = ['blender'];
    expect((await req('/trpc/putConfig', 'POST', { project: 'beta', config: beta })).status).toBe(400);
    beta.agents[0].mcps = [id];
    expect((await req('/trpc/putConfig', 'POST', { project: 'beta', config: beta })).status).toBe(200);
    expect((await putConfig(['old-unregistered', id, 'new-unregistered'])).status).toBe(400);
    const update = { name: 'MCP disabled', url: 'http://not-contacted.invalid/updated', enabled: false };
    expect((await req(`${mcp}/${id}`, 'PUT', update, 'admin', 'https://foreign.invalid')).status).toBe(403);
    expect((await req(`${mcp}/${id}`, 'PUT', update)).status).toBe(200);
    expect((await (await req(mcp)).json()).servers.find((s: { id: string }) => s.id === id)).toEqual({ ...view, ...update });
    expect((await putConfig(['old-unregistered', id])).status).toBe(200);
    expect((await putConfig(['old-unregistered'])).status).toBe(200);
    expect((await putConfig(['old-unregistered', id])).status).toBe(400);
    expect((await (await req('/api/p/alpha/config')).json()).config.agents[0].mcps).toEqual(['old-unregistered']);

    // Without file declarations, the existing DB-backed cards are still in use and can be seeded into the file.
    expect((await req('/api/p/alpha/config', 'PUT', { agents: [] })).status).toBe(200);
    expect((await putConfig(['old-unregistered', 'new-unregistered'])).status).toBe(400);
    expect((await putConfig(['old-unregistered'])).status).toBe(200);
  } finally {
    if (app) await new Promise<void>(resolve => app!.close(() => resolve()));
    if (created) await getIdentitySql()`DELETE FROM public.hardesk_mcp_server WHERE id = ${id}`;
    rmSync(repo, { recursive: true, force: true });
    rmSync(secondRepo, { recursive: true, force: true });
  }
}, 15_000);

describe('serve 操作与守卫', () => {
  it('POST /api/merge/<非 awaiting_merge> → 400 人话', async () => {
    const opts = await memOpts();
    const t = await createTask(opts.db, '示例', '验收'); // intake 状态
    const base = await boot(opts);
    const res = await fetch(`${base}/api/merge/${t.id}`, { method: 'POST' });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain('awaiting_merge');
  });

  it('POST /api/retry-merge/<非待签/升级态> → 400 人话（重试合并≠resume 打回）', async () => {
    const opts = await memOpts();
    const t = await createTask(opts.db, '示例', '验收'); // intake 状态
    const base = await boot(opts);
    const res = await fetch(`${base}/api/retry-merge/${t.id}`, { method: 'POST' });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain('重试合并只适用');
  });

  it('POST /api/resume：escalated 单带 note 打回重做', async () => {
    const opts = await memOpts();
    const t = await createTask(opts.db, '升级单', '验收');
    await transitionTask(opts.db, t.id, 'planning');
    await opts.db.sql`UPDATE tasks SET status=${'escalated'} WHERE id=${t.id}`;
    const base = await boot(opts);
    const res = await fetch(`${base}/api/resume/${t.id}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ note: '定向：只补 X' }) });
    const body = await res.json();
    expect(body.resumed).toBe(t.id);
  });
});

// —— 合并幂等闸（2026-11-13 案：30s+ 合并静默/多端双击竞态）——进行中第二发 409 人话「合并中」，
//    不炸 worktree、不误 P2、base 不动；boardJson 带 merging 瞬态信号（服务端单一稳定源）。
async function greenAwaitingMerge(db: DB, title = '示例'): Promise<string> {
  const t = await createTask(db, title, '验收');
  for (const g of ['self_check', 'rerun', 'review']) {
    await db.sql`INSERT INTO events (task_id, kind, payload, created_at) VALUES (${t.id}, ${'gate_result'}, ${JSON.stringify({ gate: g, passed: true })}, ${new Date().toISOString()})`;
  }
  await db.sql`UPDATE tasks SET status=${'awaiting_merge'} WHERE id=${t.id}`;
  return t.id;
}

/** 真仓+任务分支+慢复验（1.2s）：把合并锁在空中撑出可观测窗口 */
async function mergeRepoWithTask(taskId: string): Promise<string> {
  const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-serve-merge-'));
  const run = (args: string[]) => execP('git', args, { cwd: repo });
  await run(['init', '-b', 'master']);
  await run(['config', 'user.email', 't@t']);
  await run(['config', 'user.name', 't']);
  writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  await run(['add', '-A']);
  await run(['commit', '-m', 'base']);
  await run(['checkout', '-b', `hardesk/${taskId.slice(0, 8)}`]); // taskBranch 用 id8 前缀
  writeFileSync(path.join(repo, 'task.txt'), 'task work\n');
  await run(['add', '-A']);
  await run(['commit', '-m', 'task work']);
  await run(['checkout', 'master']);
  return repo;
}

describe('合并幂等闸（2026-11-13 案）', () => {
  it('POST /api/merge 进行中第二发 → 409 人话「合并中」（不 P2、状态原地、旧 400 契约不回归）', async () => {
    const opts = await memOpts();
    const id = await greenAwaitingMerge(opts.db);
    const base = await boot(opts);
    const release = await acquireMergeLease(opts.db, id); // 模拟另一端正在合并（如 CLI 进程/另一浏览器）
    const res = await fetch(`${base}/api/merge/${id}`, { method: 'POST' });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toContain('合并中');
    await release();
    const task = ((await opts.db.sql`SELECT status FROM tasks WHERE id = ${id}`) as unknown as any[])[0];
    expect(task.status).toBe('awaiting_merge'); // 409 ≠ 合并失败：不动状态
    const esc = ((await opts.db.sql`SELECT COUNT(*)::int c FROM escalations`) as unknown as any[])[0];
    expect(esc.c).toBe(0); // 不误 P2
  });

  it('真并发：同任务两发 REST 同发，一 200 一 409，master 恰一笔合并、无 P2、坞位不互炸', async () => {
    const opts0 = await memOpts();
    const id = await greenAwaitingMerge(opts0.db);
    const repo = await mergeRepoWithTask(id);
    const opts = { ...opts0, cfg: { repoRoot: repo, baseBranch: 'master', checks: ['node -e "setTimeout(()=>{},1200)"'] } };
    const base = await boot(opts);
    const [r1, r2] = await Promise.all([
      fetch(`${base}/api/merge/${id}`, { method: 'POST' }),
      fetch(`${base}/api/merge/${id}`, { method: 'POST' }),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([200, 409]);
    const loser = r1.status === 409 ? r1 : r2;
    expect((await loser.json()).error).toContain('合并中');
    const winner = r1.status === 200 ? r1 : r2;
    const wbody = await winner.json();
    expect(wbody.mergeCommit).toMatch(/^[0-9a-f]{40}$/); // 成功轨返回合并提交号
    // master 恰一笔合并提交（第二发没碰 git）
    const merges = (await execP('git', ['rev-list', '--count', '--merges', 'master'], { cwd: repo })).stdout.trim();
    expect(merges).toBe('1');
    const task = ((await opts.db.sql`SELECT status, merge_commit FROM tasks WHERE id = ${id}`) as unknown as any[])[0];
    expect(task.status).toBe('merged');
    const esc = ((await opts.db.sql`SELECT COUNT(*)::int c FROM escalations`) as unknown as any[])[0];
    expect(esc.c).toBe(0);
  }, 20_000); // 真 git 仓初始化+1.2s 慢复验，全量并发下超默认 5s：显式给足

  it('boardJson 瞬态：租约内任务行带 merging.since（存活秒数锚点）；释放后消失', async () => {
    const opts = await memOpts();
    const t = await createTask(opts.db, '示例', '验收');
    const base = await boot(opts);
    const release = await acquireMergeLease(opts.db, t.id);
    const b1 = await (await fetch(`${base}/api/board`)).json();
    expect(b1.find((x: any) => x.id === t.id).merging?.since).toBeTruthy();
    await release();
    const b2 = await (await fetch(`${base}/api/board`)).json();
    expect(b2.find((x: any) => x.id === t.id).merging).toBeNull();
  });
});

describe('serve ask 选卡泛化与直进件（M12）', () => {
  it('POST /api/ask：slug 缺省问 PM；点名 reviewer 走同一注入；未知 slug 400', async () => {
    const withPm = await memOpts({ overrides: { ask: async () => ({ answer: '一切正常，3 单合入', spawn: {} }) } });
    const base = await boot(withPm);
    const r = await (await fetch(`${base}/api/ask`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ q: '现在什么情况' }) })).json();
    expect(r.answer).toContain('正常');
    const r2 = await (await fetch(`${base}/api/ask`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ q: '为什么打回', slug: 'reviewer' }) })).json();
    expect(r2.answer).toContain('正常'); // fake 注入对任意卡同答
    const bad = await fetch(`${base}/api/ask`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ q: '?', slug: 'no-such-card' }) });
    expect(bad.status).toBe(400);
  });

  it('POST /api/tasks 直进件：标题+硬验收标准 → 落库 intake；缺字段 400', async () => {
    const opts = await memOpts();
    const base = await boot(opts);
    const r = await (await fetch(`${base}/api/tasks`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: '做 X', acceptanceCriteria: '①pnpm test 全绿②不动 Y' }) })).json();
    expect(r.filed).toBeTruthy();
    const filed = ((await opts.db.sql`SELECT title, status FROM tasks WHERE id = ${r.filed}`) as unknown as any[])[0];
    expect(filed.title).toBe('做 X');
    expect(filed.status).toBe('intake');
    const bad = await fetch(`${base}/api/tasks`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: '缺验收' }) });
    expect(bad.status).toBe(400);
  });

  it('未构建前端时 GET / 返回提示语（API 可用性证明）', async () => {
    // dist 是引擎级路径（与本测试 repoRoot 无关）——用 HARDESK_DIST_DIR 指空目录强制「未构建」分支
    const prev = process.env.HARDESK_DIST_DIR;
    process.env.HARDESK_DIST_DIR = '/nonexistent-dist';
    try {
      const opts = await memOpts();
      const base = await boot(opts);
      const res = await fetch(`${base}/`);
      const text = await res.text();
      expect(text).toContain('观察窗');
      const notFound = await fetch(`${base}/api/no-such`);
      expect(notFound.status).toBe(404);
    } finally {
      if (prev === undefined) delete process.env.HARDESK_DIST_DIR;
      else process.env.HARDESK_DIST_DIR = prev;
    }
  });
});

describe('编制与拆解路由（Slice 1，2026-11-05）', () => {
  const GOOD_CONF = {
    harness: 'pi',
    pm: 'planner',
    agents: [{ slug: 'planner', name: '规划', role: 'planner', modelRef: 'glm-5.3-flash' }],
    relations: [],
  };

  function tmpRepo(): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'hardesk-serve-cfg-'));
    mkdirSync(path.join(dir, '.git'), { recursive: true });
    writeFileSync(path.join(dir, 'hardesk.json'), JSON.stringify(GOOD_CONF, null, 2));
    return dir;
  }

  it('GET/PUT /api/config：好配置落盘生效；坏配置 400 不落盘（文件原样）', async () => {
    const repo = tmpRepo();
    const opts = await memOpts({ cfg: { repoRoot: repo, baseBranch: 'master', checks: [] } });
    const base = await boot(opts);
    // GET 原样
    const g = await (await fetch(`${base}/api/config`)).json();
    expect(g.config.pm).toBe('planner');
    // PUT 坏配置（pm 指向幽灵 slug → resolveSlot 预检抛）→ 400 + 文件未动
    const before = readFileSync(path.join(repo, 'hardesk.json'), 'utf8');
    const bad = await fetch(`${base}/api/config`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...GOOD_CONF, pm: 'ghost' }) });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: expect.stringContaining('ghost') });
    expect(readFileSync(path.join(repo, 'hardesk.json'), 'utf8')).toBe(before);
    // PUT 好改（换模型）→ 200 + 落盘 + 再 GET 可见
    const ok = await fetch(`${base}/api/config`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...GOOD_CONF, agents: [{ slug: 'planner', name: '规划', role: 'planner', modelRef: 'glm-5.3' }] }) });
    expect(ok.status).toBe(200);
    const g2 = await (await fetch(`${base}/api/config`)).json();
    expect(g2.config.agents[0].modelRef).toBe('glm-5.3');
  });

  it('GET/POST /api/decompose/:id：读草案→改稿放行建子单；坏 action 400', async () => {
    const opts = await memOpts();
    const parent = await createTask(opts.db, '大任务', '粗验收');
    await opts.db.sql`INSERT INTO events (task_id, kind, payload, created_at) VALUES (${parent.id}, ${'decompose_draft'}, ${JSON.stringify({ reason: '过大', subtasks: [{ title: '子A', acceptanceCriteria: '验收A' }] })}, ${new Date().toISOString()})`;
    await transitionTask(opts.db, parent.id, 'planning');
    await transitionTask(opts.db, parent.id, 'awaiting_decompose');
    const base = await boot(opts);
    // 读草案
    const d = await (await fetch(`${base}/api/decompose/${parent.id}`)).json();
    expect(d.task.status).toBe('awaiting_decompose');
    expect(d.draft.subtasks).toHaveLength(1);
    // 坏 action
    const bad = await fetch(`${base}/api/decompose/${parent.id}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'maybe' }) });
    expect(bad.status).toBe(400);
    // 改稿放行
    const ok = await (await fetch(`${base}/api/decompose/${parent.id}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'approve', subtasks: [{ title: '子A改', acceptanceCriteria: '验收A改' }] }) })).json();
    expect(ok.outcome).toBe('approved');
    const kids = (await opts.db.sql`SELECT title FROM tasks WHERE parent_task_id = ${parent.id}`) as unknown as any[];
    expect(kids.map(k => k.title)).toEqual(['子A改']);
  });
});

describe('工作流画布数据源（Slice 2.7：n8n 同构 + Agent 写入口）', () => {
  it('GET /api/workflow：n8n 同构读取+挂卡联表；坏文件 400 人话', async () => {
    const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-wf-test-'));
    mkdirSync(path.join(repo, '.git'), { recursive: true });
    mkdirSync(path.join(repo, 'workflows'), { recursive: true });
    writeFileSync(path.join(repo, 'hardesk.json'), JSON.stringify({
      agents: [{ slug: 'planner', name: '规划', role: 'planner', modelRef: 'glm-5.3-flash' }],
    }));
    writeFileSync(path.join(repo, 'workflows', 'dev.json'), JSON.stringify({
      name: 'dev',
      nodes: [
        { name: '规划', type: 'hardesk.station.planner', typeVersion: 1, position: [240, 0], parameters: { card: 'planner' } },
        { name: '进件', type: 'hardesk.station.intake', typeVersion: 1, position: [0, 0], parameters: {} },
      ],
      connections: { 进件: { main: [[{ node: '规划', type: 'main', index: 0 }]] } },
    }));
    const opts = await memOpts({ cfg: { repoRoot: repo, baseBranch: 'master', checks: [] } });
    const base = await boot(opts);
    const r = await (await fetch(`${base}/api/workflow`)).json();
    expect(r.name).toBe('dev');
    expect(r.nodes).toHaveLength(2);
    expect(r.nodes.find((n: any) => n.name === '规划').resolvedCard).toMatchObject({ slug: 'planner', model_ref: 'glm-5.3-flash' });
    // 批 B：GET 附后端派生的出口类型表（未声明的给默认出口：进件=触发，其余=传递）
    expect(r.edgeKinds).toMatchObject({
      进件: { '0': { kind: 'trigger', label: null } },
      规划: { '0': { kind: 'flow', label: null } },
    });
    // 坏文件（悬空引用）→ 400 人话
    writeFileSync(path.join(repo, 'workflows', 'dev.json'), JSON.stringify({
      name: 'dev', nodes: [{ name: '进件', type: 'hardesk.station.intake', typeVersion: 1, position: [0, 0], parameters: {} }],
      connections: { 幽灵: { main: [[{ node: '进件' }]] } },
    }));
    const bad = await fetch(`${base}/api/workflow`);
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: expect.stringContaining('源节点不存在') });
  });

  it('PUT /api/workflow：Agent 写入口——好文档落盘；坏文档 400 不落盘；落盘后 GET 即新', async () => {
    const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-wf-put-'));
    mkdirSync(path.join(repo, '.git'), { recursive: true });
    const opts = await memOpts({ cfg: { repoRoot: repo, baseBranch: 'master', checks: [] } });
    const base = await boot(opts);
    const bad = await fetch(`${base}/api/workflow`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
      name: 'dev',
      nodes: [{ type: 'hardesk.station.intake', typeVersion: 1, position: [0, 0], parameters: {} }],
      connections: {},
    }) });
    expect(bad.status).toBe(400);
    // 批 B：校验不过一次回全部问题——errors 逐条，error 仍是人话字符串（老调用方不改）
    expect(await bad.json()).toMatchObject({ error: expect.stringContaining('缺必填字段 name'), errors: [expect.stringContaining('缺必填字段 name')] });
    expect(existsSync(path.join(repo, 'workflows', 'dev.json'))).toBe(false);
    const good = await fetch(`${base}/api/workflow`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
      name: 'dev',
      nodes: [
        { name: '进件', type: 'hardesk.station.intake', typeVersion: 1, position: [10, 20], parameters: {} },
        { name: '完成', type: 'hardesk.station.done', typeVersion: 1, position: [300, 20], parameters: {} },
      ],
      connections: { 进件: { main: [[{ node: '完成', type: 'main', index: 0 }]] } },
    }) });
    expect(good.status).toBe(200);
    const after = await (await fetch(`${base}/api/workflow`)).json();
    expect(after.nodes.map((n: any) => n.name)).toEqual(['进件', '完成']);
    expect(after.nodes[0].position).toEqual([10, 20]);
  });

  it('POST /api/workflow/validate：只校验不落盘——好文档 200 ok；坏文档 400 人话；workflows/ 目录都不建', async () => {
    const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-wf-validate-'));
    mkdirSync(path.join(repo, '.git'), { recursive: true });
    const opts = await memOpts({ cfg: { repoRoot: repo, baseBranch: 'master', checks: [] } });
    const base = await boot(opts);
    const post = (doc: unknown) => fetch(`${base}/api/workflow/validate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(doc) });
    const good = await post({
      name: 'dev',
      nodes: [
        { name: '进件', type: 'hardesk.station.intake', typeVersion: 1, position: [0, 0], parameters: {} },
        { name: '完成', type: 'hardesk.station.done', typeVersion: 1, position: [300, 0], parameters: {} },
      ],
      connections: { 进件: { main: [[{ node: '完成', type: 'main', index: 0 }]] } },
    });
    expect(good.status).toBe(200);
    expect(await good.json()).toMatchObject({ ok: true });
    // 好文档也不落盘：连 workflows/ 目录都不该出现（预检不是写入口）
    expect(existsSync(path.join(repo, 'workflows'))).toBe(false);
    // 坏文档：与 PUT 同款人话（缺必填字段 name）
    const bad = await post({
      name: 'dev',
      nodes: [{ type: 'hardesk.station.intake', typeVersion: 1, position: [0, 0], parameters: {} }],
      connections: {},
    });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: expect.stringContaining('缺必填字段 name') });
    expect(existsSync(path.join(repo, 'workflows'))).toBe(false);
  });

  it('批 B：类型化出口——GET 附 edgeKinds；多处问题一次回全（errors 逐条，error 连成一串），validate 与 PUT 同款', async () => {
    const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-wf-kinds-'));
    mkdirSync(path.join(repo, '.git'), { recursive: true });
    const opts = await memOpts({ cfg: { repoRoot: repo, baseBranch: 'master', checks: [] } });
    const base = await boot(opts);
    const doc: any = {
      name: 'dev',
      nodes: [
        { name: '进件', type: 'hardesk.station.intake', typeVersion: 1, position: [0, 0], parameters: {} },
        { name: '施工', type: 'hardesk.station.implementer', typeVersion: 1, position: [240, 0], parameters: {} },
        { name: '评审', type: 'hardesk.station.reviewer', typeVersion: 1, position: [480, 0], parameters: { outputs: ['pass', 'reject:打回'] } },
      ],
      connections: {
        进件: { main: [[{ node: '施工', type: 'main', index: 0 }]] },
        施工: { main: [[{ node: '评审', type: 'main', index: 0 }]] },
        评审: { main: [[{ node: '完成', type: 'main', index: 0 }], [{ node: '施工', type: 'main', index: 0 }]] },
      },
    };
    const send = (method: string) =>
      fetch(`${base}/api/workflow${method === 'POST' ? '/validate' : ''}`, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(doc) });
    const res = await send('POST');
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.errors).toEqual([
      expect.stringMatching(/「pass」 不是可用的出口类型/),
      expect.stringMatching(/引用不存在的节点：「完成」/),
    ]);
    expect(body.error).toBe(body.errors.join('；'));
    expect((await (await send('PUT')).json()).errors).toEqual(body.errors); // PUT 同款回包，且不落盘
    expect(existsSync(path.join(repo, 'workflows'))).toBe(false);
    // 修好（旧标签改类型化、悬空目标改指施工）→ 落盘后 GET 带出口类型表
    doc.nodes[2].parameters.outputs = ['flow:通过', 'reject:打回'];
    doc.connections['评审'].main[0] = [{ node: '施工', type: 'main', index: 0 }];
    expect((await send('PUT')).status).toBe(200);
    const after = await (await fetch(`${base}/api/workflow`)).json();
    expect(after.edgeKinds).toEqual({
      进件: { '0': { kind: 'trigger', label: null } },
      施工: { '0': { kind: 'flow', label: null } },
      评审: { '0': { kind: 'flow', label: '通过' }, '1': { kind: 'reject', label: '打回' } },
    });
  });

  // 批 D 保存守卫（2026-11-25）：在途单（非终态、workflow 缺省=dev）停着的工位不许被这次保存删/改名；
  // 终态单、别的管线（workflow≠本文件）与旧档就没有的既有孤儿都不当新阻塞。校验错误原样保留（守卫在其后）。
  it('批 D 保存守卫：在途单停着的工位被删/改名 → 400 人话不落盘；保留该工位 → 放行', async () => {
    const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-wf-guard-'));
    mkdirSync(path.join(repo, '.git'), { recursive: true });
    mkdirSync(path.join(repo, 'workflows'), { recursive: true });
    const devDoc = {
      name: 'dev',
      nodes: [
        { name: '进件', type: 'hardesk.station.intake', typeVersion: 1, position: [0, 0], parameters: {} },
        { name: '施工', type: 'hardesk.station.implementer', typeVersion: 1, position: [240, 0], parameters: {} },
        { name: '完成', type: 'hardesk.station.done', typeVersion: 1, position: [480, 0], parameters: {} },
      ],
      connections: {
        进件: { main: [[{ node: '施工', type: 'main', index: 0 }]] },
        施工: { main: [[{ node: '完成', type: 'main', index: 0 }]] },
      },
    };
    writeFileSync(path.join(repo, 'workflows', 'dev.json'), JSON.stringify(devDoc));
    const opts = await memOpts({ cfg: { repoRoot: repo, baseBranch: 'master', checks: [] } });
    // 引用集：本单（workflow NULL=dev 停施工）｜既有孤儿（幽灵，旧档没有）｜别线单（workflow=copy）｜终态单（merged 停施工）
    const live = await createTask(opts.db, '在途单', '验收');
    await opts.db.sql`UPDATE tasks SET status=${'implementing'}, station=${'施工'} WHERE id=${live.id}`;
    const orphan = await createTask(opts.db, '孤儿单', '验收');
    await opts.db.sql`UPDATE tasks SET status=${'implementing'}, station=${'幽灵'} WHERE id=${orphan.id}`;
    const copy = await createTask(opts.db, '别线单', '验收');
    await opts.db.sql`UPDATE tasks SET status=${'implementing'}, station=${'施工'}, workflow=${'copy'} WHERE id=${copy.id}`;
    const merged = await createTask(opts.db, '已合单', '验收');
    await opts.db.sql`UPDATE tasks SET status=${'merged'}, station=${'施工'} WHERE id=${merged.id}`;
    const base = await boot(opts);
    const put = (doc: unknown) => fetch(`${base}/api/workflow`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(doc) });
    // 删施工：只有 dev 线在途单挡——孤儿/别线/终态都不算
    const removed = {
      name: 'dev',
      nodes: [devDoc.nodes[0], devDoc.nodes[2]],
      connections: { 进件: { main: [[{ node: '完成', type: 'main', index: 0 }]] } },
    };
    const blocked = await put(removed);
    expect(blocked.status).toBe(400);
    const body = await blocked.json();
    expect(body.errors).toEqual([expect.stringMatching(/^工位「施工」.*在途单/)]);
    expect(body.error).toContain(live.id.slice(0, 8)); // 点名在途单短号
    // 不落盘：旧档原样（文件零接触）
    expect(readFileSync(path.join(repo, 'workflows', 'dev.json'), 'utf8')).toContain('施工');
    // 改名同罪：节点与连线一起改名（文档本身合法），旧名从档里消失照样拦
    const renamed = {
      ...devDoc,
      nodes: [devDoc.nodes[0], { ...devDoc.nodes[1], name: '施工2' }, devDoc.nodes[2]],
      connections: { 进件: { main: [[{ node: '施工2', type: 'main', index: 0 }]] }, 施工2: { main: [[{ node: '完成', type: 'main', index: 0 }]] } },
    };
    const ren = await put(renamed);
    expect(ren.status).toBe(400);
    expect((await ren.json()).error).toContain('「施工」');
    // 保留施工 → 放行落盘，GET 即新
    expect((await put(devDoc)).status).toBe(200);
    expect((await (await fetch(`${base}/api/workflow`)).json()).nodes.map((n: any) => n.name)).toEqual(['进件', '施工', '完成']);
  });

  it('批 D 保存守卫：station 清空（legacy 回退）后不再拦；合同校验错误仍原样先报（守卫不越位）', async () => {
    const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-wf-guard2-'));
    mkdirSync(path.join(repo, '.git'), { recursive: true });
    mkdirSync(path.join(repo, 'workflows'), { recursive: true });
    const devDoc = {
      name: 'dev',
      nodes: [
        { name: '进件', type: 'hardesk.station.intake', typeVersion: 1, position: [0, 0], parameters: {} },
        { name: '施工', type: 'hardesk.station.implementer', typeVersion: 1, position: [240, 0], parameters: {} },
        { name: '完成', type: 'hardesk.station.done', typeVersion: 1, position: [480, 0], parameters: {} },
      ],
      connections: {
        进件: { main: [[{ node: '施工', type: 'main', index: 0 }]] },
        施工: { main: [[{ node: '完成', type: 'main', index: 0 }]] },
      },
    };
    writeFileSync(path.join(repo, 'workflows', 'dev.json'), JSON.stringify(devDoc));
    const opts = await memOpts({ cfg: { repoRoot: repo, baseBranch: 'master', checks: [] } });
    const t = await createTask(opts.db, '在途单', '验收');
    await opts.db.sql`UPDATE tasks SET status=${'implementing'}, station=${'施工'} WHERE id=${t.id}`;
    const base = await boot(opts);
    const put = (doc: unknown) => fetch(`${base}/api/workflow`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(doc) });
    // 结构坏文档：合同校验错误原样先报（守卫不越位，error 形状与批 B 一致）
    const invalid = await put({ name: 'dev', nodes: [{ type: 'hardesk.station.intake', typeVersion: 1, position: [0, 0], parameters: {} }], connections: {} });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: expect.stringContaining('缺必填字段 name') });
    // 在途单回 legacy（station 清空）→ 删施工放行：引用没了守卫就不管
    await opts.db.sql`UPDATE tasks SET station=${null} WHERE id=${t.id}`;
    const removed = {
      name: 'dev',
      nodes: [devDoc.nodes[0], devDoc.nodes[2]],
      connections: { 进件: { main: [[{ node: '完成', type: 'main', index: 0 }]] } },
    };
    expect((await put(removed)).status).toBe(200);
  });
});


describe('成本对比与技能显形（Slice 3.5）', () => {
  it('GET /api/ops/insights：credit 两档加权（÷1.5 zcode/÷1.0 pi）+ score 均值', async () => {
    const opts = await memOpts();
    await recordOp(opts.db, 't1', 'implement', { input: 1500, output: 0 }, { harness: 'zcode', score: 4 });
    await recordOp(opts.db, 't1', 'plan', { input: 1000, output: 500 }, { harness: 'pi', modelRef: 'glm-5.3-flash', score: 2 });
    const base = await boot(opts);
    const r = await (await fetch(`${base}/api/ops/insights`)).json();
    const impl = r.rows.find((x: any) => x.stage === 'implement');
    expect(impl.credits).toBe(1000); // 1500 ÷ 1.5
    expect(impl.avgScore).toBe(4);
    const plan = r.rows.find((x: any) => x.stage === 'plan');
    expect(plan.credits).toBe(1500); // (1000+500) ÷ 1.0
    expect(plan.model).toBe('glm-5.3-flash');
    expect(r.creditsTotal).toBe(2500);
  });

  it('board 行带最近工位技能（cost 事件 skills 载荷）', async () => {
    const opts = await memOpts();
    const t = await createTask(opts.db, '带技能单', '验收');
    await recordOp(opts.db, t.id, 'implement', { input: 10, output: 10 }, { harness: 'zcode', skills: ['tdd-red-green', 'copywriting'] });
    const base = await boot(opts);
    const b = await (await fetch(`${base}/api/board`)).json();
    expect(b.find((x: any) => x.id === t.id).skills).toEqual(['tdd-red-green', 'copywriting']);
  });

  it('stats 出 projectName（无桥=兜底目录名）与 credits24h', async () => {
    const opts = await memOpts();
    await recordOp(opts.db, 't1', 'pm', { input: 150, output: 0 }, { harness: 'zcode' });
    const base = await boot(opts);
    const s = await (await fetch(`${base}/api/stats`)).json();
    expect(s.projectName).toBe('nonexistent'); // path.basename('/nonexistent')
    expect(s.credits24h).toBe(100); // 150 ÷ 1.5
  });
});

// —— 桥退役统一轨：板面/总览不再区分来源，外部指针不外露；存量桥单照常本地签字合并 ——
describe('板面统一轨（桥退役）', () => {
  it('GET /api/board：legacy plane 行与本地行同形——无 project 判别字段、无 external_ref 泄露', async () => {
    const opts = await memOpts();
    const legacy = await createTask(opts.db, '旧桥进件单', '验收');
    await opts.db.sql`UPDATE tasks SET external_ref=${'plane:legacy-i1'} WHERE id=${legacy.id}`; // 存量行：来源指针留在库里
    await opts.db.sql`UPDATE tasks SET status=${'blocked'} WHERE id=${legacy.id}`;
    await createTask(opts.db, '本地子单', '验收A', legacy.id);
    const local = await createTask(opts.db, '本地根单', '验收');
    const base = await boot(opts);
    const rows = await (await fetch(`${base}/api/board`)).json();
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row).not.toHaveProperty('project'); // 来源判别字段已删（统一轨）
      expect(row).not.toHaveProperty('external_ref'); // 外部指针是库内溯源位，不上面板
    }
    expect(JSON.stringify(rows)).not.toContain('plane:'); // 深层也无泄露
    // 本地父子挂接照常（统一轨不动看板结构语义）
    expect(rows.some((r: any) => r.parent === legacy.id)).toBe(true);
    expect(rows.some((r: any) => r.id === local.id)).toBe(true);
  });

  it('GET /api/stats：bridgeLastTick 字段已删；projectName=仓目录名', async () => {
    const opts = await memOpts();
    await opts.db.sql`INSERT INTO settings (key, value) VALUES (${'bridge:lastTick'}, ${'2026-11-20T00:00:00.000Z'})`; // 存量桥心跳行
    const base = await boot(opts);
    const s = await (await fetch(`${base}/api/stats`)).json();
    expect(s).not.toHaveProperty('bridgeLastTick');
    expect(s.projectName).toBe('nonexistent'); // path.basename('/nonexistent')
  });

  it('历史本地签字合并：存量 plane 行三闸绿后 POST /api/merge → 200 落 merged + merge_sign 审计（复用认证夹具）', async () => {
    const opts0 = await memOpts();
    const id = await greenAwaitingMerge(opts0.db, '旧桥单收尾');
    await opts0.db.sql`UPDATE tasks SET external_ref=${'plane:legacy-i2'} WHERE id=${id}`; // 存量桥进件行——本地签字轨照常受理
    const repo = await mergeRepoWithTask(id);
    const opts = { ...opts0, cfg: { repoRoot: repo, baseBranch: 'master', checks: ['node -e "0"'] } };
    const base = await boot(opts);
    const res = await fetch(`${base}/api/merge/${id}`, { method: 'POST' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.mergeCommit).toMatch(/^[0-9a-f]{40}$/);
    const task = ((await opts.db.sql`SELECT status FROM tasks WHERE id = ${id}`) as unknown as any[])[0];
    expect(task.status).toBe('merged');
    // 签字审计：human_decision merge_sign（REST 轨带会话身份——serve-fixture 的 test-operator）
    const audits = (await opts.db.sql`SELECT payload FROM events WHERE task_id = ${id} AND kind = 'human_decision'`) as unknown as any[];
    const sign = audits.map(a => JSON.parse(a.payload)).find((p: any) => p.action === 'merge_sign');
    expect(sign).toBeTruthy();
    expect(sign.userId).toBe('test-operator');
  }, 20_000);
});

// —— registry 纯函数（Slice 7 探针地基）：normalizeOpenAIBaseURL（OpenAI 兼容根归一）+
// readProjectHarnessConfig（项目 hardesk.json harnesses[harness] 节读取——provider config mismatch 修复的核）。
describe('registry 纯函数：normalizeOpenAIBaseURL / readProjectHarnessConfig', () => {
  it('normalizeOpenAIBaseURL：裸根补 /v1；已带不重复；自定义版本根（/v2 /v4…）保留；尾斜杠清掉', async () => {
    const { normalizeOpenAIBaseURL } = await import('../harness/registry.js');
    expect(normalizeOpenAIBaseURL('https://api.deepseek.com')).toBe('https://api.deepseek.com/v1');
    expect(normalizeOpenAIBaseURL('https://api.deepseek.com/')).toBe('https://api.deepseek.com/v1');
    expect(normalizeOpenAIBaseURL('https://api.deepseek.com/v1')).toBe('https://api.deepseek.com/v1');
    expect(normalizeOpenAIBaseURL('https://api.deepseek.com/v1/')).toBe('https://api.deepseek.com/v1');
    expect(normalizeOpenAIBaseURL('https://open.bigmodel.cn/api/paas/v4')).toBe('https://open.bigmodel.cn/api/paas/v4'); // 自定义版本根不叠 /v1
    expect(normalizeOpenAIBaseURL('http://127.0.0.1:8787')).toBe('http://127.0.0.1:8787/v1');
  });

  it('readProjectHarnessConfig：读 hardesk.json 的 harnesses[harness] 节并浅合并默认；无文件走默认；未知 harness 空 providers', async () => {
    const { readProjectHarnessConfig, DEFAULT_HARNESS_CONFIGS } = await import('../harness/registry.js');
    const dir = mkdtempSync(path.join(tmpdir(), 'hardesk-reg-cfg-'));
    writeFileSync(path.join(dir, 'hardesk.json'), JSON.stringify({ harnesses: { pi: { providers: { zhipu: { baseURL: 'http://127.0.0.1:9/v1' } } } } }));
    const cfg = readProjectHarnessConfig(dir, 'pi');
    expect(cfg.providers.zhipu?.baseURL).toBe('http://127.0.0.1:9/v1'); // 项目覆盖（mismatch 修复前整张 harnesses 映射被误喂 resolveHarnessConfig，覆盖恒失效）
    expect(cfg.providers.zhipu?.apiKeyEnv).toBe(DEFAULT_HARNESS_CONFIGS.pi.providers.zhipu.apiKeyEnv); // 浅合并：没写的字段留默认
    expect(cfg.providers.zhipu?.models).toEqual(DEFAULT_HARNESS_CONFIGS.pi.providers.zhipu.models);
    const empty = mkdtempSync(path.join(tmpdir(), 'hardesk-reg-empty-'));
    expect(readProjectHarnessConfig(empty, 'pi')).toEqual(DEFAULT_HARNESS_CONFIGS.pi); // 无文件=默认
    expect(readProjectHarnessConfig(empty, 'no-such-harness')).toEqual({ providers: {} }); // 未知 harness=空
  });
});

// —— harness 设置页与探针（REST 面，本地假上游）：项目 harnesses 覆盖可见 + 探针只打 127.0.0.1 假上游
// + 表单假 key 先测后存 + HTML 不算 connected + resolveProbeKey 守卫不回归。
// 铁律：vault 指到不存在的临时路径（不读真凭据）、假 key 只进本地假上游、零外联。
describe('harness 设置页与探针（REST，本地假上游）', () => {
  const DUMMY = 'dummy-key-123';
  let credPrev: string | undefined;
  let probeEnvPrev: string | undefined;

  beforeAll(() => {
    credPrev = process.env.HARDESK_CREDENTIALS;
    process.env.HARDESK_CREDENTIALS = path.join(tmpdir(), 'hardesk-probe-test-credentials.json'); // 不存在=空 vault：绝不读写真凭据
    probeEnvPrev = process.env.HARDESK_PROBE_TEST_KEY;
    delete process.env.HARDESK_PROBE_TEST_KEY; // storedKey=undefined：探针只认表单假 key
  });
  afterAll(() => {
    if (credPrev === undefined) delete process.env.HARDESK_CREDENTIALS; else process.env.HARDESK_CREDENTIALS = credPrev;
    if (probeEnvPrev !== undefined) process.env.HARDESK_PROBE_TEST_KEY = probeEnvPrev;
  });

  function tmpHarnessRepo(baseURL: string, provider = 'zhipu', apiKeyEnv = 'HARDESK_GLM_KEY'): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'hardesk-harness-rest-'));
    mkdirSync(path.join(dir, '.git'), { recursive: true });
    writeFileSync(path.join(dir, 'hardesk.json'), JSON.stringify({
      harnesses: { pi: { providers: { [provider]: { apiKeyEnv, baseURL, models: ['probe-a', 'probe-b'] } } } },
    }, null, 2));
    return dir;
  }

  /** 本地假上游：'models'=只认精确 GET /v1/models 回 OpenAI 兼容清单（其余 404，钉死归一后的路径）；
   *  'html'=一律 200 HTML（网关欢迎页——非模型清单绝不算 connected）。 */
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

  it('GET /api/harness/list：项目 hardesk.json 的 harnesses[harness] 覆盖默认（改过的 baseURL/models 可见）', async () => {
    const repo = tmpHarnessRepo('http://127.0.0.1:9'); // 端口 9（discard）：list 不发请求，仅验形状
    const opts = await memOpts({ cfg: { repoRoot: repo, baseBranch: 'master', checks: [] } });
    const base = await boot(opts);
    const r = await (await fetch(`${base}/api/harness/list`)).json();
    const zhipu = r.harnesses.find((h: any) => h.name === 'pi').providers.find((p: any) => p.name === 'zhipu');
    expect(zhipu.baseURL).toBe('http://127.0.0.1:9'); // mismatch 修复前这里显示 bigmodel 默认值
    expect(zhipu.models).toEqual(['probe-a', 'probe-b']);
  });

  it('POST /api/harness/probe：本地 OpenAI 兼容上游 + 表单假 key → connected 带模型（项目覆盖 baseURL 生效，裸根补 /v1）', async () => {
    const up = fakeUpstream('models');
    const port = await listenUpstream(up.server);
    try {
      const repo = tmpHarnessRepo(`http://127.0.0.1:${port}`, 'local', 'HARDESK_PROBE_TEST_KEY'); // provider 只存在于项目配置：读到即证明 mismatch 修复
      const opts = await memOpts({ cfg: { repoRoot: repo, baseBranch: 'master', checks: [] } });
      const base = await boot(opts);
      const r = await (await fetch(`${base}/api/harness/probe`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ harness: 'pi', provider: 'local', apiKey: DUMMY }) })).json();
      expect(r.status).toBe('connected');
      expect(r.models).toEqual(['probe-a', 'probe-b']);
      expect(up.hits.some(h => h.url === '/v1/models' && h.auth === `Bearer ${DUMMY}`)).toBe(true); // 假 key 只进本地假上游
    } finally { up.server.close(); }
  });

  it('POST /api/harness/probe：baseURL 已带 /v1 不重复叠加（仍打精确 /v1/models）', async () => {
    const up = fakeUpstream('models');
    const port = await listenUpstream(up.server);
    try {
      const repo = tmpHarnessRepo(`http://127.0.0.1:${port}/v1`, 'local', 'HARDESK_PROBE_TEST_KEY');
      const opts = await memOpts({ cfg: { repoRoot: repo, baseBranch: 'master', checks: [] } });
      const base = await boot(opts);
      const r = await (await fetch(`${base}/api/harness/probe`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ harness: 'pi', provider: 'local', apiKey: DUMMY }) })).json();
      expect(r.status).toBe('connected');
      expect(r.models).toEqual(['probe-a', 'probe-b']);
    } finally { up.server.close(); }
  });

  it('POST /api/harness/probe：上游 200 回 HTML（非模型清单）→ 不算 connected（unreachable 人话）', async () => {
    const up = fakeUpstream('html');
    const port = await listenUpstream(up.server);
    try {
      const repo = tmpHarnessRepo(`http://127.0.0.1:${port}`, 'local', 'HARDESK_PROBE_TEST_KEY');
      const opts = await memOpts({ cfg: { repoRoot: repo, baseBranch: 'master', checks: [] } });
      const base = await boot(opts);
      const r = await (await fetch(`${base}/api/harness/probe`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ harness: 'pi', provider: 'local', apiKey: DUMMY }) })).json();
      expect(r.status).toBe('unreachable'); // HTML 欢迎页 200 也绝不报 connected
      expect(r.detail).toBeTruthy();
    } finally { up.server.close(); }
  });

  it('POST /api/harness/probe：换 baseURL 不带 key → auth_error 且零外发（resolveProbeKey 守卫不回归）', async () => {
    const up = fakeUpstream('models');
    const port = await listenUpstream(up.server);
    try {
      const repo = tmpHarnessRepo(`http://127.0.0.1:${port}`, 'local', 'HARDESK_PROBE_TEST_KEY');
      const opts = await memOpts({ cfg: { repoRoot: repo, baseBranch: 'master', checks: [] } });
      const base = await boot(opts);
      const r = await (await fetch(`${base}/api/harness/probe`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ harness: 'pi', provider: 'local', baseURL: 'http://127.0.0.1:1' }) })).json();
      expect(r.status).toBe('auth_error'); // 无 stored key、无表单 key → 人话拒绝
      expect(up.hits).toHaveLength(0); // 一发都没发（key 绝不发往未保存的地址）
    } finally { up.server.close(); }
  });
});

// 观察窗 serve（M5a）测试：只读数据面形状 / merge 守卫 / ask 选卡泛化（fake harness）/ 直进件 / 静态托管回退 /
// 保留的 REST 文件合同（工作流 4 条、hardesk.json 2 条）。
// 批 5 REST 收口：业务数据面经 createCaller（boot().c）；base 只给仍在 REST 的文件合同与静态托管用。
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import { eq } from 'drizzle-orm';
import { openDb, syncAgentCards, DB, recordOp, getTask, insertEvent, listEvents } from '../db.js';
import { createTask, transitionTask } from '../engine.js';
import { acquireMergeLease } from '../merge-lock.js';
import { callerOf, createTestServer, rest } from './serve-fixture.js';
import { countRows, patchTask, taskField } from './db-fixture.js';
import { makeIdentity } from '../auth.js';
import { createHardeskServer } from '../serve.js';
import { shutdownPool } from '../db/pg.js';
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
/** 起服：c=夹具管理员的 createCaller（业务数据面）；base 只给仍在 REST 上的文件合同与静态托管用 */
async function boot(opts: any) {
  const s = await createTestServer(opts);
  servers.push(s);
  await new Promise<void>(r => s.listen(0, '127.0.0.1', () => r()));
  const addr = s.address() as { port: number };
  return { s, c: callerOf(s), base: `http://127.0.0.1:${addr.port}` };
}

afterAll(async () => {
  for (const s of servers) s.close();
  await shutdownPool();
});

describe('tRPC 只读数据面', () => {
  it('board：任务数组含三闸与父子字段', async () => {
    const opts = await memOpts();
    const parent = await createTask(opts.db, '父单', '验收');
    await patchTask(opts.db, parent.id, { status: 'blocked' });
    await createTask(opts.db, '子单', '验收A', parent.id);
    const { c } = await boot(opts);
    const r = await c.board();
    expect(Array.isArray(r)).toBe(true);
    expect(r.some((t: any) => t.parent === parent.id)).toBe(true);
    expect(r[0].gates).toHaveProperty('self_check');
  });

  it('board：整合判定书随行（最近一份 integration_verdict 事件→integration 字段，板面可见）', async () => {
    const { insertEvent } = await import('../db.js');
    const opts = await memOpts();
    const t = await createTask(opts.db, 'roles.ts 碰撞', '①并集②全绿');
    await insertEvent(opts.db, t.id, 'integration_verdict', {
      strategy: 'union', intents: { base: '主线修 reviewer 解析', branch: '本支修 pm 解析' },
      safety: '逐条对照两单验收：两修正不同函数可共存', verification: '双分支基线绿→并集 pnpm test 全绿', resolution: '取超集',
    });
    const { c } = await boot(opts);
    const r = await c.board();
    const row = r.find((x: any) => x.id === t.id)!;
    expect(row.integration).toBeTruthy();
    expect(row.integration!.strategy).toBe('union');
    expect(row.integration!.intents.base).toContain('reviewer 解析');
    expect(row.integration!.verification).toContain('pnpm test');
    // 无判定书的单不碍眼：字段为 null 不炸
    const t2 = await createTask(opts.db, '无冲突单', '验收');
    const r2 = await c.board();
    expect(r2.find((x: any) => x.id === t2.id)!.integration).toBeNull();
  });

  it('agents 与 stats 与 digest：形状齐', async () => {
    const opts = await memOpts();
    const { c } = await boot(opts);
    const agents = await c.agents();
    expect(agents.some((a: any) => a.slug === 'reviewer')).toBe(true);
    const stats = await c.stats();
    expect(stats).toHaveProperty('agentCards');
    expect(stats).toHaveProperty('heartbeat');
    const digest = await c.digest();
    expect(digest).toHaveProperty('report');
  });
});

it('MCP 登记归项目：管理员按项目写入、成员 403；两个项目各一份清单、互不可见；仅新加的 Agent 选择须已启用', async () => {
  const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-mcp-registry-'));
  const secondRepo = mkdtempSync(path.join(tmpdir(), 'hardesk-mcp-registry-'));
  const id = `test-${randomUUID()}`;
  let created = false;
  let app: Server | undefined;
  try {
    mkdirSync(path.join(repo, '.git'));
    // 起服对每个注册仓跑 resolveCfg：卡声明的模型必须在项目自己的供应商列表里（内置缺省厂商已删）
    const harnesses = { pi: { providers: { test: { apiKeyEnv: 'TEST_PROVIDER_KEY', baseURL: 'http://127.0.0.1:9/v1', models: ['glm-5.3-flash'] } } } };
    const config = { agents: [{ slug: 'planner', name: '规划', role: 'planner', modelRef: 'glm-5.3-flash', mcps: ['old-unregistered'] }], harnesses };
    writeFileSync(path.join(repo, 'hardesk.json'), JSON.stringify(config));
    mkdirSync(path.join(secondRepo, '.git'));
    writeFileSync(path.join(secondRepo, 'hardesk.json'), JSON.stringify({ agents: [{ ...config.agents[0], mcps: [] }], harnesses }));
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
    const viewerOf = (role: string | null) => (role ? { id: role, name: role, email: `${role}@example.test`, isAdmin: role === 'admin' } : null);
    const c = callerOf(server, viewerOf('admin'));
    const member = callerOf(server, viewerOf('member'));
    const endpoint = 'https://not-contacted.invalid/mcp';
    const entry = { id, name: 'MCP test', url: endpoint, enabled: true };
    const putConfig = (mcps: string[]) => rest(c.putConfig({ project: 'alpha', config: { agents: [{ ...config.agents[0], mcps }], harnesses } }));

    // 闸：未登录 401、成员 403（项目级 manage）——清单与五个写操作同一道闸；跨站拒绝见 http-surface.test.ts
    expect((await rest(callerOf(server, null).mcp({ project: 'alpha' }))).status).toBe(401);
    expect((await rest(member.mcp({ project: 'alpha' }))).status).toBe(403);
    expect((await rest(member.mcpCreate({ project: 'alpha', body: entry }))).status).toBe(403);
    expect((await rest(member.mcpUpdate({ project: 'alpha', id, body: { name: entry.name, url: entry.url, enabled: false } }))).status).toBe(403);
    for (const [proc, input] of [['mcpDiscover', { id }], ['mcpApprove', { id, body: {} }], ['mcpEmergencyDisable', { id }]] as const) {
      expect((await rest((member as any)[proc]({ project: 'alpha', ...input }))).status).toBe(403);
    }
    // 登记归项目：不带项目名直接被人话拒掉
    expect((await rest(c.mcp())).status).toBe(400);
    for (const url of ['ftp://example.test/mcp', 'https://user:secret@example.test/mcp', `${endpoint}?`, `${endpoint}#`]) {
      const bad = await rest(c.mcpCreate({ project: 'alpha', body: { ...entry, url } }));
      expect(bad.status).toBe(400);
      expect(JSON.stringify(await bad.json())).not.toContain('user:secret');
    }
    const added = await rest(c.mcpCreate({ project: 'alpha', body: entry }));
    expect(added.status).toBe(200);
    created = true;
    expect((await rest(c.mcpCreate({ project: 'alpha', body: entry }))).status).toBe(409);
    const view = { ...entry, transport: 'streamable-http' };
    const listed = await c.mcp({ project: 'alpha' });
    expect(listed.servers.find((s: { id: string }) => s.id === id)).toEqual(view);
    // 两个项目各一份清单：alpha 登记的，beta 看不见；不存在的项目名被人话拒掉
    expect((await c.mcp({ project: 'beta' })).servers.some((s: { id: string }) => s.id === id)).toBe(false);
    expect((await rest(c.mcp({ project: 'ignored' }))).status).toBe(400);

    expect((await putConfig(['old-unregistered', id])).status).toBe(200);
    const beta = (await c.config({ project: 'beta' })).config;
    const betaCard = beta.agents![0]!;
    expect(betaCard.mcps).toEqual([]); // Agent 选择各归各的项目
    betaCard.mcps = ['blender'];
    expect((await rest(c.putConfig({ project: 'beta', config: beta }))).status).toBe(400);
    betaCard.mcps = [id];
    // beta 还没登记这台：引用被拦；在 beta 自己的清单里登记了才放行
    expect((await rest(c.putConfig({ project: 'beta', config: beta }))).status).toBe(400);
    expect((await rest(c.mcpCreate({ project: 'beta', body: entry }))).status).toBe(200);
    expect((await rest(c.putConfig({ project: 'beta', config: beta }))).status).toBe(200);
    expect((await putConfig(['old-unregistered', id, 'new-unregistered'])).status).toBe(400);
    const update = { name: 'MCP disabled', url: 'http://not-contacted.invalid/updated', enabled: false };
    expect((await rest(c.mcpUpdate({ project: 'alpha', id, body: update }))).status).toBe(200);
    expect((await c.mcp({ project: 'alpha' })).servers.find((s: { id: string }) => s.id === id)).toEqual({ ...view, ...update });
    // beta 的那一份不受 alpha 改动的影响
    expect((await c.mcp({ project: 'beta' })).servers.find((s: { id: string }) => s.id === id)).toEqual(view);
    expect((await putConfig(['old-unregistered', id])).status).toBe(200);
    expect((await putConfig(['old-unregistered'])).status).toBe(200);
    expect((await putConfig(['old-unregistered', id])).status).toBe(400);
    expect((await c.config({ project: 'alpha' })).config.agents![0]!.mcps).toEqual(['old-unregistered']);

    // Without file declarations, the existing DB-backed cards are still in use and can be seeded into the file.
    expect((await rest(c.putConfig({ project: 'alpha', config: { agents: [], harnesses } }))).status).toBe(200);
    expect((await putConfig(['old-unregistered', 'new-unregistered'])).status).toBe(400);
    expect((await putConfig(['old-unregistered'])).status).toBe(200);
  } finally {
    if (app) await new Promise<void>(resolve => app!.close(() => resolve()));
    // MCP 登记表已项目化（2026-12-20）：行落在各项目 schema 的 mcp_server，两个仓各清各的
    if (created) {
      for (const dir of [repo, secondRepo]) {
        const pdb = await openDb(path.join(dir, '.hardesk', 'state.db'));
        await pdb.d.delete(pdb.t.mcp_server).where(eq(pdb.t.mcp_server.id, id));
        await pdb.close();
      }
    }
    rmSync(repo, { recursive: true, force: true });
    rmSync(secondRepo, { recursive: true, force: true });
  }
}, 15_000);

describe('tRPC 任务动作与守卫', () => {
  it('merge/<非 awaiting_merge> → 400 人话', async () => {
    const opts = await memOpts();
    const t = await createTask(opts.db, '示例', '验收'); // intake 状态
    const { c } = await boot(opts);
    const res = await rest(c.merge({ id: t.id }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain('awaiting_merge');
  });

  it('mergeRetry/<非待签/升级态> → 400 人话（重试合并≠resume 打回）', async () => {
    const opts = await memOpts();
    const t = await createTask(opts.db, '示例', '验收'); // intake 状态
    const { c } = await boot(opts);
    const res = await rest(c.mergeRetry({ id: t.id }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain('重试合并只适用');
  });

  it('resume：escalated 单带 note 打回重做', async () => {
    const opts = await memOpts();
    const t = await createTask(opts.db, '升级单', '验收');
    await transitionTask(opts.db, t.id, 'planning');
    await patchTask(opts.db, t.id, { status: 'escalated' });
    const { c } = await boot(opts);
    const body = await c.resume({ id: t.id, note: '定向：只补 X' });
    expect(body.resumed).toBe(t.id);
  });
});

// —— 合并幂等闸（2026-11-13 案：30s+ 合并静默/多端双击竞态）——进行中第二发 409 人话「合并中」，
//    不炸 worktree、不误 P2、base 不动；boardJson 带 merging 瞬态信号（服务端单一稳定源）。
async function greenAwaitingMerge(db: DB, title = '示例'): Promise<string> {
  const t = await createTask(db, title, '验收');
  for (const g of ['self_check', 'rerun', 'review']) {
    await insertEvent(db, t.id, 'gate_result', { gate: g, passed: true });
  }
  await patchTask(db, t.id, { status: 'awaiting_merge' });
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
  it('merge 进行中第二发 → 409 人话「合并中」（不 P2、状态原地、旧 400 契约不回归）', async () => {
    const opts = await memOpts();
    const id = await greenAwaitingMerge(opts.db);
    const { c } = await boot(opts);
    const release = await acquireMergeLease(opts.db, id); // 模拟另一端正在合并（如 CLI 进程/另一浏览器）
    const res = await rest(c.merge({ id }));
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toContain('合并中');
    await release();
    expect(await taskField(opts.db, id, 'status')).toBe('awaiting_merge'); // 409 ≠ 合并失败：不动状态
    expect(await countRows(opts.db, opts.db.t.escalations)).toBe(0); // 不误 P2
  });

  it('真并发：同任务两发同发，一 200 一 409，master 恰一笔合并、无 P2、坞位不互炸', async () => {
    const opts0 = await memOpts();
    const id = await greenAwaitingMerge(opts0.db);
    const repo = await mergeRepoWithTask(id);
    const opts = { ...opts0, cfg: { repoRoot: repo, baseBranch: 'master', checks: ['node -e "setTimeout(()=>{},1200)"'] } };
    const { c } = await boot(opts);
    const [r1, r2] = await Promise.all([rest(c.merge({ id })), rest(c.merge({ id }))]);
    expect([r1.status, r2.status].sort()).toEqual([200, 409]);
    const loser = r1.status === 409 ? r1 : r2;
    expect((await loser.json()).error).toContain('合并中');
    const winner = r1.status === 200 ? r1 : r2;
    const wbody = await winner.json();
    expect(wbody.mergeCommit).toMatch(/^[0-9a-f]{40}$/); // 成功轨返回合并提交号
    // master 恰一笔合并提交（第二发没碰 git）
    const merges = (await execP('git', ['rev-list', '--count', '--merges', 'master'], { cwd: repo })).stdout.trim();
    expect(merges).toBe('1');
    expect(await taskField(opts.db, id, 'status')).toBe('merged');
    expect(await countRows(opts.db, opts.db.t.escalations)).toBe(0);
  }, 20_000); // 真 git 仓初始化+1.2s 慢复验，全量并发下超默认 5s：显式给足

  it('board 瞬态：租约内任务行带 merging.since（存活秒数锚点）；释放后消失', async () => {
    const opts = await memOpts();
    const t = await createTask(opts.db, '示例', '验收');
    const { c } = await boot(opts);
    const release = await acquireMergeLease(opts.db, t.id);
    const b1 = await c.board();
    expect(b1.find((x: any) => x.id === t.id)!.merging?.since).toBeTruthy();
    await release();
    const b2 = await c.board();
    expect(b2.find((x: any) => x.id === t.id)!.merging).toBeNull();
  });
});

describe('ask 选卡泛化与直进件（M12）', () => {
  it('ask：slug 缺省问 PM；点名 reviewer 走同一注入；未知 slug 400', async () => {
    const withPm = await memOpts({ overrides: { ask: async () => ({ answer: '一切正常，3 单合入', spawn: {} }) } });
    const { c } = await boot(withPm);
    const r = await c.ask({ q: '现在什么情况' });
    expect(r.answer).toContain('正常');
    const r2 = await c.ask({ q: '为什么打回', slug: 'reviewer' });
    expect(r2.answer).toContain('正常'); // fake 注入对任意卡同答
    expect((await rest(c.ask({ q: '?', slug: 'no-such-card' }))).status).toBe(400);
  });

  it('fileTask 直进件：标题+硬验收标准 → 落库 intake；缺字段 400', async () => {
    const opts = await memOpts();
    const { c } = await boot(opts);
    const r = await c.fileTask({ title: '做 X', acceptanceCriteria: '①pnpm test 全绿②不动 Y' });
    expect(r.filed).toBeTruthy();
    const filed = (await getTask(opts.db, r.filed))!;
    expect(filed.title).toBe('做 X');
    expect(filed.status).toBe('intake');
    expect((await rest(c.fileTask({ title: '缺验收', acceptanceCriteria: '' }))).status).toBe(400);
  });

  it('未构建前端时 GET / 返回提示语（API 可用性证明）', async () => {
    // dist 是引擎级路径（与本测试 repoRoot 无关）——用 HARDESK_DIST_DIR 指空目录强制「未构建」分支
    const prev = process.env.HARDESK_DIST_DIR;
    process.env.HARDESK_DIST_DIR = '/nonexistent-dist';
    try {
      const opts = await memOpts();
      const { base } = await boot(opts);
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
  // PUT /api/config 走 writeHardeskConfig→resolveCfg 全链校验：卡声明的模型必须在项目自己的供应商里（内置缺省已删）。
  // 模型表同时备着 glm-5.3-flash 与 glm-5.3——「PUT 好改（换模型）」那一发才能过闸。
  const GOOD_CONF = {
    harness: 'pi',
    pm: 'planner',
    agents: [{ slug: 'planner', name: '规划', role: 'planner', modelRef: 'glm-5.3-flash' }],
    relations: [],
    harnesses: { pi: { providers: { test: { apiKeyEnv: 'HARDESK_GLM_KEY', baseURL: 'http://127.0.0.1:9/v1', models: ['glm-5.3-flash', 'glm-5.3'] } } } },
  };

  function tmpRepo(): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'hardesk-serve-cfg-'));
    mkdirSync(path.join(dir, '.git'), { recursive: true });
    writeFileSync(path.join(dir, 'hardesk.json'), JSON.stringify(GOOD_CONF, null, 2));
    return dir;
  }

  it('GET/PUT /api/config（保留的文件合同）：好配置落盘生效；坏配置 400 不落盘（文件原样）', async () => {
    const repo = tmpRepo();
    const opts = await memOpts({ cfg: { repoRoot: repo, baseBranch: 'master', checks: [] } });
    const { base } = await boot(opts);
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

  it('decompose / resolveDecompose：读草案→改稿放行建子单；坏 action 400', async () => {
    const opts = await memOpts();
    const parent = await createTask(opts.db, '大任务', '粗验收');
    await insertEvent(opts.db, parent.id, 'decompose_draft', { reason: '过大', subtasks: [{ title: '子A', acceptanceCriteria: '验收A' }] });
    await transitionTask(opts.db, parent.id, 'planning');
    await transitionTask(opts.db, parent.id, 'awaiting_decompose');
    const { c } = await boot(opts);
    // 读草案
    const d = await c.decompose({ id: parent.id });
    expect(d.task.status).toBe('awaiting_decompose');
    expect(d.draft!.subtasks).toHaveLength(1);
    // 坏 action
    expect((await rest(c.resolveDecompose({ id: parent.id, action: 'maybe' as never }))).status).toBe(400);
    // 改稿放行
    const ok = await c.resolveDecompose({ id: parent.id, action: 'approve', subtasks: [{ title: '子A改', acceptanceCriteria: '验收A改' }] });
    expect(ok.outcome).toBe('approved');
    const tk = opts.db.t.tasks;
    const kids: { title: string | null }[] = await opts.db.d.select({ title: tk.title }).from(tk).where(eq(tk.parent_task_id, parent.id));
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
    const { base } = await boot(opts);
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
    const { base } = await boot(opts);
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
    const { base } = await boot(opts);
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
    const { base } = await boot(opts);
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
    await patchTask(opts.db, live.id, { status: 'implementing', station: '施工' });
    const orphan = await createTask(opts.db, '孤儿单', '验收');
    await patchTask(opts.db, orphan.id, { status: 'implementing', station: '幽灵' });
    const copy = await createTask(opts.db, '别线单', '验收');
    await patchTask(opts.db, copy.id, { status: 'implementing', station: '施工', workflow: 'copy' });
    const merged = await createTask(opts.db, '已合单', '验收');
    await patchTask(opts.db, merged.id, { status: 'merged', station: '施工' });
    const { base } = await boot(opts);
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
    await patchTask(opts.db, t.id, { status: 'implementing', station: '施工' });
    const { base } = await boot(opts);
    const put = (doc: unknown) => fetch(`${base}/api/workflow`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(doc) });
    // 结构坏文档：合同校验错误原样先报（守卫不越位，error 形状与批 B 一致）
    const invalid = await put({ name: 'dev', nodes: [{ type: 'hardesk.station.intake', typeVersion: 1, position: [0, 0], parameters: {} }], connections: {} });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: expect.stringContaining('缺必填字段 name') });
    // 在途单回 legacy（station 清空）→ 删施工放行：引用没了守卫就不管
    await patchTask(opts.db, t.id, { station: null });
    const removed = {
      name: 'dev',
      nodes: [devDoc.nodes[0], devDoc.nodes[2]],
      connections: { 进件: { main: [[{ node: '完成', type: 'main', index: 0 }]] } },
    };
    expect((await put(removed)).status).toBe(200);
  });
});


describe('成本对比与技能显形（Slice 3.5）', () => {
  it('opsInsights：1 token = 1 credit（zcode 加成倍率随轨删除，所有执行器同口径）+ score 均值', async () => {
    const opts = await memOpts();
    await recordOp(opts.db, 't1', 'implement', { input: 1500, output: 0 }, { harness: 'zcode', score: 4 });
    await recordOp(opts.db, 't1', 'plan', { input: 1000, output: 500 }, { harness: 'pi', modelRef: 'glm-5.3-flash', score: 2 });
    const { c } = await boot(opts);
    const r = await c.opsInsights();
    const impl = r.rows.find((x: any) => x.stage === 'implement')!;
    expect(impl.credits).toBe(1500); // 1:1，不再 ÷1.5
    expect(impl.avgScore).toBe(4);
    expect(impl.model).toBe('zcode'); // 没记模型的存量行拿执行器名占位
    expect(impl.harness).toBe('zcode');
    const plan = r.rows.find((x: any) => x.stage === 'plan')!;
    expect(plan.credits).toBe(1500); // (1000+500) × 1.0
    expect(plan.model).toBe('glm-5.3-flash');
    expect(r.creditsTotal).toBe(3000);
  });

  it('board 行带最近工位技能（cost 事件 skills 载荷）', async () => {
    const opts = await memOpts();
    const t = await createTask(opts.db, '带技能单', '验收');
    await recordOp(opts.db, t.id, 'implement', { input: 10, output: 10 }, { harness: 'pi', skills: ['tdd-red-green', 'copywriting'] });
    const { c } = await boot(opts);
    const b = await c.board();
    expect(b.find((x: any) => x.id === t.id)!.skills).toEqual(['tdd-red-green', 'copywriting']);
  });

  it('stats 出 projectName（无桥=兜底目录名）与 credits24h', async () => {
    const opts = await memOpts();
    await recordOp(opts.db, 't1', 'pm', { input: 150, output: 0 }, { harness: 'pi' });
    const { c } = await boot(opts);
    const s = await c.stats();
    expect(s.projectName).toBe('nonexistent'); // path.basename('/nonexistent')
    expect(s.credits24h).toBe(150); // 1 token = 1 credit
  });
});

// —— 桥退役统一轨：板面/总览不再区分来源，外部指针不外露；存量桥单照常本地签字合并 ——
describe('板面统一轨（桥退役）', () => {
  it('board：legacy plane 行与本地行同形——无 project 判别字段、无 external_ref 泄露', async () => {
    const opts = await memOpts();
    const legacy = await createTask(opts.db, '旧桥进件单', '验收');
    await patchTask(opts.db, legacy.id, { external_ref: 'plane:legacy-i1' }); // 存量行：来源指针留在库里
    await patchTask(opts.db, legacy.id, { status: 'blocked' });
    await createTask(opts.db, '本地子单', '验收A', legacy.id);
    const local = await createTask(opts.db, '本地根单', '验收');
    const { c } = await boot(opts);
    const rows = await c.board();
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

  it('stats：bridgeLastTick 字段已删；projectName=仓目录名', async () => {
    const opts = await memOpts();
    await opts.db.d.insert(opts.db.t.settings).values({ key: 'bridge:lastTick', value: '2026-11-20T00:00:00.000Z' }); // 存量桥心跳行
    const { c } = await boot(opts);
    const s = await c.stats();
    expect(s).not.toHaveProperty('bridgeLastTick');
    expect(s.projectName).toBe('nonexistent'); // path.basename('/nonexistent')
  });

  it('历史本地签字合并：存量 plane 行三闸绿后 merge → 200 落 merged + merge_sign 审计（复用认证夹具）', async () => {
    const opts0 = await memOpts();
    const id = await greenAwaitingMerge(opts0.db, '旧桥单收尾');
    await patchTask(opts0.db, id, { external_ref: 'plane:legacy-i2' }); // 存量桥进件行——本地签字轨照常受理
    const repo = await mergeRepoWithTask(id);
    const opts = { ...opts0, cfg: { repoRoot: repo, baseBranch: 'master', checks: ['node -e "0"'] } };
    const { c } = await boot(opts);
    const res = await rest(c.merge({ id }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.mergeCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(await taskField(opts.db, id, 'status')).toBe('merged');
    // 签字审计：human_decision merge_sign（带会话身份——serve-fixture 的 test-operator）
    const sign = (await listEvents(opts.db, id, 'human_decision')).map(e => e.payload).find((p: Record<string, unknown>) => p.action === 'merge_sign');
    expect(sign).toBeTruthy();
    expect(sign!.userId).toBe('test-operator');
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

  it('readProjectHarnessConfig：只认项目 hardesk.json 的 harnesses[harness] 节（没有内置缺省了）——写了什么算什么；无文件=空', async () => {
    const { readProjectHarnessConfig } = await import('../harness/registry.js');
    const dir = mkdtempSync(path.join(tmpdir(), 'hardesk-reg-cfg-'));
    writeFileSync(path.join(dir, 'hardesk.json'), JSON.stringify({ harnesses: { pi: { providers: { zhipu: { baseURL: 'http://127.0.0.1:9/v1' } } } } }));
    const cfg = readProjectHarnessConfig(dir, 'pi');
    expect(cfg.providers.zhipu?.baseURL).toBe('http://127.0.0.1:9/v1'); // 项目节点原样（mismatch 修复前整张 harnesses 映射被误喂 resolveHarnessConfig，覆盖恒失效）
    expect(cfg.providers.zhipu?.apiKeyEnv).toBeUndefined(); // 没内置缺省可合并：文件里没写的就是没有
    expect(cfg.providers.zhipu?.models).toBeUndefined();
    const empty = mkdtempSync(path.join(tmpdir(), 'hardesk-reg-empty-'));
    expect(readProjectHarnessConfig(empty, 'pi')).toEqual({ providers: {} }); // 无文件=空（新项目空白起步）
    expect(readProjectHarnessConfig(empty, 'no-such-harness')).toEqual({ providers: {} }); // 未知 harness=空
  });
});

// —— harness 设置页与探针（本地假上游）：项目 harnesses 覆盖可见 + 探针只打 127.0.0.1 假上游
// + 表单假 key 先测后存 + HTML 不算 connected + resolveProbeKey 守卫不回归。
// 铁律：vault 指到不存在的临时路径（不读真凭据）、假 key 只进本地假上游、零外联。
describe('harness 设置页与探针（tRPC harnessList / harnessProbe，本地假上游）', () => {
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

  it('harnessList：项目 hardesk.json 的 harnesses[harness] 覆盖默认（改过的 baseURL/models 可见）', async () => {
    const repo = tmpHarnessRepo('http://127.0.0.1:9'); // 端口 9（discard）：list 不发请求，仅验形状
    const opts = await memOpts({ cfg: { repoRoot: repo, baseBranch: 'master', checks: [] } });
    const { c } = await boot(opts);
    const r = await c.harnessList();
    const zhipu = r.harnesses.find((h: any) => h.name === 'pi')!.providers.find((p: any) => p.name === 'zhipu')!;
    expect(zhipu.baseURL).toBe('http://127.0.0.1:9'); // mismatch 修复前这里显示 bigmodel 默认值
    expect(zhipu.models).toEqual(['probe-a', 'probe-b']);
  });

  it('harnessProbe：本地 OpenAI 兼容上游 + 表单假 key → connected 带模型（项目覆盖 baseURL 生效，裸根补 /v1）', async () => {
    const up = fakeUpstream('models');
    const port = await listenUpstream(up.server);
    try {
      const repo = tmpHarnessRepo(`http://127.0.0.1:${port}`, 'local', 'HARDESK_PROBE_TEST_KEY'); // provider 只存在于项目配置：读到即证明 mismatch 修复
      const opts = await memOpts({ cfg: { repoRoot: repo, baseBranch: 'master', checks: [] } });
      const { c } = await boot(opts);
      const r = await c.harnessProbe({ harness: 'pi', provider: 'local', apiKey: DUMMY });
      expect(r).toMatchObject({ status: 'connected', models: ['probe-a', 'probe-b'] });
      expect(up.hits.some(h => h.url === '/v1/models' && h.auth === `Bearer ${DUMMY}`)).toBe(true); // 假 key 只进本地假上游
    } finally { up.server.close(); }
  });

  it('harnessProbe：baseURL 已带 /v1 不重复叠加（仍打精确 /v1/models）', async () => {
    const up = fakeUpstream('models');
    const port = await listenUpstream(up.server);
    try {
      const repo = tmpHarnessRepo(`http://127.0.0.1:${port}/v1`, 'local', 'HARDESK_PROBE_TEST_KEY');
      const opts = await memOpts({ cfg: { repoRoot: repo, baseBranch: 'master', checks: [] } });
      const { c } = await boot(opts);
      const r = await c.harnessProbe({ harness: 'pi', provider: 'local', apiKey: DUMMY });
      expect(r).toMatchObject({ status: 'connected', models: ['probe-a', 'probe-b'] });
    } finally { up.server.close(); }
  });

  it('harnessProbe：上游 200 回 HTML（非模型清单）→ 不算 connected（unreachable 人话）', async () => {
    const up = fakeUpstream('html');
    const port = await listenUpstream(up.server);
    try {
      const repo = tmpHarnessRepo(`http://127.0.0.1:${port}`, 'local', 'HARDESK_PROBE_TEST_KEY');
      const opts = await memOpts({ cfg: { repoRoot: repo, baseBranch: 'master', checks: [] } });
      const { c } = await boot(opts);
      const r = await c.harnessProbe({ harness: 'pi', provider: 'local', apiKey: DUMMY });
      expect(r.status).toBe('unreachable'); // HTML 欢迎页 200 也绝不报 connected
      expect(r.detail).toBeTruthy();
    } finally { up.server.close(); }
  });

  it('harnessProbe：换 baseURL 不带 key → auth_error 且零外发（resolveProbeKey 守卫不回归）', async () => {
    const up = fakeUpstream('models');
    const port = await listenUpstream(up.server);
    try {
      const repo = tmpHarnessRepo(`http://127.0.0.1:${port}`, 'local', 'HARDESK_PROBE_TEST_KEY');
      const opts = await memOpts({ cfg: { repoRoot: repo, baseBranch: 'master', checks: [] } });
      const { c } = await boot(opts);
      const r = await c.harnessProbe({ harness: 'pi', provider: 'local', baseURL: 'http://127.0.0.1:1' });
      expect(r.status).toBe('auth_error'); // 无 stored key、无表单 key → 人话拒绝
      expect(up.hits).toHaveLength(0); // 一发都没发（key 绝不发往未保存的地址）
    } finally { up.server.close(); }
  });
});

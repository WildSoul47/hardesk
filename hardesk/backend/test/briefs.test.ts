// Slice 2.8（抄 hub briefs/agent_operations/resolvedAt/findStuck）测试：
// 战报往返与闭环 / 升级单闭环 / human-waiting 卡自动提案 / 执行台账 / 坞位对账 / 归档正交 / serve 端点。
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import {
  openDb, DB, insertBrief, listBriefs, resolveBrief, openUrgentBriefs, openBriefExists, autoResolveBriefs,
  insertEscalation, closeEscalations, recordOp, setSetting, getSetting, proposerResume, syncAgentCards,
} from '../db.js';
import { createTask, transitionTask, escalateTask, engineTick, mergeBrief, type EngineAdapter, type TickPolicy } from '../engine.js';
import { parseWorktreeList, auditWorktrees } from '../worktree.js';
import { createTestServer } from './serve-fixture.js';
import { shutdownPool } from '../db/pg.js';

const servers: Server[] = [];
async function boot(opts: any): Promise<string> {
  const s = await createTestServer(opts);
  servers.push(s);
  await new Promise<void>(r => s.listen(0, '127.0.0.1', () => r()));
  const addr = s.address() as { port: number };
  return `http://127.0.0.1:${addr.port}`;
}
afterAll(async () => { for (const s of servers) s.close(); await shutdownPool(); });

function memDb(): Promise<DB> { return openDb(':memory:'); }

describe('战报 briefs 往返与闭环', () => {
  it('insert→list(open)→resolve(ack 带 note)→list(resolved)；重复 resolve 报人话', async () => {
    const db = await memDb();
    const id = await insertBrief(db, { type: 'error', priority: 'urgent', title: '熔断', summary: '回滚率超阈', actions: ['复盘'] });
    expect((await listBriefs(db)).map(b => b.id)).toContain(id);
    expect(await openUrgentBriefs(db)).toBe(1);
    expect(await openBriefExists(db, null, '熔断')).toBe(true);
    const r = await resolveBrief(db, id, 'done', '已复盘并恢复');
    expect(r.status).toBe('resolved');
    expect(r.resolved_action).toContain('已复盘并恢复');
    expect(await openUrgentBriefs(db)).toBe(0); // human-waiting 解除
    await expect(resolveBrief(db, id, 'ack')).rejects.toThrow(/已决/);
  });

  it('openBriefExists 按 task 隔离；autoResolveBriefs 只关本任务', async () => {
    const db = await memDb();
    const t1 = await createTask(db, 'A', '验收');
    const t2 = await createTask(db, 'B', '验收');
    await insertBrief(db, { task_id: t1.id, type: 'error', priority: 'urgent', title: '同一标题' });
    await insertBrief(db, { task_id: t2.id, type: 'error', priority: 'urgent', title: '同一标题' });
    await autoResolveBriefs(db, t1.id, '任务离开升级态');
    expect((await listBriefs(db)).length).toBe(1); // 只剩 t2 的
    expect((await listBriefs(db))[0]!.task_id).toBe(t2.id);
  });
});

describe('升级单闭环（D3）', () => {
  it('escalateTask 写 urgent 战报（P2=info）+ 升级单；resume 后双双闭环', async () => {
    const db = await memDb();
    const t = await createTask(db, '示例', '验收');
    await transitionTask(db, t.id, 'planning');
    await escalateTask(db, t.id, 'P1', '评审打回超帽\n需要人定向');
    const esc = await db.sql`SELECT * FROM escalations`;
    expect(esc).toHaveLength(1);
    expect((esc as any[])[0]!.status).toBe('open');
    const briefs = await listBriefs(db);
    expect(briefs).toHaveLength(1);
    expect(briefs[0]!.priority).toBe('urgent');
    expect(briefs[0]!.title).toContain('[P1]');
    // 同因再升级不刷屏（去重闸）
    await transitionTask(db, t.id, 'implementing'); // resume：升级单+该任务战报自动闭环
    await escalateTask(db, t.id, 'P1', '评审打回超帽\n需要人定向'); // implementing→escalated 再升级
    expect(((await db.sql`SELECT * FROM escalations WHERE status='open'`) as any[]).length).toBe(1);
    // resume（离开 escalated）
    await transitionTask(db, t.id, 'implementing');
    const closed = (await db.sql`SELECT * FROM escalations WHERE status='resolved'`) as any[];
    expect(closed).toHaveLength(2);
    expect(closed[0]!.resolved_at).toBeTruthy();
    expect((await listBriefs(db)).length).toBe(0); // 任务级战报随 resume 自动闭环
    expect(await openUrgentBriefs(db)).toBe(0);
  });

  it('proposerResume 关军团级升级单（与 pause 对称）', async () => {
    const db = await memDb();
    await insertEscalation(db, 'proposals', 'P1', '自主循环熔断');
    await setSetting(db, 'proposerPaused', '1');
    await proposerResume(db);
    const esc = (await db.sql`SELECT * FROM escalations`) as any[];
    expect(esc[0]!.status).toBe('resolved');
    expect(esc[0]!.resolved_at).toBeTruthy();
  });
});

describe('human-waiting（urgent 未决卡自动提案）', () => {
  function repoWithVision(): string {
    const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-hw-'));
    mkdirSync(path.join(repo, '.git'), { recursive: true });
    writeFileSync(path.join(repo, 'VISION.md'), '# 愿景\n做好工具');
    return repo;
  }
  const policy: TickPolicy = { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 1, proposer: 'proposer', gatekeeper: 'gatekeeper' };

  it('urgent 未决→runPropose 不被调；resolve 后恢复', async () => {
    const db = await memDb();
    await syncAgentCards(db, [
      { slug: 'proposer', name: '提出者', role: 'proposer', modelRef: 'glm-5.3-flash' },
      { slug: 'gatekeeper', name: '评审', role: 'gatekeeper', modelRef: 'glm-5.3-flash' },
    ]);
    const repo = repoWithVision();
    let calls = 0;
    const adapter: EngineAdapter = {
      prepareWorktree: async () => '/wt/x', taskDiff: async () => '', commitWorktree: async () => {},
      runPropose: async () => { calls += 1; return { proposals: [] }; },
      runGatekeep: async () => ({ verdict: 'reject', reason: 'YAGNI' }),
    } as unknown as EngineAdapter;
    await insertBrief(db, { type: 'error', priority: 'urgent', title: '熔断待处理', summary: 'x' });
    const r1 = await engineTick(db, adapter, policy, { repoRoot: repo });
    expect(calls).toBe(0);
    expect(r1.log.some(l => l.includes('human-waiting'))).toBe(true);
    await resolveBrief(db, (await listBriefs(db))[0]!.id, 'done');
    await engineTick(db, adapter, policy, { repoRoot: repo });
    expect(calls).toBe(1); // 战报决了，提案恢复
  });
});

describe('执行台账 operations', () => {
  it('recordOp 落行 + 兼容 cost 事件', async () => {
    const db = await memDb();
    const t = await createTask(db, 'A', '验收');
    await recordOp(db, t.id, 'implement', { input: 100, output: 50 }, { modelRef: 'glm-5.3', durationMs: 1200, ok: true, summary: '完成' });
    const op = (await db.sql`SELECT * FROM operations`) as any[];
    expect(op).toHaveLength(1);
    expect(op[0]).toMatchObject({ stage: 'implement', input_tokens: 100, output_tokens: 50, duration_ms: 1200, ok: 1, model_ref: 'glm-5.3' });
    const ev = (await db.sql`SELECT * FROM events WHERE kind='cost'`) as any[];
    expect(ev).toHaveLength(1); // 事件流兼容保留
    await recordOp(db, null, 'ask', { input: 1, output: 1 }, {}); // 军团级（task 空）
    expect(((await db.sql`SELECT * FROM operations WHERE task_id IS NULL`) as any[]).length).toBe(1);
  });

  it('mergeBrief handoff 模板结构', async () => {
    const db = await memDb();
    const t = await createTask(db, '做X', '①pnpm test 全绿②不动 Y');
    await mergeBrief(db, t, 'abc123def456', true);
    const b = (await listBriefs(db))[0]!;
    expect(b.type).toBe('result');
    expect(b.summary).toContain('【handoff】');
    expect(b.summary).toContain('T0 自动合并');
    expect(b.summary).toContain('pnpm test');
    expect(JSON.parse(b.artifacts!)[0]).toMatchObject({ kind: 'commit', ref: 'abc123def456' });
  });
});

describe('坞位对账（E3）', () => {
  const root = 'C:/proj/.hardesk/wt';
  it('parseWorktreeList：根内归一化 + -merge 归属同任务；根外不收', () => {
    const porcelain = [
      'worktree C:/proj',
      'worktree C:\\proj\\.hardesk\\wt\\abcd1234',
      'worktree C:/proj/.hardesk/wt/abcd1234-merge',
      'worktree C:/other/wt/zzzz9999',
      '',
    ].join('\n');
    const entries = parseWorktreeList(porcelain, root);
    expect(entries.map(e => e.taskId8)).toEqual(['abcd1234', 'abcd1234']);
  });

  it('auditWorktrees：终态留坞=泄漏；无任务=孤儿；在途=干净', () => {
    const tasks = [
      { id: 'abcd1234-1111', status: 'merged' },   // 终态+有坞 → 泄漏
      { id: 'eeee5678-2222', status: 'implementing' }, // 在途+有坞 → 正常
    ];
    const entries = [
      { dir: `${root}/abcd1234`, taskId8: 'abcd1234' },
      { dir: `${root}/eeee5678`, taskId8: 'eeee5678' },
      { dir: `${root}/ffff9999`, taskId8: 'ffff9999' }, // 孤儿
    ];
    const f = auditWorktrees(tasks, ['merged', 'abandoned'], entries);
    expect(f).toHaveLength(2);
    expect(f.find(x => x.kind === 'leak')?.taskId8).toBe('abcd1234');
    expect(f.find(x => x.kind === 'orphan')?.taskId8).toBe('ffff9999');
  });
});

describe('废单出口与循环整树停（首跑事故修刀）', () => {
  function opts2(db: DB) {
    return { db, cfg: { repoRoot: '/nonexistent', baseBranch: 'master', checks: [] }, policy: { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 20000 }, overrides: {} };
  }

  it('POST /api/abandon：intake 可废（废因落档+战报闭环）；终态 400 人话', async () => {
    const db = await memDb();
    const t = await createTask(db, '废单样例', '验收');
    await insertBrief(db, { task_id: t.id, type: 'decision', priority: 'normal', title: '待签战报', summary: 'x' });
    const base = await boot(opts2(db));
    const ok = await (await fetch(`${base}/api/abandon/${t.id}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ note: '提案撞车' }) })).json();
    expect(ok).toMatchObject({ abandoned: t.id, note: '提案撞车' });
    const row = (await db.sql`SELECT status FROM tasks WHERE id=${t.id}`)[0] as any;
    expect(row.status).toBe('abandoned');
    const cnt = (await db.sql`SELECT COUNT(*)::int AS c FROM events WHERE payload LIKE '%提案撞车%'`) as { c: number }[];
    expect(cnt[0]!.c).toBeGreaterThan(0);
    expect((await listBriefs(db)).length).toBe(0); // 战报随废弃闭环
    // 终态再废 → 400
    const again = await fetch(`${base}/api/abandon/${t.id}`, { method: 'POST' });
    expect(again.status).toBe(400);
    expect(await again.json()).toMatchObject({ error: expect.stringContaining('终态') });
  });

  it('stopLoop：无 pid 人话返回；有 pid 整树杀+落停戳+清 pid（killImpl 注入）', async () => {
    const { stopLoop, LOOP_PID_KEY, LOOP_STOPPED_KEY } = await import('../loop.js');
    const db = await memDb();
    const r0 = await stopLoop(db, () => {});
    expect(r0.stopped).toBe(false);
    expect(r0.detail).toContain('未在跑');
    const killed: number[] = [];
    await setSetting(db, LOOP_PID_KEY, '424242');
    const r1 = await stopLoop(db, p => killed.push(p));
    expect(r1.stopped).toBe(true);
    expect(killed).toEqual([424242]);
    expect(await getSetting(db, LOOP_PID_KEY)).toBeUndefined();
    expect(await getSetting(db, LOOP_STOPPED_KEY)).toBeTruthy();
  });
});

describe('serve 战报/归档端点（Slice 2.8）', () => {
  function opts(db: DB, repo?: string) {
    return {
      db,
      cfg: { repoRoot: repo ?? '/nonexistent', baseBranch: 'master', checks: [] },
      policy: { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 20000 },
      overrides: {},
    };
  }

  it('GET /api/briefs + resolve 闭环 + openUrgent 联动；stats 出台账段', async () => {
    const db = await memDb();
    const id = await insertBrief(db, { type: 'error', priority: 'urgent', title: 'A', summary: 'x' });
    await insertBrief(db, { type: 'result', priority: 'normal', title: 'B', summary: 'y' });
    const base = await boot(opts(db));
    const list = await (await fetch(`${base}/api/briefs`)).json();
    expect(list.entries).toHaveLength(2);
    expect(list.openUrgent).toBe(1);
    const bad = await fetch(`${base}/api/briefs/${id}/resolve`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'maybe' }) });
    expect(bad.status).toBe(400);
    const ok = await (await fetch(`${base}/api/briefs/${id}/resolve`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'ack' }) })).json();
    expect(ok.brief.status).toBe('resolved');
    expect(ok.openUrgent).toBe(0);
    const after = await (await fetch(`${base}/api/briefs?status=open`)).json();
    expect(after.entries).toHaveLength(1);
    const stats = await (await fetch(`${base}/api/stats`)).json();
    expect(stats).toMatchObject({ openUrgent: 0, ops24h: 0, tokens24h: { input: 0, output: 0 } });
  });

  it('归档：非终态 400 人话；merged 可归档且板面默认隐、?archived=1 可见', async () => {
    const db = await memDb();
    const live = await createTask(db, '在途', '验收');
    const done = await createTask(db, '完单', '验收');
    await transitionTask(db, done.id, 'planning');
    await transitionTask(db, done.id, 'implementing');
    await transitionTask(db, done.id, 'reviewing');
    await transitionTask(db, done.id, 'awaiting_merge');
    await db.sql`UPDATE tasks SET status='merged' WHERE id=${done.id}`;
    const base = await boot(opts(db));
    const bad = await fetch(`${base}/api/archive/${live.id}`, { method: 'POST' });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: expect.stringContaining('终态') });
    const ok = await (await fetch(`${base}/api/archive/${done.id}`, { method: 'POST' })).json();
    expect(ok.archivedAt).toBeTruthy();
    const board = await (await fetch(`${base}/api/board`)).json();
    expect(board.some((t: any) => t.id === done.id)).toBe(false); // 默认隐
    const full = await (await fetch(`${base}/api/board?archived=1`)).json();
    const archived = full.find((t: any) => t.id === done.id);
    expect(archived.archivedAt).toBeTruthy(); // 全见+带归档戳
  });
});

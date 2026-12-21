// 拍级看门狗兜底（2026-11-18）：单拍 45 分钟硬上限——超时强制 reject（在飞任务 escalated）+
// 留尸事件 engine_tick_timeout 落盘（含拍上下文/起始时间/超时时长）。层级：拍层帽 > 站层帽
// （roles.ts IMPL/INTEGRATE 30min、runner.ts spawn 帽）。假时钟注入验证 45min 边界，不挂真实 45min 定时器。
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { openDb, DB, syncAgentCards, getTask, listEvents } from '../db.js';
import { countRows } from './db-fixture.js';
import { testCards } from './project-fixture.js';
import {
  createTask, engineTick, TickTimeoutError, TICK_TIMEOUT_MS, resetTickSingleFlightForTest,
  type EngineAdapter,
} from '../engine.js';
import { openPg, shutdownPool } from '../db/pg.js';

afterAll(async () => { await shutdownPool(); });
beforeEach(() => { resetTickSingleFlightForTest(); }); // 毒化单飞闸是模块态——用例间显式清

const delay = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

/** 基础三卡：没有内置默认卡，拍里 autoAssign（planning 段必经）解析工位靠表里声明的卡 */
async function seedBasics(db: DB): Promise<void> {
  await syncAgentCards(db, testCards());
}

function fakeAdapter(over: Partial<EngineAdapter> = {}): EngineAdapter {
  return {
    prepareWorktree: async () => '/wt/task',
    runPlanner: async () => ({ plan: '', summary: '无' }),
    runImplementer: async () => ({ finished: true, summary: '完成' }),
    runReviewer: async () => ({ passed: true, comments: '通过' }),
    runSelfCheck: async () => ({ passed: true, detail: '绿' }),
    runRerun: async () => ({ passed: true, detail: '绿' }),
    taskDiff: async () => 'diff --git a/x b/x',
    commitWorktree: async () => {},
    ...over,
  };
}

/** 迷你管线（DAG 轨探针用）：进件→PM→规划（规划者悬挂即测超时） */
function miniDoc() {
  const N = (name: string, type: string, parameters: Record<string, unknown> = {}, position: [number, number] = [0, 0]) =>
    ({ name, type, typeVersion: 1, position, parameters });
  return {
    name: 'dev',
    description: '拍级超时测试迷你管线',
    nodes: [
      N('进件', 'hardesk.station.intake', {}, [0, 0]),
      N('PM', 'hardesk.station.pm', { card: 'pm' }, [200, 0]),
      N('规划', 'hardesk.station.planner', { card: 'planner' }, [400, 0]),
    ],
    connections: {
      进件: { main: [[{ node: 'PM', type: 'main', index: 0 }]] },
      PM: { main: [[{ node: '规划', type: 'main', index: 0 }]] },
    },
  };
}

const tmps: string[] = [];
function repoWithWorkflow(): string {
  const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-tick-timeout-'));
  tmps.push(repo);
  mkdirSync(path.join(repo, '.git'), { recursive: true });
  mkdirSync(path.join(repo, 'workflows'), { recursive: true });
  writeFileSync(path.join(repo, 'workflows', 'dev.json'), JSON.stringify(miniDoc()));
  return repo;
}
afterEach(() => { for (const t of tmps.splice(0)) { try { rmSync(t, { recursive: true, force: true }); } catch { /* WAL 锁容忍 */ } } });

describe('拍级看门狗兜底：单拍 45min 上限', () => {
  it('健康快拍：默认参数下正常收官，无超时无留尸事件', async () => {
    const db = await openDb(':memory:');
    await seedBasics(db);
    const t = await createTask(db, '健康拍', '验收');
    const r = await engineTick(db, fakeAdapter());
    expect(r.processed).toBe(1);
    expect((await getTask(db, t.id))!.status).toBe('awaiting_merge');
    expect(await countRows(db, db.t.events, eq(db.t.events.kind, 'engine_tick_timeout'))).toBe(0);
  });

  it('首条任务查询暂时无响应：唤醒式时间跳跃不应让本进程永久停拍', async () => {
    const db = await openPg('t tick wake', { queueTimeoutS: 1 });
    await seedBasics(db);
    const task = await createTask(db, '唤醒后推进', '验收');
    const lease = await db.sql.reserve();
    const wallNow = Date.now.bind(Date);
    const monotonicNow = performance.now.bind(performance);
    const wallClock = vi.spyOn(Date, 'now');
    const monotonicClock = vi.spyOn(performance, 'now');
    const adapter = fakeAdapter();
    let first: ReturnType<typeof engineTick> | undefined;
    try {
      first = engineTick(db, adapter, undefined, undefined, { pollMs: 5, diagnosticsTimeoutMs: 25 });
      const outcome = first.catch((err: unknown) => err);
      // Windows 的单调时钟也可能计入睡眠。
      const gap = TICK_TIMEOUT_MS + 60_000;
      wallClock.mockImplementation(() => wallNow() + gap);
      monotonicClock.mockImplementation(() => monotonicNow() + gap);
      expect(engineTick(db, adapter)).toBe(first);
      // 真实任务查询等到驱动的排队上限，而不是提前被拍级看门狗截断。
      const error = await outcome;
      expect(error).toMatchObject({ code: 'QUEUE_TIMEOUT' });
    } finally {
      wallClock.mockRestore();
      monotonicClock.mockRestore();
      lease.release();
      await first?.catch(() => {});
    }
    expect((await engineTick(db, adapter)).processed).toBe(1);
    expect((await getTask(db, task.id))?.status).toBe('awaiting_merge');
    expect((await engineTick(db, adapter)).transitions).toBe(0);
    expect((await listEvents(db, 'loop')).some(e => e.kind === 'engine_tick_timeout')).toBe(false);
  });

  it('生产计时仍会为真正未返回的拍停机并留痕', async () => {
    const db = await openDb(':memory:');
    await seedBasics(db);
    const task = await createTask(db, '真正悬挂', '验收');
    const adapter = fakeAdapter({ runPlanner: () => new Promise<never>(() => {}) });
    const tick = engineTick(db, adapter, undefined, undefined, { tickTimeoutMs: 500, pollMs: 5 });
    await expect(tick).rejects.toBeInstanceOf(TickTimeoutError);
    expect(engineTick(db, adapter)).toBe(tick);
    expect((await getTask(db, task.id))?.status).toBe('escalated');
    const timeout = (await listEvents(db, task.id)).find(e => e.kind === 'engine_tick_timeout');
    expect(timeout?.payload).toMatchObject({ taskId: task.id, timeoutMs: 500 });
  });

  it('45min−ε 不触发：慢拍在上限内正常收官，无事件无升级', async () => {
    const db = await openDb(':memory:');
    await seedBasics(db);
    let clock = 0;
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const adapter = fakeAdapter({
      runPlanner: async () => { await gate; return { plan: '', summary: '慢但健康' }; },
    });
    const t = await createTask(db, '慢拍', '验收');
    const p = engineTick(db, adapter, undefined, undefined, { now: () => clock, pollMs: 1 });
    await delay(10);
    clock = TICK_TIMEOUT_MS - 1; // 45min−ε：仍在上限内
    await delay(15); // 数个轮询周期过去——若误设真实定时器/边界判断错会在此触发
    release();
    const r = await p;
    expect(r.processed).toBe(1);
    expect((await getTask(db, t.id))!.status).toBe('awaiting_merge');
    expect(await countRows(db, db.t.events, eq(db.t.events.kind, 'engine_tick_timeout'))).toBe(0);
    expect(await countRows(db, db.t.escalations)).toBe(0);
  });

  it('45min 触发：强制 reject + 在飞任务 escalated + 留尸事件落盘（legacy 轨）+ 毒化单飞闸', async () => {
    const db = await openDb(':memory:');
    await seedBasics(db);
    let clock = 0;
    let plannerEntered!: () => void;
    const entered = new Promise<void>(r => { plannerEntered = r; });
    const adapter = fakeAdapter({
      runPlanner: async () => { plannerEntered(); await new Promise<void>(() => {}); return { plan: '', summary: '' }; }, // 永不返回=悬挂拍
    });
    const t = await createTask(db, '悬挂拍', '验收');
    const p = engineTick(db, adapter, undefined, undefined, { now: () => clock, pollMs: 1 });
    await entered; // doEngineTick 已进任务迭代（探针已更新、任务已转 planning）
    clock += TICK_TIMEOUT_MS; // 假时钟跨过 45min 边界
    await expect(p).rejects.toBeInstanceOf(TickTimeoutError);
    // 强制 reject：在飞任务转 escalated（TRANSITIONS 合法目标，非终态）
    const task = await getTask(db, t.id);
    expect(task!.status).toBe('escalated');
    const esc = await db.d.select().from(db.t.escalations);
    expect(esc[0]?.severity).toBe('P1');
    // transition_note 带环境性超时意见（反馈线惯例）
    const note = (await listEvents(db, t.id)).filter(e => e.kind === 'transition_note').at(-1);
    expect(note).toBeTruthy();
    expect(String((note!.payload as Record<string, unknown>).to)).toBe('escalated');
    const noteText = String((note!.payload as Record<string, unknown>).note ?? '');
    expect(noteText).toContain('45 分钟'); // 帽值入文
    expect(noteText).toContain('环境性'); // 分类意见
    expect(noteText).toContain('resume'); // 建议人工重驱动
    // 留尸事件：断言基于注入参数与 payload，不依赖 created_at
    const corpse = (await listEvents(db, t.id)).find(e => e.kind === 'engine_tick_timeout');
    expect(corpse).toBeTruthy();
    const payload = corpse!.payload as Record<string, unknown>;
    expect(payload.taskId).toBe(t.id);
    expect(payload.track).toBe('legacy'); // legacy 轨：station 置 null 并标 track
    expect(payload.station).toBeNull();
    expect(payload.phase).toBe('planning'); // 悬挂时的活动 phase（超时时刻任务已转 planning）
    expect(payload.startedAt).toBe(new Date(0).toISOString()); // 拍起始=假时钟 0
    expect(payload.timeoutMs).toBe(TICK_TIMEOUT_MS);
    expect(payload.elapsedMs).toBe(TICK_TIMEOUT_MS);
    // 毒化单飞闸：后续 engineTick 快速显式失败（不静默复用悬挂 promise、不双拍互踩）
    await expect(engineTick(db, fakeAdapter())).rejects.toThrow(/不再开新拍/);
  });

  it('业务池堵住时，诊断有界且不放开单飞闸', async () => {
    const db = await openDb(':memory:');
    await seedBasics(db);
    let clock = 0;
    let plannerEntered!: () => void;
    const entered = new Promise<void>(resolve => { plannerEntered = resolve; });
    await createTask(db, '诊断受阻', '验收');
    const p = engineTick(db, fakeAdapter({ runPlanner: async () => {
      plannerEntered();
      return new Promise<never>(() => {});
    } }), undefined, undefined, { now: () => clock, pollMs: 1, diagnosticsTimeoutMs: 30 });
    await entered;
    const lease = await db.sql.reserve();
    try {
      clock = TICK_TIMEOUT_MS;
      await expect(p).rejects.toThrow('诊断未确认落盘');
      expect(engineTick(db, fakeAdapter())).toBe(p);
    } finally {
      lease.release();
    }
  });

  it('HARDESK_TICK_TIMEOUT_MS 环境旋钮：覆盖默认 45min 帽（旋钮值内不触发、越界才拒）', async () => {
    process.env.HARDESK_TICK_TIMEOUT_MS = String(46 * 60_000);
    try {
      const db = await openDb(':memory:');
      await seedBasics(db);
      let clock = 0;
      let plannerEntered!: () => void;
      const entered = new Promise<void>(r => { plannerEntered = r; });
      const adapter = fakeAdapter({
        runPlanner: async () => { plannerEntered(); await new Promise<void>(() => {}); return { plan: '', summary: '' }; },
      });
      const t = await createTask(db, '旋钮拍', '验收');
      const p = engineTick(db, adapter, undefined, undefined, { now: () => clock, pollMs: 1 });
      await entered;
      clock += TICK_TIMEOUT_MS; // 默认 45min：旋钮上调后不应触发
      await delay(15);
      clock += 60_000; // 越过旋钮值 46min
      await expect(p).rejects.toBeInstanceOf(TickTimeoutError);
      const corpse = (await listEvents(db, t.id)).find(e => e.kind === 'engine_tick_timeout');
      expect(corpse).toBeTruthy();
      expect((corpse!.payload as Record<string, unknown>).timeoutMs).toBe(46 * 60_000); // 帽值来自旋钮
      expect((corpse!.payload as Record<string, unknown>).elapsedMs).toBe(46 * 60_000);
    } finally {
      delete process.env.HARDESK_TICK_TIMEOUT_MS;
    }
  });

  it('DAG 轨探针：留尸事件带管线工位与 dag 轨标注', async () => {
    const repo = repoWithWorkflow();
    const db = await openDb(':memory:');
    await seedBasics(db); // 图上 PM 工位 autoAssign 也要三张基础卡
    let clock = 0;
    let plannerEntered!: () => void;
    const entered = new Promise<void>(r => { plannerEntered = r; });
    const adapter = fakeAdapter({
      runPlanner: async () => { plannerEntered(); await new Promise<void>(() => {}); return { plan: '', summary: '' }; },
    });
    const t = await createTask(db, 'DAG 悬挂拍', '验收');
    const p = engineTick(db, adapter, undefined, { repoRoot: repo }, { now: () => clock, pollMs: 1 });
    await entered;
    clock += TICK_TIMEOUT_MS;
    await expect(p).rejects.toBeInstanceOf(TickTimeoutError);
    expect((await getTask(db, t.id))!.status).toBe('escalated');
    const corpse = (await listEvents(db, t.id)).find(e => e.kind === 'engine_tick_timeout');
    expect(corpse).toBeTruthy();
    const payload = corpse!.payload as Record<string, unknown>;
    expect(payload.track).toBe('dag');
    expect(payload.station).toBe('规划'); // DAG 轨：探针随工位步进更新
    expect(payload.timeoutMs).toBe(TICK_TIMEOUT_MS);
  });
});

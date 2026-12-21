// 拍级看门狗兜底（2026-11-18）：单拍 45 分钟硬上限——超时强制 reject（在飞任务停下等人 run_failed）+
// 留尸事件 engine_tick_timeout 落盘（含拍上下文/起始时间/超时时长）。假时钟注入验证 45min 边界，不挂真实 45min 定时器。
// 2026-12-21：老开发线与 legacy 状态机轨退役——悬挂一律挂在通用 Agent 节点/拍内查询上，留尸恒带 dag 轨标注。
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { openDb, DB, getTask, listEvents } from '../db.js';
import { countRows } from './db-fixture.js';
import {
  createTask, engineTick, TickTimeoutError, TICK_TIMEOUT_MS, resetTickSingleFlightForTest,
  type EngineAdapter,
} from '../engine.js';
import { agentSpecOf, type WorkflowDoc } from '../workflow.js';
import type { AgentNodeArgs } from '../pipeline.js';
import { openPg, shutdownPool } from '../db/pg.js';

afterAll(async () => { await shutdownPool(); });
beforeEach(() => { resetTickSingleFlightForTest(); }); // 毒化单飞闸是模块态——用例间显式清

const delay = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

function fakeAdapter(over: Partial<EngineAdapter> = {}): EngineAdapter {
  return {
    prepareWorktree: async () => '/wt/task',
    taskDiff: async () => 'diff --git a/x b/x',
    runSelfCheck: async () => ({ passed: true, detail: '绿' }),
    runRerun: async () => ({ passed: true, detail: '绿' }),
    runAgentNode: async (a: AgentNodeArgs) => ({
      outcome: { kind: 'deliver', summary: '好了', artifacts: agentSpecOf(a.node).delivers.map(d => ({ name: d.name, content: `${d.name} 内容` })) },
      usage: { input: 1, output: 1 },
    }),
    ...over,
  } as unknown as EngineAdapter;
}

/** 迷你管线：进件→干活（Agent 节点，悬挂即测超时）→完成 */
function miniDoc(): WorkflowDoc {
  const N = (name: string, type: string, parameters: Record<string, unknown> = {}, position: [number, number] = [0, 0]) =>
    ({ name, type, typeVersion: 1, position, parameters });
  return {
    name: 'dev',
    description: '拍级超时测试迷你管线',
    nodes: [
      N('进件', 'hardesk.station.intake', {}, [0, 0]),
      N('干活', 'hardesk.station.agent', { agent: { type: 'inline', model: { id: 'm1' }, harness: 'pi', mode: 'ask', tools: [] }, instruction: '干', delivers: [{ name: '稿', kind: 'doc' }] }, [200, 0]),
      N('完成', 'hardesk.station.done', {}, [400, 0]),
    ],
    connections: {
      进件: { main: [[{ node: '干活', type: 'main', index: 0 }]] },
      干活: { main: [[{ node: '完成', type: 'main', index: 0 }]] },
    },
  } as unknown as WorkflowDoc;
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
    const repo = repoWithWorkflow();
    const db = await openDb(':memory:');
    const t = await createTask(db, '健康拍', '验收', 'dev');
    const r = await engineTick(db, fakeAdapter(), undefined, { repoRoot: repo });
    expect(r.processed).toBe(1);
    expect((await getTask(db, t.id))!.status).toBe('completed'); // 不经合并的终点
    expect(await countRows(db, db.t.events, eq(db.t.events.kind, 'engine_tick_timeout'))).toBe(0);
  });

  it('首条任务查询暂时无响应：唤醒式时间跳跃不应让本进程永久停拍', async () => {
    const repo = repoWithWorkflow();
    const db = await openPg('t tick wake', { queueTimeoutS: 1 });
    const task = await createTask(db, '唤醒后推进', '验收', 'dev');
    const lease = await db.sql.reserve();
    const wallNow = Date.now.bind(Date);
    const monotonicNow = performance.now.bind(performance);
    const wallClock = vi.spyOn(Date, 'now');
    const monotonicClock = vi.spyOn(performance, 'now');
    const adapter = fakeAdapter();
    let first: ReturnType<typeof engineTick> | undefined;
    try {
      first = engineTick(db, adapter, undefined, { repoRoot: repo }, { pollMs: 5, diagnosticsTimeoutMs: 25 });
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
    expect((await engineTick(db, adapter, undefined, { repoRoot: repo })).processed).toBe(1);
    expect((await getTask(db, task.id))?.status).toBe('completed');
    expect((await engineTick(db, adapter, undefined, { repoRoot: repo })).transitions).toBe(0);
    expect((await listEvents(db, 'loop')).some(e => e.kind === 'engine_tick_timeout')).toBe(false);
  });

  it('生产计时仍会为真正未返回的拍停机并留痕：在飞任务停下等人（run_failed）', async () => {
    const repo = repoWithWorkflow();
    const db = await openDb(':memory:');
    const task = await createTask(db, '真正悬挂', '验收', 'dev');
    const adapter = fakeAdapter({ runAgentNode: () => new Promise<never>(() => {}) });
    const tick = engineTick(db, adapter, undefined, { repoRoot: repo }, { tickTimeoutMs: 500, pollMs: 5 });
    await expect(tick).rejects.toBeInstanceOf(TickTimeoutError);
    expect(engineTick(db, adapter)).toBe(tick);
    expect((await getTask(db, task.id))?.status).toBe('awaiting_human');
    const timeout = (await listEvents(db, task.id)).find(e => e.kind === 'engine_tick_timeout');
    expect(timeout?.payload).toMatchObject({ taskId: task.id, timeoutMs: 500 });
  });

  it('45min−ε 不触发：慢拍在上限内正常收官，无事件', async () => {
    const repo = repoWithWorkflow();
    const db = await openDb(':memory:');
    let clock = 0;
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const adapter = fakeAdapter({
      runAgentNode: async (a: AgentNodeArgs) => { await gate; return fakeAdapter().runAgentNode!(a, { id: 'x' } as never); },
    });
    const t = await createTask(db, '慢拍', '验收', 'dev');
    const p = engineTick(db, adapter, undefined, { repoRoot: repo }, { now: () => clock, pollMs: 1 });
    await delay(10);
    clock = TICK_TIMEOUT_MS - 1; // 45min−ε：仍在上限内
    await delay(15); // 数个轮询周期过去——若误设真实定时器/边界判断错会在此触发
    release();
    const r = await p;
    expect(r.processed).toBe(1);
    expect((await getTask(db, t.id))!.status).toBe('completed');
    expect(await countRows(db, db.t.events, eq(db.t.events.kind, 'engine_tick_timeout'))).toBe(0);
  });

  it('45min 触发：强制 reject + 在飞任务停下等人 + 留尸事件带 dag 轨与工位 + 毒化单飞闸', async () => {
    const repo = repoWithWorkflow();
    const db = await openDb(':memory:');
    let clock = 0;
    let nodeEntered!: () => void;
    const entered = new Promise<void>(r => { nodeEntered = r; });
    const adapter = fakeAdapter({
      runAgentNode: async (a: AgentNodeArgs) => { nodeEntered(); await new Promise<void>(() => {}); return { outcome: { kind: 'failed', reason: '' }, usage: { input: 0, output: 0 } }; }, // 永不返回=悬挂拍
    });
    const t = await createTask(db, '悬挂拍', '验收', 'dev');
    const p = engineTick(db, adapter, undefined, { repoRoot: repo }, { now: () => clock, pollMs: 1 });
    await entered; // doEngineTick 已进任务迭代（探针已更新、任务已转执行态）
    clock += TICK_TIMEOUT_MS; // 假时钟跨过 45min 边界
    await expect(p).rejects.toBeInstanceOf(TickTimeoutError);
    // 强制 reject：在飞任务停下等人（run_failed——环境性超时 ≠ 内容不合格）
    const task = await getTask(db, t.id);
    expect(task!.status).toBe('awaiting_human');
    const hold = (await listEvents(db, t.id)).filter(e => e.kind === 'hold').at(-1);
    expect(hold).toBeTruthy();
    expect((hold!.payload as Record<string, unknown>).kind).toBe('run_failed');
    const holdText = String((hold!.payload as Record<string, unknown>).reason ?? '');
    expect(holdText).toContain('45 分钟'); // 帽值入文
    expect(holdText).toContain('环境性'); // 分类意见
    expect(holdText).toContain('继续'); // 建议人工重驱动
    // 留尸事件：断言基于注入参数与 payload，不依赖 created_at
    const corpse = (await listEvents(db, t.id)).find(e => e.kind === 'engine_tick_timeout');
    expect(corpse).toBeTruthy();
    const payload = corpse!.payload as Record<string, unknown>;
    expect(payload.taskId).toBe(t.id);
    expect(payload.track).toBe('dag');
    expect(payload.station).toBe('干活'); // 探针随节点步进更新
    expect(payload.phase).toBe('implementing'); // 悬挂时的活动 phase（Agent 节点开跑前已转执行态）
    expect(payload.startedAt).toBe(new Date(0).toISOString()); // 拍起始=假时钟 0
    expect(payload.timeoutMs).toBe(TICK_TIMEOUT_MS);
    expect(payload.elapsedMs).toBe(TICK_TIMEOUT_MS);
    // 毒化单飞闸：后续 engineTick 快速显式失败（不静默复用悬挂 promise、不双拍互踩）
    await expect(engineTick(db, fakeAdapter())).rejects.toThrow(/不再开新拍/);
  });

  it('业务池堵住时，诊断有界且不放开单飞闸', async () => {
    const repo = repoWithWorkflow();
    const db = await openDb(':memory:');
    let clock = 0;
    let nodeEntered!: () => void;
    const entered = new Promise<void>(resolve => { nodeEntered = resolve; });
    await createTask(db, '诊断受阻', '验收', 'dev');
    const p = engineTick(db, fakeAdapter({ runAgentNode: async () => {
      nodeEntered();
      return new Promise<never>(() => {});
    } }), undefined, { repoRoot: repo }, { now: () => clock, pollMs: 1, diagnosticsTimeoutMs: 30 });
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
      const repo = repoWithWorkflow();
      const db = await openDb(':memory:');
      let clock = 0;
      let nodeEntered!: () => void;
      const entered = new Promise<void>(r => { nodeEntered = r; });
      const adapter = fakeAdapter({
        runAgentNode: async () => { nodeEntered(); await new Promise<void>(() => {}); return { outcome: { kind: 'failed', reason: '' }, usage: { input: 0, output: 0 } }; },
      });
      const t = await createTask(db, '旋钮拍', '验收', 'dev');
      const p = engineTick(db, adapter, undefined, { repoRoot: repo }, { now: () => clock, pollMs: 1 });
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
});

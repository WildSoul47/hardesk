// 会话（2026-12-21 乙档）：服务层（backend/sessions.ts）与 REST 面（backend/sessions-routes.ts）。
// - 生命周期：创建（快照冻结、缺省 idle/零用量）、读取、更新（标题/元数据随时、元数据按键合并、工具仅 idle）；
// - 状态流转与停止原因：running→idle 带 stop_reason（requires_action 的 event_ids）、离 idle 清掉、没带按 end_turn；
// - 平台事件：每个名字的载荷形状、坏载荷 400 人话、span.model_request_end 逐次累加与 session.usage 整体覆盖；
// - 列历史：names 过滤、processed_at gte（含端点、用户事件不算——processed_at 空）、游标翻页稳定序、limit 收口；
// - 发事件：整批原子（一条非法零写入）、按状态收发矩阵（requires_action 发普通消息整批拒）、处理器顺序调用且
//   处理器报错不回滚；
// - 用量汇总：usageByTask / usageRollup（会话→任务→流程）；
// - REST 面：列历史/发事件（201/400/409 形状）、SSE 实时流（live-only、ping、404）、权限闸（member 可发、
//   无 file 权限 403、未登录 401、跨站写 403）。
// REST 面直接调子应用（sessionRoutes），身份用桩（viewer 从 x-test-user 头读、角色按表查——照 makeIdentity 的
// requireAccess 语义复刻）；真身份的会话/成员逻辑归 auth.test，挂载与真闸的接线归 serve 的集成面。
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { openDb, type DB } from '../db.js';
import { shutdownPool } from '../db/pg.js';
import { AccessError, type AccessAction, type Identity, type Viewer } from '../auth.js';
import { ContractError } from '../contract-error.js';
import type { ProjectCtx } from '../serve.js';
import { countRows } from './db-fixture.js';
import { callerOf, createTestServer, rest } from './serve-fixture.js';
import {
  appendUserEvents, claimUserEvent, createSession, emitSessionEvent, getSession, latestNodeSession,
  listSessionEvents, pendingUserEvents, setSessionStatus, setUserEventHandler, updateSession, usageByTask, usageRollup,
  type SessionEventRow,
} from '../sessions.js';
import { sessionEventFrame, sessionRoutes } from '../sessions-routes.js';
import type { PlatformEventName } from '../../shared/schemas/sessions.js';

let repoRoot = '';
let db: DB;

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

/** 异步调用的 ContractError 断言：预期 rejects，回错误本体 */
const failAsync = async (call: Promise<unknown>): Promise<ContractError> =>
  (await call.catch(e => e)) as ContractError;

/** 会话事件总数（原子性断言用） */
const countEvents = (sessionId: string) =>
  countRows(db, db.t.session_events, eq(db.t.session_events.session_id, sessionId));

/** 平台事件清单（逐个名字过一遍载荷形状） */
const PLATFORM_CASES: Array<[PlatformEventName, Record<string, unknown>]> = [
  ['agent.message', { text: '你好', delta: false }],
  ['agent.thinking', { text: '想一想' }],
  ['agent.tool_use', { id: 't1', name: 'bash', input: { cmd: 'ls' } }],
  ['agent.tool_result', { id: 't1', name: 'bash', output: 'ok', isError: false }],
  ['agent.mcp_tool_use', { id: 'm1', name: 'search', input: { q: 'x' } }],
  ['agent.mcp_tool_result', { id: 'm1', name: 'search', output: '找到了' }],
  ['agent.custom_tool_use', { tool: '查库存', input: { sku: 'A-1' } }],
  ['session.status_running', {}],
  ['session.status_idle', { stop_reason: { type: 'end_turn' } }],
  ['session.updated', { fields: ['title'] }],
  ['session.deleted', {}],
  ['session.error', { message: '模型请求失败' }],
  ['session.usage', { usage: { input: 1, output: 2, cacheRead: 3 } }],
  ['span.model_request_start', {}],
  ['span.model_request_end', { usage: { input: 10, output: 5, cacheRead: 1, cacheWrite: 2 }, durationMs: 300 }],
  // 验收目标闸的评估进度（2026-12-22 丁档，规格 08）
  ['span.outcome_evaluation_start', { iteration: 1, station: '验收闸' }],
  ['span.outcome_evaluation_end', { iteration: 2, verdict: 'needs_revision', summary: '还有缺口', gaps: ['稿.md 缺结论'] }],
];

beforeAll(async () => {
  repoRoot = mkdtempSync(path.join(tmpdir(), 'hardesk-sessions-'));
  db = await openDb(':memory:');
});

afterAll(async () => {
  await shutdownPool();
  rmSync(repoRoot, { recursive: true, force: true });
});

// —— 生命周期：创建 / 读取 / 更新 ————————————————————————————————————————

describe('会话生命周期', () => {
  it('创建：快照冻结、缺省 idle、零用量、无停止原因与工具覆盖；形态不合规格与缺快照都是 400 人话', async () => {
    const s = await createSession(db, { kind: 'node', taskId: 'task-1', nodeName: '洗料', title: '第一次跑', snapshot: { agent: 'a1', env: { model: 'm' } }, metadata: { 屏: '画布' } });
    expect(s.kind).toBe('node');
    expect(s.task_id).toBe('task-1');
    expect(s.node_name).toBe('洗料');
    expect(s.title).toBe('第一次跑');
    expect(s.snapshot).toEqual({ agent: 'a1', env: { model: 'm' } });
    expect(s.status).toBe('idle');
    expect(s.metadata).toEqual({ 屏: '画布' });
    expect(s.tools).toBeNull();
    expect(s.stop_reason).toBeNull();
    expect(s.usage).toEqual({ input: 0, output: 0, cacheRead: 0 });
    expect(s.created_at).toBeInstanceOf(Date);
    expect(await getSession(db, s.id)).toEqual(s);
    // 形态不合规格＝400 人话
    const badKind = await failAsync(createSession(db, { kind: 'party' as never, snapshot: {} }));
    expect(badKind.status).toBe(400);
    expect(badKind.message).toContain('会话形态');
    // 快照必填：缺了、给了数组都不收
    const noSnapshot = await failAsync(createSession(db, { kind: 'chat', snapshot: undefined as never }));
    expect(noSnapshot.status).toBe(400);
    expect(noSnapshot.message).toContain('快照');
    const arraySnapshot = await failAsync(createSession(db, { kind: 'chat', snapshot: [] as never }));
    expect(arraySnapshot.status).toBe(400);
    // 聊天会话可以不挂任务
    const chat = await createSession(db, { kind: 'chat', snapshot: {} });
    expect(chat.task_id).toBeNull();
    expect(chat.node_name).toBeNull();
  });

  it('更新：标题/元数据随时可改（元数据按键合并）、工具仅 idle 可改（整体替换）、运行中改工具 409', async () => {
    const s = await createSession(db, { kind: 'chat', snapshot: {}, metadata: { a: 1, 深的: { x: 1 } } });
    let row = await updateSession(db, s.id, { title: '改名了', metadata: { b: 2, 深的: { x: 2 } } });
    expect(row.title).toBe('改名了');
    expect(row.metadata).toEqual({ a: 1, b: 2, 深的: { x: 2 } }); // 按键合并：没给的 a 原样
    // 工具覆盖（idle 时）
    row = await updateSession(db, s.id, { tools: { mcps: ['crm'], tools: ['read'] } });
    expect(row.tools).toEqual({ mcps: ['crm'], tools: ['read'] });
    // 改动发 session.updated（fields 列出改了哪些）
    const fields = (await listSessionEvents(db, s.id, { names: ['session.updated'] })).events
      .map(e => (e.payload as { fields: string[] }).fields);
    expect(fields).toEqual([['title', 'metadata'], ['tools']]);
    // 运行中：工具不可改（409），标题/元数据照常
    await setSessionStatus(db, s.id, 'running');
    const busy = await failAsync(updateSession(db, s.id, { tools: null }));
    expect(busy.status).toBe(409);
    expect(busy.message).toContain('不空闲');
    row = await updateSession(db, s.id, { metadata: { 跑中: true } });
    expect(row.metadata).toEqual({ a: 1, b: 2, 深的: { x: 2 }, 跑中: true });
    // 回到 idle 之后可以整体替换（null＝清掉覆盖）
    await setSessionStatus(db, s.id, 'idle', { type: 'end_turn' });
    row = await updateSession(db, s.id, { tools: null });
    expect(row.tools).toBeNull();
    // 查无此会话＝404 人话
    const gone = await failAsync(updateSession(db, 'no-such-id', { title: 'x' }));
    expect(gone.status).toBe(404);
    expect(gone.message).toContain('找不到会话');
  });

  it('latestNodeSession：任务里某节点最近一次激活的会话（聊天会话不掺和）', async () => {
    const taskId = 'task-latest';
    await createSession(db, { kind: 'node', taskId, nodeName: '装配', snapshot: {} });
    await sleep(5);
    const second = await createSession(db, { kind: 'node', taskId, nodeName: '装配', snapshot: {} });
    await createSession(db, { kind: 'node', taskId, nodeName: '质检', snapshot: {} });
    await createSession(db, { kind: 'chat', taskId, snapshot: {} });
    const latest = await latestNodeSession(db, taskId, '装配');
    expect(latest!.id).toBe(second.id);
    expect(await latestNodeSession(db, taskId, '没有的节点')).toBeUndefined();
  });
});

// —— 状态流转与停止原因 ————————————————————————————————————————————————

describe('状态流转与停止原因', () => {
  it('idle→running→idle：发 status_running / status_idle（idle 带停止原因）；离 idle 清停止原因；没带按 end_turn', async () => {
    const s = await createSession(db, { kind: 'node', taskId: 't', nodeName: 'n', snapshot: {} });
    await setSessionStatus(db, s.id, 'running');
    expect((await getSession(db, s.id))!.status).toBe('running');
    // 回 idle 带 requires_action：停止原因落库，event_ids 原样（等待中的平台事件 id）
    const waiting = await setSessionStatus(db, s.id, 'idle', { type: 'requires_action', event_ids: ['evt-1', 'evt-2'] });
    expect(waiting.status).toBe('idle');
    expect(waiting.stop_reason).toEqual({ type: 'requires_action', event_ids: ['evt-1', 'evt-2'] });
    const idleEvents = (await listSessionEvents(db, s.id, { names: ['session.status_idle'] })).events;
    expect(idleEvents).toHaveLength(1);
    expect(idleEvents[0]!.payload).toEqual({ stop_reason: { type: 'requires_action', event_ids: ['evt-1', 'evt-2'] } });
    const runningEvents = (await listSessionEvents(db, s.id, { names: ['session.status_running'] })).events;
    expect(runningEvents).toHaveLength(1);
    // 再进 running：停止原因清掉（它只属于停下等输入的时段）
    const back = await setSessionStatus(db, s.id, 'running');
    expect(back.stop_reason).toBeNull();
    // 回 idle 没带原因：按 end_turn 收口（打断也用它收尾）
    const ended = await setSessionStatus(db, s.id, 'idle');
    expect(ended.stop_reason).toEqual({ type: 'end_turn' });
    // 已经 idle 再调一次 idle：状态没变，不发事件（idle 事件还是之前那两条：requires_action 与 end_turn）
    await setSessionStatus(db, s.id, 'idle', { type: 'refusal' });
    expect((await listSessionEvents(db, s.id, { names: ['session.status_idle'] })).events).toHaveLength(2);
    // 状态值域托底：不认识的 400
    expect((await failAsync(setSessionStatus(db, s.id, 'away' as never))).status).toBe(400);
  });
});

// —— 平台事件：载荷形状与用量记账 ————————————————————————————————————————

describe('平台事件', () => {
  it('每个平台事件名都发得出、落得进（processed_at=created_at）；坏载荷与坏名字 400 人话', async () => {
    const s = await createSession(db, { kind: 'chat', snapshot: {} });
    const rows: SessionEventRow[] = [];
    for (const [name, payload] of PLATFORM_CASES) {
      rows.push(await emitSessionEvent(db, s.id, name, payload));
    }
    expect(rows).toHaveLength(PLATFORM_CASES.length);
    for (const row of rows) {
      expect(row.processed_at).toEqual(row.created_at); // 平台自己发的事件插入即算已处理（可作续传锚点）
      expect(row.session_id).toBe(s.id);
    }
    const { events } = await listSessionEvents(db, s.id, { limit: 500 });
    expect(events.map(e => e.name)).toEqual(PLATFORM_CASES.map(([name]) => name));
    // 坏载荷：缺字段、负数、缺必填
    const noDelta = await failAsync(emitSessionEvent(db, s.id, 'agent.message', { text: 'x' }));
    expect(noDelta.status).toBe(400);
    expect(noDelta.message).toContain('agent.message 的载荷不合规格');
    const negative = await failAsync(emitSessionEvent(db, s.id, 'span.model_request_end', { usage: { input: -1, output: 0 } }));
    expect(negative.status).toBe(400);
    const missing = await failAsync(emitSessionEvent(db, s.id, 'session.usage', { usage: { input: 1, output: 2 } }));
    expect(missing.status).toBe(400);
    // 名字不认识
    const unknown = await failAsync(emitSessionEvent(db, s.id, 'agent.bogus' as never, {}));
    expect(unknown.status).toBe(400);
    expect(unknown.message).toContain('不认识');
    // 查无此会话
    expect((await failAsync(emitSessionEvent(db, 'nope', 'agent.message', { text: '', delta: true }))).status).toBe(404);
  });

  it('用量记账：span.model_request_end 逐次累加（cacheRead 可缺）、session.usage 整体覆盖', async () => {
    const s = await createSession(db, { kind: 'node', taskId: 't-usage', nodeName: 'n', snapshot: {} });
    await emitSessionEvent(db, s.id, 'span.model_request_end', { usage: { input: 100, output: 50 } }); // cacheRead 缺省不加
    expect((await getSession(db, s.id))!.usage).toEqual({ input: 100, output: 50, cacheRead: 0 });
    await emitSessionEvent(db, s.id, 'span.model_request_end', { usage: { input: 10, output: 5, cacheRead: 7 } });
    expect((await getSession(db, s.id))!.usage).toEqual({ input: 110, output: 55, cacheRead: 7 });
    await emitSessionEvent(db, s.id, 'session.usage', { usage: { input: 1, output: 2, cacheRead: 3 } }); // 整体覆盖
    expect((await getSession(db, s.id))!.usage).toEqual({ input: 1, output: 2, cacheRead: 3 });
  });

  it('工具输出带 NUL 字节也能落库（22P05 清洗）：NUL 换成替换符，事件照常入流（#7）', async () => {
    const s = await createSession(db, { kind: 'node', taskId: 't-nul', nodeName: 'n', snapshot: {} });
    // Agent 用 bash 读二进制文件：工具结果文本里就是有 \u0000——修复前这条 insert 被 Postgres 弹飞（22P05）
    const row = await emitSessionEvent(db, s.id, 'agent.tool_result', {
      id: 't1', name: 'bash',
      output: '=== splits0.xml (8512 bytes) ===\n\u0003\u0000binary\u0000tail\n',
    });
    expect(row.name).toBe('agent.tool_result');
    expect(row.payload.output).not.toContain('\u0000');
    expect(row.payload.output).toContain('\uFFFD');
    expect((row.payload.output as string).split('\uFFFD')).toHaveLength(3); // 两处 NUL 各换一个
    // 嵌在对象／数组里的 NUL 一并清洗
    const nested = await emitSessionEvent(db, s.id, 'agent.tool_use', { id: 't2', name: 'bash', input: { cmd: 'cat f', files: ['a\u0000b'] } });
    expect(JSON.stringify(nested.payload)).not.toContain('\\u0000');
    // 洗过之后这些事件在真实 Postgres 上读得回来（修复前整条 insert 拒收，会话事件流从此断流）
    const { events } = await listSessionEvents(db, s.id, { names: ['agent.tool_result', 'agent.tool_use'] });
    expect(events.map(e => e.name)).toEqual(['agent.tool_result', 'agent.tool_use']);
  });
});

// —— 列历史：过滤、续传锚点、游标翻页 ————————————————————————————————————————

describe('列历史', () => {
  it('names 过滤；processed_at gte 含端点且用户事件不算（processed_at 空）；坏时间与外来游标 400', async () => {
    const s = await createSession(db, { kind: 'chat', snapshot: {} });
    await emitSessionEvent(db, s.id, 'agent.message', { text: '一', delta: true });
    await sleep(6);
    const second = await emitSessionEvent(db, s.id, 'agent.thinking', { text: '二' });
    await sleep(6);
    await emitSessionEvent(db, s.id, 'agent.message', { text: '三', delta: false });
    await appendUserEvents(db, s.id, [{ name: 'user.message', payload: { text: '用户插话' } }]);
    // names 过滤
    const messages = await listSessionEvents(db, s.id, { names: ['agent.message'] });
    expect(messages.events.map(e => (e.payload as { text: string }).text)).toEqual(['一', '三']);
    // processed_at gte（含端点）：锚在第二条，回来第二、三条；用户事件 processed_at 空，不进补拉
    const backfilled = await listSessionEvents(db, s.id, { processedAtGte: second.created_at.toISOString() });
    expect(backfilled.events.map(e => e.name)).toEqual(['agent.thinking', 'agent.message']);
    expect(backfilled.events.some(e => e.name === 'user.message')).toBe(false);
    // 坏时间
    expect((await failAsync(listSessionEvents(db, s.id, { processedAtGte: '昨天' }))).status).toBe(400);
    // 外来游标（不是本会话历史里的 id）
    expect((await failAsync(listSessionEvents(db, s.id, { cursor: 'not-in-history' }))).status).toBe(400);
    // 查无此会话
    expect((await failAsync(listSessionEvents(db, 'nope', {}))).status).toBe(404);
  });

  it('游标翻页：created_at,id 稳定序、页与页拼接等于全列、翻完 nextCursor=null；limit 收口', async () => {
    const s = await createSession(db, { kind: 'chat', snapshot: {} });
    for (let i = 0; i < 7; i++) await emitSessionEvent(db, s.id, 'agent.thinking', { text: `第${i}段` });
    const whole = (await listSessionEvents(db, s.id, { limit: 500 })).events;
    expect(whole).toHaveLength(7);
    // 稳定序：同一次列与分页列出的顺序一致
    const orderKey = (e: SessionEventRow) => `${e.created_at.toISOString()}\u0000${e.id}`;
    expect([...whole].sort((a, b) => orderKey(a).localeCompare(orderKey(b))).map(e => e.id)).toEqual(whole.map(e => e.id));
    // 一页 3 条，翻三轮
    const page1 = await listSessionEvents(db, s.id, { limit: 3 });
    expect(page1.events).toHaveLength(3);
    expect(page1.nextCursor).toBe(page1.events[2]!.id);
    const page2 = await listSessionEvents(db, s.id, { limit: 3, cursor: page1.nextCursor! });
    expect(page2.events).toHaveLength(3);
    const page3 = await listSessionEvents(db, s.id, { limit: 3, cursor: page2.nextCursor! });
    expect(page3.events).toHaveLength(1);
    expect(page3.nextCursor).toBeNull();
    const ids = [...page1.events, ...page2.events, ...page3.events].map(e => e.id);
    expect(ids).toEqual(whole.map(e => e.id)); // 拼接=全列，不重不漏
    // limit 收口：0 → 至少 1；超过上限按上限
    expect((await listSessionEvents(db, s.id, { limit: 0 })).events).toHaveLength(1);
    expect((await listSessionEvents(db, s.id, { limit: 9999 })).events).toHaveLength(7);
    expect((await listSessionEvents(db, s.id, {})).events).toHaveLength(7); // 缺省 100 全给
  });
});

// —— 发事件：整批原子、状态闸、处理器 ————————————————————————————————————————

describe('发事件（客户端 → 平台）', () => {
  it('整批原子：一条非法（空正文/坏名字）⇒ 整批零写入，逐条给到第几条；批太大 400', async () => {
    const s = await createSession(db, { kind: 'chat', snapshot: {} });
    const before = await countEvents(s.id);
    const blank = await failAsync(appendUserEvents(db, s.id, [
      { name: 'user.message', payload: { text: '好的' } },
      { name: 'user.message', payload: { text: '   ' } }, // 全空白＝非法
    ]));
    expect(blank.status).toBe(400);
    expect(blank.message).toContain('整批不写入');
    expect(blank.extra.errors![0]).toContain('第 2 条');
    expect(blank.extra.errors![0]).toContain('user.message');
    expect(await countEvents(s.id)).toBe(before);
    const badName = await failAsync(appendUserEvents(db, s.id, [
      { name: 'agent.message', payload: { text: '冒充平台' } },
    ]));
    expect(badName.status).toBe(400);
    expect(badName.extra.errors![0]).toContain('不认识');
    expect(await countEvents(s.id)).toBe(before);
    const oversize = await failAsync(appendUserEvents(db, s.id, Array.from({ length: 11 }, () => ({ name: 'user.interrupt', payload: {} }))));
    expect(oversize.status).toBe(400);
    expect(oversize.message).toContain('1–10');
    // 正文超长也是 400（20000 上限）
    const tooLong = await failAsync(appendUserEvents(db, s.id, [{ name: 'user.message', payload: { text: '长'.repeat(20001) } }]));
    expect(tooLong.status).toBe(400);
    expect(tooLong.extra.errors![0]).toContain('20000');
  });

  it('按状态收发矩阵：idle 收新消息、running 收追加指令与打断、requires_action 只收回传/审批/打断（普通消息整批拒）', async () => {
    // idle：收 user.message（开启新一轮）与 user.interrupt（空操作也收下）；回传不收
    const idle = await createSession(db, { kind: 'chat', snapshot: {} });
    const okIdle = await appendUserEvents(db, idle.id, [
      { name: 'user.message', payload: { text: '开始吧' } },
      { name: 'user.interrupt', payload: {} },
    ]);
    expect(okIdle.events.map(e => e.name)).toEqual(['user.message', 'user.interrupt']);
    expect(okIdle.errors).toEqual([]);
    expect(okIdle.events.every(e => e.processed_at === null)).toBe(true); // 客户端事件等消费方标记
    const idleReject = await failAsync(appendUserEvents(db, idle.id, [{ name: 'user.custom_tool_result', payload: { tool: '查库存', result: '有货' } }]));
    expect(idleReject.status).toBe(409);
    expect(idleReject.message).toContain('没有等待回传');

    // running：收追加指令与打断；夹一条回传 ⇒ 整批 409 零写入
    const running = await createSession(db, { kind: 'node', taskId: 't', nodeName: 'n', snapshot: {} });
    await setSessionStatus(db, running.id, 'running');
    const steer = await appendUserEvents(db, running.id, [{ name: 'user.message', payload: { text: '中途追加：注意别删测试' } }]);
    expect(steer.events).toHaveLength(1);
    await appendUserEvents(db, running.id, [{ name: 'user.interrupt', payload: {} }]);
    const beforeRunning = await countEvents(running.id);
    const mixedBatch = await failAsync(appendUserEvents(db, running.id, [
      { name: 'user.message', payload: { text: '这条合法' } },
      { name: 'user.tool_confirmation', payload: { tool: 'bash', decision: 'approve' } }, // running 不收审批
    ]));
    expect(mixedBatch.status).toBe(409);
    expect(mixedBatch.message).toContain('正在执行');
    expect(await countEvents(running.id)).toBe(beforeRunning); // 同批哪怕全是合法事件也一并零写入

    // idle＋requires_action：回传/审批/打断可收；user.message 整批拒（要转向，先打断再发）
    const waiting = await createSession(db, { kind: 'node', taskId: 't', nodeName: 'n', snapshot: {} });
    await setSessionStatus(db, waiting.id, 'idle', { type: 'requires_action', event_ids: ['wait-1'] });
    const confirm = await appendUserEvents(db, waiting.id, [{ name: 'user.tool_confirmation', payload: { tool: 'bash', decision: 'reject', note: '先不跑' } }]);
    expect(confirm.events).toHaveLength(1);
    await appendUserEvents(db, waiting.id, [{ name: 'user.custom_tool_result', payload: { tool: '查库存', result: '没货' } }]);
    const beforeWaiting = await countEvents(waiting.id);
    const turnAside = await failAsync(appendUserEvents(db, waiting.id, [
      { name: 'user.message', payload: { text: '换个方向' } }, // 等人处理期间发普通消息
    ]));
    expect(turnAside.status).toBe(409);
    expect(turnAside.message).toContain('要转向，先打断再发');
    expect(await countEvents(waiting.id)).toBe(beforeWaiting);

    // rescheduling：暂不收
    const resched = await createSession(db, { kind: 'node', taskId: 't', nodeName: 'n', snapshot: {} });
    await setSessionStatus(db, resched.id, 'rescheduling');
    const migrating = await failAsync(appendUserEvents(db, resched.id, [{ name: 'user.message', payload: { text: '在吗' } }]));
    expect(migrating.status).toBe(409);
    expect(migrating.message).toContain('重新调度');

    // terminated：不再接受交互
    const dead = await createSession(db, { kind: 'chat', snapshot: {} });
    await setSessionStatus(db, dead.id, 'terminated');
    const killed = await failAsync(appendUserEvents(db, dead.id, [{ name: 'user.interrupt', payload: {} }]));
    expect(killed.status).toBe(409);
    expect(killed.message).toContain('已终止');

    // 查无此会话 404
    expect((await failAsync(appendUserEvents(db, 'nope', [{ name: 'user.interrupt', payload: {} }]))).status).toBe(404);
  });

  it('空闲的节点会话不收消息（一轮就是一次运行，收口后没人处理）：409 人话、零写入；打断是空操作照收', async () => {
    const node = await createSession(db, { kind: 'node', taskId: 't', nodeName: 'n', snapshot: {} });
    const rejected = await failAsync(appendUserEvents(db, node.id, [{ name: 'user.message', payload: { text: '再改改' } }]));
    expect(rejected.status).toBe(409);
    expect(rejected.message).toContain('这次运行已经收口');
    expect(rejected.message).toContain('往任务里追加材料');
    expect(await countEvents(node.id)).toBe(0);
    const built = await createSession(db, { kind: 'ar', snapshot: {} });
    expect((await failAsync(appendUserEvents(db, built.id, [{ name: 'user.message', payload: { text: '在吗' } }]))).status).toBe(409);
    // 聊天会话空闲时发消息就是开一轮，照收
    const chat = await createSession(db, { kind: 'chat', snapshot: {} });
    expect((await appendUserEvents(db, chat.id, [{ name: 'user.message', payload: { text: '在吗' } }])).events).toHaveLength(1);
  });

  it('待消费清单与认领：pendingUserEvents 只给 processed_at 空的（sinceIso 含端点、after 严格排后）；claimUserEvent 只认领一次', async () => {
    const s = await createSession(db, { kind: 'node', taskId: 't', nodeName: 'n', snapshot: {} });
    await setSessionStatus(db, s.id, 'running');
    const a = await appendUserEvents(db, s.id, [{ name: 'user.message', payload: { text: '一' } }]);
    await sleep(5);
    const b = await appendUserEvents(db, s.id, [{ name: 'user.interrupt', payload: {} }, { name: 'user.message', payload: { text: '三' } }]);
    const names = (rows: { name: string }[]) => rows.map(e => e.name);
    expect(names(await pendingUserEvents(db, s.id))).toEqual(['user.message', 'user.interrupt', 'user.message']);
    // sinceIso：写入时间不早于它（含）
    expect(names(await pendingUserEvents(db, s.id, { sinceIso: b.events[0]!.created_at.toISOString() }))).toEqual(['user.interrupt', 'user.message']);
    // after：只要严格排在某条之后的
    expect(names(await pendingUserEvents(db, s.id, { after: { created_at: a.events[0]!.created_at, id: a.events[0]!.id } }))).toEqual(['user.interrupt', 'user.message']);
    // 认领一次就归它：第二次认领不到，也不再出现在待消费清单里
    expect((await claimUserEvent(db, a.events[0]!.id))?.payload).toEqual({ text: '一' });
    expect(await claimUserEvent(db, a.events[0]!.id)).toBeNull();
    expect(names(await pendingUserEvents(db, s.id))).toEqual(['user.interrupt', 'user.message']);
  });

  it('处理器按顺序 await 调用、收到 (sessionId, event, session)；处理器报错逐条折进 errors 且不回滚', async () => {
    const calls: Array<{ sessionId: string; name: string; text?: string; sessionStatus: string }> = [];
    setUserEventHandler(async (sessionId, event, session) => {
      calls.push({
        sessionId,
        name: event.name,
        text: event.name === 'user.message' ? (event.payload as { text: string }).text : undefined,
        sessionStatus: session.status,
      });
      if (event.name === 'user.message' && (event.payload as { text: string }).text === '炸') throw new Error('处理器炸了');
    });
    try {
      const s = await createSession(db, { kind: 'chat', snapshot: {} });
      const result = await appendUserEvents(db, s.id, [
        { name: 'user.message', payload: { text: '第一条', 多余的键: '会被剥掉' } },
        { name: 'user.message', payload: { text: '炸' } },
        { name: 'user.interrupt', payload: {} },
      ], 'member-1');
      expect(result.events).toHaveLength(3);
      expect(result.errors).toEqual([{ index: 1, message: '处理器炸了' }]); // 报错按批内序号给
      // 顺序调用、参数齐全；报错不影响其余事件的派发
      expect(calls.map(c => `${c.name}:${c.text ?? '-'}`)).toEqual(['user.message:第一条', 'user.message:炸', 'user.interrupt:-']);
      expect(calls[0]).toMatchObject({ sessionId: s.id, sessionStatus: 'idle' });
      // 事件照常持久化（处理器报错不回滚）；多余键被剥掉
      const stored = await listSessionEvents(db, s.id, { names: ['user.message'] });
      expect(stored.events).toHaveLength(2);
      expect(stored.events[0]!.payload).toEqual({ text: '第一条' });
      // 没有处理器时事件只持久化不处理
      setUserEventHandler(null);
      const quiet = await appendUserEvents(db, s.id, [{ name: 'user.message', payload: { text: '没人处理' } }]);
      expect(quiet.errors).toEqual([]);
    } finally {
      setUserEventHandler(null);
    }
  });
});

// —— 用量汇总：会话 → 任务 → 流程 ————————————————————————————————————————

describe('用量汇总', () => {
  // 独占一个库：usageRollup 的无过滤口径是「全项目的会话」，混进本文件其它用例的会话就没法精确断言
  let udb: DB;
  beforeAll(async () => { udb = await openDb(':memory:'); });

  it('usageByTask 列任务名下全部会话；usageRollup 按任务（＋流程）聚合，可按 taskId/workflow 过滤', async () => {
    await udb.d.insert(udb.t.tasks).values([
      { id: 'task-a', title: '任务A', acceptance_criteria: '齐', created_at: new Date().toISOString(), updated_at: new Date().toISOString(), workflow: '洗配装' },
      { id: 'task-b', title: '任务B', acceptance_criteria: '齐', created_at: new Date().toISOString(), updated_at: new Date().toISOString(), workflow: '洗配装' },
    ]);
    const a1 = await createSession(udb, { kind: 'node', taskId: 'task-a', nodeName: '洗料', snapshot: {} });
    await emitSessionEvent(udb, a1.id, 'span.model_request_end', { usage: { input: 100, output: 50, cacheRead: 5 } });
    const a2 = await createSession(udb, { kind: 'node', taskId: 'task-a', nodeName: '装配', snapshot: {} });
    await emitSessionEvent(udb, a2.id, 'session.usage', { usage: { input: 5, output: 5, cacheRead: 0 } });
    const b1 = await createSession(udb, { kind: 'node', taskId: 'task-b', nodeName: '洗料', snapshot: {} });
    await emitSessionEvent(udb, b1.id, 'span.model_request_end', { usage: { input: 1, output: 2 } });
    const free = await createSession(udb, { kind: 'chat', snapshot: {} }); // 不挂任务：成本兜底桶里自己一组
    await emitSessionEvent(udb, free.id, 'session.usage', { usage: { input: 9, output: 9, cacheRead: 9 } });

    const byTask = await usageByTask(udb, 'task-a');
    expect(byTask).toEqual([
      { sessionId: a1.id, nodeName: '洗料', usage: { input: 100, output: 50, cacheRead: 5 } },
      { sessionId: a2.id, nodeName: '装配', usage: { input: 5, output: 5, cacheRead: 0 } },
    ]);

    const all = await usageRollup(udb, {});
    expect(all.bySession).toHaveLength(4);
    expect(all.totals).toEqual([
      { taskId: 'task-a', workflow: '洗配装', usage: { input: 105, output: 55, cacheRead: 5 } },
      { taskId: 'task-b', workflow: '洗配装', usage: { input: 1, output: 2, cacheRead: 0 } },
      { taskId: null, workflow: null, usage: { input: 9, output: 9, cacheRead: 9 } },
    ]);
    const workflowOnly = await usageRollup(udb, { workflow: '洗配装' });
    expect(workflowOnly.bySession.map(s => s.sessionId).sort()).toEqual([a1.id, a2.id, b1.id].sort());
    expect(workflowOnly.totals).toHaveLength(2);
    const taskOnly = await usageRollup(udb, { taskId: 'task-a' });
    expect(taskOnly.bySession).toHaveLength(2);
    expect(taskOnly.totals).toEqual([{ taskId: 'task-a', workflow: '洗配装', usage: { input: 105, output: 55, cacheRead: 5 } }]);
  });
});

// —— REST 面：列历史 / 发事件 / 实时流 / 权限闸 ————————————————————————————————————

/** 测试身份源：viewer 从 x-test-user 头读，角色按表查（照 makeIdentity.requireAccess 的语义复刻） */
function stubIdentity(roles: Map<string, string>): Identity {
  const viewerOf = async (headers: Headers): Promise<Viewer | null> => {
    const id = headers.get('x-test-user');
    return id ? { id, name: id, email: `${id}@test`, isAdmin: false } : null;
  };
  return {
    viewer: viewerOf,
    role: async () => null,
    require: async (user: Viewer | null, action: AccessAction, schema?: string) => {
      if (!user) throw new AccessError(401);
      if (action === 'session') return user;
      if (schema) {
        const role = roles.get(`${schema}:${user.id}`);
        if (role && (action !== 'approve' || role === 'approver')) return user;
      }
      throw new AccessError(403);
    },
  } as unknown as Identity;
}

describe('REST 面', () => {
  let app: ReturnType<typeof sessionRoutes>;
  const memberHeaders = { 'x-test-user': 'member', 'content-type': 'application/json' };

  beforeAll(() => {
    const roles = new Map<string, string>();
    roles.set(`${db.schema}:member`, 'member'); // 成员：read/file 都过
    // 子应用的 ContractError 在线上由 serve.ts 的 onError 折成 { error, ... } 回包；这里包一层同款折算，
    // 让子应用脱离主应用也能测（挂载后行为与此一致）。
    const inner = sessionRoutes({ db } as unknown as ProjectCtx, stubIdentity(roles), { pingIntervalMs: 40 });
    const wrapped = new Hono();
    wrapped.onError((thrown, c) => {
      if (thrown instanceof ContractError) {
        return c.body(JSON.stringify({ error: thrown.message, ...thrown.extra }, null, 2), thrown.status as never,
          { 'content-type': 'application/json; charset=utf-8' });
      }
      return c.body(JSON.stringify({ error: String((thrown as Error).message ?? thrown) }), 500 as never,
        { 'content-type': 'application/json; charset=utf-8' });
    });
    wrapped.route('/', inner);
    app = wrapped as unknown as ReturnType<typeof sessionRoutes>;
  });

  const post = (id: string, body: unknown, headers: Record<string, string> = memberHeaders) =>
    app.request(`/${id}/events`, { method: 'POST', headers, body: JSON.stringify(body) });

  it('GET /:id/events：清单、names 过滤、processed_at、limit；未知会话 404', async () => {
    const s = await createSession(db, { kind: 'chat', snapshot: {} });
    await emitSessionEvent(db, s.id, 'agent.message', { text: '一', delta: true });
    await sleep(4);
    const second = await emitSessionEvent(db, s.id, 'agent.thinking', { text: '二' });
    const res = await app.request(`/${s.id}/events`, { headers: { 'x-test-user': 'member' } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.events).toHaveLength(2);
    expect(body.nextCursor).toBeNull();
    expect(body.events[0]).toMatchObject({ name: 'agent.message', payload: { text: '一', delta: true } });
    // names 过滤（逗号分隔）
    const filtered = await app.request(`/${s.id}/events?names=agent.thinking,agent.message`, { headers: { 'x-test-user': 'member' } });
    expect((await filtered.json()).events).toHaveLength(2);
    // processed_at 锚点（含端点）
    const gte = await app.request(`/${s.id}/events?processed_at=${encodeURIComponent(second.created_at.toISOString())}`, { headers: { 'x-test-user': 'member' } });
    expect((await gte.json()).events.map((e: { name: string }) => e.name)).toEqual(['agent.thinking']);
    // limit 与游标
    const paged = await app.request(`/${s.id}/events?limit=1`, { headers: { 'x-test-user': 'member' } });
    const pagedBody = await paged.json();
    expect(pagedBody.nextCursor).toBe(pagedBody.events[0].id);
    // 未知会话：404 人话（JSON，先于任何流）
    const missing = await app.request('/no-such-session/events', { headers: { 'x-test-user': 'member' } });
    expect(missing.status).toBe(404);
    expect((await missing.json()).error).toContain('找不到会话');
  });

  it('POST /:id/events：201 { events, errors }；400 { error, errors }；409 状态冲突；404 未知会话', async () => {
    const s = await createSession(db, { kind: 'chat', snapshot: {} });
    const created = await post(s.id, { events: [{ name: 'user.message', payload: { text: 'REST 第一句' } }, { name: 'user.interrupt' }] });
    expect(created.status).toBe(201);
    const okBody = await created.json();
    expect(okBody.events.map((e: { name: string }) => e.name)).toEqual(['user.message', 'user.interrupt']);
    expect(okBody.errors).toEqual([]);
    // 校验失败：400 + 逐条 errors，零写入
    const invalid = await post(s.id, { events: [{ name: 'user.message', payload: { text: '好' } }, { name: 'user.message', payload: { text: '  ' } }] });
    expect(invalid.status).toBe(400);
    const invalidBody = await invalid.json();
    expect(invalidBody.error).toContain('整批不写入');
    expect(invalidBody.errors[0]).toContain('第 2 条');
    // 未知会话：404
    const missing = await post('no-such-session', { events: [{ name: 'user.interrupt' }] });
    expect(missing.status).toBe(404);
    // 运行中夹回传：409（整批）
    const running = await createSession(db, { kind: 'chat', snapshot: {} });
    await setSessionStatus(db, running.id, 'running');
    const conflict = await post(running.id, { events: [{ name: 'user.custom_tool_result', payload: { tool: '查库存', result: '有货' } }] });
    expect(conflict.status).toBe(409);
    expect((await conflict.json()).error).toContain('正在执行');
    // requires_action 发普通消息：409 整批拒（要转向，先打断再发）
    const waiting = await createSession(db, { kind: 'chat', snapshot: {} });
    await setSessionStatus(db, waiting.id, 'idle', { type: 'requires_action', event_ids: ['w1'] });
    const turnAside = await post(waiting.id, { events: [{ name: 'user.message', payload: { text: '转向' } }] });
    expect(turnAside.status).toBe(409);
    expect((await turnAside.json()).error).toContain('要转向，先打断再发');
  });

  it('权限闸：member 可读可发；无角色 403；未登录 401；跨站写 403', async () => {
    const s = await createSession(db, { kind: 'chat', snapshot: {} });
    // 未登录：先于一切（GET/POST 都 401）
    expect((await app.request(`/${s.id}/events`)).status).toBe(401);
    expect((await app.request(`/${s.id}/stream`)).status).toBe(401);
    // 无角色（不在成员表）：403
    const ghost = { 'x-test-user': 'ghost' };
    expect((await app.request(`/${s.id}/events`, { headers: ghost })).status).toBe(403);
    expect((await post(s.id, { events: [{ name: 'user.interrupt' }] }, ghost)).status).toBe(403);
    // member：read 过、file 过（POST 发 user.message）
    expect((await app.request(`/${s.id}/events`, { headers: { 'x-test-user': 'member' } })).status).toBe(200);
    expect((await post(s.id, { events: [{ name: 'user.message', payload: { text: '成员可发' } }] })).status).toBe(201);
    // 跨站写（Origin 与站点不符）：403——无 Origin 的 curl/CLI 不受影响
    const crossSite = await post(s.id, { events: [{ name: 'user.interrupt' }] }, { ...memberHeaders, origin: 'https://evil.example' });
    expect(crossSite.status).toBe(403);
    expect((await crossSite.json()).error).toContain('跨站');
  });

  it('SSE 实时流：live-only（绝不回放历史）、帧格式 id/event/data（带 created_at）、ping 保活、未知会话 404', async () => {
    const s = await createSession(db, { kind: 'chat', snapshot: {} });
    const before = await emitSessionEvent(db, s.id, 'agent.thinking', { text: '连接前的思考' }); // 不得出现在流里
    const ctrl = new AbortController();
    const res = await app.request(`/${s.id}/stream`, { headers: { 'x-test-user': 'member' }, signal: ctrl.signal });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    expect(res.headers.get('cache-control')).toBe('no-cache');
    expect(res.headers.get('x-accel-buffering')).toBe('no');
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    // 逐块读流（读请求保持挂起不丢块），直到谓词满足或超时
    let pending = reader.read();
    const readUntil = async (done: (text: string) => boolean, timeoutMs = 2000): Promise<string> => {
      let text = '';
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const arrived = await Promise.race([pending, sleep(50).then(() => null)]);
        if (!arrived) continue;
        pending = reader.read();
        text += decoder.decode(arrived.value ?? new Uint8Array(), { stream: true });
        if (done(text)) return text;
      }
      throw new Error(`等 SSE 帧超时，已收到：${JSON.stringify(text)}`);
    };
    // 连上先发 retry
    const head = await readUntil(text => text.includes('retry: 2000'));
    expect(head).toContain('retry: 2000');
    // 连接之后发出的事件才推；历史不回放
    const live = await emitSessionEvent(db, s.id, 'agent.message', { text: '连接后的回复', delta: false });
    const frames = await readUntil(text => text.includes('连接后的回复') && text.includes(': ping'));
    expect(frames).toContain(`id: ${live.id}`);
    expect(frames).toContain('event: agent.message');
    expect(frames).toContain(sessionEventFrame(live).trim()); // 帧格式逐字一致（data 带 created_at）
    expect(frames).not.toContain(before.id); // live-only
    expect(frames).toContain(': ping'); // 40ms 的保活帧真的来了
    // 断开：订阅与计时器清理（不吊进程）
    ctrl.abort();
    await sleep(10);
    // 断线重连不补旧账：新流只推新事件
    const ctrl2 = new AbortController();
    const res2 = await app.request(`/${s.id}/stream`, { headers: { 'x-test-user': 'member' }, signal: ctrl2.signal });
    const reader2 = res2.body!.getReader();
    const decoder2 = new TextDecoder();
    let text2 = '';
    pending = reader2.read();
    const again = await emitSessionEvent(db, s.id, 'agent.message', { text: '重连后的新事件', delta: false });
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && !text2.includes('重连后的新事件')) {
      const arrived = await Promise.race([pending, sleep(50).then(() => null)]);
      if (!arrived) continue;
      pending = reader2.read();
      text2 += decoder2.decode(arrived.value ?? new Uint8Array(), { stream: true });
    }
    expect(text2).toContain('重连后的新事件');
    expect(text2).not.toContain(live.id); // 重连不回放
    expect(text2).not.toContain(before.id);
    ctrl2.abort();
  });

  it('SSE 读表补推：别的进程直接写进库的事件（不经本进程的内存订阅）也会推到流上；两条路撞上同一条只推一次', async () => {
    const s = await createSession(db, { kind: 'node', taskId: 't', nodeName: 'n', snapshot: {} });
    // 节点会话的事件是引擎进程写库的——这里用直接插行来模拟那个进程；读表节拍 20ms
    const roles = new Map<string, string>();
    roles.set(`${db.schema}:member`, 'member');
    const cross = new Hono();
    cross.route('/', sessionRoutes({ db } as unknown as ProjectCtx, stubIdentity(roles), { pingIntervalMs: 40, pollIntervalMs: 20 }));
    const ctrl = new AbortController();
    const res = await cross.request(`/${s.id}/stream`, { headers: { 'x-test-user': 'member' }, signal: ctrl.signal });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    let pending = reader.read();
    const readUntil = async (done: () => boolean, timeoutMs = 3000): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const arrived = await Promise.race([pending, sleep(20).then(() => null)]);
        if (arrived) { pending = reader.read(); text += decoder.decode(arrived.value ?? new Uint8Array(), { stream: true }); }
        if (done()) return;
      }
      throw new Error(`等 SSE 帧超时，已收到：${JSON.stringify(text)}`);
    };
    try {
      await readUntil(() => text.includes('retry: 2000'));
      // 「引擎进程」写库：会话还没有任何事件时游标是空的，之后写入的照样追上
      const now = new Date();
      await db.d.insert(db.t.session_events).values([
        { id: 'from-engine-1', session_id: s.id, name: 'agent.tool_use', payload: { id: 'c1', name: 'read', input: { path: 'README.md' } }, created_at: now, processed_at: now },
      ]);
      await readUntil(() => text.includes('id: from-engine-1'));
      expect(text).toContain('event: agent.tool_use');
      // 一次写入超过一页（500 条）：翻页紧跟，不丢后面的
      const later = new Date(now.getTime() + 1000);
      await db.d.insert(db.t.session_events).values(Array.from({ length: 505 }, (_, i) => ({
        id: `from-engine-bulk-${i}`, session_id: s.id, name: 'agent.thinking', payload: { text: `第${i}段` }, created_at: new Date(later.getTime() + i), processed_at: later,
      })));
      await readUntil(() => text.includes('id: from-engine-bulk-504'), 8000);
      for (const i of [0, 250, 504]) expect(text).toContain(`id: from-engine-bulk-${i}\n`);
      // 本进程发出的事件：内存订阅即时推，读表再遇到同一条不重复
      const live = await emitSessionEvent(db, s.id, 'agent.message', { text: '本进程的回复', delta: false });
      await readUntil(() => text.includes(live.id));
      await sleep(150); // 再过几拍读表
      expect(text.split(`id: ${live.id}\n`).length - 1).toBe(1);
      // 同一条别的进程写入的事件也只推一次（跨多拍读表）
      expect(text.split('id: from-engine-1\n').length - 1).toBe(1);
    } finally {
      ctrl.abort();
    }
  });

  it('SSE：未登录 401、未知会话开流前 404 JSON', async () => {
    const s = await createSession(db, { kind: 'chat', snapshot: {} });
    expect((await app.request(`/${s.id}/stream`)).status).toBe(401);
    const missing = await app.request('/no-such-session/stream', { headers: { 'x-test-user': 'member' } });
    expect(missing.status).toBe(404);
    expect(missing.headers.get('content-type')).toContain('application/json');
    expect((await missing.json()).error).toContain('找不到会话');
  });
});

// —— tRPC 面：入参接线与权限映射 ————————————————————————————————————————

describe('tRPC 会话面', () => {
  let server: Server;
  let caller: ReturnType<typeof callerOf>;
  let trpcDb: DB;

  beforeAll(async () => {
    trpcDb = await openDb(':memory:');
    server = await createTestServer({ db: trpcDb, cfg: { repoRoot, baseBranch: 'master', checks: [] } });
    caller = callerOf(server);
  });

  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  it('sessionsCreate/Get/List/Update/Events：{ session } 形状、清单新到最前、更新走服务层同一份人话', async () => {
    const created = await caller.sessionsCreate({ kind: 'node', taskId: 'task-trpc', nodeName: '洗料', title: 'tRPC 建的', snapshot: { agent: 'a1' }, metadata: { 源: 'tRPC' } });
    expect(created.session).toMatchObject({ kind: 'node', status: 'idle', title: 'tRPC 建的', snapshot: { agent: 'a1' }, metadata: { 源: 'tRPC' } });
    await sleep(4);
    const second = await caller.sessionsCreate({ kind: 'node', taskId: 'task-trpc', nodeName: '装配', snapshot: {} });
    const got = await caller.sessionsGet({ id: created.session.id });
    expect(got.session.id).toBe(created.session.id);
    // 清单：新到的最前，可按任务/形态过滤
    const list = await caller.sessionsList({ taskId: 'task-trpc' });
    expect(list.sessions.map(s => s.id)).toEqual([second.session.id, created.session.id]);
    expect((await caller.sessionsList({ kind: 'chat' })).sessions).toEqual([]);
    // 更新：标题/元数据随时；工具 idle 时可改
    const updated = await caller.sessionsUpdate({ id: created.session.id, title: '改名', metadata: { 源: 'REST' }, tools: { tools: ['read'] } });
    expect(updated.session).toMatchObject({ title: '改名', metadata: { 源: 'REST' }, tools: { tools: ['read'] } });
    // 事件历史
    await caller.sessionsUpdate({ id: created.session.id, metadata: { 又: 1 } });
    const events = await caller.sessionsEvents({ id: created.session.id, names: ['session.updated'] });
    expect(events.events).toHaveLength(2);
    expect(events.nextCursor).toBeNull();
    // 短 id 不认：404 人话
    const viaRest = await rest(caller.sessionsGet({ id: 'abc' }));
    expect(viaRest.status).toBe(404);
    expect((await viaRest.json()).error).toContain('找不到会话');
    // 运行中改工具：409 CONFLICT（同一份人话走 tRPC 折算）
    await setSessionStatus(trpcDb, created.session.id, 'running');
    const busy = await rest(caller.sessionsUpdate({ id: created.session.id, tools: null }));
    expect(busy.status).toBe(409);
    expect((await busy.json()).error).toContain('不空闲');
  });
});

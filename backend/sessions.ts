// 会话（Sessions，2026-12-21 乙档）：把一个 Agent 放进一个运行环境里的一次实际运行——三种形态（节点/聊天/建线）
// 跑同一套运行协议（规格 docs/agent-definition/05-runtime.md）。
// - 事件是会话与外界交互的唯一通道：客户端发往平台（user.*）与平台发往客户端（agent.* / session.* / span.*）
//   全部落 session_events 持久化，id 全局唯一（UUID）。三个接口（发事件/列历史/实时流）都在这一层立着：
//   发事件=appendUserEvents（整批原子校验），列历史=listSessionEvents（分页＋过滤），实时流=内存订阅
//   （subscribeSessionEvents，REST 的 SSE 在 sessions-routes.ts 接线）。
// - 快照冻结：创建时把 Agent 定义＋运行环境配置固化进 snapshot；会话里能改的只有标题/元数据（随时）与
//   工具/MCP（仅 idle，整体替换）——模型、系统提示词、技能、凭据、运行环境创建后不可改。
// - 停止原因：会话每回到 idle 都带一个（end_turn/requires_action/retries_exhausted/refusal）；
//   requires_action 时 event_ids 列出等待回传/审批的平台事件 id。
// - 用量：开销从会话记起——span.model_request_end 逐次累加、session.usage 整体覆盖，汇总链 会话→任务→流程→项目
//   由 usageByTask / usageRollup 两个口给出。
// 服务层只抛 ContractError（人话），tRPC / REST / 引擎三个调用方共用；错误风格照 backend/memory-stores.ts。
import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, gt, gte, inArray, isNull, or, type SQL } from 'drizzle-orm';
import {
  EVENT_NAME_RULE, PLATFORM_EVENT_NAMES, PLATFORM_EVENT_PAYLOAD_SCHEMAS,
  SESSION_KINDS, SESSION_KIND_RULE, SESSION_STATUSES, USER_EVENT_NAMES, USER_EVENT_PAYLOAD_SCHEMAS,
  type ClientEventWire, type PlatformEventName, type SessionKind, type SessionStatus, type StopReason, type SessionUsage,
} from '../shared/schemas/sessions.js';
import { ContractError } from './contract-error.js';
import { notify } from './webhooks.js';
import type { ProjectSchema } from './db/project-schema.js';
import type { DbHandle } from './db/pg.js';

/** 会话行的形状（列名 → 值，由表定义推导——行读取不做任何转换，见 project-schema.ts 头注释） */
export type SessionRow = ProjectSchema['sessions']['$inferSelect'];
/** 会话事件行的形状 */
export type SessionEventRow = ProjectSchema['session_events']['$inferSelect'];

/** 一批客户端事件的上限（规格 05「三个接口」：一批 1–10 条，整批原子校验） */
export const USER_EVENT_BATCH_MAX = 10;
/** 列历史单页上限（缺省 100、最大 500） */
export const EVENTS_PAGE_DEFAULT = 100;
export const EVENTS_PAGE_MAX = 500;

const EMPTY_USAGE: SessionUsage = { input: 0, output: 0, cacheRead: 0 };

/** 单调时间戳：同毫秒内连发的事件逐条 +1ms 错开——created_at 严格递增，(created_at, id) 的稳定序就是真实
 *  的先后序（排序语义不落到随机 uuid 上；时间戳偶尔领先墙钟最多一批的毫秒数，无碍）。 */
let lastStamp = 0;
function nextStamp(): Date {
  const t = Math.max(Date.now(), lastStamp + 1);
  lastStamp = t;
  return new Date(t);
}

/** 运行时也托大一把：kind/status/name 不认人话 400（引擎与 REST 传来的都没过 shared 的 zod 闸） */
function assertKind(raw: unknown): SessionKind {
  const kind = raw as SessionKind;
  if (!SESSION_KINDS.includes(kind)) throw new ContractError(400, SESSION_KIND_RULE);
  return kind;
}
function assertStatus(raw: unknown): SessionStatus {
  const status = raw as SessionStatus;
  if (!SESSION_STATUSES.includes(status)) throw new ContractError(400, '会话状态只认 idle / running / rescheduling / terminated');
  return status;
}

/** 查无此会话的人话（两个面共用同一份） */
export function sessionNotFoundMessage(id: string): string {
  return `找不到会话 ${id}——可能是 id 传错了，或会话已随任务清理`;
}

function notFound(id: string): ContractError {
  return new ContractError(404, sessionNotFoundMessage(id), { reason: 'session_not_found' });
}

async function mustGetSession(db: DbHandle, id: string): Promise<SessionRow> {
  const [row] = await db.d.select().from(db.t.sessions).where(eq(db.t.sessions.id, id));
  if (!row) throw notFound(id);
  return row;
}

// —— 创建 / 读取 ————————————————————————————————————————————————

/** 创建会话（快照冻结的那一刻）：kind 必填；task_id/node_name 归节点会话；title/metadata 可选。
 *  新会话恒 idle、无工具覆盖、无停止原因、用量清零。 */
export async function createSession(
  db: DbHandle,
  input: {
    kind: SessionKind;
    taskId?: string | null;
    nodeName?: string | null;
    title?: string;
    snapshot: Record<string, unknown>;
    metadata?: Record<string, unknown>;
  },
): Promise<SessionRow> {
  const kind = assertKind(input.kind);
  if (!input.snapshot || typeof input.snapshot !== 'object' || Array.isArray(input.snapshot)) {
    throw new ContractError(400, '创建会话必须带冻结快照（snapshot：Agent 定义＋运行环境配置的对象）');
  }
  const [row] = await db.d.insert(db.t.sessions).values({
    id: randomUUID(),
    kind,
    task_id: input.taskId ?? null,
    node_name: input.nodeName ?? null,
    title: input.title ?? '',
    snapshot: input.snapshot,
    status: 'idle',
    metadata: input.metadata ?? {},
    tools: null,
    stop_reason: null,
    usage: { ...EMPTY_USAGE },
  }).returning();
  return row!;
}

/** 按 id 读一个会话；没有=undefined（调用方自行决定 404 的说法） */
export async function getSession(db: DbHandle, id: string): Promise<SessionRow | undefined> {
  const [row] = await db.d.select().from(db.t.sessions).where(eq(db.t.sessions.id, id));
  return row;
}

/** 任务里某节点最近一次激活的会话（引擎恢复/续跑用）：按 created_at 取最新，同刻按 id 排 */
export async function latestNodeSession(db: DbHandle, taskId: string, nodeName: string): Promise<SessionRow | undefined> {
  const s = db.t.sessions;
  const [row] = await db.d.select().from(s)
    .where(and(eq(s.kind, 'node'), eq(s.task_id, taskId), eq(s.node_name, nodeName)))
    .orderBy(desc(s.created_at), desc(s.id))
    .limit(1);
  return row;
}

// —— 会话里能改什么 ————————————————————————————————————————————

/** 改会话（规格 05 §一「会话里能改什么」）：标题/元数据任意状态可改（元数据按键合并）；工具、MCP 仅 idle 可改
 *  （整体替换，运行中给 tools=409）。改了什么就发一条 session.updated（fields 列出变更的字段名）。 */
export async function updateSession(
  db: DbHandle,
  id: string,
  patch: { title?: string; metadata?: Record<string, unknown>; tools?: unknown },
): Promise<SessionRow> {
  const current = await mustGetSession(db, id);
  const set: Partial<SessionRow> = { updated_at: new Date() };
  const fields: string[] = [];
  if (patch.title !== undefined) {
    set.title = patch.title;
    fields.push('title');
  }
  if (patch.metadata !== undefined) {
    set.metadata = { ...current.metadata, ...patch.metadata }; // 元数据按键合并：只覆盖给过的键
    fields.push('metadata');
  }
  if (patch.tools !== undefined) {
    if (current.status !== 'idle') {
      throw new ContractError(409, '会话不空闲时不能改工具/MCP——等它回到空闲再改（标题、元数据随时可改）', { reason: 'session_not_idle' });
    }
    set.tools = patch.tools as SessionRow['tools']; // 整体替换：null＝清掉覆盖
    fields.push('tools');
  }
  const [row] = await db.d.update(db.t.sessions).set(set).where(eq(db.t.sessions.id, id)).returning();
  if (!row) throw notFound(id);
  if (fields.length > 0) await emitSessionEvent(db, id, 'session.updated', { fields });
  return row;
}

/** 状态流转（规格 05 §一「状态」）：idle→running→idle 为主链，rescheduling 自动回到执行，terminated 终点。
 *  stop_reason：给就用给来的；回 idle 没给按 end_turn 记（规格：会话每回到 idle 都带一个停止原因）；离开 idle
 *  没给就清掉——停止原因只属于停下等输入的时段。状态真的变了才发事件：running→session.status_running；
 *  idle→session.status_idle（带停止原因）。rescheduling / terminated 没有对应的事件名，不发。 */
export async function setSessionStatus(
  db: DbHandle,
  id: string,
  status: SessionStatus,
  stopReason?: StopReason | null,
): Promise<SessionRow> {
  const current = await mustGetSession(db, id);
  assertStatus(status);
  // 回到 idle 必须带停止原因（规格：会话每回到 idle 都带一个；打断也用 end_turn 收口）——没给就按 end_turn 记；
  // 离开 idle（running/rescheduling/terminated）没给就清掉——停止原因只属于停下等输入的时段
  const next = stopReason ?? (status === 'idle' ? { type: 'end_turn' as const } : null);
  const [row] = await db.d.update(db.t.sessions)
    .set({ status, stop_reason: next, updated_at: new Date() })
    .where(eq(db.t.sessions.id, id))
    .returning();
  if (!row) throw notFound(id);
  if (row.status !== current.status) {
    if (row.status === 'running') await emitSessionEvent(db, id, 'session.status_running', {});
    if (row.status === 'idle') await emitSessionEvent(db, id, 'session.status_idle', { stop_reason: next! });
  }
  // Webhook 通知（2026-12-22 丁档）：会话回到空闲推一条（带停止原因）。评测与定时任务自己的内部运行不推——
  // 它们有自己的事件（schedule.run_finished），逐条用例的会话回空闲会把接收端刷屏
  if (row.status === 'idle' && row.status !== current.status) {
    const meta = row.metadata as Record<string, unknown>;
    if (!meta?.evalRunId && !meta?.scheduleId) {
      void notify(db, 'session.idle', { id, kind: row.kind, taskId: row.task_id, nodeName: row.node_name, stopReason: next }).catch(() => {});
    }
  }
  return row;
}

/** 新的引擎接管一个项目时，把上个引擎留下的 running 节点会话收口（2027-01-01：引擎进程在运行中退出后，
 *  会话一直显示在运行）。节点会话只归引擎进程，接管成功就说明上一个引擎已经不在了；聊天会话跑在工作台进程里，
 *  引擎换了不代表它死了，不碰。收口走「被打断」的同一条路：回 idle、停止原因 end_turn，另记一条 session.error
 *  说明这一轮没有收口。回收集口的会话 id。 */
export async function closeNodeSessionsLeftRunning(db: DbHandle, message: string): Promise<string[]> {
  const se = db.t.sessions;
  const rows = await db.d.select({ id: se.id }).from(se).where(and(eq(se.status, 'running'), eq(se.kind, 'node')));
  for (const row of rows) {
    await emitSessionEvent(db, row.id, 'session.error', { message });
    await setSessionStatus(db, row.id, 'idle', { type: 'end_turn' });
  }
  return rows.map(row => row.id);
}

/** 会话里最后一条事件的 id（按 created_at,id 稳定序）；还没有事件＝null。实时流连接时拿它当游标起点 */
export async function lastSessionEventId(db: DbHandle, id: string): Promise<string | null> {
  await mustGetSession(db, id);
  const se = db.t.session_events;
  const [row] = await db.d.select({ id: se.id }).from(se)
    .where(eq(se.session_id, id))
    .orderBy(desc(se.created_at), desc(se.id))
    .limit(1);
  return row?.id ?? null;
}

// —— 平台事件（发事件 + 实时订阅）———————————————————————————————

/** 实时流的内存订阅表（规格 05「三个接口」之三；live-only——只推订阅之后发出的事件，绝不回放历史） */
export type SessionEventListener = (event: SessionEventRow) => void;
const listeners = new Map<string, Set<SessionEventListener>>();

/** 订阅一个会话的实时事件；返回退订函数（连接断开时调） */
export function subscribeSessionEvents(sessionId: string, listener: SessionEventListener): () => void {
  let set = listeners.get(sessionId);
  if (!set) { set = new Set(); listeners.set(sessionId, set); }
  set.add(listener);
  return () => unsubscribeSessionEvents(sessionId, listener);
}

export function unsubscribeSessionEvents(sessionId: string, listener: SessionEventListener): void {
  const set = listeners.get(sessionId);
  if (!set) return;
  set.delete(listener);
  if (set.size === 0) listeners.delete(sessionId);
}

/** 订阅者自己坏掉不拖累别人（SSE 断连后的写失败不冒泡到引擎） */
function notifyListeners(row: SessionEventRow): void {
  const set = listeners.get(row.session_id);
  if (!set) return;
  for (const listener of [...set]) {
    try { listener(row); } catch { /* 该监听器的错与别家无关 */ }
  }
}

/** loose 的 safeParse 形状（各 schema 都是 ZodObject，这里只用到 safeParse 的最小面，免去并集类型体操） */
interface LooseZod {
  safeParse(v: unknown): { success: boolean; data?: unknown; error?: { issues: Array<{ message: string }> } };
}
const userPayloadSchemas = USER_EVENT_PAYLOAD_SCHEMAS as unknown as Record<string, LooseZod>;
const platformPayloadSchemas = PLATFORM_EVENT_PAYLOAD_SCHEMAS as unknown as Record<string, LooseZod>;

/** 校验平台事件载荷（照 shared 的 schema；不认识的名字与不合形状的载荷都给 400 人话） */
function parsePlatformPayload(name: PlatformEventName, payload: Record<string, unknown> | undefined): Record<string, unknown> {
  const schema = platformPayloadSchemas[name];
  if (!schema) throw new ContractError(400, `事件名不认识：${String(name)}——平台只发 ${PLATFORM_EVENT_NAMES.join(' / ')}`);
  const parsed = schema.safeParse(payload ?? {});
  if (!parsed.success) {
    const first = parsed.error!.issues[0]!;
    throw new ContractError(400, `事件 ${name} 的载荷不合规格：${first.message}`, { reason: 'bad_event_payload' });
  }
  return parsed.data as Record<string, unknown>;
}

/** 平台发一条事件：先落库（processed_at=created_at——平台自己发的事件插入即算已处理，可作续传锚点），
 *  记账（span.model_request_end 累加、session.usage 整体覆盖），最后才通知实时订阅者（行已提交）。 */
export async function emitSessionEvent(
  db: DbHandle,
  sessionId: string,
  name: PlatformEventName,
  payload: Record<string, unknown>,
): Promise<SessionEventRow> {
  await mustGetSession(db, sessionId);
  const parsed = parsePlatformPayload(name, payload);
  const now = nextStamp();
  const [row] = await db.d.insert(db.t.session_events).values({
    id: randomUUID(),
    session_id: sessionId,
    name,
    payload: parsed,
    created_at: now,
    processed_at: now,
  }).returning();
  // 记账（两条特殊事件；读改写在 max:1 池上串行，无并发撕裂）
  if (name === 'span.model_request_end' || name === 'session.usage') {
    const usage = (parsed as { usage: Partial<SessionUsage> }).usage;
    const base = name === 'session.usage'
      ? EMPTY_USAGE // 整体覆盖：从零起算再加 payload 三项
      : (await getSession(db, sessionId))!.usage; // 逐次累加：先读会话当前累计
    const next: SessionUsage = {
      input: base.input + (usage.input ?? 0),
      output: base.output + (usage.output ?? 0),
      cacheRead: base.cacheRead + (usage.cacheRead ?? 0),
    };
    await db.d.update(db.t.sessions).set({ usage: next }).where(eq(db.t.sessions.id, sessionId));
  }
  notifyListeners(row!);
  return row!;
}

// —— 列历史（断线续传的补拉口）————————————————————————————————

type SessionEventsTable = DbHandle['t']['session_events'];

/** 严格排在某条事件之后：(created_at > c) 或 (created_at = c 且 id > c.id)——同刻事件按 id 稳定序 */
function strictlyAfter(se: SessionEventsTable, row: { created_at: Date; id: string }): SQL {
  return or(gt(se.created_at, row.created_at), and(eq(se.created_at, row.created_at), gt(se.id, row.id)))!;
}

interface ListEventsOpts {
  names?: string[];
  processedAtGte?: string; // ISO，大于等于（含）
  cursor?: string; // 上一页末尾的事件 id：返回严格排在它之后的事件
  limit?: number; // 缺省 100，最大 500
}

/** 列一个会话的事件历史：时间正序（created_at,id 稳定序），names 按类型过滤，processedAtGte 断线续传锚点
 *  （大于等于——客户端按事件 id 去重），cursor 翻页。nextCursor=下一页锚点（取满一页才给，翻完= null）。 */
export async function listSessionEvents(
  db: DbHandle,
  id: string,
  opts: ListEventsOpts,
): Promise<{ events: SessionEventRow[]; nextCursor: string | null }> {
  await mustGetSession(db, id);
  const se = db.t.session_events;
  const conds: SQL[] = [eq(se.session_id, id)];
  if (opts.names && opts.names.length > 0) conds.push(inArray(se.name, opts.names));
  if (opts.processedAtGte !== undefined) {
    const at = new Date(opts.processedAtGte);
    if (Number.isNaN(at.getTime())) throw new ContractError(400, 'processedAtGte 须为 ISO 时间串（如 2026-12-21T00:00:00.000Z）');
    conds.push(gte(se.processed_at, at)); // 大于等于（含端点）——规格的断线续传锚点
  }
  if (opts.cursor) {
    const [cursorRow] = await db.d.select({ id: se.id, created_at: se.created_at }).from(se)
      .where(and(eq(se.id, opts.cursor), eq(se.session_id, id)));
    if (!cursorRow) throw new ContractError(400, `游标 ${opts.cursor} 不在这个会话的事件历史里——重新列一遍历史再翻页`);
    conds.push(strictlyAfter(se, cursorRow));
  }
  const limit = Math.min(Math.max(1, opts.limit ?? EVENTS_PAGE_DEFAULT), EVENTS_PAGE_MAX);
  const rows = await db.d.select().from(se).where(and(...conds))
    .orderBy(asc(se.created_at), asc(se.id))
    .limit(limit + 1); // 多取一行探页尾：取满 limit+1 才有下一页
  const hasMore = rows.length > limit;
  return { events: rows.slice(0, limit), nextCursor: hasMore ? rows[limit - 1]!.id : null };
}

// —— 客户端事件（发事件：整批原子校验 + 状态闸 + 交给引擎处理器）——————————————————

/** 一条人发的事件（运行器与聊天一轮只看这几项） */
export interface UserEventRef { id: string; name: string; payload: Record<string, unknown>; created_at: Date }

/** 还没人消费的人发事件（user.interrupt／user.message，processed_at 空），时间正序。
 *  sinceIso：写入时间不早于它（含）；after：只要严格排在它之后的。运行中每秒读一次（送进执行器）与收口时
 *  查「有没有没来得及送的」都走这一个口——已消费过的（processed_at 不空）不会再被取走第二次。 */
export async function pendingUserEvents(
  db: DbHandle,
  sessionId: string,
  opts: { sinceIso?: string; after?: { created_at: Date; id: string } } = {},
): Promise<UserEventRef[]> {
  const se = db.t.session_events;
  const conds: SQL[] = [
    eq(se.session_id, sessionId),
    inArray(se.name, ['user.interrupt', 'user.message']),
    isNull(se.processed_at),
  ];
  if (opts.sinceIso !== undefined) conds.push(gte(se.created_at, new Date(opts.sinceIso)));
  if (opts.after) conds.push(strictlyAfter(se, opts.after));
  const rows = await db.d.select().from(se).where(and(...conds)).orderBy(asc(se.created_at), asc(se.id));
  return rows.map(e => ({ id: e.id, name: e.name, payload: e.payload, created_at: e.created_at }));
}

/** 认领一条人发的事件（聊天一轮由它触发）：processed_at 从空置为现在——置上了才算认到，已被别处认走＝null */
export async function claimUserEvent(db: DbHandle, eventId: string): Promise<UserEventRef | null> {
  const se = db.t.session_events;
  const [row] = await db.d.update(se).set({ processed_at: new Date() })
    .where(and(eq(se.id, eventId), isNull(se.processed_at))).returning();
  return row ? { id: row.id, name: row.name, payload: row.payload, created_at: row.created_at } : null;
}

/** 引擎注册的客户端事件处理器（返回 Promise；一个进程一个）。没注册=事件只持久化不处理。 */
export type UserEventHandler = (sessionId: string, event: SessionEventRow, session: SessionRow) => Promise<void>;
let userEventHandler: UserEventHandler | null = null;

export function setUserEventHandler(fn: UserEventHandler | null): void {
  userEventHandler = fn;
}

/** 单条客户端事件的载荷校验：返回净化后的 payload（多余键剥掉），非法抛 400 人话 */
function parseUserPayload(name: string, payload: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!(USER_EVENT_NAMES as readonly string[]).includes(name)) throw new ContractError(400, EVENT_NAME_RULE);
  const parsed = userPayloadSchemas[name].safeParse(payload ?? {});
  if (!parsed.success) {
    const first = parsed.error!.issues[0]!;
    throw new ContractError(400, `事件 ${name} 的载荷不合规格：${first.message}`, { reason: 'bad_event_payload' });
  }
  return parsed.data as Record<string, unknown>;
}

/** 状态闸（规格 05「打断与中途追加指令」）：整批一起判——一条不合适，整批 409 零写入。
 *  - terminated：不再接受交互；
 *  - running：只收 user.message（中途追加指令）与 user.interrupt（打断）；
 *  - rescheduling：沙箱正在恢复/迁移，暂不收；
 *  - idle＋requires_action：只收回传（custom_tool_result）、审批（tool_confirmation）与打断——
 *    发普通消息整批拒收（要转向，先打断再发）；
 *  - 其余 idle：收 user.message（开启新的一轮）；user.interrupt 收下但当空操作（本来就没在跑）。 */
function assertBatchAccepted(session: SessionRow, names: string[]): void {
  if (session.status === 'terminated') {
    throw new ContractError(409, '会话已终止，不再接受任何事件', { reason: 'session_terminated' });
  }
  if (session.status === 'rescheduling') {
    throw new ContractError(409, '会话正在重新调度沙箱（恢复或迁移）——稍等它自动回到执行再发', { reason: 'session_rescheduling' });
  }
  if (session.status === 'running') {
    if (names.some(n => n !== 'user.message' && n !== 'user.interrupt')) {
      throw new ContractError(409, '会话正在执行：此刻只收 user.message（中途追加指令）与 user.interrupt（打断）——回传/审批等回到空闲再发', { reason: 'session_running' });
    }
    return;
  }
  if (session.status === 'idle' && session.stop_reason?.type === 'requires_action') {
    if (names.includes('user.message')) {
      throw new ContractError(409, '要转向，先打断再发：会话正等人回传工具结果或审批（requires_action），普通消息整批不收', { reason: 'requires_action' });
    }
    if (names.some(n => n !== 'user.custom_tool_result' && n !== 'user.tool_confirmation' && n !== 'user.interrupt')) {
      throw new ContractError(409, '会话正等人回传工具结果或审批（requires_action）：此刻只收 user.custom_tool_result / user.tool_confirmation / user.interrupt', { reason: 'requires_action' });
    }
    return;
  }
  // 其余 idle：只收新消息与打断（打断是空操作）
  if (names.some(n => n !== 'user.message' && n !== 'user.interrupt')) {
    throw new ContractError(409, '当前没有等待回传的工具调用——回传/审批事件只在 requires_action 期间收', { reason: 'session_idle' });
  }
  // 「空闲时发消息开一轮」只有聊天会话有：节点／建线会话一轮就是一次运行，收口后再来的消息没人处理——
  // 明说不收（悄悄收下再丢掉，发的人以为生效了）
  if (names.includes('user.message') && session.kind !== 'chat') {
    throw new ContractError(409, '这次运行已经收口，会话不再接收消息——消息只在运行中收（中途追加指令）。要补充要求：往任务里追加材料，或继续／重跑这一步', { reason: 'session_idle' });
  }
}

export interface AppendUserEventsResult {
  events: SessionEventRow[];
  /** 处理器对每条事件报的错（index=批内序号）；事件本身照常持久化，不因处理器报错回滚 */
  errors: Array<{ index: number; message: string }>;
}

/** 客户端发一批事件（三个接口之一）：整批原子——payload 校验或状态闸有一处不过，一条都不写。
 *  通过后整批落库（processed_at 留空，等消费方标记），再按顺序交给已注册的处理器（await）；
 *  处理器的报错不回滚已写入的事件，逐条折进返回的 errors。actor 随调用留痕（事件表不存——审计走引擎日志）。 */
export async function appendUserEvents(
  db: DbHandle,
  id: string,
  events: Array<{ name: string; payload: Record<string, unknown> }>,
  actor?: string,
): Promise<AppendUserEventsResult> {
  const session = await mustGetSession(db, id);
  if (!Array.isArray(events) || events.length < 1 || events.length > USER_EVENT_BATCH_MAX) {
    throw new ContractError(400, `一批事件 1–${USER_EVENT_BATCH_MAX} 条（收到 ${Array.isArray(events) ? events.length : '非数组'}）——拆开分批发`);
  }
  // ① 整批校验（一条非法 ⇒ 整批零写入；逐条给到第几条）
  const parsed: Array<{ name: string; payload: Record<string, unknown> }> = [];
  const bad: string[] = [];
  events.forEach((event, index) => {
    try {
      parsed.push({ name: String(event?.name ?? ''), payload: parseUserPayload(String(event?.name ?? ''), event?.payload) });
    } catch (err) {
      bad.push(`第 ${index + 1} 条：${err instanceof ContractError ? err.message : String(err)}`);
    }
  });
  if (bad.length > 0) {
    throw new ContractError(400, '这批事件有不合规格的（一条不合法，整批不写入）', { errors: bad, reason: 'bad_event_payload' });
  }
  // ② 状态闸（也是整批）
  assertBatchAccepted(session, parsed.map(e => e.name));
  // ③ 整批落库（每条 +1ms 错开——批内次序就是时间序；processed_at 留空等消费方标记）
  const rows = await db.d.insert(db.t.session_events).values(parsed.map(event => ({
    id: randomUUID(),
    session_id: id,
    name: event.name,
    payload: event.payload,
    created_at: nextStamp(),
    processed_at: null,
  }))).returning();
  // ④ 按顺序交给处理器：报错逐条记下，不回滚
  const errors: AppendUserEventsResult['errors'] = [];
  if (userEventHandler) {
    for (let index = 0; index < rows.length; index++) {
      try {
        await userEventHandler(id, rows[index]!, session);
      } catch (err) {
        errors.push({ index, message: String((err as Error)?.message ?? err) });
      }
    }
  }
  void actor; // 留痕参数：事件表按定案不存 actor（审计走引擎日志），签名收下以备处理器/日志取用
  return { events: rows, errors };
}

// —— 用量（成本口径：会话 → 任务 → 流程 → 项目）——————————————————————

/** 一个任务名下全部会话的用量（看一个任务花多少，把它名下的会话加起来） */
export async function usageByTask(
  db: DbHandle,
  taskId: string,
): Promise<Array<{ sessionId: string; nodeName: string | null; usage: SessionUsage }>> {
  const s = db.t.sessions;
  const rows = await db.d.select({ id: s.id, node_name: s.node_name, usage: s.usage })
    .from(s)
    .where(eq(s.task_id, taskId))
    .orderBy(asc(s.created_at), asc(s.id));
  return rows.map(r => ({ sessionId: r.id, nodeName: r.node_name, usage: r.usage }));
}

/** 用量汇总：session → task → workflow 的两级求和。taskId/workflow 过滤可选（workflow 从 tasks 表联出）。
 *  bySession=逐会话明细；totals=按任务（＋流程）聚合的合计（会话没挂任务的归入 taskId=null 一组）。 */
export async function usageRollup(
  db: DbHandle,
  opts: { taskId?: string; workflow?: string },
): Promise<{
  bySession: Array<{ sessionId: string; taskId: string | null; workflow: string | null; usage: SessionUsage }>;
  totals: Array<{ taskId: string | null; workflow: string | null; usage: SessionUsage }>;
}> {
  const s = db.t.sessions;
  const tk = db.t.tasks;
  const conds: SQL[] = [];
  if (opts.taskId !== undefined) conds.push(eq(s.task_id, opts.taskId));
  if (opts.workflow !== undefined) conds.push(eq(tk.workflow, opts.workflow));
  const rows = await db.d.select({ id: s.id, taskId: s.task_id, workflow: tk.workflow, usage: s.usage })
    .from(s)
    .leftJoin(tk, eq(s.task_id, tk.id))
    .where(conds.length > 0 ? and(...conds) : undefined)
    .orderBy(asc(s.created_at), asc(s.id));
  const bySession = rows.map(r => ({ sessionId: r.id, taskId: r.taskId, workflow: r.workflow, usage: r.usage }));
  const groups = new Map<string, { taskId: string | null; workflow: string | null; usage: SessionUsage }>();
  for (const r of bySession) {
    const key = `${r.taskId ?? ''}\u0000${r.workflow ?? ''}`;
    const g = groups.get(key) ?? { taskId: r.taskId, workflow: r.workflow, usage: { ...EMPTY_USAGE } };
    g.usage = {
      input: g.usage.input + r.usage.input,
      output: g.usage.output + r.usage.output,
      cacheRead: g.usage.cacheRead + r.usage.cacheRead,
    };
    groups.set(key, g);
  }
  const totals = [...groups.values()].sort((a, b) =>
    (a.taskId ?? '\uffff').localeCompare(b.taskId ?? '\uffff') || (a.workflow ?? '').localeCompare(b.workflow ?? ''));
  return { bySession, totals };
}

/** 类型随行转出：REST 路由与测试不必再从 db/pg 推一遍 */
export type { ClientEventWire, SessionKind, SessionStatus, StopReason, SessionUsage };

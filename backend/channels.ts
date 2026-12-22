// 渠道连接的服务层（2026-12-22 丁档，规格 08「渠道连接（Channel）」）：登记（钉 Agent 版本、机密进保险箱）、
// 入站处理（建/复用会话、按渠道自己的工具跑一轮、回复交适配器出口）、会话清单与测试消息。
// - 会话按聊天范围隔离：私聊按人、群聊按群；同一范围连续消息复用当前会话（正在跑＝追加指令）；删渠道不删会话。
// - 渠道里的一轮不给审批类与自定义工具（无人值守用了会停在等人）：内置工具按 Agent 的行为档＋逐工具开关算
//   （effectiveBuiltinTools——always_ask 的已被扣下），自定义工具整类不挂；MCP 挂上但审批类工具不给（见 standalone-run.ts）。
// - 执行器可注入（setChannelRound）：生产走 bindSession＋sessionRunner；测试注入假的，不依赖真模型与真平台。
import { randomUUID } from 'node:crypto';
import { and, desc, eq, sql, type SQL } from 'drizzle-orm';
import {
  assertAgentNotArchived, isAgentArchived, resolveAgentVersion,
} from './agents-library.js';
import { ContractError } from './contract-error.js';
import type { DbHandle } from './db/pg.js';
import { agentProfileOf, toolsOf } from './engine.js';
import { parseDeliver } from './harness/deliver.js';
import { chatPrompt, type ChatTurn } from './harness/prompts.js';
import { runHarness, type RunOpts } from './harness/runner.js';
import type { RoleRun } from './harness/roles.js';
import type { SessionHandle } from './pipeline.js';
import {
  claimUserEvent, createSession, emitSessionEvent, getSession, listSessionEvents, pendingUserEvents,
  setSessionStatus, type SessionRow, type StopReason, type UserEventRef,
} from './sessions.js';
import { bindSession, sessionRunner, ABORTED_CODE } from './session-run.js';
import { prepareStandaloneRun } from './standalone-run.js';
import type { ProjectRunContext } from './session-runs.js';
import type { ChannelKind } from '../shared/schemas/channels.js';
import type { PlatformEventName } from '../shared/schemas/sessions.js';
import { PI_TOOL_NAMES, type AgentDefinition } from '../shared/schemas/agentDef.js';
import {
  adapterOf, cleanConfig, deleteChannelSecrets, generateChannelToken, INBOUND_PATHS,
  requiredSecretsPresent, resolveChannelSecrets, SECRET_FIELDS, storeSecrets,
} from './channels/index.js';
import type { ChannelInboundMessage, OutboundTarget } from './channels/types.js';

/** 渠道行的形状（列名 → 值，由表定义推导） */
export type ChannelRow = DbHandle['t']['channels']['$inferSelect'];

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function channelNotFound(id: string): ContractError {
  return new ContractError(404, `找不到渠道 ${id}——到设置的「渠道连接」分区核对清单，或入站地址里的 id 是否传对`);
}

// —— 登记（channelSave / channelsList / channelSetStatus / channelDelete / channelTest / channelSessions）——

export interface ChannelSaveArgs {
  db: DbHandle;
  repoRoot: string;
  input: { id?: string; kind: ChannelKind; name: string; agent: { id: string; version?: number }; config: Record<string, unknown>; secrets: Record<string, string> };
}

/** 登记（新建/编辑）：钉 Agent 版本并把完整定义快照存进 agent_snapshot（发布新版不影响已接入的渠道，
 *  切换要显式改绑）；机密进用户保险箱，绝不进数据库与回包。http 的 token 新建没给就生成——
 *  回包里的 secrets.token 只给这一次。编辑不换类型；不改绑版本除非入参给了（agent.id 相同且没给 version＝保持）。 */
export async function channelSave(args: ChannelSaveArgs): Promise<{ channel: ChannelRow; secrets?: Record<string, string> }> {
  const { db, repoRoot, input } = args;
  const name = input.name.trim();
  if (!name) throw new ContractError(400, '渠道名称不能为空');
  const config = cleanConfig(input.kind, input.config ?? {});

  let row: ChannelRow;
  let oneTime: Record<string, string> | undefined;
  const existing = input.id ? await getChannel(db, input.id) : undefined;
  if (input.id && !existing) throw channelNotFound(input.id);
  if (existing && existing.kind !== input.kind) {
    throw new ContractError(400, `编辑不换渠道类型（${existing.kind} → ${input.kind}）——配置与机密字段跟着类型走，要换就新建一个渠道`);
  }
  // 新建时机密必须齐（http 的 token 缺了就生成）；编辑留空＝保留原值，不在此列
  if (!existing) {
    const missing = Object.entries(SECRET_FIELDS[input.kind])
      .filter(([field, spec]) => spec.required && !(input.kind === 'http' && field === 'token') && !(input.secrets[field] ?? '').trim())
      .map(([field, spec]) => `${field}（${spec.label}）`);
    if (missing.length) throw new ContractError(400, `${input.kind} 渠道新建缺机密：${missing.join('、')}——机密只进用户保险箱，编辑时留空表示保留`);
  }

  const id = existing?.id ?? randomUUID();
  // 机密：写进保险箱（空串＝编辑时保留）；http 的 token 新建没给就生成，且只此一次出现在回包里
  let secrets: Record<string, string> = {};
  if (input.kind === 'http' && !existing) {
    const given = typeof input.secrets.token === 'string' ? input.secrets.token.trim() : '';
    const token = given || generateChannelToken();
    secrets = { ...input.secrets, token };
    if (!given) oneTime = { token };
  } else {
    secrets = input.secrets;
  }
  storeSecrets(input.kind, id, secrets);
  if (input.kind === 'http' && !requiredSecretsPresent(input.kind, id)) {
    throw new ContractError(400, 'http 渠道的令牌没存上——保险箱写不进去（检查凭据文件）');
  }

  // Agent：在库里且未归档；钉版（缺省最新），完整定义快照进 agent_snapshot。
  // 编辑不改绑版本除非入参给了：agent.id 相同且没给 version＝保持当前版本与快照。
  let agentId = input.agent.id;
  let agentVersion: number | undefined = input.agent.version;
  let agentSnapshot: Record<string, unknown> | undefined;
  if (existing && agentId === existing.agent_id && agentVersion === undefined) {
    agentVersion = existing.agent_version;
    agentSnapshot = existing.agent_snapshot;
  } else {
    const agent = await resolveAgentVersion(db, repoRoot, agentId, agentVersion).catch((err) => {
      throw err instanceof ContractError ? err : new ContractError(400, `Agent「${agentId}」取不到：${String((err as Error)?.message ?? err)}`);
    });
    if (await isAgentArchived(db, agentId)) assertAgentNotArchived(agentId, true);
    agentVersion = agent.version;
    agentSnapshot = agent as unknown as Record<string, unknown>;
  }

  if (existing) {
    const [updated] = await db.d.update(db.t.channels).set({
      name, config, agent_id: agentId, agent_version: agentVersion!, agent_snapshot: agentSnapshot!, updated_at: new Date(),
    }).where(eq(db.t.channels.id, id)).returning();
    row = updated!;
  } else {
    const [created] = await db.d.insert(db.t.channels).values({
      id, kind: input.kind, name, agent_id: agentId, agent_version: agentVersion!,
      agent_snapshot: agentSnapshot!, config, status: 'active',
    }).returning();
    row = created!;
  }
  return oneTime ? { channel: row, secrets: oneTime } : { channel: row };
}

async function getChannel(db: DbHandle, id: string): Promise<ChannelRow | undefined> {
  const [row] = await db.d.select().from(db.t.channels).where(eq(db.t.channels.id, id));
  return row;
}

/** 清单（不回机密，只回 hasSecrets＝必填机密是否齐全）＋ 每种渠道的入站相对路径 */
export async function channelsList(db: DbHandle): Promise<{ channels: Array<{
  id: string; kind: ChannelKind; name: string; agent: { id: string; version: number; name: string };
  config: Record<string, unknown>; status: string; hasSecrets: boolean; inboundPaths: Record<string, string>; createdAt: string;
}> }> {
  const rows = await db.d.select().from(db.t.channels).orderBy(desc(db.t.channels.created_at), desc(db.t.channels.id));
  return {
    channels: rows.map((row) => {
      const snapshot = row.agent_snapshot as { name?: unknown } | null;
      return {
        id: row.id,
        kind: row.kind,
        name: row.name,
        agent: { id: row.agent_id, version: row.agent_version, name: typeof snapshot?.name === 'string' ? snapshot.name : row.agent_id },
        config: row.config,
        status: row.status,
        hasSecrets: requiredSecretsPresent(row.kind, row.id),
        inboundPaths: { [row.kind]: INBOUND_PATHS[row.kind] },
        createdAt: row.created_at.toISOString(),
      };
    }),
  };
}

export async function channelSetStatus(db: DbHandle, id: string, status: 'active' | 'disabled'): Promise<ChannelRow> {
  const existing = await getChannel(db, id);
  if (!existing) throw channelNotFound(id);
  const [row] = await db.d.update(db.t.channels).set({ status, updated_at: new Date() })
    .where(eq(db.t.channels.id, id)).returning();
  return row!;
}

/** 删渠道：机密清掉；会话不删（规格：删除渠道不删已有会话） */
export async function channelDelete(db: DbHandle, id: string): Promise<{ id: string }> {
  const existing = await getChannel(db, id);
  if (!existing) throw channelNotFound(id);
  deleteChannelSecrets(existing.kind, id);
  await db.d.delete(db.t.channels).where(eq(db.t.channels.id, id));
  return { id };
}

/** 发测试消息：走该渠道适配器的出口，把 text 推到指定会话范围（group=群范围）。
 *  http 没配 outboundUrl 就是 400 人话——没出口的测试发不出去，别让调用方以为发了。 */
export async function channelTest(db: DbHandle, id: string, input: { conversation: string; group: boolean; text: string }): Promise<{ ok: true }> {
  const row = await getChannel(db, id);
  if (!row) throw channelNotFound(id);
  if (row.kind === 'http' && typeof row.config.outboundUrl !== 'string') {
    throw new ContractError(400, '这个渠道没配出站地址（outboundUrl）——通用 HTTP 渠道只靠入站同步回包，发不了测试消息；要测就先补上出站地址');
  }
  await sendViaAdapter(row, { conversation: input.conversation, group: input.group }).then(sent => sent(input.text));
  return { ok: true };
}

/** 会话清单：这个渠道建的聊天会话，新的在前 50 条；最后一条完整回复一并带回（设置页直接展示） */
export async function channelSessions(db: DbHandle, id: string): Promise<{ sessions: Array<{
  id: string; scope: string; group: boolean; status: string; stopReason: string | null; lastReply: string | null; title: string; createdAt: string;
}> }> {
  const row = await getChannel(db, id);
  if (!row) throw channelNotFound(id);
  const s = db.t.sessions;
  const rows = await db.d.select().from(s)
    .where(and(eq(s.kind, 'chat'), sql`(${s.metadata} #>> '{channel,id}') = ${id}`))
    .orderBy(desc(s.created_at), desc(s.id))
    .limit(50);
  const sessions = [];
  for (const session of rows) {
    const ch = (session.metadata as { channel?: { conversation?: unknown; group?: unknown } }).channel ?? {};
    // 最后一条完整的 agent.message（delta 不为 true）就是这个会话的最新回复
    const { events } = await listSessionEvents(db, session.id, { names: ['agent.message'], limit: 500 });
    const last = [...events].reverse().find(e => e.payload.delta !== true);
    sessions.push({
      id: session.id,
      scope: typeof ch.conversation === 'string' ? ch.conversation : '',
      group: ch.group === true,
      status: session.status,
      stopReason: session.stop_reason?.type ?? null,
      lastReply: last && typeof last.payload.text === 'string' ? last.payload.text : null,
      title: session.title,
      createdAt: session.created_at.toISOString(),
    });
  }
  return { sessions };
}

// —— 入站（handleInbound）：建/复用会话 → 跑一轮 → 回复交适配器出口 ————————————————

/** 入站等待窗口：一轮没在 25 秒内答完就回 running，最终回复稍后经适配器出口发回原聊天 */
export const INBOUND_WAIT_MS = 25_000;
/** 测试/路由可调的等待窗口（进程内单例：路由读它，测试改短它） */
let waitMs = INBOUND_WAIT_MS;
export function setChannelWaitMs(ms: number): void { waitMs = ms; }

/** 一轮的结局：reply=最后一条完整回复；failed=要人处理/没跑完（回复为空，reason 给人话） */
export interface RoundOutcome { reply: string | null; failed: boolean; reason?: string }

export type ChannelRoundFn = (ctx: ProjectRunContext, session: NonNullable<Awaited<ReturnType<typeof getSession>>>, channel: ChannelRow, trigger: UserEventRef) => Promise<RoundOutcome>;

/** 渠道一轮的执行器（进程内注入点）：生产为 channelRound（真执行器），测试注入假的 */
let roundOverride: ChannelRoundFn | null = null;
export function setChannelRound(fn: ChannelRoundFn | null): void { roundOverride = fn; }

const scopeKeyOf = (channelId: string, conversation: string) => `${channelId}|${conversation}`;

/** 按范围键找会话（status 不给＝任意状态）：最近一个（created_at 降序） */
async function findChannelSession(db: DbHandle, key: string, status?: SessionRow['status']) {
  const s = db.t.sessions;
  const conds: SQL[] = [eq(s.kind, 'chat'), sql`(${s.metadata} #>> '{channel,key}') = ${key}`];
  if (status) conds.push(eq(s.status, status));
  const [row] = await db.d.select().from(s).where(and(...conds)).orderBy(desc(s.created_at), desc(s.id)).limit(1);
  return row ?? undefined;
}

/** 渠道的入站消息直接落会话事件表（不走 appendUserEvents——那条路会触发通用的聊天处理器，用只读工具跑一轮，
 *  渠道要的是渠道自己的工具策略）；processed_at 留空：空闲路径由本函数自己认领，正在跑的路径由那一轮的读表送达执行器 */
async function insertChannelMessage(db: DbHandle, sessionId: string, text: string): Promise<UserEventRef> {
  const se = db.t.session_events;
  const now = new Date();
  const [row] = await db.d.insert(se).values({
    id: randomUUID(), session_id: sessionId, name: 'user.message', payload: { text }, created_at: now, processed_at: null,
  }).returning();
  return { id: row!.id, name: row!.name, payload: row!.payload, created_at: row!.created_at };
}

/** 此前这个会话里的对话（与 session-runs 的聊天一轮同一口径）：用户消息与 Agent 的最终回复，按时间 */
async function channelHistory(db: DbHandle, sessionId: string, excludeEventId: string): Promise<ChatTurn[]> {
  const { events } = await listSessionEvents(db, sessionId, { names: ['user.message', 'agent.message'], limit: 500 });
  const out: ChatTurn[] = [];
  for (const e of events) {
    if (e.id === excludeEventId) continue;
    const text = typeof e.payload.text === 'string' ? e.payload.text : '';
    if (!text.trim()) continue;
    if (e.name === 'user.message') out.push({ role: 'user', text });
    else if (e.payload.delta !== true) out.push({ role: 'assistant', text });
  }
  return out;
}

const baseRunnerOf = (repoRoot: string): RoleRun => async (prompt, opts) => {
  const r = await runHarness({ ...opts, repoRoot }, prompt);
  return { text: r.text, usage: r.usage, ...(r.spawn ? { spawn: r.spawn } : {}), ...(r.notices?.length ? { notices: r.notices } : {}) };
};

/** 渠道一轮（生产实现，chatRound 的渠道版）：置 running → 以渠道自己的工具在主仓根目录跑 → 收口。
 *  工具策略：内置按行为档＋逐工具开关（always_ask 已被扣），自定义工具不挂（等回传即等人）；MCP 挂上，审批类工具不给（无人值守）。
 *  交付块是 ask／ask_tool／custom_tool，或执行器没跑完 → failed（会话回 idle 带 requires_action／retries_exhausted）。 */
export const channelRound: ChannelRoundFn = async (ctx, session, _channel, trigger) => {
  const { db } = ctx;
  const text = String(trigger.payload.text ?? '');
  const agent = (session.snapshot as { agent?: AgentDefinition } | null)?.agent;
  if (!agent) {
    await emitSessionEvent(db, session.id, 'session.error', { message: '这个渠道会话没有冻结 Agent 定义，跑不起来——重新保存一次渠道' });
    return { reply: null, failed: true, reason: '渠道绑定的 Agent 快照缺失——重新保存一次渠道' };
  }
  await setSessionStatus(db, session.id, 'running');
  const handle: SessionHandle = { id: session.id, emit: (name, payload) => emitSessionEvent(db, session.id, name as PlatformEventName, payload) };
  const t0 = Date.now();
  let usage = { input: 0, output: 0 };
  let errorMessage: string | null = null;
  // 技能、记忆库、MCP（与 Agent 节点同一套挂载，见 standalone-run.ts）：MCP 里审批类的工具不给（无人值守）；
  // 解析不了＝这一轮没法开跑，按「执行器没跑完」收口
  const source = `channel:${session.id}`;
  const prepared = await prepareStandaloneRun({ db, repoRoot: ctx.repoRoot, agent, source });
  if (!prepared.ok) {
    errorMessage = prepared.reason.slice(0, 500);
    await emitSessionEvent(db, session.id, 'session.error', { message: errorMessage }).catch(() => {});
  }
  const prep = prepared.ok ? prepared.prep : null;
  try {
    if (!errorMessage) {
      const history = await channelHistory(db, session.id, trigger.id);
      const profile = { ...agentProfileOf(agent.name || 'chat', agent), systemPrompt: prep?.systemPrompt ?? agent.system };
      // 渠道自己的工具：内置工具集按行为档＋逐工具开关（always_ask＝审批类，被 effectiveBuiltinTools 扣下）；
      // 自定义工具整类不挂（等回传即等人）；MCP 挂上（审批类工具在 prepareStandaloneRun 里已筛掉）
      const allowed = toolsOf(agent).allowed;
      const opts: RunOpts & { timeoutMs: number } = {
        cwd: ctx.repoRoot, timeoutMs: 10 * 60_000, profile, tools: allowed,
        ...(prep?.skillDirs.length ? { skillDirs: prep.skillDirs } : {}), ...(prep?.mcp ? { mcp: prep.mcp } : {}),
      };
      const prompt = chatPrompt(profile, history, text);
      if (agent.harness === 'pi') {
        const deps = {
          db, base: baseRunnerOf(ctx.repoRoot), emitFinal: true, repoRoot: ctx.repoRoot,
          listUserEvents: (sessionId: string, sinceIso: string) => pendingUserEvents(db, sessionId, { sinceIso, after: trigger }),
          markProcessed: async (eventId: string) => {
            await db.d.update(db.t.session_events).set({ processed_at: new Date() }).where(eq(db.t.session_events.id, eventId));
          },
        };
        usage = (await bindSession(handle, () => sessionRunner(deps)(prompt, opts))).usage;
      } else {
        // 没有 RPC 会话的执行器（dsh）：一次性跑完，最终回复记进会话
        const r = await baseRunnerOf(ctx.repoRoot)(prompt, opts);
        usage = r.usage;
        await handle.emit('agent.message', { text: r.text, delta: false });
      }
    }
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code !== ABORTED_CODE) {
      errorMessage = (err instanceof Error ? err.message : String(err)).slice(0, 500);
      await emitSessionEvent(db, session.id, 'session.error', { message: errorMessage }).catch(() => {});
    }
  }
  // 收口：最后一条完整回复按交付块判——ask／ask_tool／custom_tool 都是「要人处理」，渠道里这条消息失败
  const { events } = await listSessionEvents(db, session.id, { names: ['agent.message'], limit: 500 });
  const last = [...events].reverse().find(e => e.payload.delta !== true);
  const reply = last && typeof last.payload.text === 'string' ? last.payload.text : null;
  let outcome: RoundOutcome;
  if (errorMessage) {
    outcome = { reply: null, failed: true, reason: `执行器没有跑完这一轮：${errorMessage}` };
  } else if (!reply) {
    outcome = { reply: null, failed: true, reason: '这一轮没有给出回复' };
  } else {
    const deliver = parseDeliver(reply);
    if (deliver.kind === 'ask') outcome = { reply: null, failed: true, reason: `要人处理：${deliver.question}` };
    else if (deliver.kind === 'ask_tool') outcome = { reply: null, failed: true, reason: `要人批准工具「${deliver.tool}」${deliver.reason ? `：${deliver.reason}` : ''}——渠道里的消息不支持中途确认` };
    else if (deliver.kind === 'custom_tool') outcome = { reply: null, failed: true, reason: `要人执行自定义工具「${deliver.tool}」——渠道里的消息不支持中途确认` };
    else outcome = { reply, failed: false };
  }
  // 可写记忆库的改动记版本并提交到主仓当前分支（执行器跑完了才写回；写回失败不改变这条消息的成败）
  if (prep && !errorMessage) await prep.finishMemory().catch(() => {});
  // 会话回 idle：正常 end_turn；要人处理＝requires_action；没跑完＝retries_exhausted
  const stopType = errorMessage ? 'retries_exhausted' : outcome.failed ? 'requires_action' : 'end_turn';
  await setSessionStatus(db, session.id, 'idle', { type: stopType }).catch(() => {});
  void usage;
  return outcome;
};

/** 入站结果：replied（窗口内答完）、running（超窗，回复稍后走出口）、failed（要人处理/没跑完） */
export type InboundResult =
  | { status: 'replied'; sessionId: string; reply: string }
  | { status: 'running'; sessionId: string }
  | { status: 'failed'; sessionId: string; reason: string };

/** 经适配器出口把回复发回原聊天（后台投递用；机密现取现用，不落日志） */
async function deliverReply(channel: ChannelRow, to: OutboundTarget, text: string): Promise<void> {
  const secrets = resolveChannelSecrets(channel.kind, channel.id);
  await adapterOf(channel.kind).send(secrets, channel.config, to, text);
}

/** 统一入口：四种渠道的入站都走到这里（路由只做各平台的验签/解密与形状解析）。
 *  waitMs 覆盖等待窗口（测试用）；生产 http 同步等 25 秒，其余平台 0——平台有自己的秒级超时，回复一律走出口。 */
export async function handleInbound(
  ctx: ProjectRunContext,
  channel: ChannelRow,
  msg: ChannelInboundMessage,
  opts: { waitMs?: number } = {},
): Promise<InboundResult> {
  const { db } = ctx;
  const key = scopeKeyOf(channel.id, msg.conversation);
  const agent = channel.agent_snapshot as { id?: unknown } | null;
  if (!agent || typeof agent.id !== 'string') {
    throw new ContractError(400, '渠道绑定的 Agent 快照缺失——重新保存一次渠道');
  }
  // 空闲的复用；正在跑的当追加指令（同一范围连续消息复用当前会话）；没有/terminated 就新建
  let session = await findChannelSession(db, key, 'idle') ?? await findChannelSession(db, key);
  let steering = false;
  if (session && session.status === 'running') steering = true;
  if (!session || session.status === 'terminated' || session.status === 'rescheduling') {
    session = await createSession(db, {
      kind: 'chat',
      title: `${channel.name} · ${msg.conversation}`,
      snapshot: { agent: channel.agent_snapshot },
      metadata: { channel: { id: channel.id, kind: channel.kind, conversation: msg.conversation, group: msg.group, userId: msg.userId, userName: msg.userName, key } },
    });
    steering = false;
  }
  const target = { conversation: msg.conversation, group: msg.group, sessionId: session.id, messageId: msg.messageId };
  const outcome = (async (): Promise<RoundOutcome> => {
    const event = await insertChannelMessage(db, session.id, msg.text);
    if (steering) return awaitOutcome(db, session.id, event); // 正在跑的一轮经读表把它当追加指令送达执行器
    const claimed = await claimUserEvent(db, event.id);
    if (!claimed) return awaitOutcome(db, session.id, event); // 极少：被并发认走——按等结局处理
    const run = roundOverride ?? channelRound;
    return await run(ctx, session, channel, claimed);
  })();
  const windowMs = opts.waitMs ?? waitMs;
  const raced = await Promise.race([
    outcome.catch((err) => ({ reply: null, failed: true, reason: String((err as Error)?.message ?? err) })),
    sleep(windowMs).then(() => null),
  ]);
  if (!raced) {
    // 没在窗口内答完：回 running；等真正跑完把回复经适配器出口发回原聊天（http 没配出口就无处投递——入站文档写明）
    void outcome.then(async (result) => {
      if (result.failed || !result.reply) return;
      await deliverReply(channel, target, result.reply);
    }).catch((err) => { console.error(`[channels] 渠道 ${channel.id} 的回复没送出去：${String((err as Error)?.message ?? err)}`); });
    return { status: 'running', sessionId: session.id };
  }
  if (raced.failed) return { status: 'failed', sessionId: session.id, reason: raced.reason ?? '这一轮没有跑完' };
  if (!raced.reply) return { status: 'running', sessionId: session.id };
  return { status: 'replied', sessionId: session.id, reply: raced.reply };
}

/** 等会话回到 idle 并给出结局（steering／被并发认走时用）：看触发消息之后有没有完整的 agent.message，
 *  停止原因是 requires_action／retries_exhausted 就按失败判（渠道里的消息不支持中途确认）。至多等 15 分钟。 */
async function awaitOutcome(db: DbHandle, sessionId: string, after: UserEventRef): Promise<RoundOutcome> {
  for (let i = 0; i < 1800; i++) {
    await sleep(500);
    const session = await getSession(db, sessionId).catch(() => undefined);
    if (!session || session.status === 'terminated') return { reply: null, failed: true, reason: '会话已终止' };
    if (session.status !== 'idle') continue;
    const { events } = await listSessionEvents(db, sessionId, { names: ['agent.message'], limit: 500 });
    const last = [...events].reverse().find(e => e.payload.delta !== true && (e.created_at > after.created_at || (e.created_at.getTime() === after.created_at.getTime() && e.id > after.id)));
    if (last && typeof last.payload.text === 'string') {
      const deliver = parseDeliver(last.payload.text);
      if (deliver.kind === 'ask') return { reply: null, failed: true, reason: `要人处理：${deliver.question}` };
      if (deliver.kind === 'ask_tool') return { reply: null, failed: true, reason: `要人批准工具「${deliver.tool}」——渠道里的消息不支持中途确认` };
      if (deliver.kind === 'custom_tool') return { reply: null, failed: true, reason: `要人执行自定义工具「${deliver.tool}」——渠道里的消息不支持中途确认` };
      return { reply: last.payload.text, failed: false };
    }
    const stop = session.stop_reason?.type;
    if (stop === 'requires_action') return { reply: null, failed: true, reason: '会话停在等人处理——渠道里的消息不支持中途确认' };
    if (stop === 'retries_exhausted') return { reply: null, failed: true, reason: '执行器没有跑完这一轮' };
    if (stop === 'refusal') return { reply: null, failed: true, reason: '执行器拒答了这一轮' };
    return { reply: null, failed: true, reason: '这一轮没有给出回复' };
  }
  return { reply: null, failed: true, reason: '等待回复超时' };
}

// channelTest 里先把出口准备好再发（发送失败折成 400 人话）
async function sendViaAdapter(row: ChannelRow, to: OutboundTarget): Promise<(text: string) => Promise<void>> {
  const adapter = adapterOf(row.kind);
  const secrets = resolveChannelSecrets(row.kind, row.id);
  return async (text: string) => {
    try {
      await adapter.send(secrets, row.config, to, text);
    } catch (err) {
      throw new ContractError(400, `测试消息没发出去：${String((err as Error)?.message ?? err)}`);
    }
  };
}

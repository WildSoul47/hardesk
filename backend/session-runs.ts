// 会话的「人发事件 → 运行」这一侧（2026-12-21 乙档，规格 05），装在工作台进程里（HTTP 所在的进程）：
// - 节点会话：运行在引擎进程（worker）里。人发的 user.interrupt／user.message 由这里落表（appendUserEvents 已做），
//   worker 每秒读表送达执行器、送达后标 processed_at；user.custom_tool_result／user.tool_confirmation 是纯数据库动作，
//   这里直接做（与任务台上的按钮走同一个函数）。
// - 聊天会话：运行就在本进程——空闲的聊天会话收到 user.message 就起一轮（绑定会话的执行器：事件流进会话，
//   正在跑时再来的 user.message 是追加指令、user.interrupt 是打断）。
// 每条被消费的事件把 processed_at 标上（审计：人发的事件什么时候被消费）：谁处理谁标——送达执行器之后才标；
// 触发一轮的消息在那一轮认领它时标。
import { AsyncLocalStorage } from 'node:async_hooks';
import { eq } from 'drizzle-orm';
import type { DbHandle } from './db/pg.js';
import { recordOp } from './db.js';
import { agentProfileOf, resolveCustomToolResult, resolveToolApproval, toolsOf } from './engine.js';
import { chatPrompt, type ChatTurn } from './harness/prompts.js';
import { runHarness, type RunOpts } from './harness/runner.js';
import type { RoleRun } from './harness/roles.js';
import type { SessionHandle } from './pipeline.js';
import {
  claimUserEvent, emitSessionEvent, getSession, listSessionEvents, pendingUserEvents, setSessionStatus, setUserEventHandler,
  type SessionRow, type UserEventRef,
} from './sessions.js';
import { ABORTED_CODE, bindSession, sessionRunner, type SessionRunnerDeps } from './session-run.js';
import type { PlatformEventName, StopReason } from '../shared/schemas/sessions.js';
import type { AgentDefinition } from '../shared/schemas/agentDef.js';

export interface ProjectRunContext { db: DbHandle; repoRoot: string }
/** 「现在在哪个项目里处理会话事件」：会话路由进来时由服务器绑定（多项目模式下每个项目一份） */
export const projectRunContext = new AsyncLocalStorage<ProjectRunContext>();

function withProjectRun<T>(ctx: ProjectRunContext, fn: () => Promise<T>): Promise<T> {
  return projectRunContext.run(ctx, fn);
}

const markProcessed = (db: DbHandle, eventId: string) =>
  db.d.update(db.t.session_events).set({ processed_at: new Date() }).where(eq(db.t.session_events.id, eventId)).then(() => undefined);

const baseRunner = (repoRoot: string): RoleRun => async (prompt, opts) => {
  const r = await runHarness({ ...opts, repoRoot }, prompt);
  return { text: r.text, usage: r.usage, ...(r.spawn ? { spawn: r.spawn } : {}), ...(r.notices?.length ? { notices: r.notices } : {}) };
};

/** 绑定了会话的执行器（聊天一轮用）：事件流进会话；读表只认「排在触发这一轮的那条消息之后、还没人消费的」人发事件 */
const chatRunner = (ctx: ProjectRunContext, trigger: UserEventRef, pollMs?: number) => {
  const deps: SessionRunnerDeps & { emitFinal: boolean } = {
    db: ctx.db, base: baseRunner(ctx.repoRoot), emitFinal: true, repoRoot: ctx.repoRoot,
    listUserEvents: (sessionId, sinceIso) => pendingUserEvents(ctx.db, sessionId, { sinceIso, after: trigger }),
    markProcessed: async eventId => { await markProcessed(ctx.db, eventId); },
    ...(pollMs !== undefined ? { pollMs } : {}),
  };
  return sessionRunner(deps);
};

/** 此前这个会话里的对话（用户消息与 Agent 的最终回复，按时间）；excludeEventId 那一条不含（它是这一轮的当前消息——
 *  运行末尾到、收口后才被答的消息，时间上排在上一轮的回复之前，但上一轮的回复此时已经有了，照样算此前对话） */
async function chatHistory(db: DbHandle, sessionId: string, excludeEventId: string): Promise<ChatTurn[]> {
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

/** 认领一条消息作为一轮的触发：会话得是空闲的（已经有一轮在跑＝这条归那一轮当中途追加指令，它收口时会查到）；
 *  认领成功（processed_at 从空置为现在）才算这一轮的——连发两条、或收尾时被上一轮认下的，不会被跑两遍 */
async function claimTurn(ctx: ProjectRunContext, sessionId: string, eventId: string): Promise<UserEventRef | null> {
  if ((await getSession(ctx.db, sessionId))?.status !== 'idle') return null;
  return claimUserEvent(ctx.db, eventId);
}

/** 聊天会话跑一轮（由一条已认领的用户消息触发）：置 running → 执行（事件流进会话）→ 回到 idle。
 *  停止原因：正常收口与被打断都是 end_turn；没跑完＝retries_exhausted 并记 session.error。
 *  回到 idle 之后查一次「这一轮没来得及送进执行器的消息」——运行末尾一秒内到的追加指令可能没赶上（读表每秒一拍），
 *  悄悄丢掉等于发的人以为生效了：有就认领第一条，交给调用方另起一轮答它（返回那条消息；没有＝null）。 */
async function chatRound(ctx: ProjectRunContext, sessionId: string, trigger: UserEventRef, pollMs?: number): Promise<UserEventRef | null> {
  const { db } = ctx;
  const text = String(trigger.payload.text ?? '');
  const session = (await getSession(db, sessionId))!;
  const agent = (session.snapshot as { agent?: AgentDefinition } | null)?.agent;
  if (!agent) {
    await emitSessionEvent(db, sessionId, 'session.error', { message: '这个聊天会话没有冻结 Agent 定义，跑不起来——新建一个会话' });
    return null;
  }
  await setSessionStatus(db, sessionId, 'running');
  const handle: SessionHandle = { id: sessionId, emit: (name, payload) => emitSessionEvent(db, sessionId, name as PlatformEventName, payload) };
  const t0 = Date.now();
  let usage = { input: 0, output: 0 };
  let stop: StopReason = { type: 'end_turn' };
  let summary = text.slice(0, 200);
  try {
    const history = await chatHistory(db, sessionId, trigger.id);    // 人设（Agent 定义的 system）要单独挂到档案上：节点会话里它由提示词层拼，聊天走的是对话提示词
    const profile = { ...agentProfileOf(agent.name || 'chat', agent), systemPrompt: agent.system };
    // 聊天在主仓里跑：只给只读工具（读、搜、列目录），永远不给能改东西的
    const allowed = toolsOf(agent).allowed.filter(t => t === 'read' || t === 'grep' || t === 'ls' || t === 'find');
    const opts: RunOpts & { timeoutMs: number } = { cwd: ctx.repoRoot, timeoutMs: 10 * 60_000, profile, tools: allowed };
    const prompt = chatPrompt(profile, history, text);
    if (agent.harness === 'pi') {
      usage = (await bindSession(handle, () => chatRunner(ctx, trigger, pollMs)(prompt, opts))).usage;
    } else {
      // 没有 RPC 会话的执行器（dsh）：一次性跑完，只把最终回复记进会话
      const r = await baseRunner(ctx.repoRoot)(prompt, opts);
      usage = r.usage;
      await handle.emit('agent.message', { text: r.text, delta: false });
    }
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === ABORTED_CODE) {
      // 被人打断：规格是以 idle(end_turn) 收口，不是错误
      usage = (err as { usage?: { input: number; output: number } }).usage ?? usage;
      summary = `（被打断）${summary}`;
    } else {
      const message = err instanceof Error ? err.message : String(err);
      await emitSessionEvent(db, sessionId, 'session.error', { message: message.slice(0, 2000) }).catch(() => {});
      stop = { type: 'retries_exhausted' };
    }
  }
  await recordOp(db, session.task_id ?? null, 'chat', usage, { modelRef: agent.model.id, harness: agent.harness, agentId: agent.id, sessionId, durationMs: Date.now() - t0, ok: stop.type === 'end_turn', summary }).catch(() => {});
  await setSessionStatus(db, sessionId, 'idle', stop);
  // 收尾：排在触发消息之后、还没人消费的事件——没用的打断标掉；没送到的消息认领第一条，另起一轮
  for (const e of await pendingUserEvents(db, sessionId, { after: trigger })) {
    if (e.name === 'user.interrupt') { await markProcessed(db, e.id); continue; }
    return claimUserEvent(db, e.id);
  }
  return null;
}

/** 同一个会话的轮次排队跑（不并发）：连发两条消息时，后一条要么被正在跑的那一轮当追加指令取走，要么排在后面另起一轮 */
const turnChains = new Map<string, Promise<void>>();

/** 聊天会话来了一条用户消息：跑由它触发的那一轮；收口时发现没送到的消息就接着跑，直到没有为止。
 *  处理器那边不等它（回包立刻返回，回复经事件流到达）；它自己不抛——出错记进 stderr，不让进程挂在未处理的拒绝上。
 *  pollMs：读人发事件的间隔（缺省每秒一次；测试可以拉开）。 */
export function runChatTurn(ctx: ProjectRunContext, sessionId: string, triggeringEventId: string, opts: { pollMs?: number } = {}): Promise<void> {
  const prev = turnChains.get(sessionId) ?? Promise.resolve();
  const run = prev
    .then(() => chatTurnLoop(ctx, sessionId, triggeringEventId, opts.pollMs))
    .catch(err => { console.error(`[sessions] 聊天会话 ${sessionId} 的一轮没跑起来：${err instanceof Error ? err.message : String(err)}`); });
  turnChains.set(sessionId, run);
  void run.finally(() => { if (turnChains.get(sessionId) === run) turnChains.delete(sessionId); });
  return run;
}

async function chatTurnLoop(ctx: ProjectRunContext, sessionId: string, triggeringEventId: string, pollMs?: number): Promise<void> {
  // 一条消息最多带出一轮；轮数以这个会话里没被答过的消息数为上限，不会空转
  let claimed = await claimTurn(ctx, sessionId, triggeringEventId);
  for (let guard = 0; claimed && guard < 1000; guard++) {
    claimed = await chatRound(ctx, sessionId, claimed, pollMs);
  }
}

/** 装上处理器（服务器启动时调一次）：会话事件路由在哪个项目里处理，由 projectRunContext 当时绑定的上下文决定。
 *  这里只做「本进程就能做完」的事；要送进正在跑的执行器的（打断、追加指令）留给那一轮的读表——它送达后标 processed_at。 */
export function installSessionEventHandlers(): void {
  setUserEventHandler(async (sessionId, event, session) => {
    const ctx = projectRunContext.getStore();
    if (!ctx) throw new Error('没有项目上下文：会话事件要在项目的作用域里处理');
    const p = event.payload as Record<string, unknown>;
    switch (event.name) {
      case 'user.interrupt':
        // 正在跑（聊天一轮在本进程，节点会话在引擎进程）：那一轮读到它、停下执行器之后才标；没在跑＝空操作，收下就标
        if (session.status !== 'running') await markProcessed(ctx.db, event.id);
        return;
      case 'user.define_outcome':
        // 验收目标下发（2026-12-22 丁档，规格 08）：平台代客户端在验收目标闸开跑评估前落进评估会话
        // （插入即算已处理，不经这里）。经 API 补发的场景在这里标掉——目标只在闸开跑前生效，没有别的动作
        await markProcessed(ctx.db, event.id);
        return;
      case 'user.message': {
        if (session.kind === 'chat' && session.status === 'idle') {
          void runChatTurn(ctx, session.id, event.id);
          return;
        }
        // 正在跑：追加指令，由正在跑的那一轮（本进程的或引擎进程读表的）送达执行器后标
        if (session.status === 'running') return;
        await markProcessed(ctx.db, event.id);
        return;
      }
      case 'user.custom_tool_result': {
        if (session.kind !== 'node' || !session.task_id) throw new Error('这个会话不是节点会话，没有等回传的自定义工具');
        await resolveCustomToolResult(ctx.db, session.task_id, String(p.tool ?? ''), String(p.result ?? ''));
        await markProcessed(ctx.db, event.id);
        return;
      }
      case 'user.tool_confirmation': {
        if (session.kind !== 'node' || !session.task_id) throw new Error('这个会话不是节点会话，没有等批准的工具');
        await resolveToolApproval(ctx.db, session.task_id, p.decision === 'reject' ? 'reject' : 'approve', typeof p.note === 'string' ? p.note : '', ctx.repoRoot);
        await markProcessed(ctx.db, event.id);
        return;
      }
      default:
        return;
    }
  });
}

/** 会话路由的中间件用的：把这次请求绑到项目上下文里再往下走 */
export function sessionScope<T>(ctx: ProjectRunContext, fn: () => Promise<T>): Promise<T> {
  return withProjectRun(ctx, fn);
}

/** 服务器侧取一份会话（404 人话由会话库给） */
export async function sessionOr404(db: DbHandle, id: string) {
  return getSession(db, id);
}

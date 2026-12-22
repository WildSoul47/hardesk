// 节点会话的记录口（2026-12-21 乙档，规格 05「会话」）：Agent 节点每跑一次就是一个会话——
// 引擎在开跑前建会话（冻结这一次的 Agent 定义）、置 running；收口时回到 idle 并带停止原因。
// 运行中的细粒度事件（agent.message／agent.thinking／agent.tool_use…）由执行器适配器经 SessionHandle.emit 记进同一个会话。
// 停止原因四种（同智谱）：end_turn 本轮结束（交付、没交付、被打断都是它收口）；requires_action 等人处理（提问、
// 申请工具、发起自定义工具调用）；retries_exhausted 重试耗尽仍没跑完；refusal 模型拒答。
// 空闲不等于任务成功：end_turn 只是收口信号，成没成要看产物与任务状态。
// 会话库出任何问题都不挡任务：记一条备注，这一步照跑（只是没有会话事件可看）。
import type { DbHandle } from './db/pg.js';
import { eq } from 'drizzle-orm';
import { insertEvent } from './db.js';
import type { SessionHandle } from './pipeline.js';
import type { AgentDefinition } from '../shared/schemas/agentDef.js';
import type { PlatformEventName, StopReason } from '../shared/schemas/sessions.js';
import { createSession, emitSessionEvent, getSession, listSessionEvents, pendingUserEvents, setSessionStatus } from './sessions.js';

export type { StopReason };

export interface NodeSessionLog {
  /** 节点开跑前：建一个节点会话（kind=node，带上任务与节点，快照＝这次的 Agent 定义与技能版本），置 running。 */
  start(input: { taskId: string; nodeName: string; title: string; agent: AgentDefinition; skills: { id: string; version: string }[] }): Promise<SessionHandle | null>;
  /** 这一步收口：会话回到 idle、带上停止原因；有错（没跑完、没法开跑）另记一条 session.error。 */
  finish(handle: SessionHandle | null, stop: StopReason, error?: string): Promise<void>;
}

/** 这一步的执行结果 → 会话的停止原因（规格 05 第四节的对应表） */
export function stopReasonOf(outcome: { kind: string } | null): StopReason {
  switch (outcome?.kind) {
    case 'ask':
    case 'ask_tool':
    case 'custom_tool':
      return { type: 'requires_action' };
    case 'failed':
      return { type: 'retries_exhausted' };
    default:
      return { type: 'end_turn' }; // deliver／missing／interrupted／blocked／执行器没跑
  }
}

/** 这次运行里等人答复的那几条平台事件（发起的自定义工具调用、申请批准的工具）：停止原因的 event_ids 指向它们 */
async function waitingEventIds(db: DbHandle, sessionId: string): Promise<string[]> {
  const { events } = await listSessionEvents(db, sessionId, { names: ['session.status_running', 'agent.custom_tool_use', 'agent.tool_use'] });
  const started = events.map(e => e.name).lastIndexOf('session.status_running');
  return events.slice(started + 1)
    .filter(e => e.name === 'agent.custom_tool_use' || (e.name === 'agent.tool_use' && String(e.payload.id ?? '').startsWith('pending:')))
    .map(e => e.id);
}

/** 这个数据库句柄对应的会话记录口 */
export function nodeSessionLog(db: DbHandle): NodeSessionLog {
  const note = async (taskId: string, what: string, err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    await insertEvent(db, taskId, 'transition_note', { note: `${what}：${message.slice(0, 300)}` }).catch(() => {});
  };
  return {
    async start({ taskId, nodeName, title, agent, skills }) {
      try {
        // 状态真的变了才发事件（session.status_running 由会话库自己发）
        const s = await createSession(db, {
          kind: 'node', taskId, nodeName, title,
          snapshot: { agent: JSON.parse(JSON.stringify(agent)) as Record<string, unknown>, skills, environment: { type: 'local' } },
        });
        await setSessionStatus(db, s.id, 'running');
        return { id: s.id, emit: (name, payload) => emitSessionEvent(db, s.id, name as PlatformEventName, payload) };
      } catch (err) {
        await note(taskId, '节点会话没建起来（这一步照跑，只是没有会话事件）', err);
        return null;
      }
    },
    async finish(handle, stop, error) {
      if (!handle) return;
      const taskId = (await getSession(db, handle.id).catch(() => undefined))?.task_id ?? 'legion';
      try {
        if (error) await emitSessionEvent(db, handle.id, 'session.error', { message: error.slice(0, 2000) });
        const usage = (await getSession(db, handle.id))?.usage ?? { input: 0, output: 0, cacheRead: 0 };
        await emitSessionEvent(db, handle.id, 'session.usage', { usage });
        // 等人处理：停止原因里带上等待中的事件 id（规格 05：event_ids）；回到 idle 的 session.status_idle 由会话库发
        const event_ids = stop.type === 'requires_action' ? await waitingEventIds(db, handle.id) : [];
        await setSessionStatus(db, handle.id, 'idle', event_ids.length ? { ...stop, event_ids } : stop);
        // 这一步已经收口：会话上还没人消费的打断／追加指令不会再生效——标掉，并在任务里说明（发的人以为生效了才是最坏的）
        for (const e of await pendingUserEvents(db, handle.id)) {
          await db.d.update(db.t.session_events).set({ processed_at: new Date() }).where(eq(db.t.session_events.id, e.id));
          const text = typeof e.payload.text === 'string' ? e.payload.text : '';
          const note = e.name === 'user.interrupt'
            ? '打断到达时这一步已经收口，没有生效'
            : `追加说明到达时这一步已经收口，没有生效：「${text.slice(0, 200)}」`;
          await insertEvent(db, taskId, 'transition_note', { note }).catch(() => {});
        }
      } catch (err) {
        await note(taskId, '节点会话没收好口', err);
      }
    },
  };
}

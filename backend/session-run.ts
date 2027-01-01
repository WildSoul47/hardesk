// 节点会话的运行侧（2026-12-21 乙档，规格 05）：把一次执行器调用放进会话里——
// 执行器（Pi，RPC 模式）的事件流翻译成会话事件（agent.message／agent.thinking／agent.tool_use…／span.model_request_end），
// 人在会话上发的 user.interrupt／user.message（中途追加指令）送达正在跑的那个进程。
// 进程边界：工作台（HTTP）和引擎循环（worker）是两个进程——人发的事件由工作台写进会话事件表，worker 这边
// 每秒读一次这张表，看到新的 interrupt 就中止、看到新的 message 就追加指令（不打跨进程的内存登记表）。
import { AsyncLocalStorage } from 'node:async_hooks';
import { startPiSession, type PiRpcEvent, type PiSessionRun } from './harness/pi-rpc.js';
import { runHarness, type RunOpts, type RunResult } from './harness/runner.js';
import type { RoleRun } from './harness/roles.js';
import { dbError, type DbHandle } from './db/pg.js';
import type { SessionHandle } from './pipeline.js';

/** 「这次调用属于哪个会话」：引擎在调执行器前把句柄绑进去，运行器从这里取 */
export const sessionContext = new AsyncLocalStorage<SessionHandle>();

/** 人打断了一次运行：执行器已中止。角色层把它翻成 interrupted 结局（不重试、不当「没跑完」） */
export const ABORTED_CODE = 'PI_ABORTED';

/** 消息／工具结果里的文本：字符串原样；内容块数组（{ type: 'text', text } 这类）把文字块接起来 */
const blocksText = (content: unknown): string | undefined => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return undefined;
  return content.map(c => (typeof c === 'object' && c && typeof (c as { text?: unknown }).text === 'string' ? (c as { text: string }).text : '')).join('\n') || undefined;
};
/** 工具结果的文本（结果形状是 { content: [...] }） */
const textOf = (result: unknown): string | undefined => blocksText((result as { content?: unknown } | null)?.content);
const usageOf = (usage: unknown): { input: number; output: number; cacheRead?: number; cacheWrite?: number } => {
  const u = (usage ?? {}) as { input?: unknown; output?: unknown; cacheRead?: unknown; cacheWrite?: unknown };
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  return { input: n(u.input), output: n(u.output), ...(n(u.cacheRead) ? { cacheRead: n(u.cacheRead) } : {}), ...(n(u.cacheWrite) ? { cacheWrite: n(u.cacheWrite) } : {}) };
};

/** Pi 的事件流 → 会话事件（名字照规格 05；MCP 工具与内置工具按工具名区分） */
export function translatePiEvent(event: PiRpcEvent, mcpToolNames: ReadonlySet<string>): { name: string; payload: Record<string, unknown> } | null {
  const e = event as { type: string; message?: { role?: string; content?: unknown; usage?: unknown }; usage?: unknown; assistantMessageEvent?: { type?: string; delta?: string; content?: string }; toolCallId?: string; toolName?: string; args?: unknown; result?: unknown; isError?: boolean };
  switch (e.type) {
    case 'message_start':
      return e.message?.role === 'assistant' ? { name: 'span.model_request_start', payload: {} } : null;
    case 'message_update': {
      const inner = e.assistantMessageEvent;
      if (inner?.type === 'text_delta' && inner.delta) return { name: 'agent.message', payload: { text: inner.delta, delta: true } };
      if (inner?.type === 'thinking_delta' && inner.delta) return { name: 'agent.thinking', payload: { text: inner.delta } };
      return null;
    }
    case 'message_end': {
      if (e.message?.role !== 'assistant') return null;
      return { name: 'span.model_request_end', payload: { usage: usageOf(e.usage ?? (e.message as { usage?: unknown }).usage) } };
    }
    case 'tool_execution_start': {
      const use = { id: e.toolCallId ?? '', name: e.toolName ?? '', input: e.args ?? {} };
      return { name: mcpToolNames.has(e.toolName ?? '') ? 'agent.mcp_tool_use' : 'agent.tool_use', payload: use };
    }
    case 'tool_execution_end': {
      const out = { id: e.toolCallId ?? '', name: e.toolName ?? '', output: textOf(e.result), isError: e.isError === true };
      return { name: mcpToolNames.has(e.toolName ?? '') ? 'agent.mcp_tool_result' : 'agent.tool_result', payload: out };
    }
    default:
      return null; // agent_start／turn_*／agent_end／agent_settled／queue_update：会话状态由引擎在收口时定，这里不逐条记
  }
}

/** 最终那条助手消息记成一条完整消息（delta:false）；没有正文（只有工具调用的一轮）不记 */
function finalMessageOf(event: PiRpcEvent): { text: string } | null {
  const e = event as { type: string; message?: { role?: string; content?: unknown } };
  if (e.type !== 'message_end' || e.message?.role !== 'assistant') return null;
  const text = blocksText(e.message.content)?.trim();
  return text ? { text } : null;
}

export interface SessionRunnerDeps {
  db: DbHandle;
  /** 没有绑定会话时照旧走的执行器（今天的 json 模式） */
  base: RoleRun;
  /** 项目根（读 hardesk.json 的供应商配置用）：执行器在任务工作区里跑，工作区里不一定有入库的 hardesk.json——
   *  不传的话执行器会去工作区找配置，没入库的项目会报「本项目还没有配任何模型供应商」 */
  repoRoot?: string;
  /** 读会话上人发的事件（缺省每秒一次；测试可以给更短的间隔） */
  pollMs?: number;
  listUserEvents?: (sessionId: string, sinceIso: string) => Promise<Array<{ id: string; name: string; payload: Record<string, unknown> }>>;
  /** 送达执行器之后把这条事件标上处理时间（审计：人发的事件什么时候被消费）；缺省不标 */
  markProcessed?: (eventId: string) => Promise<void>;
}

/** 包一层的执行器：这次调用绑了会话就走 RPC 会话（事件流＋可打断可追加）；没绑就照旧。
 *  节点会话（emitFinal=false）：最后那条助手消息是交付块，不原样记，由适配器解析后记人话 */
export function sessionRunner(deps: SessionRunnerDeps & { emitFinal?: boolean }): RoleRun {
  return async (prompt, opts) => {
    const handle = sessionContext.getStore();
    if (!handle) return deps.base(prompt, opts);
    return runInSession(deps, handle, opts, prompt, { emitFinal: deps.emitFinal !== false });
  };
}

/** 绑着会话跑一次执行器。emitFinal＝把执行器最后那条助手消息原样记成一条 agent.message（聊天会话要）；
 *  节点会话不要——它最后那条是交付块，适配器解析后另记人话（摘要／问题／申请）。 */
export async function runInSession(deps: SessionRunnerDeps, handle: SessionHandle, opts: RunOpts & { timeoutMs: number }, prompt: string, opts2: { emitFinal: boolean } = { emitFinal: true }): Promise<RunResult> {
  const mcpToolNames = new Set(opts.mcp?.tools.map(t => t.name) ?? []);
  const startedAt = new Date(Date.now() - 1000).toISOString(); // 留 1 秒余量：开跑前一瞬发的事件也算这次运行的
  // 一条事件写不进库不能弄死引擎（2027-01-01：tool_result 带 \u0000 被 PG 拒收，落库一抛、链就断了，引擎进程跟着退出）：
  // 每条自己接住、记数，后面的事件照写；收口时写进 notices 给人看。库里不可用属于另一种故障，由收口那一步照常暴露。
  const failed: { name: string; error: unknown }[] = [];
  const record = (name: string, error: unknown): void => {
    failed.push({ name, error });
    // 只报第一条、只报原始错误的码和人话：Drizzle 的包装消息带 SQL 全文与参数值，不进日志
    if (failed.length === 1) console.error(`[session] 会话事件没写进库（会话 ${handle.id}，事件 ${name}）：${failureText(error)}`);
  };
  const emit = async (name: string, payload: Record<string, unknown>): Promise<void> => {
    try {
      await handle.emit(name, payload);
      if (name === 'span.model_request_end') handle.spansEmitted = true;
    } catch (error) { record(name, error); }
  };
  let queue: Promise<unknown> = Promise.resolve(); // 事件按到达顺序落库；每条自己接住，这条链不会拒
  const run = startPiSession({ ...opts, ...(deps.repoRoot ? { repoRoot: deps.repoRoot } : {}), onEvent: (event: PiRpcEvent) => {
    queue = queue.then(async () => {
      try {
        const mapped = translatePiEvent(event, mcpToolNames);
        if (mapped) await emit(mapped.name, mapped.payload);
        const final = opts2.emitFinal ? finalMessageOf(event) : null;
        if (final) await emit('agent.message', { text: final.text, delta: false });
      } catch (error) { record('event', error); }
    });
  } }, prompt);
  const stop = startPolling(deps, handle, run, startedAt);
  try {
    const result = await run.done;
    await queue;
    if (result.aborted) throw Object.assign(new Error('这一步被人打断'), { code: ABORTED_CODE, usage: result.usage, spawn: result.spawn });
    const notices = [...(result.notices ?? []), ...(failed.length
      ? [`这次运行有 ${failed.length} 条会话事件没写进库（第一条 ${failed[0]!.name}：${failureText(failed[0]!.error)}）`] : [])];
    return { text: result.text, usage: { input: result.usage.input, output: result.usage.output }, ...(result.spawn ? { spawn: result.spawn } : {}), ...(notices.length ? { notices } : {}) };
  } finally {
    await stop(); // 等在途的那一拍读表送完再放行：收口方之后看到的「还没人消费」才是真没送到
  }
}

/** 写库失败的原因，给人看的一行：驱动原始错误的码＋人话（去掉 Drizzle 的包装），截到 200 字。
 *  detail／where 不带：那两栏会夹着语句里的参数值（见 pg.ts dbError 的说明），不进日志和事件 */
function failureText(error: unknown): string {
  const raw = dbError(error) as { code?: unknown; message?: unknown } | null;
  const code = raw && raw.code != null && raw.code !== '' ? `${String(raw.code)} ` : '';
  return `${code}${String(raw?.message ?? error).slice(0, 200)}`;
}

/** 每秒读一次会话上人发的事件（worker 进程看不到工作台的内存，只看表）：interrupt→中止；message→追加指令。
 *  只取还没人消费的（processed_at 空）；送达执行器之后才标——没送进去（运行刚好结束，执行器拒收）的留着不标，
 *  由收口方处理（聊天一轮另起一轮答它；节点会话在任务里记一条「没生效」）。返回的 stop 清掉计时并等在途的一拍结束。 */
function startPolling(deps: SessionRunnerDeps, handle: SessionHandle, run: PiSessionRun, sinceIso: string): () => Promise<void> {
  const seen = new Set<string>();
  let inFlight = false;
  const list = deps.listUserEvents ?? (async () => []);
  const tick = async () => {
    if (inFlight || !run.running()) return;
    inFlight = true;
    try {
      for (const e of await list(handle.id, sinceIso)) {
        if (seen.has(e.id)) continue;
        seen.add(e.id);
        if (e.name === 'user.interrupt') { await run.abort(); await deps.markProcessed?.(e.id); }
        else if (e.name === 'user.message' && typeof e.payload.text === 'string') {
          const delivered = await run.steer(e.payload.text);
          if (delivered !== 'rejected') await deps.markProcessed?.(e.id);
        }
      }
    } catch { /* 读表失败这一拍跳过：下一拍再读（不因为一次读失败把运行弄死） */ }
    finally { inFlight = false; }
  };
  const timer = setInterval(() => { void tick(); }, deps.pollMs ?? 1000);
  return async () => {
    clearInterval(timer);
    while (inFlight) await new Promise(resolve => setTimeout(resolve, 20));
  };
}

/** 把一次执行器调用包进会话上下文（引擎在调 roles.agentNode 之前调它） */
export function bindSession<T>(handle: SessionHandle | null, fn: () => Promise<T>): Promise<T> {
  return handle ? sessionContext.run(handle, fn) : fn();
}

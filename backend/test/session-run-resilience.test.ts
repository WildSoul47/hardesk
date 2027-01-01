// 会话事件写库失败的收容（2027-01-01 引擎被打死一案）：一条事件写不进库，不能让这一轮死掉、不能让后面的事件
// 跟着丢、要给人留话。出事那次是 tool_result 带 \u0000 被 PG 拒收（数据层已在 pg-safe 清掉），这里测运行层的兜底：
// 不问原因，任何一次写库失败都一样收住。执行器是假的（mock pi-rpc）：事件每条隔一个宏任务再发——写库失败之后
// 链上没人的那一拍才会暴露出来，正是出事时的情形。
import { describe, it, expect, vi, afterEach } from 'vitest';
import { DrizzleQueryError } from 'drizzle-orm';
import { runInSession, type SessionRunnerDeps } from '../session-run.js';
import type { SessionHandle } from '../pipeline.js';
import type { RunOpts } from '../harness/runner.js';

const { start } = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock('../harness/pi-rpc.js', () => ({ startPiSession: start }));

afterEach(() => { start.mockReset(); vi.restoreAllMocks(); });

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

/** 一次普通的节点回合：模型开答 → 想了一段 → 调了一次 bash → 答完（带用量与最终正文） */
const SCRIPT: unknown[] = [
  { type: 'message_start', message: { role: 'assistant' } },
  { type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: '先看目录' } },
  { type: 'tool_execution_start', toolCallId: 'call_1', toolName: 'bash', args: { command: 'cat a.bin' } },
  { type: 'tool_execution_end', toolCallId: 'call_1', toolName: 'bash', result: { content: [{ type: 'text', text: '\u0003\u0000' }] }, isError: false },
  { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '写好了' }] }, usage: { input: 10, output: 2 } },
];
/** 上面这串经 translatePiEvent 映射后的落库顺序（最后一条 message_end 出两条：用量＋完整正文） */
const MAPPED = ['span.model_request_start', 'agent.thinking', 'agent.tool_use', 'agent.tool_result', 'span.model_request_end', 'agent.message'];

function fakeExecutor(script: unknown[], result: { text: string; notices?: string[] } = { text: '完了' }) {
  start.mockImplementation((opts: { onEvent?: (e: unknown) => void }) => {
    let running = true;
    const done = (async () => {
      for (const e of script) { opts.onEvent?.(e); await sleep(5); }
      running = false;
      return { text: result.text, usage: { input: 10, output: 2 }, aborted: false, ...(result.notices ? { notices: result.notices } : {}) };
    })();
    return { done, running: () => running, abort: async () => {}, steer: async () => 'queued' as const };
  });
}
const deps = (): SessionRunnerDeps => ({ db: {} as never, base: async () => { throw new Error('绑了会话，不该走无会话的那条'); }, pollMs: 20 });
const opts = { timeoutMs: 1000 } as RunOpts & { timeoutMs: number };
/** 与真事一致的一次写库失败：驱动错误（带码）被 Drizzle 包着，包装消息里有 SQL 全文与参数值 */
const pgRefusal = () => new DrizzleQueryError('insert into "proj_x"."session_events" secret-sql', ['secret-param'], Object.assign(new Error('unsupported Unicode escape sequence'), { code: '22P05' }));
/** 引擎绑进会话的句柄：emit 是会话事件的写库口（这里记调用、按名字决定成败），spansEmitted 由运行侧置位 */
type Handle = SessionHandle & { emit: ReturnType<typeof vi.fn<(name: string, payload: Record<string, unknown>) => Promise<unknown>>> };
const handleOf = (id: string, emit: (name: string) => Promise<unknown>): Handle => ({ id, spansEmitted: undefined, emit: vi.fn(emit) });

describe('runInSession：事件写库失败', () => {
  it('一条失败：这一轮照常跑完，后面的事件照写，结果里留一条话（带原始错误的码，不带 SQL 与参数）', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const emitted: string[] = [];
    const handle = handleOf('sess-1', async (name) => {
      if (name === 'agent.tool_result') throw pgRefusal();
      emitted.push(name);
    });
    fakeExecutor(SCRIPT);
    const result = await runInSession(deps(), handle, opts, '做');
    expect(result.text).toBe('完了');
    expect(result.usage).toEqual({ input: 10, output: 2 });
    expect(handle.emit).toHaveBeenCalledTimes(MAPPED.length); // 失败的那条只试了一次，不重试
    expect(emitted).toEqual(MAPPED.filter(n => n !== 'agent.tool_result')); // 它前后的都落了
    expect(result.notices).toHaveLength(1);
    expect(result.notices![0]).toContain('1 条会话事件没写进库');
    expect(result.notices![0]).toContain('agent.tool_result');
    expect(result.notices![0]).toContain('22P05 unsupported Unicode escape sequence');
    expect(result.notices![0]).not.toContain('secret');
    expect(errors).toHaveBeenCalledTimes(1); // 日志只报第一条
    expect(String(errors.mock.calls[0]![0])).toContain('sess-1');
    expect(String(errors.mock.calls[0]![0])).not.toContain('secret');
    expect(handle.spansEmitted).toBe(true);
  });

  it('没有未处理的拒绝（出事时引擎就是这样退出的）', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      fakeExecutor(SCRIPT);
      const handle = handleOf('sess-2', async (name) => { if (name === 'agent.tool_result') throw pgRefusal(); });
      await runInSession(deps(), handle, opts, '做');
      await sleep(30); // 留出检测那一拍
      expect(unhandled).not.toHaveBeenCalled();
    } finally { process.off('unhandledRejection', unhandled); }
  });

  it('用量事件自己写失败就不算「记过」：spansEmitted 只在 span.model_request_end 写成功后置位（适配器据此补记用量）', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    fakeExecutor(SCRIPT);
    const handle = handleOf('sess-3', async (name) => { if (name === 'span.model_request_end') throw pgRefusal(); });
    const result = await runInSession(deps(), handle, opts, '做');
    expect(handle.spansEmitted).toBeUndefined();
    expect(result.notices).toHaveLength(1);
    expect(result.notices![0]).toContain('span.model_request_end');
  });

  it('没有写失败时与以前一样：结果不带 notices，spansEmitted 置位；执行器自己的 notices 照带，写库失败的话排在后面', async () => {
    fakeExecutor(SCRIPT, { text: '完了', notices: ['当前执行器不透传：temperature'] });
    const handle = handleOf('sess-4', async () => ({}));
    const ok = await runInSession(deps(), handle, opts, '做');
    expect(handle.emit).toHaveBeenCalledTimes(MAPPED.length);
    expect(ok.notices).toEqual(['当前执行器不透传：temperature']);
    expect(handle.spansEmitted).toBe(true);

    fakeExecutor(SCRIPT, { text: '完了', notices: ['当前执行器不透传：temperature'] });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const bad = handleOf('sess-5', async (name) => { if (name === 'agent.thinking') throw pgRefusal(); });
    const r = await runInSession(deps(), bad, opts, '做');
    expect(r.notices).toHaveLength(2);
    expect(r.notices![0]).toBe('当前执行器不透传：temperature');
    expect(r.notices![1]).toContain('agent.thinking');
  });

  it('全是干净事件时结果里不带 notices 键（不给人添一条空的）', async () => {
    fakeExecutor(SCRIPT);
    const handle = handleOf('sess-6', async () => ({}));
    const r = await runInSession(deps(), handle, opts, '做');
    expect('notices' in r).toBe(false);
  });
});

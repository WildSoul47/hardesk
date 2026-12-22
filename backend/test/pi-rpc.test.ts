// Pi RPC 会话驱动（乙档 3A）× 真实 Pi：长驻 --mode rpc 子进程跑一次会话——事件边跑边流出、
// 中途 steer 追加指令、abort 打断、预算保险丝、供应商错误 stop、runPiSession 与 runHarness 同形。
// 模型端点全部本机脚本化（OpenAI 兼容 SSE，桩法同 pipeline-pi.test.ts）：
// 要「不能被答掉的轮」就 hold（收下请求不回），时序不决定过红——测试主动放行或主动打断。
import { describe, expect, it, afterEach, vi } from 'vitest';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runHarness } from '../harness/runner.js';
import { startPiSession, runPiSession, type PiRpcEvent } from '../harness/pi-rpc.js';

const tmps: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const t of tmps.splice(0)) rmSync(t, { recursive: true, force: true }); });

const PROFILE = { name: 'Worker', modelRef: 'm' };

/** 建一个带 hardesk.json（本地脚本化模型端点）的临时仓，桩好凭据环境变量 */
function makeRepo(baseURL: string): string {
  const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-pi-rpc-'));
  tmps.push(repo);
  writeFileSync(path.join(repo, 'hardesk.json'), JSON.stringify({
    harnesses: { pi: { providers: { local: { baseURL, apiKeyEnv: 'PI_RPC_TEST_KEY', models: ['m'] } } } },
  }));
  vi.stubEnv('HARDESK_CREDENTIALS', path.join(repo, 'credentials.json'));
  vi.stubEnv('PI_RPC_TEST_KEY', 'stub-key');
  return repo;
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}
/** 带连接清扫的关停：hold 着的半开连接不许拖死测试进程 */
const closeServer = (server: Server) => new Promise<void>(resolve => {
  server.closeAllConnections?.();
  server.close(() => resolve());
});

const chunk = (choices: unknown[], usage?: unknown) =>
  `data: ${JSON.stringify({ id: 't', object: 'chat.completion.chunk', created: 1, model: 'm', choices, ...(usage ? { usage } : {}) })}\n\n`;
const textDelta = (content: string, first = false) => [{ index: 0, delta: first ? { role: 'assistant', content } : { content }, finish_reason: null }];

/** 一段 OpenAI 兼容 SSE：delta 流 + 结束原因 + 用量 */
function sse(res: ServerResponse, deltas: unknown[][], finish: string | null, usage?: { prompt_tokens: number; completion_tokens: number }) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(deltas.map(d => chunk(d)).join('') + chunk([{ index: 0, delta: {}, finish_reason: finish }], usage) + 'data: [DONE]\n\n');
}

/** 轮询等条件成立（hold 着的轮要等测试放行，不靠 sleep 赌时序） */
async function until(fn: () => boolean, ms = 15_000): Promise<void> {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('等条件超时');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

const stopProcess = (pid: number | undefined) => { try { if (pid) process.kill(pid, 0); return false; } catch { return true; } };

/** done 的拒绝侧拿成带 code/usage 的错误对象 */
const failureOf = (p: Promise<unknown>): Promise<(Error & { code?: string; usage?: { input: number; output: number } }) | null> =>
  p.then(() => null, (e: any) => e);

describe('Pi RPC 会话驱动 × 真实 Pi', () => {
  it('事件按到达顺序流出：agent_start → 带文本增量的 message_update → agent_settled；text 是桩的最终内容，usage 是合计', async () => {
    const events: PiRpcEvent[] = [];
    const model = createServer((_req, res) => {
      sse(res, [textDelta('Hello ', true), textDelta('RPC session.')], 'stop', { prompt_tokens: 120, completion_tokens: 8 });
    });
    const baseURL = await listen(model);
    const repo = makeRepo(baseURL);
    try {
      const run = startPiSession({ cwd: repo, timeoutMs: 25_000, profile: PROFILE, bare: true, onEvent: e => { events.push(e); } }, '只说这一句');
      const result = await run.done;
      const types = events.map(e => e.type);
      // 到达顺序：agent_start 在前、message_update 在中、agent_settled 收尾
      expect(types).toContain('agent_start');
      expect(types.indexOf('agent_start')).toBeLessThan(types.indexOf('message_update'));
      expect(types.indexOf('message_update')).toBeLessThan(types.indexOf('agent_settled'));
      expect(types[types.length - 1]).toBe('agent_settled');
      // 文本增量确实流出来了（桩分两片发的）
      const deltas = events.filter(e => e.type === 'message_update' && (e as any).assistantMessageEvent?.type === 'text_delta');
      expect(deltas.length).toBeGreaterThanOrEqual(2);
      // 最终文本＝最后一条 assistant 消息（增量的拼装不是我们做的，是 Pi 的权威 message_end）
      expect(result.text).toBe('Hello RPC session.');
      expect(result.usage).toEqual({ input: 120, output: 8 });
      expect(result.aborted).toBe(false);
      expect(result.stopReason).toBe('stop');
      expect(result.spawn?.pid).toBeGreaterThan(0);
      expect(stopProcess(result.spawn?.pid)).toBe(true); // 跑完进程收干净
    } finally {
      await closeServer(model);
    }
  }, 40_000);

  it('工具调用一个来回：tool_execution_start/end 事件齐、工具结果真的进了第二次模型请求', async () => {
    const seen: any[] = [];
    const model = createServer(async (req, res) => {
      let body = '';
      for await (const part of req) body += part;
      seen.push(JSON.parse(body));
      if (seen.length === 1) {
        sse(res, [[{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_write1', type: 'function', function: { name: 'write', arguments: JSON.stringify({ path: 'out.txt', content: 'hello rpc\n' } ) } }] } }]], 'tool_calls');
      } else {
        sse(res, [textDelta('文件写好了。', true)], 'stop', { prompt_tokens: 40, completion_tokens: 6 });
      }
    });
    const baseURL = await listen(model);
    const repo = makeRepo(baseURL);
    try {
      const events: PiRpcEvent[] = [];
      const run = startPiSession({ cwd: repo, timeoutMs: 25_000, profile: PROFILE, tools: ['write'], onEvent: e => { events.push(e); } }, '在仓库根写 out.txt，写完告诉我');
      const result = await run.done;
      expect(result.text).toBe('文件写好了。');
      // 工具执行事件成对，toolCallId 能对上
      const starts = events.filter(e => e.type === 'tool_execution_start');
      const ends = events.filter(e => e.type === 'tool_execution_end');
      expect(starts.map(e => (e as any).toolName)).toEqual(['write']);
      expect(ends).toHaveLength(1);
      expect((ends[0] as any).toolCallId).toBe((starts[0] as any).toolCallId);
      expect((ends[0] as any).isError).toBe(false);
      // 工具真的执行了：文件落了地，工具结果消息（按 tool_call_id 配对）进了第二次请求的 messages
      expect(existsSync(path.join(repo, 'out.txt'))).toBe(true);
      expect(seen[1].messages.some((m: any) => m.role === 'tool' && m.tool_call_id === 'call_write1')).toBe(true);
    } finally {
      await closeServer(model);
    }
  }, 40_000);

  it('中途追加指令（steer）：跑着的时候进队返回 queued，转向文本出现在下一轮模型请求里', async () => {
    const seen: any[] = [];
    let held: ServerResponse | null = null; // 第一轮吊着：等测试把 steer 发出去再放行
    const model = createServer(async (req, res) => {
      let body = '';
      for await (const part of req) body += part;
      seen.push(JSON.parse(body));
      if (seen.length === 1) { held = res; return; } // hold：不回
      sse(res, [textDelta('已转向。', true)], 'stop', { prompt_tokens: 60, completion_tokens: 3 });
    });
    const baseURL = await listen(model);
    const repo = makeRepo(baseURL);
    try {
      const run = startPiSession({ cwd: repo, timeoutMs: 25_000, profile: PROFILE, bare: true }, '先照原计划说一声');
      await until(() => seen.length >= 1); // 模型请求在途＝正在跑
      expect(run.running()).toBe(true);
      const disposition = await run.steer('转向：结尾必须带上 STEER-OK');
      expect(disposition).toBe('queued');
      // 放行第一轮：本轮收口后、下一次模型调用前，转向消息进入当轮
      sse(held!, [textDelta('好的。', true)], 'stop');
      const result = await run.done;
      expect(result.text).toBe('已转向。');
      expect(JSON.stringify(seen[1].messages)).toContain('STEER-OK'); // 转向文本到了下一次模型请求
    } finally {
      await closeServer(model);
    }
  }, 40_000);

  it('打断（abort）：宽限内收口、done 以 aborted=true 兑现、running 归假、进程不留尸', async () => {
    const seen: any[] = [];
    const model = createServer(async () => { seen.push(1); return; }); // 一直 hold：打断不许靠模型放行
    const baseURL = await listen(model);
    const repo = makeRepo(baseURL);
    try {
      const run = startPiSession({ cwd: repo, timeoutMs: 25_000, profile: PROFILE, bare: true }, '随便说点什么');
      await until(() => seen.length >= 1);
      const t0 = Date.now();
      await run.abort();
      expect(Date.now() - t0).toBeLessThan(5_000); // 不等模型、不等超时
      const result = await run.done;
      expect(result.aborted).toBe(true);
      expect(run.running()).toBe(false);
      expect(stopProcess(result.spawn?.pid)).toBe(true); // pid 查无此进程
    } finally {
      await closeServer(model);
    }
  }, 40_000);

  it('预算保险丝：跑的过程中用量一到上限就终止，拒绝带 BUDGET_EXCEEDED 与已花用量', async () => {
    const seen: any[] = [];
    const model = createServer(async (req, res) => {
      let body = '';
      for await (const part of req) body += part;
      seen.push(JSON.parse(body));
      // 一轮就报 2000 入 + 100 出＝2100 credits，上限 1500：turn_end 一到就该杀
      sse(res, [textDelta('超预算了。', true)], 'stop', { prompt_tokens: 2000, completion_tokens: 100 });
    });
    const baseURL = await listen(model);
    const repo = makeRepo(baseURL);
    try {
      const run = startPiSession({ cwd: repo, timeoutMs: 25_000, profile: { name: 'Worker', modelRef: 'm', limits: { maxCredits: 1500 } }, bare: true }, '说点什么');
      const err = await failureOf(run.done);
      expect(err?.code).toBe('BUDGET_EXCEEDED');
      expect(err?.message).toContain('2100');
      expect(err?.message).toContain('1500');
      expect((err as any).usage).toEqual({ input: 2000, output: 100 }); // 花掉的照带回（台账口径同 json 跑法）
    } finally {
      await closeServer(model);
    }
  }, 40_000);

  it('供应商错误 stop：拒绝带 PI_STOP_REASON，信息里带端点的 HTTP 状态码（retry.ts 按它归类）', async () => {
    const seen: any[] = [];
    const model = createServer((_req, res) => {
      seen.push(1);
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'scripted failure 400', type: 'invalid_request_error', code: 'http_400' } }));
    });
    const baseURL = await listen(model);
    const repo = makeRepo(baseURL);
    try {
      const run = startPiSession({ cwd: repo, timeoutMs: 30_000, profile: PROFILE, bare: true }, '说点什么');
      const err = await failureOf(run.done);
      expect(err?.code).toBe('PI_STOP_REASON');
      expect(err?.message).toContain('stopReason=error');
      expect(err?.message).toContain('400'); // retry.ts 只看这句里的状态码
      expect(seen.length).toBeGreaterThanOrEqual(1);
    } finally {
      await closeServer(model);
    }
  }, 40_000);

  it('MCP 桥照常工作：Hardesk 核准的工具经扩展注册进 RPC 会话，调用回 Hardesk、结果进第二次请求', async () => {
    const seen: any[] = [];
    const calls: unknown[] = [];
    const model = createServer(async (req, res) => {
      let body = '';
      for await (const part of req) body += part;
      seen.push(JSON.parse(body));
      if (seen.length === 1) {
        sse(res, [[{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_mcp1', type: 'function', function: { name: 'hardesk_mcp_1', arguments: '{}' } }] } }]], 'tool_calls');
      } else {
        sse(res, [textDelta('Audited sample report.', true)], 'stop', { prompt_tokens: 10, completion_tokens: 3 });
      }
    });
    const baseURL = await listen(model);
    const repo = makeRepo(baseURL);
    try {
      const events: PiRpcEvent[] = [];
      const run = startPiSession({ cwd: repo, timeoutMs: 25_000, profile: PROFILE,
        mcp: { tools: [{ name: 'hardesk_mcp_1', label: 'read_report', description: 'Read report', parameters: { type: 'object', additionalProperties: false } }],
          async call(name, args) { calls.push({ name, args }); return 'SAMPLE REPORT'; } },
        onEvent: e => { events.push(e); },
      }, 'Read the sample report before answering.');
      const result = await run.done;
      expect(result.text).toBe('Audited sample report.');
      // 模型只看得见 Hardesk 核准的工具；调用回到 Hardesk；工具结果进了第二次请求
      expect(seen[0].tools.map((t: any) => t.function.name)).toEqual(['hardesk_mcp_1']);
      expect(calls).toEqual([{ name: 'hardesk_mcp_1', args: {} }]);
      expect(seen[1].messages.some((m: any) => m.role === 'tool' && JSON.stringify(m.content).includes('SAMPLE REPORT'))).toBe(true);
      expect(events.some(e => e.type === 'tool_execution_start' && (e as any).toolName === 'hardesk_mcp_1')).toBe(true);
    } finally {
      await closeServer(model);
    }
  }, 40_000);
});

describe('runPiSession：与 runHarness 同形', () => {
  const REPLY = { text: '两条路同一句回答。', usage: { prompt_tokens: 33, completion_tokens: 4 } };
  const sseReply = (res: ServerResponse) => sse(res, [textDelta(REPLY.text, true)], 'stop', REPLY.usage);

  it('text/usage 与 runHarness 一致，RunResult 形状一致', async () => {
    const modelA = createServer((_req, res) => sseReply(res));
    const baseURLA = await listen(modelA);
    const repoA = makeRepo(baseURLA);
    const modelB = createServer((_req, res) => sseReply(res));
    const baseURLB = await listen(modelB);
    const repoB = makeRepo(baseURLB);
    try {
      const viaSession = await runPiSession({ cwd: repoA, timeoutMs: 25_000, profile: PROFILE, bare: true }, '问一句');
      const viaHarness = await runHarness({ cwd: repoB, timeoutMs: 25_000, profile: PROFILE, bare: true }, '问一句');
      expect(viaSession.text).toBe(viaHarness.text);
      expect(viaSession.usage).toEqual(viaHarness.usage);
      expect(Object.keys(viaSession).sort()).toEqual(['spawn', 'text', 'usage']);
      expect(viaSession.spawn?.pid).toBeGreaterThan(0);
    } finally {
      await closeServer(modelA);
      await closeServer(modelB);
    }
  }, 60_000);
});

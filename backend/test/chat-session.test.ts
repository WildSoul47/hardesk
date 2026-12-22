// 聊天会话（2026-12-21 乙档，规格 05「聊天会话」）：空闲的聊天会话收到 user.message 就在本进程起一轮——
// 事件流进会话、回复经事件流到达；多轮：此前这个会话里的问答作为上下文带进下一轮的提示词。
// - 读表每秒一拍：运行超过一秒时，那一拍不能把触发这一轮的消息再当成追加指令喂回执行器
//   （回复重复、用量翻倍——全量测试在满载时抓到）；
// - 打断以 idle(end_turn) 收口，不记错误；
// - 运行末尾到的消息没赶上追加指令：收口后另起一轮答它，不悄悄丢掉。
// 真实 Pi＋脚本化模型端点。
import { describe, it, expect, afterEach, afterAll, vi } from 'vitest';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb } from '../db.js';
import { shutdownPool } from '../db/pg.js';
import { appendUserEvents, createSession, getSession, listSessionEvents, pendingUserEvents, setUserEventHandler } from '../sessions.js';
import { installSessionEventHandlers, projectRunContext, runChatTurn } from '../session-runs.js';
import type { AgentDefinition } from '../../shared/schemas/agentDef.js';

const tmps: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const t of tmps.splice(0)) rmSync(t, { recursive: true, force: true }); });
afterAll(async () => { await shutdownPool(); });

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const close = (server: Server) => new Promise<void>(resolve => { server.closeAllConnections?.(); server.close(() => resolve()); });

const REPLY = ['海豚是哺乳动物。', '它们用回声定位。', '第三句。'];

/** 流式回一段文字（可拖 delayMs 再回，制造一次超过一秒的运行）：分两片发，最后带结束原因与用量 */
function streamText(res: ServerResponse, text: string, delayMs = 0) {
  const base = { id: 't', object: 'chat.completion.chunk', created: 1, model: 'm' };
  const chunk = (choices: unknown[], usage?: unknown) => `data: ${JSON.stringify({ ...base, choices, ...(usage ? { usage } : {}) })}\n\n`;
  const parts = [text.slice(0, 8), text.slice(8)];
  const body = parts.map(p => chunk([{ index: 0, delta: { role: 'assistant', content: p }, finish_reason: null }])).join('')
    + chunk([{ index: 0, delta: {}, finish_reason: 'stop' }], { prompt_tokens: 50, completion_tokens: 10 }) + 'data: [DONE]\n\n';
  const write = () => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(body); };
  if (delayMs > 0) setTimeout(write, delayMs); else write();
}

/** 每个请求交给 onReply(data, 第几次请求, res)：由它决定立刻回、拖一会儿回、还是先吊着（存下 res） */
function scriptedModel(onReply: (data: any, n: number, res: ServerResponse) => void) {
  const seen: any[] = [];
  const server: Server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const data = JSON.parse(body);
    seen.push(data);
    onReply(data, seen.length, res);
  });
  return { server, seen };
}

/** 一套聊天环境：模型端点、临时主仓、库、一个冻结了 Agent 的聊天会话、装好的处理器 */
async function setup(onReply: (data: any, n: number, res: ServerResponse) => void) {
  const model = scriptedModel(onReply);
  await new Promise<void>(resolve => model.server.listen(0, '127.0.0.1', resolve));
  const baseURL = `http://127.0.0.1:${(model.server.address() as { port: number }).port}`;
  const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-chat-session-'));
  tmps.push(repo);
  writeFileSync(path.join(repo, 'hardesk.json'), JSON.stringify({
    harnesses: { pi: { providers: { local: { baseURL, apiKeyEnv: 'SESSION_PI_KEY', models: ['m'] } } } },
  }));
  vi.stubEnv('SESSION_PI_KEY', 'not-a-real-key');
  const db = await openDb(':memory:');
  const agent = { id: 'docent', version: 1, name: '讲解员', description: '', metadata: {}, model: { id: 'm' }, harness: 'pi', mode: 'ask', tools: [], system: '你用一句话回答。', skills: [], memory: [], limits: {} } as unknown as AgentDefinition;
  const session = await createSession(db, { kind: 'chat', title: '聊一聊', snapshot: { agent } });
  installSessionEventHandlers();
  const ctx = { db, repoRoot: repo };
  /** 走处理器那条路发事件（与 REST 发事件同一条路） */
  const send = (events: Array<{ name: string; payload: Record<string, unknown> }>) =>
    projectRunContext.run(ctx, () => appendUserEvents(db, session.id, events));
  const settled = async () => (await listSessionEvents(db, session.id, { names: ['session.status_idle', 'session.error'] })).events;
  /** 等到收口事件（status_idle／session.error）满 n 条为止 */
  const waitSettled = async (n: number) => {
    for (let i = 0; i < 250 && (await settled()).length < n; i++) await sleep(100);
    expect(await settled()).toHaveLength(n);
  };
  /** 等这一轮确实开跑（处理器不等它跑完就返回） */
  const waitRunning = async () => { for (let i = 0; i < 100 && (await getSession(db, session.id))?.status !== 'running'; i++) await sleep(50); };
  return { ...model, baseURL, db, session, ctx, send, settled, waitSettled, waitRunning };
}

describe('聊天会话', () => {
  it('多轮：每轮 status_running → 文字增量 → 最终回复 → status_idle(end_turn)；下一轮的提示词带着此前的问答；跑超过一秒也不会把触发它的消息再喂回去', async () => {
    // 第二轮拖 2.3 秒再回：读表那一拍（每秒一次）一定赶上运行中
    const env = await setup((_data, n, res) => streamText(res, REPLY[n - 1] ?? '……', n === 2 ? 2300 : 0));
    try {
      const { db, session } = env;
      const first = await env.send([{ name: 'user.message', payload: { text: '海豚是什么？' } }]);
      expect(first.errors).toEqual([]);
      await env.waitSettled(1);
      expect((await env.settled()).map(e => e.name)).toEqual(['session.status_idle']);
      const events = (await listSessionEvents(db, session.id, {})).events;
      // 文字增量（delta:true）的条数随执行器合批而变，只验「增量都在模型请求区间里、最后一条是完整回复」
      expect(events.map(e => e.name).filter(n => n !== 'agent.message')).toEqual([
        'user.message', 'session.status_running', 'span.model_request_start', 'span.model_request_end', 'session.status_idle',
      ]);
      const messages = events.filter(e => e.name === 'agent.message');
      expect(messages.at(-1)!.payload).toEqual({ text: REPLY[0], delta: false });
      expect(messages.slice(0, -1).every(e => e.payload.delta === true)).toBe(true);
      expect(messages.slice(0, -1).map(e => String(e.payload.text)).join('')).toBe(REPLY[0]);
      expect((await getSession(db, session.id))?.stop_reason).toEqual({ type: 'end_turn' });

      await env.send([{ name: 'user.message', payload: { text: '它们怎么找路？' } }]);
      await env.waitSettled(2);
      const system = JSON.stringify(env.seen[1].messages);
      expect(system).toContain('海豚是什么？');
      expect(system).toContain(REPLY[0]);
      expect(system).toContain('它们怎么找路？');
      expect(system).toContain('你用一句话回答。');
      // 触发第二轮的那条消息只进了一次模型请求：没有在运行中被当成追加指令再喂一遍
      expect(env.seen).toHaveLength(2);
      const finals = (await listSessionEvents(db, session.id, { names: ['agent.message'] })).events.filter(e => e.payload.delta === false).map(e => e.payload.text);
      expect(finals).toEqual([REPLY[0], REPLY[1]]);
      expect((await getSession(db, session.id))?.usage).toMatchObject({ input: 100, output: 20 }); // 两轮累计，一轮一次
      // 触发两轮的两条消息都被认领（processed_at 标上），会话上没有悬着的事件
      const userEvents = (await listSessionEvents(db, session.id, { names: ['user.message'] })).events;
      expect(userEvents).toHaveLength(2);
      expect(userEvents.every(e => e.processed_at !== null)).toBe(true);
      expect(await pendingUserEvents(db, session.id)).toEqual([]);
    } finally {
      await close(env.server);
    }
  }, 60_000);

  it('打断：运行中收到 user.interrupt → 执行器停下，会话以 idle(end_turn) 收口，不记错误', async () => {
    const held: ServerResponse[] = [];
    // 第一个请求吊着不回：执行器停在等模型回包上，直到被打断
    const env = await setup((_data, n, res) => { if (n === 1) held.push(res); else streamText(res, REPLY[n - 1] ?? '……'); });
    try {
      const { db, session } = env;
      await env.send([{ name: 'user.message', payload: { text: '海豚是什么？' } }]);
      await env.waitRunning();
      for (let i = 0; i < 100 && env.seen.length === 0; i++) await sleep(100);
      expect(env.seen).toHaveLength(1);
      const interrupted = await env.send([{ name: 'user.interrupt', payload: {} }]);
      expect(interrupted.errors).toEqual([]);
      await env.waitSettled(1);
      const events = (await listSessionEvents(db, session.id, {})).events;
      expect(events.map(e => e.name)).not.toContain('session.error');
      expect(events.at(-1)!.name).toBe('session.status_idle');
      expect((await getSession(db, session.id))).toMatchObject({ status: 'idle', stop_reason: { type: 'end_turn' } });
      // 打断被消费方标上了；没有再发模型请求
      expect(events.find(e => e.name === 'user.interrupt')!.processed_at).not.toBeNull();
      expect(env.seen).toHaveLength(1);
    } finally {
      for (const r of held) r.destroy();
      await close(env.server);
    }
  }, 60_000);

  it('运行末尾到的消息没赶上追加指令：收口后另起一轮答它（不悄悄丢掉），两条消息都被消费', async () => {
    const env = await setup((_data, n, res) => streamText(res, REPLY[n - 1] ?? '……'));
    try {
      const { db, session } = env;
      // 这一轮直接起（处理器路径上面的用例验过）；读表间隔拉到一分钟：运行末尾到的消息一定赶不上追加指令
      setUserEventHandler(null);
      const first = (await appendUserEvents(db, session.id, [{ name: 'user.message', payload: { text: '第一问' } }])).events[0]!;
      const turn = runChatTurn(env.ctx, session.id, first.id, { pollMs: 60_000 });
      await env.waitRunning();
      const late = await appendUserEvents(db, session.id, [{ name: 'user.message', payload: { text: '第二问' } }]);
      expect(late.errors).toEqual([]);
      await turn;
      expect(env.seen).toHaveLength(2);
      const system = JSON.stringify(env.seen[1].messages);
      expect(system).toContain('第一问');
      expect(system).toContain(REPLY[0]);
      expect(system).toContain('第二问');
      const names = (await listSessionEvents(db, session.id, {})).events.map(e => e.name);
      expect(names).not.toContain('session.error');
      // 两轮：各自 running → … → idle
      expect(names.filter(n => n === 'session.status_running')).toHaveLength(2);
      expect(names.filter(n => n === 'session.status_idle')).toHaveLength(2);
      expect(names.at(-1)).toBe('session.status_idle');
      const finals = (await listSessionEvents(db, session.id, { names: ['agent.message'] })).events.filter(e => e.payload.delta === false).map(e => e.payload.text);
      expect(finals).toEqual([REPLY[0], REPLY[1]]);
      const userEvents = (await listSessionEvents(db, session.id, { names: ['user.message'] })).events;
      expect(userEvents.map(e => e.payload.text)).toEqual(['第一问', '第二问']);
      expect(userEvents.every(e => e.processed_at !== null)).toBe(true);
      expect((await getSession(db, session.id))).toMatchObject({ status: 'idle', stop_reason: { type: 'end_turn' }, usage: { input: 100, output: 20 } });
    } finally {
      await close(env.server);
    }
  }, 60_000);
});

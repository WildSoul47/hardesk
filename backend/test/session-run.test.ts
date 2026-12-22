// 节点会话 × 真实 Pi（2026-12-21 乙档，规格 05）：Agent 节点在会话里跑——执行器的事件流进会话
// （agent.message 增量、单次模型请求的用量）；人发到会话上的 user.message 是中途追加指令（下一次模型请求前进入）、
// user.interrupt 是打断（执行器中止、任务停在「被打断」、会话以 end_turn 收口）。模型端点是本机脚本化的。
import { describe, it, expect, afterEach, afterAll, vi } from 'vitest';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb, getTask, listEvents } from '../db.js';
import { createTask, engineTick, realAdapter, type TickPolicy } from '../engine.js';
import { shutdownPool } from '../db/pg.js';
import { collectWorkflowIssues } from '../workflow.js';
import { appendUserEvents, latestNodeSession, listSessionEvents, getSession } from '../sessions.js';

const tmps: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const t of tmps.splice(0)) rmSync(t, { recursive: true, force: true }); });
afterAll(async () => { await shutdownPool(); });

const N = (name: string, type: string, parameters: Record<string, unknown> = {}) => ({ name, type, typeVersion: 1, position: [0, 0], parameters });
const to = (...names: string[]) => ({ main: names.map(node => [{ node, type: 'main', index: 0 }]) });
const DELIVER_TEXT = '```hardesk-deliver\n{"summary": "写好了", "artifacts": [{"name": "稿", "content": "正文"}]}\n```';

/** 流式回一段文字：分几片发（制造 agent.message 的增量），最后一片带结束原因与用量 */
function streamText(res: ServerResponse, text: string, usage = { prompt_tokens: 100, completion_tokens: 20 }) {
  const base = { id: 't', object: 'chat.completion.chunk', created: 1, model: 'm' };
  const chunk = (choices: unknown[], u?: unknown) => `data: ${JSON.stringify({ ...base, choices, ...(u ? { usage: u } : {}) })}\n\n`;
  const parts = [text.slice(0, 10), text.slice(10, 40), text.slice(40)];
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(parts.map(p => chunk([{ index: 0, delta: { role: 'assistant', content: p }, finish_reason: null }])).join('')
    + chunk([{ index: 0, delta: {}, finish_reason: 'stop' }], usage) + 'data: [DONE]\n\n');
}

/** 每个请求交给 onReply(data, 第几次请求, res)：由它决定立刻回、还是先吊着（存下 res 稍后再回） */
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
async function listen(server: Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

function pilot(baseURL: string) {
  const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-session-pi-'));
  tmps.push(repo);
  const git = (args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' }).toString();
  git(['init', '-b', 'master']);
  git(['config', 'user.email', 't@t']);
  git(['config', 'user.name', 't']);
  writeFileSync(path.join(repo, 'README.md'), 'base\n');
  mkdirSync(path.join(repo, 'workflows'));
  const wf = { name: 'p', nodes: [
    N('进件', 'hardesk.station.intake'),
    N('甲', 'hardesk.station.agent', { instruction: '做', delivers: [{ name: '稿', kind: 'doc' }],
      agent: { type: 'inline', name: '甲', model: { id: 'm' }, harness: 'pi', mode: 'ask', tools: [] } }),
    N('完成', 'hardesk.station.done'),
  ], connections: { 进件: to('甲'), 甲: to('完成') } };
  expect(collectWorkflowIssues(wf)).toEqual([]);
  writeFileSync(path.join(repo, 'workflows', 'p.json'), JSON.stringify(wf));
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'init']);
  // hardesk.json 故意不入库（只在项目根）：执行器在任务工作区里跑，配置要从项目根读——去工作区找就会报「没有配任何模型供应商」
  writeFileSync(path.join(repo, 'hardesk.json'), JSON.stringify({
    harnesses: { pi: { providers: { local: { baseURL, apiKeyEnv: 'SESSION_PI_KEY', models: ['m'] } } } },
  }));
  vi.stubEnv('SESSION_PI_KEY', 'not-a-real-key');
  return repo;
}
const noAuto: TickPolicy = { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 1 };
const close = (server: Server) => new Promise<void>(resolve => server.close(() => resolve()));
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe('节点会话 × 真实 Pi', () => {
  it('事件流进会话：文字增量是 agent.message(delta:true)，每次模型请求记 span.model_request_start/end，收口时 session.usage 与 status_idle', async () => {
    const model = scriptedModel((_data, _n, res) => streamText(res, DELIVER_TEXT));
    const baseURL = await listen(model.server);
    try {
      const repo = pilot(baseURL);
      const db = await openDb(':memory:');
      const t = await createTask(db, '一件事', '做完', 'p');
      await engineTick(db, realAdapter({ db, cfg: { repoRoot: repo, baseBranch: 'master', checks: [] } }), noAuto, { repoRoot: repo });
      expect((await getTask(db, t.id))?.status).toBe('completed');
      const s = (await latestNodeSession(db, t.id, '甲'))!;
      const { events } = await listSessionEvents(db, s.id, {});
      const names = events.map(e => e.name);
      expect(names[0]).toBe('session.status_running');
      expect(names.at(-1)).toBe('session.status_idle');
      expect(names.filter(n => n === 'span.model_request_start')).toHaveLength(1);
      expect(names.filter(n => n === 'span.model_request_end')).toHaveLength(1); // 事件流记过用量：适配器不再补记
      const deltas = events.filter(e => e.name === 'agent.message' && e.payload.delta === true).map(e => String(e.payload.text));
      expect(deltas.length).toBeGreaterThanOrEqual(3);
      expect(deltas.join('')).toBe(DELIVER_TEXT);
      // 最终那条人话：交付块解析后的摘要（不是原样的交付块）
      expect(events.filter(e => e.name === 'agent.message' && e.payload.delta === false).map(e => e.payload.text)).toEqual(['写好了']);
      expect(s.usage).toMatchObject({ input: 100, output: 20 });
      expect((await getSession(db, s.id))?.stop_reason).toEqual({ type: 'end_turn' });
    } finally {
      await close(model.server);
    }
  }, 90_000);

  it('中途追加指令：运行中往会话发 user.message，引擎进程每秒读表送进执行器——下一次模型请求里带着这句话', async () => {
    let held: ServerResponse | null = null;
    const model = scriptedModel((_data, n, res) => { if (n === 1) held = res; else streamText(res, DELIVER_TEXT); });
    const baseURL = await listen(model.server);
    try {
      const repo = pilot(baseURL);
      const db = await openDb(':memory:');
      const t = await createTask(db, '追加指令', '做完', 'p');
      const tick = engineTick(db, realAdapter({ db, cfg: { repoRoot: repo, baseBranch: 'master', checks: [] } }), noAuto, { repoRoot: repo });
      // 等会话建起来并进入 running（第一次请求已被吊着）
      let session = await latestNodeSession(db, t.id, '甲');
      for (let i = 0; i < 100 && session?.status !== 'running'; i++) { await sleep(100); session = await latestNodeSession(db, t.id, '甲'); }
      expect(session?.status).toBe('running');
      const appended = await appendUserEvents(db, session!.id, [{ name: 'user.message', payload: { text: '追加：正文里写上「海豚」二字' } }]);
      expect(appended.errors).toEqual([]);
      await sleep(2500); // 给引擎进程的读表留时间：这一轮里还没有下一次模型请求，指令先排着
      streamText(held!, DELIVER_TEXT); // 放开第一次请求
      await tick;
      expect((await getTask(db, t.id))?.status).toBe('completed');
      expect(model.seen.length).toBe(2); // 追加指令让执行器又发了一次模型请求
      const second = JSON.stringify(model.seen[1].messages);
      expect(second).toContain('追加：正文里写上「海豚」二字');
      const marked = (await listSessionEvents(db, session!.id, { names: ['user.message'] })).events[0]!;
      expect(marked.processed_at).not.toBeNull(); // 送到了执行器：标上处理时间
    } finally {
      await close(model.server);
    }
  }, 90_000);

  it('打断：运行中往会话发 user.interrupt，执行器被中止——任务停在「被打断」、会话以 end_turn 收口、不留执行器进程', async () => {
    let held: ServerResponse | null = null;
    const model = scriptedModel((_data, n, res) => { if (n === 1) held = res; else streamText(res, DELIVER_TEXT); });
    const baseURL = await listen(model.server);
    try {
      const repo = pilot(baseURL);
      const db = await openDb(':memory:');
      const t = await createTask(db, '打断它', '做完', 'p');
      const tick = engineTick(db, realAdapter({ db, cfg: { repoRoot: repo, baseBranch: 'master', checks: [] } }), noAuto, { repoRoot: repo });
      let session = await latestNodeSession(db, t.id, '甲');
      for (let i = 0; i < 100 && session?.status !== 'running'; i++) { await sleep(100); session = await latestNodeSession(db, t.id, '甲'); }
      expect(session?.status).toBe('running');
      const started = Date.now();
      await appendUserEvents(db, session!.id, [{ name: 'user.interrupt', payload: {} }]);
      await tick;
      expect(Date.now() - started).toBeLessThan(15_000);
      expect((await getTask(db, t.id))?.status).toBe('awaiting_human');
      expect((await listEvents(db, t.id, 'hold')).at(-1)?.payload).toMatchObject({ kind: 'interrupted', station: '甲' });
      const after = (await getSession(db, session!.id))!;
      expect(after.status).toBe('idle');
      expect(after.stop_reason).toEqual({ type: 'end_turn' });
      expect(model.seen.length).toBe(1); // 第一次请求始终吊着，执行器没再发请求
      const spawn = (await listEvents(db, t.id, 'pi_spawn'))[0]?.payload as { pid?: number } | undefined;
      if (spawn?.pid) {
        // 不留执行器进程：跨平台的探活——signal 0 只探测不发送（原先查 Windows 的 tasklist，Linux 跑机上直接 ENOENT，
        // 2026-12-22 推送后 CI 首跑才暴露）；进程不在抛 ESRCH，EPERM 说明在但没权限发信号，也算在
        const alive = (() => { try { process.kill(spawn.pid!, 0); return true; } catch (err) { return (err as NodeJS.ErrnoException).code === 'EPERM'; } })();
        expect(alive).toBe(false);
      }
      void held;
    } finally {
      await close(model.server);
    }
  }, 90_000);
});

// 手搭管线 × 真实 Pi：可改工作区的 Agent 节点在任务工作区里写文件并交付 → 引擎提交改动 → 脚本节点检查 → 完成。
// 模型端点是本机脚本化的：第一次请求调 write 写文件，第二次（看到工具结果后）输出交付块。
// 另有两例运行上限（limits）：预算在跑的过程中一到就终止；可重试的失败自动重跑。
import { describe, it, expect, afterEach, afterAll, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb, getTask, listArtifacts, getArtifact, listEvents } from '../db.js';
import { createTask, engineTick, realAdapter, type TickPolicy } from '../engine.js';
import { shutdownPool } from '../db/pg.js';
import { collectWorkflowIssues } from '../workflow.js';
import { latestHold } from '../pipeline.js';
import { eq } from 'drizzle-orm';

const tmps: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const t of tmps.splice(0)) rmSync(t, { recursive: true, force: true }); });
afterAll(async () => { await shutdownPool(); });

const N = (name: string, type: string, parameters: Record<string, unknown> = {}) => ({ name, type, typeVersion: 1, position: [0, 0], parameters });
/** 可改工作区的内联 Agent：模型 m、内置工具集、行为档 implement（旧的 access:'write' 写法翻到 Agent 定义上） */
const writerAgent = (extra: Record<string, unknown> = {}) => ({ type: 'inline', name: '写手', model: { id: 'm' }, harness: 'pi', mode: 'implement', tools: [{ type: 'builtin' }], ...extra });
const DELIVER = (files: string[]) => ({ role: 'assistant', content: `\`\`\`hardesk-deliver\n{"summary": "写好了", "artifacts": [{"name": "成果", "files": [${files.map(f => JSON.stringify(f)).join(', ')}]}]}\n\`\`\`` });
const toolCall = (file: string, content = `hello from ${file}\n`) => ({ role: 'assistant', tool_calls: [{ index: 0, id: `call_${file.replace(/\W/g, '')}`, type: 'function', function: { name: 'write', arguments: JSON.stringify({ path: file, content }) } }] });

/** 脚本化的模型端点：每个请求交给 reply(data, 第几次请求) 决定回什么。
 *  ok＝一次流式回复（delta＋结束原因＋用量）；否则回一个错误状态码；hold＝收下请求但不回（吊着，直到测试收尾）。
 *  served＝实际回了多少次（被吊着的不算）。 */
type Reply = { status: number; delta?: object; finish?: string | null; usage?: { prompt_tokens: number; completion_tokens: number }; hold?: boolean };
function scriptedModel(reply: (data: any, n: number) => Reply) {
  const seen: any[] = [];
  let served = 0;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const data = JSON.parse(body);
    seen.push(data);
    const r = reply(data, seen.length);
    if (r.hold) return; // 在途的那一轮：一直等
    if (r.status !== 200 || !r.delta) {
      res.writeHead(r.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `scripted failure ${r.status}`, type: 'invalid_request_error', code: `http_${r.status}` } }));
      served += 1;
      return;
    }
    const base = { id: 't', object: 'chat.completion.chunk', created: 1, model: 'm' };
    const chunk = (choices: unknown[], usage?: unknown) => `data: ${JSON.stringify({ ...base, choices, ...(usage ? { usage } : {}) })}\n\n`;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(chunk([{ index: 0, delta: r.delta, finish_reason: null }])
      + chunk([{ index: 0, delta: {}, finish_reason: r.finish ?? 'stop' }], r.usage)
      + 'data: [DONE]\n\n');
    served += 1;
  });
  return { server, seen, served: () => served };
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

/** 建一个带 hardesk.json（本地脚本化模型端点）与一条手搭流程的试点仓 */
function pilot(baseURL: string, nodes: ReturnType<typeof N>[], connections: Record<string, ReturnType<typeof to>>, config: Record<string, unknown> = {}) {
  const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-pipeline-pi-'));
  tmps.push(repo);
  const git = (args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' }).toString();
  git(['init', '-b', 'master']);
  git(['config', 'user.email', 't@t']);
  git(['config', 'user.name', 't']);
  writeFileSync(path.join(repo, 'README.md'), 'base\n');
  writeFileSync(path.join(repo, 'hardesk.json'), JSON.stringify({
    harnesses: { pi: { providers: { local: { baseURL, apiKeyEnv: 'PIPELINE_PI_KEY', models: ['m'] } } } },
    ...config,
  }));
  mkdirSync(path.join(repo, 'workflows'));
  const wf = { name: 'p', nodes, connections };
  expect(collectWorkflowIssues(wf)).toEqual([]);
  writeFileSync(path.join(repo, 'workflows', 'p.json'), JSON.stringify(wf));
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'init']);
  vi.stubEnv('PIPELINE_PI_KEY', 'not-a-real-key');
  return repo;
}
const to = (...names: string[]) => ({ main: names.map(node => [{ node, type: 'main', index: 0 }]) });

describe('手搭管线 × 真实 Pi', () => {
  it('可改工作区的 Agent 在任务工作区里写文件并交付，引擎提交改动、跑脚本、走到完成', async () => {
    const seen: any[] = [];
    const model = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      const data = JSON.parse(body);
      seen.push(data);
      const hasToolResult = data.messages.some((m: any) => m.role === 'tool');
      const delta = hasToolResult ? DELIVER(['out.txt']) : toolCall('out.txt', 'hello from agent\n');
      const message = { id: 't', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta, finish_reason: hasToolResult ? 'stop' : 'tool_calls' }] };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify(message)}\n\ndata: [DONE]\n\n`);
    });
    await new Promise<void>(resolve => model.listen(0, '127.0.0.1', resolve));
    const baseURL = `http://127.0.0.1:${(model.address() as { port: number }).port}`;
    const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-pipeline-pi-'));
    tmps.push(repo);
    const git = (args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' }).toString();
    git(['init', '-b', 'master']);
    git(['config', 'user.email', 't@t']);
    git(['config', 'user.name', 't']);
    writeFileSync(path.join(repo, 'README.md'), 'base\n');
    const command = { name: '检查成果', command: 'test -f out.txt && grep -q hello out.txt' };
    writeFileSync(path.join(repo, 'hardesk.json'), JSON.stringify({
      harnesses: { pi: { providers: { local: { baseURL, apiKeyEnv: 'PIPELINE_PI_KEY', models: ['m'] } } } },
      commands: [command],
    }));
    mkdirSync(path.join(repo, 'workflows'));
    const wf = {
      name: 'p',
      nodes: [
        N('进件', 'hardesk.station.intake'),
        N('写手', 'hardesk.station.agent', { instruction: '在仓库根写 out.txt', agent: writerAgent(), delivers: [{ name: '成果', kind: 'file' }] }),
        N('检查', 'hardesk.gate.script', { command: command.name, outputs: ['flow:通过', 'reject:失败'] }),
        N('合并', 'hardesk.gate.merge'),
        N('完成', 'hardesk.station.done'),
      ],
      connections: { 进件: to('写手'), 写手: to('检查'), 检查: to('合并', '写手'), 合并: to('完成') },
    };
    expect(collectWorkflowIssues(wf)).toEqual([]);
    writeFileSync(path.join(repo, 'workflows', 'p.json'), JSON.stringify(wf));
    git(['add', '-A']);
    git(['commit', '-m', 'init']);
    vi.stubEnv('PIPELINE_PI_KEY', 'not-a-real-key');
    const db = await openDb(':memory:');
    const t = await createTask(db, '写一个文件', 'out.txt 里有 hello', undefined, 'p');
    try {
      // 改动小、非敏感：合并节点走自动档，真实合进 master
      const policy: TickPolicy = { autoMerge: true, sensitivePaths: [], maxAutoDiffChars: 999_999 };
      const adapter = realAdapter({ db, cfg: { repoRoot: repo, baseBranch: 'master', checks: [], commands: [command] } });
      await engineTick(db, adapter, policy, { repoRoot: repo });
      const task = await getTask(db, t.id);
      expect(task).toMatchObject({ status: 'merged', station: '完成' });
      expect(task!.branch).toBeTruthy();
      expect(task!.merge_commit).toBeTruthy();
      // Pi 拿到缺省内建工具（含 write），提示里有本步任务；两次模型调用（写文件 → 交付）
      expect(seen[0].tools.map((x: any) => x.function.name)).toEqual(expect.arrayContaining(['write']));
      expect(JSON.stringify(seen[0].messages)).toContain('在仓库根写 out.txt');
      expect(seen).toHaveLength(2);
      // 产物：文件类只存路径；「本步改动」是 diff；脚本日志
      const arts = await listArtifacts(db, t.id);
      expect(arts.map(a => [a.name, a.kind])).toEqual([['任务单', 'doc'], ['成果', 'file'], ['本步改动（写手）', 'diff'], ['检查 日志', 'log']]); // 第一份是进件自带的任务单
      expect(arts[1].files).toEqual(['out.txt']);
      expect((await getArtifact(db, arts[2].id))?.content).toContain('hello from agent');
      // 改动由引擎以「节点名」提交，并随合并进入 master
      expect(git(['log', '--oneline', '-3', 'master'])).toContain('写手');
      expect(git(['show', 'master:out.txt']).trim()).toBe('hello from agent');
    } finally {
      await new Promise<void>(resolve => model.close(() => resolve()));
    }
  }, 90_000);
});

describe('手搭管线 × 真实 Pi：运行上限（limits）', () => {
  it('预算：跑的过程中累计用量，一到上限就终止，任务停下等人并写明已用／上限；花掉的照记进台账', async () => {
    // 每轮模型调用报 900 入＋100 出＝1000 credits；前两轮各写一个文件，第三轮（交付）吊着不回
    const model = scriptedModel((data) => {
      const done = data.messages.filter((m: any) => m.role === 'tool').length;
      return done >= 2 ? { status: 200, delta: DELIVER(['a.txt', 'b.txt']), hold: true }
        : { status: 200, delta: toolCall(done === 0 ? 'a.txt' : 'b.txt'), finish: 'tool_calls', usage: { prompt_tokens: 900, completion_tokens: 100 } };
    });
    const { server, seen } = model;
    const baseURL = await listen(server);
    try {
      const repo = pilot(baseURL, [
        N('进件', 'hardesk.station.intake'),
        N('写手', 'hardesk.station.agent', { instruction: '写两个文件再交付', agent: writerAgent({ limits: { maxCredits: 1500 } }), delivers: [{ name: '成果', kind: 'file' }] }),
        N('完成', 'hardesk.station.done'),
      ], { 进件: to('写手'), 写手: to('完成') });
      const db = await openDb(':memory:');
      const t = await createTask(db, '写两个文件', 'a.txt 与 b.txt 都在', undefined, 'p');
      await engineTick(db, realAdapter({ db, cfg: { repoRoot: repo, baseBranch: 'master', checks: [], commands: [] } }), { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 1000 }, { repoRoot: repo });
      // 第一轮结束累计 1000（未超），第二轮结束累计 2000（超了）→ 立即终止。监听器看到第二轮用量时，在途的第三轮（交付）
      // 可能已经向端点发出请求——机器慢时就是这样（CI 上先红过一次）；超限量最多在途的那一轮，所以请求是 2 或 3 次，
      // 但端点只回了两次：交付那一轮始终吊着，进程在它跑完之前被终止
      expect(seen.length).toBeGreaterThanOrEqual(2);
      expect(seen.length).toBeLessThanOrEqual(3);
      expect(model.served()).toBe(2);
      const task = (await getTask(db, t.id))!;
      expect(task.status).toBe('awaiting_human');
      expect(task.station).toBe('写手');
      const hold = await latestHold(db, t.id);
      expect(hold?.kind).toBe('run_failed');
      expect(hold?.reason).toContain('预算耗尽：这次调用已用 2000 credits，超过上限 1500，已终止');
      // 花掉的两轮照记进台账，不是 0
      const op = db.t.operations;
      const ops = await db.d.select({ stage: op.stage, input: op.input_tokens, output: op.output_tokens, ok: op.ok }).from(op).where(eq(op.task_id, t.id));
      expect(ops.filter(o => o.stage === 'agent').map(o => [o.input, o.output, o.ok])).toEqual([[1800, 200, 0]]);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, 90_000);

  it('重试：模型端点头两次拒绝（HTTP 400），节点配了 maxRetries=2 → 自动重跑，第三次跑通并交付', async () => {
    // 成功的那一次是两轮模型调用（写文件 → 看到工具结果后交付）
    const { server, seen } = scriptedModel((data, n) => n <= 2 ? { status: 400 }
      : { status: 200, delta: data.messages.some((m: any) => m.role === 'tool') ? DELIVER(['out.txt']) : toolCall('out.txt'), finish: data.messages.some((m: any) => m.role === 'tool') ? 'stop' : 'tool_calls', usage: { prompt_tokens: 50, completion_tokens: 5 } });
    const baseURL = await listen(server);
    try {
      const repo = pilot(baseURL, [
        N('进件', 'hardesk.station.intake'),
        N('写手', 'hardesk.station.agent', { instruction: '写一个文件', agent: writerAgent({ limits: { maxRetries: 2 } }), delivers: [{ name: '成果', kind: 'file' }] }),
        N('完成', 'hardesk.station.done'),
      ], { 进件: to('写手'), 写手: to('完成') });
      const db = await openDb(':memory:');
      const t = await createTask(db, '写一个文件', 'out.txt 在', undefined, 'p');
      await engineTick(db, realAdapter({ db, cfg: { repoRoot: repo, baseBranch: 'master', checks: [], commands: [] } }), { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 1000 }, { repoRoot: repo });
      expect(seen).toHaveLength(4); // 两次失败＋第三次（重跑）的两轮：确实是重跑了，不是一次跑成
      expect((await listEvents(db, t.id)).map(e => e.kind)).toContain('node_result'); // 交付了
      // 走到了终点才停：这条测试流程没画合并节点，停在「有未合并改动」——不是没跑完
      expect((await latestHold(db, t.id))?.kind).toBe('unmerged');
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, 90_000);

  it('不配重试：同样的拒绝一次就停下等人，原因里写明端点的状态码', async () => {
    const { server, seen } = scriptedModel(() => ({ status: 400 }));
    const baseURL = await listen(server);
    try {
      const repo = pilot(baseURL, [
        N('进件', 'hardesk.station.intake'),
        N('写手', 'hardesk.station.agent', { instruction: '写一个文件', agent: writerAgent(), delivers: [{ name: '成果', kind: 'file' }] }),
        N('完成', 'hardesk.station.done'),
      ], { 进件: to('写手'), 写手: to('完成') });
      const db = await openDb(':memory:');
      const t = await createTask(db, '写一个文件', 'out.txt 在', undefined, 'p');
      await engineTick(db, realAdapter({ db, cfg: { repoRoot: repo, baseBranch: 'master', checks: [], commands: [] } }), { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 1000 }, { repoRoot: repo });
      expect(seen).toHaveLength(1);
      const hold = await latestHold(db, t.id);
      expect(hold?.kind).toBe('run_failed');
      expect(hold?.reason).not.toContain('重试耗尽');
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, 90_000);
});

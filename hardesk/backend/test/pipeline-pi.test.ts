// 手搭管线 × 真实 Pi：可改工作区的 Agent 节点在任务工作区里写文件并交付 → 引擎提交改动 → 脚本节点检查 → 完成。
// 模型端点是本机脚本化的：第一次请求调 write 写文件，第二次（看到工具结果后）输出交付块。
import { describe, it, expect, afterEach, afterAll, vi } from 'vitest';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb, getTask, listArtifacts, getArtifact } from '../db.js';
import { createTask, engineTick, realAdapter, type TickPolicy } from '../engine.js';
import { shutdownPool } from '../db/pg.js';
import { collectWorkflowIssues } from '../workflow.js';

const tmps: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const t of tmps.splice(0)) rmSync(t, { recursive: true, force: true }); });
afterAll(async () => { await shutdownPool(); });

const N = (name: string, type: string, parameters: Record<string, unknown> = {}) => ({ name, type, typeVersion: 1, position: [0, 0], parameters });

describe('手搭管线 × 真实 Pi', () => {
  it('可改工作区的 Agent 在任务工作区里写文件并交付，引擎提交改动、跑脚本、走到完成', async () => {
    const seen: any[] = [];
    const model = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      const data = JSON.parse(body);
      seen.push(data);
      const hasToolResult = data.messages.some((m: any) => m.role === 'tool');
      const delta = hasToolResult
        ? { role: 'assistant', content: '```hardesk-deliver\n{"summary": "写好了", "artifacts": [{"name": "成果", "files": ["out.txt"]}]}\n```' }
        : { role: 'assistant', tool_calls: [{ index: 0, id: 'call_write', type: 'function', function: { name: 'write', arguments: JSON.stringify({ path: 'out.txt', content: 'hello from agent\n' }) } }] };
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
    const to = (...names: string[]) => ({ main: names.map(node => [{ node, type: 'main', index: 0 }]) });
    const wf = {
      name: 'p',
      nodes: [
        N('进件', 'hardesk.station.intake'),
        N('写手', 'hardesk.station.agent', { instruction: '在仓库根写 out.txt', modelRef: 'm', access: 'write', delivers: [{ name: '成果', kind: 'file' }] }),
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

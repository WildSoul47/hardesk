// 真文件 × 引擎（2026-12-21 丙档，规格 08「文件」）：提单材料里的真文件开跑前挂进任务工作区给 Agent 读；
// Agent 交付的 file 类产物由平台编目成可下载文件。真适配器（真 git 工作区、真 files.ts）＋假执行器，不跑真 Pi。
// files.ts 自己的行为（上限、挂到任务、REST 上传下载）在 files.test.ts。
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb, getTask, listArtifacts, writeIntakeMaterials } from '../db.js';
import { createTask, engineTick, realAdapter } from '../engine.js';
import { listTaskFiles, saveUploadedFile } from '../files.js';
import { makeRoles, type RoleRunnerSet } from '../harness/roles.js';
import { shutdownPool } from '../db/pg.js';
import { writeTestProject } from './project-fixture.js';
import type { AgentInline } from '../../shared/schemas/agentDef.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
afterAll(async () => { await shutdownPool(); });

const git = (args: string[], cwd: string) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

/** 一个真 git 仓库当项目：hardesk.json、一条流程（进件→读件人→完成）；读件人要不要材料「需求」由参数定 */
async function project(wantsMaterial = true): Promise<{ repo: string; cfg: { repoRoot: string; baseBranch: string; checks: never[] }; db: Awaited<ReturnType<typeof openDb>> }> {
  const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-files-run-'));
  dirs.push(repo);
  git(['init', '-b', 'master'], repo);
  git(['config', 'user.email', 't@t'], repo);
  git(['config', 'user.name', 't'], repo);
  git(['config', 'core.autocrlf', 'false'], repo);
  writeTestProject(repo);
  const inline = {
    type: 'inline', name: '读件人', model: { id: 'glm-5.4' }, harness: 'pi', mode: 'implement', tools: [{ type: 'builtin' }],
    system: '', skills: [], memory: [], limits: {},
  } as unknown as AgentInline;
  const wf = {
    name: 'p',
    nodes: [
      { name: '进件', type: 'hardesk.station.intake', typeVersion: 1, position: [0, 0], parameters: {} },
      { name: '读件人', type: 'hardesk.station.agent', typeVersion: 1, position: [320, 0], parameters: {
        instruction: '读材料，写出报告', ...(wantsMaterial ? { materials: ['需求'] } : {}), delivers: [{ name: '报告', kind: 'file' }], agent: inline } },
      { name: '完成', type: 'hardesk.station.done', typeVersion: 1, position: [640, 0], parameters: {} },
    ],
    connections: { 进件: { main: [[{ node: '读件人', type: 'main', index: 0 }]] }, 读件人: { main: [[{ node: '完成', type: 'main', index: 0 }]] } },
    settings: {},
  };
  mkdirSync(path.join(repo, 'workflows'));
  writeFileSync(path.join(repo, 'workflows', 'p.json'), JSON.stringify(wf));
  git(['add', '-A'], repo);
  git(['commit', '-m', 'base'], repo);
  const db = await openDb(':memory:');
  return { repo, cfg: { repoRoot: repo, baseBranch: 'master', checks: [] }, db };
}

const deliver = (text: string) => ({ text: `\`\`\`hardesk-deliver\n${text}\n\`\`\``, usage: { input: 10, output: 5 } });
const tick = (repo: string, cfg: { repoRoot: string; baseBranch: string; checks: never[] }, db: Awaited<ReturnType<typeof openDb>>, runs: RoleRunnerSet) =>
  engineTick(db, realAdapter({ db, cfg, roles: makeRoles(runs, 'pi') }), { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 1000 }, { repoRoot: repo });

describe('输入文件：提单材料里的真文件挂进任务工作区给 Agent 读', () => {
  it('开跑前文件在工作区的 inputs/ 下、提示词列的是这个路径（不是文件资源 id）；Agent 读到的是原件内容；inputs/ 不进任务分支、也不算未提交改动', async () => {
    const { repo, cfg, db } = await project();
    const saved = await saveUploadedFile(db, repo, { filename: '需求说明.txt', mimeType: 'text/plain', stream: Readable.from('这份需求的口令是「海豚」') });
    const t = await createTask(db, '照需求写报告', '报告里带口令', 'p', [{ name: '需求', fileId: saved.id }]);
    const seen: { prompt: string; cwd: string; read: string | null }[] = [];
    const runs: RoleRunnerSet = { pi: async (prompt, opts) => {
      const file = path.join(opts.cwd, 'inputs', '需求说明.txt');
      seen.push({ prompt, cwd: opts.cwd, read: existsSync(file) ? readFileSync(file, 'utf8') : null });
      writeFileSync(path.join(opts.cwd, 'out.txt'), '报告正文');
      return deliver(JSON.stringify({ summary: '写好了', artifacts: [{ name: '报告', files: ['out.txt'] }] }));
    } };
    await tick(repo, cfg, db, runs);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.prompt).toContain('【挂进工作区的输入文件】');
    expect(seen[0]!.prompt).toContain('《需求说明.txt》（text/plain）');
    expect(seen[0]!.prompt).toContain('工作区里的 inputs/需求说明.txt');
    expect(seen[0]!.prompt).toContain('文件：inputs/需求说明.txt'); // 收到的产物里那份 file 类材料列的也是工作区路径
    expect(seen[0]!.prompt).not.toContain(saved.id);
    expect(seen[0]!.read).toBe('这份需求的口令是「海豚」');
    // inputs/ 留在工作区（任务期间一直在），但不进任务分支：分支上的提交里没有它，「有没有未合并改动」只看真改动
    expect(existsSync(path.join(seen[0]!.cwd, 'inputs', '需求说明.txt'))).toBe(true);
    expect(git(['ls-files', '--', 'inputs'], seen[0]!.cwd)).toBe('');
    expect(git(['status', '--porcelain', '--', '.', ':(exclude)inputs'], seen[0]!.cwd)).toBe('');
    // 有真实改动（out.txt）→ 走到终点时停在「有未合并改动」，inputs 不掺和
    expect(await getTask(db, t.id)).toMatchObject({ status: 'awaiting_human' });
    // 文件清单：那份输入（不可下载、带着挂载路径）＋ Agent 交的 out.txt 编目成的产物（可下载）
    expect((await listTaskFiles(db, t.id)).map(f => [f.kind, f.filename, f.downloadable, f.mountPath])).toEqual([
      ['input', '需求说明.txt', false, 'inputs/需求说明.txt'], ['output', 'out.txt', true, null],
    ]);
  });

  it('节点没有点名这份材料就不挂：提示词里没有输入文件一节，工作区里也没有 inputs/', async () => {
    const { repo, cfg, db } = await project(false);
    const saved = await saveUploadedFile(db, repo, { filename: '需求说明.txt', mimeType: 'text/plain', stream: Readable.from('x') });
    await createTask(db, '不读材料', '做完', 'p', [{ name: '需求', fileId: saved.id }]);
    const seen: { prompt: string; cwd: string; hasInputs: boolean }[] = [];
    const runs: RoleRunnerSet = { pi: async (prompt, opts) => {
      seen.push({ prompt, cwd: opts.cwd, hasInputs: existsSync(path.join(opts.cwd, 'inputs')) });
      return deliver(JSON.stringify({ summary: '好了', artifacts: [{ name: '报告', files: ['README.md'] }] }));
    } };
    await tick(repo, cfg, db, runs);
    expect(seen[0]!.prompt).not.toContain('【挂进工作区的输入文件】');
    expect(seen[0]!.hasInputs).toBe(false);
  });
});

describe('产物文件：Agent 交付的 file 类产物由平台编目、可下载', () => {
  it('补交材料里的真文件走同一条路：先挂到任务上，再落成 file 类产物（files 里存文件资源 id）；文本材料照旧是 doc', async () => {
    const { repo, db } = await project();
    const saved = await saveUploadedFile(db, repo, { filename: '需求说明.txt', mimeType: 'text/plain', stream: Readable.from('补交的') });
    const t = await createTask(db, '先缺材料', '做完', 'p');
    await writeIntakeMaterials(db, t.id, [{ name: '需求', fileId: saved.id }, { name: '备注', content: '文字' }]);
    expect((await listTaskFiles(db, t.id)).map(f => [f.kind, f.taskId === t.id, f.downloadable])).toEqual([['input', true, false]]);
    expect((await listArtifacts(db, t.id)).map(a => [a.name, a.kind, a.files])).toEqual([
      ['任务单', 'doc', null], ['需求', 'file', [saved.id]], ['备注', 'doc', null],
    ]);
  });
  it('产物点名的工作区文件进项目文件库，登记成 downloadable 的产物文件并指回那份命名产物；任务能列出它', async () => {
    const { repo, cfg, db } = await project(false);
    const t = await createTask(db, '写报告', '报告在', 'p');
    // 真正的执行器：在任务工作区里写文件再交付
    const writer: RoleRunnerSet = { pi: async (_prompt, opts) => {
      mkdirSync(path.join(opts.cwd, 'out'), { recursive: true });
      writeFileSync(path.join(opts.cwd, 'out', 'report.txt'), '报告：一切正常');
      return deliver(JSON.stringify({ summary: '写好了', artifacts: [{ name: '报告', files: ['out/report.txt'] }] }));
    } };
    await tick(repo, cfg, db, writer);
    const arts = await listArtifacts(db, t.id);
    const report = arts.find(a => a.name === '报告')!;
    expect(report.kind).toBe('file');
    const files = await listTaskFiles(db, t.id);
    expect(files.map(f => [f.kind, f.filename, f.downloadable, f.artifactId])).toEqual([['output', 'report.txt', true, report.id]]);
    expect(readFileSync(path.join(repo, '.hardesk', 'files', files[0]!.id), 'utf8')).toBe('报告：一切正常');
  });

  it('Agent 把挂进来的输入原样当产物交：照样编目成可下载的副本（原件仍是不可下载的输入）', async () => {
    const { repo, cfg, db } = await project();
    const saved = await saveUploadedFile(db, repo, { filename: '需求说明.txt', mimeType: 'text/plain', stream: Readable.from('原件内容') });
    const t = await createTask(db, '原样转交', '做完', 'p', [{ name: '需求', fileId: saved.id }]);
    const runs: RoleRunnerSet = { pi: async () => deliver(JSON.stringify({ summary: '转交', artifacts: [{ name: '报告', files: ['inputs/需求说明.txt'] }] })) };
    await tick(repo, cfg, db, runs);
    const files = await listTaskFiles(db, t.id);
    expect(files.map(f => [f.kind, f.filename, f.downloadable])).toEqual([['input', '需求说明.txt', false], ['output', '需求说明.txt', true]]);
    expect(readFileSync(path.join(repo, '.hardesk', 'files', files[1]!.id), 'utf8')).toBe('原件内容');
    expect(saved.downloadable).toBe(false);
  });
});

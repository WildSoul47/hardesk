// Agent 节点的真实派发（2026-12-21 批 1「四样接通」）：工具放行、技能带版本、记忆库挂载与写回——
// 真适配器（真 git 工作区）＋假执行器（截下提示词与执行器参数、替 Agent 往工作区写文件）。不跑真 Pi。
// 规格见 docs/agent-definition/03-model-harness-mode-tools.md §5–§6、06-project.md（记忆库）。
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb, listEvents, type DB } from '../db.js';
import { createTask, realAdapter } from '../engine.js';
import { makeRoles, type RoleRunnerSet } from '../harness/roles.js';
import { shutdownPool } from '../db/pg.js';
import type { RepoConfig } from '../worktree.js';
import type { WorkflowNode } from '../workflow.js';
import { writeTestProject } from './project-fixture.js';
import { uploadSkillVersion } from '../skills.js';
import type { AgentDefinition, AgentInline } from '../../shared/schemas/agentDef.js';

// 每条用例都建真 git 仓库、真任务工作区、真提交：一条要跑好几次派发，机器忙时单条能到十几秒——给足超时，不贴 5 秒缺省
vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

const exec = promisify(execFile);
const dirs: string[] = [];
let db: DB;

afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
afterAll(async () => { await shutdownPool(); });

/** 一个真 git 仓库当项目：一次基线提交（hardesk.json、一份技能、一个记忆库） */
async function project(): Promise<{ repo: string; cfg: RepoConfig; db: DB }> {
  const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-node-run-'));
  dirs.push(repo);
  const git = (args: string[], cwd = repo) => exec('git', args, { cwd });
  await git(['init', '-b', 'master']);
  await git(['config', 'user.email', 't@t']);
  await git(['config', 'user.name', 't']);
  await git(['config', 'core.autocrlf', 'false']);
  writeTestProject(repo);
  writeSkill(repo, '1', '第一版的做法');
  mkdirSync(path.join(repo, 'memory', 'team'), { recursive: true });
  writeFileSync(path.join(repo, 'memory', 'team', 'notes.md'), '# 团队笔记\n已有的一条\n');
  await git(['add', '-A']);
  await git(['commit', '-m', 'base']);
  const handle = await openDb(':memory:');
  return { repo, cfg: { repoRoot: repo, baseBranch: 'master', checks: [] }, db: handle };
}

function writeSkill(repo: string, version: string, body: string): void {
  mkdirSync(path.join(repo, 'SKILLS', 'demo-skill'), { recursive: true });
  writeFileSync(path.join(repo, 'SKILLS', 'demo-skill', 'SKILL.md'), `---\nname: demo\ndescription: 演示技能\nversion: ${version}\n---\n# demo\n${body}\n`);
}

const inline = (extra: Partial<AgentInline> = {}): AgentInline => ({
  type: 'inline', name: '干活的', model: { id: 'glm-5.4' }, harness: 'pi', mode: 'implement', tools: [{ type: 'builtin' }],
  system: '你是干活的。', skills: [], memory: [], limits: {}, ...extra,
} as AgentInline);
const nodeOf = (agent: AgentInline): WorkflowNode => ({ name: '甲', type: 'hardesk.station.agent', typeVersion: 1, position: [0, 0],
  parameters: { instruction: '做', delivers: [{ name: '稿', kind: 'doc' }], agent } });
const deliver = (text = '正文') => ({ text: `\`\`\`hardesk-deliver\n{"summary":"好了","artifacts":[{"name":"稿","content":"${text}"}]}\n\`\`\``, usage: { input: 10, output: 5 } });

/** 假执行器：记下每次的提示词与执行器参数；act 替 Agent 往工作区（opts.cwd）里做事；finalText 换掉最后的交付块 */
function fakeExecutor(act: (cwd: string, prompt: string) => void = () => {}, finalText?: string) {
  const seen: { prompt: string; tools?: string[]; skillDirs?: string[]; cwd: string; params?: unknown }[] = [];
  const runs: RoleRunnerSet = { pi: async (prompt, opts) => {
    seen.push({ prompt, tools: opts.tools, skillDirs: opts.skillDirs, cwd: opts.cwd, params: opts.profile.params });
    act(opts.cwd, prompt);
    return finalText === undefined ? deliver() : { text: finalText, usage: { input: 10, output: 5 } };
  } };
  return { roles: makeRoles(runs, 'pi'), seen };
}

async function run(repo: string, cfg: RepoConfig, handle: DB, agent: AgentInline, act?: (cwd: string, prompt: string) => void, grantedTool: string | null = null, finalText?: string) {
  const t = await createTask(handle, '一件事', '做完', 'p');
  const { roles, seen } = fakeExecutor(act, finalText);
  const adapter = realAdapter({ db: handle, cfg, roles });
  const result = await adapter.runAgentNode!({
    taskId: t.id, title: '一件事', acceptanceCriteria: '做完', workflow: 'p', outlets: ['完成'], node: nodeOf(agent),
    inputs: [], rework: null, humanNotes: [], previous: [], reminder: null, grantedTool, toolResults: [],
  }, { ...agent, id: 'worker', version: 1, description: '', metadata: {} } as unknown as AgentDefinition);
  return { task: t, result, seen };
}

const memoryVersions = async (handle: DB) => handle.d.select().from(handle.t.memory_versions).then(rows => rows
  .map(r => ({ store: r.store, path: r.path, version: r.version, content: r.content, taskId: r.task_id, actor: r.actor })));

describe('派发：这次放行哪些工具，照 Agent 定义算', () => {
  it('always_ask 的工具这次不放行、提示词里点名并教怎么申请；人批准后那一步放行那一个', async () => {
    const { repo, cfg, db: handle } = await project();
    const gated = inline({ tools: [{ type: 'builtin', configs: [{ name: 'bash', permission_policy: { type: 'always_ask' } }] }] });
    const first = await run(repo, cfg, handle, gated);
    expect(first.result.outcome.kind).toBe('deliver');
    expect(first.seen[0]!.tools).toEqual(['read', 'grep', 'ls', 'find', 'write', 'edit']); // 没有 bash
    expect(first.seen[0]!.prompt).toContain('【需要批准才能用的工具】');
    expect(first.seen[0]!.prompt).toContain('这次没有放行：「bash」');
    const second = await run(repo, cfg, handle, gated, undefined, 'bash');
    expect(second.seen[0]!.tools).toEqual(['read', 'grep', 'ls', 'find', 'write', 'edit', 'bash']);
    expect(second.seen[0]!.prompt).toContain('【本次已批准的工具】');
    expect(second.seen[0]!.prompt).not.toContain('【需要批准才能用的工具】');
  });

  it('模型参数（model.params）跟着档案交给执行器，一个键都不丢；行为档关闭的写工具不出现', async () => {
    const { repo, cfg, db: handle } = await project();
    const tuned = inline({ mode: 'ask', model: { id: 'glm-5.4', params: { temperature: 0.2, top_p: 0.9, max_tokens: 4096 } } });
    const r = await run(repo, cfg, handle, tuned);
    expect(r.seen[0]!.params).toEqual({ temperature: 0.2, top_p: 0.9, max_tokens: 4096 });
    expect(r.seen[0]!.tools).toEqual(['read', 'grep', 'ls', 'find']);
    expect(r.seen[0]!.prompt).toContain('你可以读当前工作区里的文件，但不能修改任何文件');
  });

  it('自定义工具：定义进提示词（名字、说明、入参 schema、怎么调用），不交给执行器；模型发起调用照实带回；点了定义里没有的按提问停下', async () => {
    const { repo, cfg, db: handle } = await project();
    const tooled = inline({ mode: 'ask', tools: [{ type: 'custom', name: '查库存', description: '按 SKU 查现货数量', input_schema: { type: 'object', properties: { sku: { type: 'string' } }, required: ['sku'] } }] });
    const r = await run(repo, cfg, handle, tooled);
    expect(r.seen[0]!.tools).toEqual([]); // 自定义工具不由执行器执行
    for (const s of ['【自定义工具（人替你执行，结果会回传）】', '「查库存」：按 SKU 查现货数量', '"properties":{"sku":{"type":"string"}}', '{"custom_tool": "工具名", "input": {…}}', '你没有能自己执行的工具']) {
      expect(r.seen[0]!.prompt, s).toContain(s);
    }
    // 模型发起调用：引擎照实带回给流程层（由它停下等人回传）
    const calling = await run(repo, cfg, handle, tooled, undefined, null, '```hardesk-deliver\n{"custom_tool":"查库存","input":{"sku":"A-1"}}\n```');
    expect(calling.result.outcome).toEqual({ kind: 'custom_tool', tool: '查库存', input: { sku: 'A-1' } });
    // 点了定义里没有的工具：不空等，按提问停下并点名列出可用的
    const stray = await run(repo, cfg, handle, tooled, undefined, null, '```hardesk-deliver\n{"custom_tool":"查物流","input":{}}\n```');
    expect(stray.result.outcome).toMatchObject({ kind: 'ask', question: expect.stringContaining('「查物流」不在我的定义里（我有：查库存）') });
  });
});

describe('技能带版本：钉住的正文进系统提示词，钉了具体版本的取项目库里的快照', () => {
  it('钉住（省略 mode）＝正文全文进提示词；技能池（mode=auto）＝目录交给执行器，正文不进提示词', async () => {
    const { repo, cfg, db: handle } = await project();
    const pinned = await run(repo, cfg, handle, inline({ skills: [{ id: 'demo-skill' }] }));
    expect(pinned.seen[0]!.prompt).toContain('## 技能：demo（第 1 版）');
    expect(pinned.seen[0]!.prompt).toContain('第一版的做法');
    expect(pinned.seen[0]!.skillDirs).toEqual([]);
    const pooled = await run(repo, cfg, handle, inline({ skills: [{ id: 'demo-skill', mode: 'auto' }] }));
    expect(pooled.seen[0]!.skillDirs).toEqual([path.join(repo, 'SKILLS', 'demo-skill')]);
    expect(pooled.seen[0]!.prompt).not.toContain('第一版的做法');
    const off = await run(repo, cfg, handle, inline({ skills: [{ id: 'demo-skill', mode: 'disabled' }] }));
    expect(off.seen[0]!.skillDirs).toEqual([]);
    expect(off.seen[0]!.prompt).not.toContain('技能：demo');
  });

  it('钉住旧版本：技能库升到第 2 版后（人直接改仓库里的文件，引擎不重启也要看得到），钉「1」的拿到的仍是第 1 版的正文；钉了没记录过的版本＝这一步跑不了，停下等人并点名', async () => {
    const { repo, cfg, db: handle } = await project();
    await run(repo, cfg, handle, inline({ skills: [{ id: 'demo-skill' }] })); // 跟随最新的跑一次＝把第 1 版记进项目库
    writeSkill(repo, '2', '第二版的做法');
    const pinned = await run(repo, cfg, handle, inline({ skills: [{ id: 'demo-skill', version: '1' }] }));
    expect(pinned.seen[0]!.prompt).toContain('## 技能：demo（第 1 版）');
    expect(pinned.seen[0]!.prompt).toContain('第一版的做法');
    expect(pinned.seen[0]!.prompt).not.toContain('第二版的做法');
    const latest = await run(repo, cfg, handle, inline({ skills: [{ id: 'demo-skill' }] }));
    expect(latest.seen[0]!.prompt).toContain('第 2 版');
    const missing = await run(repo, cfg, handle, inline({ skills: [{ id: 'demo-skill', version: '9' }] }));
    expect(missing.seen).toEqual([]); // 执行器一步都没跑
    // 没法开跑＝引用出了问题（不是「没跑完」）：流程层按「流程坏了」停下等人去修
    expect(missing.result.outcome).toMatchObject({ kind: 'blocked', reason: expect.stringContaining('技能挂载解析不了') });
    expect((missing.result.outcome as { reason: string }).reason).toContain('没有钉住的版本「9」');
  });

  it('上传新版本：正文记进项目库、技能库里的文件跟着换；同版本号换个内容再传＝拒绝（版本不可变），文件不动', async () => {
    const { repo, cfg, db: handle } = await project();
    await run(repo, cfg, handle, inline({ skills: [{ id: 'demo-skill' }] }));
    const up = await uploadSkillVersion(repo, handle, 'demo-skill', '---\nname: demo\ndescription: 演示技能\nversion: 2\n---\n# demo\n第二版的做法\n');
    expect(up).toEqual({ identifier: 'demo-skill', version: '2' });
    expect(readFileSync(path.join(repo, 'SKILLS', 'demo-skill', 'SKILL.md'), 'utf8')).toContain('第二版的做法');
    const again = await run(repo, cfg, handle, inline({ skills: [{ id: 'demo-skill' }] }));
    expect(again.seen[0]!.prompt).toContain('第二版的做法');
    // 同版本号、不同内容：拒绝（已记录的那份不能被改写），技能库里的文件也不动
    await expect(uploadSkillVersion(repo, handle, 'demo-skill', '---\nname: demo\ndescription: 演示技能\nversion: 2\n---\n# demo\n偷改的内容\n'))
      .rejects.toThrow(/第 2 版已有快照且内容不同——版本不可变/);
    expect(readFileSync(path.join(repo, 'SKILLS', 'demo-skill', 'SKILL.md'), 'utf8')).toContain('第二版的做法');
    const pinned = await run(repo, cfg, handle, inline({ skills: [{ id: 'demo-skill', version: '2' }] }));
    expect(pinned.seen[0]!.prompt).toContain('第二版的做法');
  });
});

describe('记忆库挂载：开跑前拷进任务工作区，交付后可写的写回项目库并记版本', () => {
  const mounted = (access: 'read_only' | 'read_write') => inline({ memory: [{ store: 'team', access, instructions: '把学到的记下来' }] });

  it('可写挂载：Agent 在工作区里新建的文件写回项目库、记第 1 版（哪个任务、哪个 Agent）、主仓多一个只含它的提交', async () => {
    const { repo, cfg, db: handle } = await project();
    let mountedFiles: string[] = [];
    const r = await run(repo, cfg, handle, mounted('read_write'), (cwd, prompt) => {
      mountedFiles = [path.join(cwd, 'memory', 'team', 'notes.md')];
      expect(readFileSync(mountedFiles[0]!, 'utf8')).toContain('已有的一条'); // 开跑前库已经拷进工作区
      expect(prompt).toContain('【记忆库】');
      expect(prompt).toContain('挂载在工作区的 memory/team/（可读写）：把学到的记下来');
      writeFileSync(path.join(cwd, 'memory', 'team', 'learn.md'), '# 这次学到的\n先看测试再动手\n');
    });
    expect(r.result.outcome.kind).toBe('deliver');
    expect(mountedFiles).toHaveLength(1);
    expect(readFileSync(path.join(repo, 'memory', 'team', 'learn.md'), 'utf8')).toContain('先看测试再动手');
    expect(readFileSync(path.join(repo, 'memory', 'team', 'notes.md'), 'utf8')).toContain('已有的一条'); // 没动的文件原样
    expect(await memoryVersions(handle)).toEqual([{ store: 'team', path: 'learn.md', version: 1, content: '# 这次学到的\n先看测试再动手\n', taskId: r.task.id, actor: 'worker' }]);
    const notes = (await listEvents(handle, r.task.id, 'transition_note')).map(e => e.payload.note);
    expect(notes).toContain(`记忆库写回：team/learn.md 第 1 版`);
    const log = (await exec('git', ['log', '--oneline', '-2'], { cwd: repo })).stdout.trim().split('\n');
    expect(log[0]).toMatch(new RegExp(`^\\w+ memory: team/learn\\.md 第 1 版 \\[task:${r.task.id}\\]$`));
    expect(log[1]).toMatch(/^\w+ base$/);
    // 只提交了记忆库这一个路径：主仓里别的未提交改动与暂存都不碰
    expect((await exec('git', ['show', '--name-only', '--format=', 'HEAD'], { cwd: repo })).stdout.trim()).toBe('memory/team/learn.md');
    // 记忆不走任务分支：写回之后任务工作区里 memory/ 下干干净净（这一步的提交与「本步改动」里都不会有记忆文件）
    expect((await exec('git', ['status', '--porcelain'], { cwd: r.seen[0]!.cwd })).stdout).toBe('');
    expect(existsSync(path.join(r.seen[0]!.cwd, 'memory', 'team', 'learn.md'))).toBe(false);
  });

  it('项目把 memory/ 写进 .gitignore：文件照常写回项目库、照常记版本，但不进提交、不记「没提交」的备注', async () => {
    const { repo, cfg, db: handle } = await project();
    writeFileSync(path.join(repo, '.gitignore'), 'memory/\n');
    await exec('git', ['add', '.gitignore'], { cwd: repo });
    await exec('git', ['commit', '-m', 'ignore memory'], { cwd: repo });
    const r = await run(repo, cfg, handle, mounted('read_write'), cwd => writeFileSync(path.join(cwd, 'memory', 'team', 'learn.md'), '记下的\n'));
    expect(readFileSync(path.join(repo, 'memory', 'team', 'learn.md'), 'utf8')).toBe('记下的\n');
    expect((await memoryVersions(handle)).map(v => [v.path, v.version])).toEqual([['learn.md', 1]]);
    expect((await exec('git', ['log', '--oneline', '-1'], { cwd: repo })).stdout.trim()).toMatch(/ignore memory$/);
    // 备注里只有「写回」那一条，没有「没提交进仓库」——被项目忽略是项目自己的决定，不算事
    expect((await listEvents(handle, r.task.id, 'transition_note')).map(e => e.payload.note)).toEqual(['记忆库写回：team/learn.md 第 1 版']);
  });

  it('改已有的文件也记版本（第 2 版）；什么都没写＝不记版本、不提交、不记备注', async () => {
    const { repo, cfg, db: handle } = await project();
    await run(repo, cfg, handle, mounted('read_write'), cwd => writeFileSync(path.join(cwd, 'memory', 'team', 'learn.md'), '第一回\n'));
    const second = await run(repo, cfg, handle, mounted('read_write'), (cwd) => {
      expect(readFileSync(path.join(cwd, 'memory', 'team', 'learn.md'), 'utf8')).toBe('第一回\n'); // 上一回写回的，这一回挂载进来
      writeFileSync(path.join(cwd, 'memory', 'team', 'learn.md'), '第一回\n第二回补的\n');
    });
    expect((await memoryVersions(handle)).map(v => [v.path, v.version, v.content])).toEqual([['learn.md', 1, '第一回\n'], ['learn.md', 2, '第一回\n第二回补的\n']]);
    expect(readFileSync(path.join(repo, 'memory', 'team', 'learn.md'), 'utf8')).toBe('第一回\n第二回补的\n');
    const third = await run(repo, cfg, handle, mounted('read_write'));
    expect((await listEvents(handle, third.task.id, 'transition_note')).map(e => e.payload.note)).toEqual([]);
  });

  it('只读挂载：同样拷进工作区、提示词里写明不要改；Agent 改了也不写回、不记版本', async () => {
    const { repo, cfg, db: handle } = await project();
    const r = await run(repo, cfg, handle, mounted('read_only'), (cwd, prompt) => {
      expect(existsSync(path.join(cwd, 'memory', 'team', 'notes.md'))).toBe(true);
      expect(prompt).toContain('（只读——不要修改里面的文件）');
      expect(prompt).not.toContain('可读写的库');
      writeFileSync(path.join(cwd, 'memory', 'team', 'notes.md'), '被改了\n');
    });
    expect(r.result.outcome.kind).toBe('deliver');
    expect(readFileSync(path.join(repo, 'memory', 'team', 'notes.md'), 'utf8')).toContain('已有的一条');
    expect(await memoryVersions(handle)).toEqual([]);
    expect(readFileSync(path.join(r.seen[0]!.cwd, 'memory', 'team', 'notes.md'), 'utf8')).toContain('已有的一条'); // 工作区里偷改的也收回了
  });

  it('挂载只认项目里已建的库：库不存在＝执行器一步都不跑，停下等人并说去哪修', async () => {
    const { repo, cfg, db: handle } = await project();
    const r = await run(repo, cfg, handle, inline({ memory: [{ store: 'nope', access: 'read_only' }] }));
    expect(r.seen).toEqual([]);
    expect(r.result.outcome).toMatchObject({ kind: 'blocked', reason: expect.stringContaining('记忆库挂载不了：记忆库「nope」不存在') });
  });
});

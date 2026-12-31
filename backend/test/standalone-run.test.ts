// 无人值守一轮的运行准备（2026-12-22 丁档集成，backend/standalone-run.ts）：定时任务、渠道在主仓根目录跑，
// 技能／记忆库／MCP 照 Agent 节点那一套挂上。MCP 的两个口换成假的（与 mcp-prerun.test.ts 同做法），只验这里的接法：
// 审批类的 MCP 工具不给、用前验证不过不开跑；技能钉住的进提示词、技能池给目录；可写记忆库收尾时记版本并只提交这些路径。
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb } from '../db.js';
import { shutdownPool } from '../db/pg.js';
import { prepareStandaloneRun } from '../standalone-run.js';
import { createMemoryStore, listMemoryVersions } from '../memory-stores.js';
import { openMcpRun, verifyMcpBeforeRun, type McpRun } from '../mcp.js';
import { writeTestProject } from './project-fixture.js';
import type { AgentDefinition } from '../../shared/schemas/agentDef.js';

// 登记表那一路换成一个空的 McpRun：并装（self-tools.ts 的 mergeRuns）要的是真的一份运行句柄，不是 undefined。
// vi.mock 会被提到文件最前面，工厂里不能引用文件顶层的变量——这里只能内联写
vi.mock('../mcp.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../mcp.js')>();
  return { ...actual, verifyMcpBeforeRun: vi.fn(), openMcpRun: vi.fn(async (): Promise<McpRun> => ({ tools: [], call: async () => { throw new Error('not_granted'); } })) };
});

const dirs: string[] = [];
afterEach(() => { vi.mocked(verifyMcpBeforeRun).mockReset(); vi.mocked(openMcpRun).mockReset(); vi.mocked(openMcpRun).mockImplementation(async (): Promise<McpRun> => ({ tools: [], call: async () => { throw new Error('not_granted'); } })); });
afterAll(async () => { await shutdownPool(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const git = (args: string[], cwd: string) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

async function project() {
  const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-standalone-'));
  dirs.push(repo);
  git(['init', '-b', 'master'], repo);
  git(['config', 'user.email', 't@t'], repo);
  git(['config', 'user.name', 't'], repo);
  git(['config', 'core.autocrlf', 'false'], repo);
  writeTestProject(repo);
  mkdirSync(path.join(repo, 'SKILLS', 'tdd-red-green'), { recursive: true });
  writeFileSync(path.join(repo, 'SKILLS', 'tdd-red-green', 'SKILL.md'), '---\nname: TDD 红绿\ndescription: 施工纪律\n---\n# 红→绿→重构\n先写失败测试');
  mkdirSync(path.join(repo, 'SKILLS', 'pool-skill'), { recursive: true });
  writeFileSync(path.join(repo, 'SKILLS', 'pool-skill', 'SKILL.md'), '---\nname: 池里的技能\ndescription: 按需取用\n---\n正文');
  createMemoryStore(repo, 'notes');
  writeFileSync(path.join(repo, 'memory', 'notes', 'existing.md'), '旧的笔记\n');
  git(['add', '-A'], repo);
  git(['commit', '-m', 'base'], repo);
  const db = await openDb(':memory:');
  return { repo, db };
}

const agentOf = (patch: Partial<AgentDefinition>): AgentDefinition => ({
  id: 'worker', version: 1, name: '值班的', description: '', metadata: {}, harness: 'pi', mode: 'auto',
  model: { id: 'glm-5.4' }, tools: [{ type: 'builtin', configs: [] }], system: '你是值班的。', skills: [], memory: [], limits: {},
  ...patch,
} as AgentDefinition);

describe('无人值守一轮的运行准备（技能／记忆库／MCP）', () => {
  it('技能：钉住的正文全文进系统提示词；技能池给目录；不在库里的技能＝这一轮开不了跑', async () => {
    const { repo, db } = await project();
    const ok = await prepareStandaloneRun({ db, repoRoot: repo, agent: agentOf({ skills: [{ id: 'tdd-red-green' }, { id: 'pool-skill', mode: 'auto' }] }), source: 'test:1' });
    expect(ok.ok).toBe(true);
    if (!ok.ok) return;
    expect(ok.prep.systemPrompt.startsWith('你是值班的。')).toBe(true);
    expect(ok.prep.systemPrompt).toContain('## 技能：TDD 红绿');
    expect(ok.prep.systemPrompt).toContain('先写失败测试');
    expect(ok.prep.systemPrompt).not.toContain('池里的技能'); // 池里的不进提示词，交给执行器按需取用
    expect(ok.prep.skillDirs).toEqual([path.join(repo, 'SKILLS', 'pool-skill')]);
    const missing = await prepareStandaloneRun({ db, repoRoot: repo, agent: agentOf({ skills: [{ id: 'no-such-skill' }] }), source: 'test:1' });
    expect(missing).toEqual({ ok: false, reason: expect.stringContaining('技能挂载解析不了') });
    const disabled = await prepareStandaloneRun({ db, repoRoot: repo, agent: agentOf({ skills: [{ id: 'no-such-skill', mode: 'disabled' }] }), source: 'test:1' });
    expect(disabled.ok).toBe(true); // disabled 的不挂，也不报错
  });

  it('记忆库：挂载说明与 instructions 进提示词；库不存在＝开不了跑并指路；可写库收尾时记版本并只提交这些路径', async () => {
    const { repo, db } = await project();
    const ok = await prepareStandaloneRun({
      db, repoRoot: repo, source: 'schedule:r1',
      agent: agentOf({ memory: [{ store: 'notes', access: 'read_write', instructions: '记下今晚的巡检结果' }] }),
    });
    expect(ok.ok).toBe(true);
    if (!ok.ok) return;
    expect(ok.prep.systemPrompt).toContain('【记忆库】');
    expect(ok.prep.systemPrompt).toContain('memory/notes/');
    expect(ok.prep.systemPrompt).toContain('记下今晚的巡检结果');
    // 没写任何东西：不记版本、不提交
    const none = await ok.prep.finishMemory();
    expect(none.written).toEqual([]);
    expect(none.committed).toBeNull();
    // 这一轮里新建了一个文件、改了一个旧文件：两个都记版本；提交只含这两个路径
    writeFileSync(path.join(repo, 'memory', 'notes', 'night.md'), '巡检正常\n');
    writeFileSync(path.join(repo, 'memory', 'notes', 'existing.md'), '旧的笔记（更新）\n');
    const done = await ok.prep.finishMemory();
    expect(done.written).toEqual([{ store: 'notes', path: 'existing.md', version: 1 }, { store: 'notes', path: 'night.md', version: 1 }]);
    expect(done.committed).toMatch(/^[0-9a-f]{7,40}$/);
    expect(done.note).toBeNull();
    const changed = git(['show', '--name-only', '--format=', 'HEAD'], repo).split('\n').filter(Boolean).sort();
    expect(changed).toEqual(['memory/notes/existing.md', 'memory/notes/night.md']);
    const versions = await listMemoryVersions(db, { store: 'notes' });
    expect(versions.versions.map(v => `${v.path}#${v.version}@${v.taskId}`)).toEqual(['existing.md#1@schedule:r1', 'night.md#1@schedule:r1']);
    // 再收尾一次：没有新变化
    expect((await ok.prep.finishMemory()).written).toEqual([]);
    // 库不存在
    const gone = await prepareStandaloneRun({ db, repoRoot: repo, agent: agentOf({ memory: [{ store: 'ghost', access: 'read_only' }] }), source: 'test:1' });
    expect(gone).toEqual({ ok: false, reason: expect.stringContaining('没有「ghost」这个库') });
  });

  it('MCP：用前验证不过不开跑；过了才开，审批类与关掉的 MCP 工具不给（无人值守没人批）', async () => {
    const { repo, db } = await project();
    const agent = agentOf({
      tools: [{ type: 'builtin', configs: [] }, { type: 'mcp', server: 'audit', configs: [
        { name: 'safe' }, { name: 'danger', permission_policy: { type: 'always_ask' } }, { name: 'off', enabled: false },
      ] }],
    });
    vi.mocked(verifyMcpBeforeRun).mockResolvedValue({ ok: false, problems: ['MCP「audit」连接被拒（HTTP 401）——重新授权后再试'] });
    const blocked = await prepareStandaloneRun({ db, repoRoot: repo, agent, source: 'test:1' });
    expect(verifyMcpBeforeRun).toHaveBeenCalledWith(db, ['audit']);
    expect(blocked).toEqual({ ok: false, reason: 'MCP「audit」连接被拒（HTTP 401）——重新授权后再试' });
    expect(openMcpRun).not.toHaveBeenCalled();

    vi.mocked(verifyMcpBeforeRun).mockResolvedValue({ ok: true });
    const fakeRun: McpRun = { tools: [{ name: 'hardesk_mcp_1', label: 'safe', description: 'safe: 读审计', parameters: { type: 'object' as const } }], call: async () => 'AUDIT OK' };
    let allow: ((serverId: string, tool: { name: string }) => boolean) | undefined;
    vi.mocked(openMcpRun).mockImplementation(async (_db, _picks, _audit, allowFn) => { allow = allowFn as typeof allow; return fakeRun; });
    const ok = await prepareStandaloneRun({ db, repoRoot: repo, agent, source: 'test:1' });
    expect(ok.ok).toBe(true);
    if (!ok.ok) return;
    // 给执行器的是并装后的句柄（2027-01-01 起与自带工具并装，不再是 openMcpRun 的原对象）：工具清单照搬、调用照样落到那一台
    expect(ok.prep.mcp).not.toBe(fakeRun);
    expect(ok.prep.mcp?.tools).toEqual(fakeRun.tools);
    expect(await ok.prep.mcp!.call('hardesk_mcp_1', {})).toBe('AUDIT OK');
    const decisions = ['safe', 'danger', 'off'].map(name => allow!('audit', { name }));
    expect(decisions).toEqual([true, false, false]);
    // 没引用 MCP 的 Agent：不验证、不开
    vi.mocked(verifyMcpBeforeRun).mockClear();
    const plain = await prepareStandaloneRun({ db, repoRoot: repo, agent: agentOf({}), source: 'test:1' });
    expect(plain.ok && plain.prep.mcp).toBeUndefined();
    expect(verifyMcpBeforeRun).not.toHaveBeenCalled();
  });
});

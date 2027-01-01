// 手搭管线（2026-12-04）：Agent／脚本／人工三类节点的执行语义——假执行器全覆盖。
// 规则来源：用户 2026-12-04 拍板（Agent 跑完不等于交付、产物强制显式、回退上限停下等人、人工节点真正停住）。
import { describe, it, expect, afterEach, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb, getTask, listEvents, listArtifacts, getArtifact, listTasks, insertArtifact, taskSheetContent } from '../db.js';
import { createTask, engineTick, resolveCustomToolResult, resolveSignoff, resolveToolApproval, resumeTask, type EngineAdapter, type TickPolicy } from '../engine.js';
import { pendingToolGrant, type AgentNodeArgs, type AgentNodeRun } from '../pipeline.js';
import { collectWorkflowIssues, type WorkflowNode } from '../workflow.js';
import { resolveChecks } from '../config.js';
import { saveLibraryAgent, archiveLibraryAgent } from '../agents-library.js';
import { writeTestProject } from './project-fixture.js';
import { callerOf, createTestServer, rest } from './serve-fixture.js';
import { shutdownPool } from '../db/pg.js';

const tmps: string[] = [];
afterEach(() => { for (const t of tmps.splice(0)) { try { rmSync(t, { recursive: true, force: true }); } catch { /* 锁容忍 */ } } });
afterAll(async () => { await shutdownPool(); });

/** 缺省项目配置：一条登记命令＋一家绑了 m1 的测试供应商（提单前的项目检查要求内联 Agent 的模型有供应商） */
const DEFAULT_PROJECT = {
  commands: [{ name: '构建', command: 'make' }],
  harnesses: { pi: { providers: { 测试: { apiKeyEnv: 'TEST_KEY', baseURL: 'http://127.0.0.1:9/v1', models: ['m1'] } } } },
};
function repo(files: Record<string, unknown>, project: Record<string, unknown> = DEFAULT_PROJECT): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'hardesk-pipeline-'));
  tmps.push(dir);
  mkdirSync(path.join(dir, '.git'));
  mkdirSync(path.join(dir, 'workflows'));
  for (const [name, doc] of Object.entries(files)) writeFileSync(path.join(dir, 'workflows', `${name}.json`), JSON.stringify(doc));
  if (project) writeFileSync(path.join(dir, 'hardesk.json'), JSON.stringify(project));
  return dir;
}

const N = (name: string, type: string, parameters: Record<string, unknown> = {}) => ({ name, type, typeVersion: 1, position: [0, 0], parameters });
const INTAKE = () => N('进件', 'hardesk.station.intake');
const DONE = () => N('完成', 'hardesk.station.done');
/** 旧的 access 写法翻译成内联 Agent 的行为档＋工具集：write＝implement＋内置工具（可改工作区）；none（缺省）＝ask 不带工具 */
const inlineAgent = (name: string, access: unknown): Record<string, unknown> => access === 'write'
  ? { type: 'inline', name, model: { id: 'm1' }, harness: 'pi', mode: 'implement', tools: [{ type: 'builtin' }] }
  : { type: 'inline', name, model: { id: 'm1' }, harness: 'pi', mode: 'ask', tools: [] };
/** 一个不带工具的 Agent：交一份文档《<名>稿》（extra 里仍可传旧的 access: 'write'，由 inlineAgent 翻译） */
const agent = (name: string, extra: Record<string, unknown> = {}) => {
  const { access, ...rest } = extra;
  return N(name, 'hardesk.station.agent', {
    instruction: `做 ${name}`, delivers: [{ name: `${name}稿`, kind: 'doc' }], agent: inlineAgent(name, access), ...rest,
  }) as WorkflowNode;
};
const script = (name: string, command = '构建') => N(name, 'hardesk.gate.script', { command, outputs: ['flow:通过', 'reject:失败'] });
const human = (name: string) => N(name, 'hardesk.human', { outputs: ['flow:通过', 'reject:打回'] });
const to = (...names: string[]) => ({ main: names.map(node => [{ node, type: 'main', index: 0 }]) });
const doc = (name: string, nodes: { name: string; type: string; parameters: Record<string, unknown> }[], connections: Record<string, unknown>, settings?: Record<string, unknown>) => ({ name, nodes, connections, ...(settings ? { settings } : {}) });

function fake(over: Record<string, unknown> = {}): EngineAdapter {
  return {
    prepareWorktree: async () => '/wt/task',
    taskDiff: async () => 'diff --git a/x b/x\n+hello',
    commitWorktree: async () => {},
    runSelfCheck: async () => ({ passed: true, detail: '绿' }),
    runRerun: async () => ({ passed: true, detail: '绿' }),
    unmergedChanges: async () => false,
    missingPaths: async () => [],
    stepBegin: async () => 'base',
    stepEnd: async () => null,
    // 缺省的节点执行：Agent 交一份合格的文档，脚本通过——各测试按需覆盖（引擎把解析出的 Agent 定义作第二参传入）
    runAgentNode: async (a: AgentNodeArgs, _agent: unknown) => ok([docArt(`${a.node.name}稿`)]),
    runScript: async () => ({ passed: true, log: 'ok' }),
    // 老开发线的角色一律不该被手搭流程调用
    runPlanner: async () => { throw new Error('不应走老开发线'); },
    runImplementer: async () => { throw new Error('不应走老开发线'); },
    runReviewer: async () => ({ passed: true, comments: '' }),
    ...over,
  } as unknown as EngineAdapter;
}
const ok = (artifacts: { name: string; content?: string; files?: string[] }[], outlet: string | null = null): AgentNodeRun => ({ outcome: { kind: 'deliver', outlet, summary: '好了', artifacts }, usage: { input: 10, output: 5 } });
const docArt = (name: string, content = `${name} 正文`) => ({ name, content });
const noAuto: TickPolicy = { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 1 };
const auto: TickPolicy = { autoMerge: true, sensitivePaths: [], maxAutoDiffChars: 999_999 };
const holdOf = async (db: Awaited<ReturnType<typeof openDb>>, id: string) => (await listEvents(db, id, 'hold')).at(-1)?.payload;

describe('Agent 节点：跑完不等于交付', () => {
  it('交齐声明的产物才算完成；产物按节点留版本，文档型流程不经合并走到「已完成」', async () => {
    const r = repo({ p: doc('p', [INTAKE(), agent('甲'), agent('乙', { receives: ['甲稿'] }), DONE()], { 进件: to('甲'), 甲: to('乙'), 乙: to('完成') }) });
    const db = await openDb(':memory:');
    const t = await createTask(db, '写两份稿', '有稿', 'p');
    const seen: AgentNodeArgs[] = [];
    await engineTick(db, fake({ runAgentNode: async (a: AgentNodeArgs, _agent: unknown) => { seen.push(a); return ok([docArt(`${a.node.name}稿`)]); } }), noAuto, { repoRoot: r });
    expect(await getTask(db, t.id)).toMatchObject({ status: 'completed', station: '完成', branch: null });
    expect(seen.map(a => a.node.name)).toEqual(['甲', '乙']);
    expect(seen[1].inputs.map(i => [i.name, i.producer, i.version, i.content])).toEqual([['甲稿', '甲', 1, '甲稿 正文']]);
    expect((await listArtifacts(db, t.id)).map(a => [a.name, a.kind, a.producer])).toEqual([['任务单', 'doc', '进件'], ['甲稿', 'doc', '甲'], ['乙稿', 'doc', '乙']]); // 任务单一创建就自带任务单
  });

  it('交付不合格自动提醒一次：第二次交齐就过，提醒里写明缺什么', async () => {
    const r = repo({ p: doc('p', [INTAKE(), agent('甲'), DONE()], { 进件: to('甲'), 甲: to('完成') }) });
    const db = await openDb(':memory:');
    const t = await createTask(db, '提醒一次', '验收', 'p');
    const reminders: (string | null)[] = [];
    await engineTick(db, fake({ runAgentNode: async (a: AgentNodeArgs, _agent: unknown) => { reminders.push(a.reminder); return ok(reminders.length === 1 ? [] : [docArt('甲稿')]); } }), noAuto, { repoRoot: r });
    expect(await getTask(db, t.id)).toMatchObject({ status: 'completed' });
    expect(reminders).toHaveLength(2);
    expect(reminders[1]).toContain('缺《甲稿》');
  });

  it('提醒过一次还不交齐 → 停下等人，不再重跑；人工说明后从原节点继续', async () => {
    const r = repo({ p: doc('p', [INTAKE(), agent('甲'), DONE()], { 进件: to('甲'), 甲: to('完成') }) });
    const db = await openDb(':memory:');
    const t = await createTask(db, '一直不交', '验收', 'p');
    const seen: AgentNodeArgs[] = [];
    const adapter = fake({ runAgentNode: async (a: AgentNodeArgs, _agent: unknown) => { seen.push(a); return ok([]); } });
    await engineTick(db, adapter, noAuto, { repoRoot: r });
    expect(await getTask(db, t.id)).toMatchObject({ status: 'awaiting_human', station: '甲' });
    expect(await holdOf(db, t.id)).toMatchObject({ kind: 'deliver' });
    expect(seen).toHaveLength(2);
    await engineTick(db, adapter, noAuto, { repoRoot: r });
    expect(seen).toHaveLength(2); // 等人期间不自动重跑
    await resumeTask(db, r, t.id, '稿子写在文档里就行');
    await engineTick(db, adapter, noAuto, { repoRoot: r });
    expect(seen[2].humanNotes.map(n => [n.name, n.content])).toEqual([['人工说明', '稿子写在文档里就行']]);
  });

  it('Agent 提问就停下等人，不硬做', async () => {
    const r = repo({ p: doc('p', [INTAKE(), agent('甲'), DONE()], { 进件: to('甲'), 甲: to('完成') }) });
    const db = await openDb(':memory:');
    const t = await createTask(db, '提问', '验收', 'p');
    await engineTick(db, fake({ runAgentNode: async () => ({ outcome: { kind: 'ask', question: '日志目录要先建吗？' }, usage: { input: 1, output: 1 } }) }), noAuto, { repoRoot: r });
    expect(await getTask(db, t.id)).toMatchObject({ status: 'awaiting_human', station: '甲' });
    expect(await holdOf(db, t.id)).toMatchObject({ kind: 'ask', question: '日志目录要先建吗？' });
  });

  it('执行器没跑完 → 停下等人并带上原因（不自动重试）', async () => {
    const r = repo({ p: doc('p', [INTAKE(), agent('甲'), DONE()], { 进件: to('甲'), 甲: to('完成') }) });
    const db = await openDb(':memory:');
    const t = await createTask(db, '超时', '验收', 'p');
    await engineTick(db, fake({ runAgentNode: async () => ({ outcome: { kind: 'failed', reason: 'Pi 超时（10 分钟）被终止' }, usage: { input: 0, output: 0 } }) }), noAuto, { repoRoot: r });
    expect(await holdOf(db, t.id)).toMatchObject({ kind: 'run_failed' });
    expect((await holdOf(db, t.id))?.reason).toContain('Pi 超时');
  });

  it('多出口由 Agent 选：选错提醒一次，选对后走对应出口（驳回回上游，再交通过）', async () => {
    const r = repo({ p: doc('p', [INTAKE(), agent('前'), agent('甲', { outputs: ['flow:通过', 'reject:打回'] }), agent('乙'), DONE()], { 进件: to('前'), 前: to('甲'), 甲: to('乙', '前'), 乙: to('完成') }) });
    const db = await openDb(':memory:');
    const t = await createTask(db, '选出口', '验收', 'p');
    const picked: (string | null)[] = [];
    const reminders: (string | null)[] = [];
    await engineTick(db, fake({ runAgentNode: async (a: AgentNodeArgs, _agent: unknown) => {
      reminders.push(a.reminder);
      if (a.node.name !== '甲') return ok([docArt(`${a.node.name}稿`)]);
      const choice = ['随便', '打回', '通过'][picked.length];
      picked.push(choice);
      return ok([docArt('甲稿')], choice);
    } }), noAuto, { repoRoot: r });
    expect(picked).toEqual(['随便', '打回', '通过']);
    expect(reminders.filter(Boolean)).toHaveLength(1); // 只在选错那一次提醒
    expect(reminders.find(Boolean)).toContain('没有叫「随便」的出口');
    expect(await getTask(db, t.id)).toMatchObject({ status: 'completed', station: '完成' });
  });

  it('文件类产物：路径不存在提醒一次；交齐后只存路径清单', async () => {
    const r = repo({ p: doc('p', [INTAKE(), agent('甲', { access: 'write', delivers: [{ name: '甲改动', kind: 'file' }] }), DONE(), N('合并', 'hardesk.gate.merge')], { 进件: to('甲'), 甲: to('完成') }) });
    const db = await openDb(':memory:');
    const t = await createTask(db, '交文件', '验收', 'p');
    await engineTick(db, fake({
      runAgentNode: async (a: AgentNodeArgs, _agent: unknown) => ok([{ name: '甲改动', files: [a.reminder ? 'b.c' : 'a.c'] }]),
      missingPaths: async (_id: string, files: string[]) => files.filter(f => f === 'a.c'),
      unmergedChanges: async () => true,
    }), noAuto, { repoRoot: r });
    expect(await holdOf(db, t.id)).toMatchObject({ kind: 'unmerged' }); // 有改动却没有合并节点：不写成已完成
    const art = (await listArtifacts(db, t.id)).find(a => a.name === '甲改动');
    expect(art).toMatchObject({ kind: 'file', files: ['b.c'] });
    expect((await getArtifact(db, art!.id))?.content).toBeNull();
  });

  it('要接收的产物还没人交 → 停下等人并点名缺哪份', async () => {
    const r = repo({ p: doc('p', [INTAKE(), agent('乙', { receives: ['甲稿'] }), DONE(), agent('甲')], { 进件: to('乙'), 乙: to('完成') }) });
    const db = await openDb(':memory:');
    const t = await createTask(db, '缺输入', '验收', 'p');
    await engineTick(db, fake(), noAuto, { repoRoot: r });
    expect(await getTask(db, t.id)).toMatchObject({ status: 'awaiting_human', station: '乙' });
    expect(await holdOf(db, t.id)).toMatchObject({ kind: 'input_missing', missing: ['甲稿'] });
  });
});

describe('Agent 节点站谁：引用库里的 Agent（2026-12-21 甲档）', () => {
  /** 建仓（writeTestProject 摆上测试供应商：glm-5.4 等模型已绑）＋一条进件→甲→完成的直线 */
  const lineRepo = (agentParameters: Record<string, unknown>) => repo({
    p: doc('p', [INTAKE(), agent('甲', { agent: agentParameters }), DONE()], { 进件: to('甲'), 甲: to('完成') }),
  }, {});

  it('引用并覆盖：引擎把合并后的定义交给执行器——覆盖的字段整体替换，其余跟随库里那份', async () => {
    const r = lineRepo({ type: 'agent_with_overrides', id: 'writer', system: '本节点的设定' });
    writeTestProject(r, { commands: [] });
    const db = await openDb(':memory:');
    const { agent: saved } = await saveLibraryAgent({ repoRoot: r, db, patch: {
      id: 'writer', name: '撰稿', harness: 'pi', mode: 'implement', model: { id: 'glm-5.4' },
      tools: [{ type: 'builtin' }], system: '库里的设定', limits: { maxCredits: 123 },
    }, actor: 't', via: 'test' });
    const t = await createTask(db, '引用库', '验收', 'p');
    const seen: { args: AgentNodeArgs; agent: Record<string, unknown> }[] = [];
    await engineTick(db, fake({ runAgentNode: async (a: AgentNodeArgs, agent: unknown) => { seen.push({ args: a, agent: agent as Record<string, unknown> }); return ok([docArt('甲稿')]); } }), noAuto, { repoRoot: r });
    expect(await getTask(db, t.id)).toMatchObject({ status: 'completed' });
    expect(seen).toHaveLength(1);
    // 覆盖的字段（system）整体替换；没写的（名字、模型、行为档、工具集、上限、版本）跟随库里那份
    expect(seen[0]!.agent).toMatchObject({ id: 'writer', version: saved.version, name: '撰稿', model: { id: 'glm-5.4' },
      harness: 'pi', mode: 'implement', tools: [{ type: 'builtin' }], limits: { maxCredits: 123 }, system: '本节点的设定' });
  });

  it('引用的 Agent 不在库里：执行器一步都不跑，任务停下等人（flow_broken），原因点名「的 Agent 用不了」', async () => {
    const r = lineRepo({ type: 'agent', id: 'nobody' });
    writeTestProject(r, { commands: [] });
    const db = await openDb(':memory:');
    const t = await createTask(db, '引用悬空', '验收', 'p');
    let ran = 0;
    await engineTick(db, fake({ runAgentNode: async () => { ran++; return ok([docArt('甲稿')]); } }), noAuto, { repoRoot: r });
    expect(ran).toBe(0);
    expect(await getTask(db, t.id)).toMatchObject({ status: 'awaiting_human', station: '甲' });
    expect(await holdOf(db, t.id)).toMatchObject({ kind: 'flow_broken' });
    expect((await holdOf(db, t.id))?.reason).toContain('的 Agent 用不了');
    expect((await holdOf(db, t.id))?.reason).toContain('nobody');
  });

  it('引用的 Agent 已归档：同样停下等人，原因点名「已归档，不能再被新的引用」', async () => {
    const r = lineRepo({ type: 'agent', id: 'retired' });
    writeTestProject(r, { commands: [] });
    const db = await openDb(':memory:');
    await saveLibraryAgent({ repoRoot: r, db, patch: { id: 'retired', name: '退役', harness: 'pi', mode: 'ask', model: { id: 'glm-5.4' } }, actor: 't', via: 'test' });
    await archiveLibraryAgent({ repoRoot: r, db, id: 'retired', actor: 't', via: 'test' });
    const t = await createTask(db, '引用归档', '验收', 'p');
    await engineTick(db, fake(), noAuto, { repoRoot: r });
    expect(await holdOf(db, t.id)).toMatchObject({ kind: 'flow_broken' });
    expect((await holdOf(db, t.id))?.reason).toContain('的 Agent 用不了');
    expect((await holdOf(db, t.id))?.reason).toContain('已归档');
  });
});

describe('脚本节点与回退上限', () => {
  const chain = () => doc('p', [INTAKE(), agent('甲', { access: 'write' }), script('构建'), DONE()], { 进件: to('甲'), 甲: to('构建'), 构建: to('完成', '甲') });

  it('失败沿失败出口退回，日志随驳回带给对方；修好再交就通过', async () => {
    const r = repo({ p: chain() });
    const db = await openDb(':memory:');
    const t = await createTask(db, '构建退回', '验收', 'p');
    const seen: AgentNodeArgs[] = [];
    let builds = 0;
    const tick = await engineTick(db, fake({
      runAgentNode: async (a: AgentNodeArgs, _agent: unknown) => { seen.push(a); return ok([docArt('甲稿')]); },
      runScript: async () => ({ passed: ++builds > 1, log: builds === 1 ? 'make: *** Error 1: undefined reference' : 'Build complete' }),
      stepEnd: async () => '+diff',
    }), noAuto, { repoRoot: r });
    expect(await getTask(db, t.id)).toMatchObject({ status: 'completed' });
    // 拍日志说实话：失败退回不写成「已通过」
    expect(tick.log.some(l => l.includes('脚本节点「构建」未通过，退回「甲」'))).toBe(true);
    expect(tick.log.some(l => l.includes('脚本节点「构建」已通过'))).toBe(true);
    expect(seen).toHaveLength(2);
    expect(seen[0].rework).toBeNull();
    expect(seen[1].rework?.from).toBe('构建');
    expect(seen[1].rework?.materials.map(m => [m.name, m.version, m.content])).toEqual([['构建 日志', 1, 'make: *** Error 1: undefined reference']]);
    // 可改工作区的节点每次交付后引擎留一份「本步改动」（第 3 份，diff 类）
    expect((await listArtifacts(db, t.id)).map(a => [a.name, a.version])).toEqual([['任务单', 1], ['甲稿', 1], ['本步改动（甲）', 1], ['构建 日志', 1], ['甲稿', 2], ['本步改动（甲）', 2], ['构建 日志', 2]]);
    expect((await getArtifact(db, (await listArtifacts(db, t.id)).find(a => a.kind === 'diff')!.id))?.content).toBe('+diff');
  });

  it('同一个出口连续退回 3 次就停下等人；人工继续后从头再数', async () => {
    const r = repo({ p: chain() });
    const db = await openDb(':memory:');
    const t = await createTask(db, '一直失败', '验收', 'p');
    const seen: AgentNodeArgs[] = [];
    let builds = 0;
    const adapter = fake({ runAgentNode: async (a: AgentNodeArgs, _agent: unknown) => { seen.push(a); return ok([docArt('甲稿')]); }, runScript: async () => { builds++; return { passed: false, log: `第 ${builds} 次失败` }; } });
    await engineTick(db, adapter, noAuto, { repoRoot: r });
    expect(await getTask(db, t.id)).toMatchObject({ status: 'awaiting_human', station: '甲' });
    expect(await holdOf(db, t.id)).toMatchObject({ kind: 'loop_cap', from: '构建', rounds: 3, station: '甲' });
    expect(seen).toHaveLength(3);
    await engineTick(db, adapter, noAuto, { repoRoot: r });
    expect(seen).toHaveLength(3); // 等人期间不重跑
    await resumeTask(db, r, t.id, '先修日志目录');
    await engineTick(db, adapter, noAuto, { repoRoot: r });
    expect(seen[3].humanNotes[0].content).toBe('先修日志目录');
    expect(seen[3].rework?.materials[0].content).toBe('第 3 次失败');
    expect(builds).toBe(6);
    expect(await holdOf(db, t.id)).toMatchObject({ kind: 'loop_cap', rounds: 3 });
  });

  it('上限可按流程设置；选了没登记的命令 → 停下等人', async () => {
    const r = repo({
      p: { ...chain(), settings: { loopCap: 1 } },
      q: doc('q', [INTAKE(), agent('甲'), script('检查', '没登记的命令'), DONE()], { 进件: to('甲'), 甲: to('检查'), 检查: to('完成', '甲') }),
    });
    const db = await openDb(':memory:');
    const t = await createTask(db, '上限一', '验收', 'p');
    await engineTick(db, fake({ runAgentNode: async () => ok([docArt('甲稿')]), runScript: async () => ({ passed: false, log: '红' }) }), noAuto, { repoRoot: r });
    expect(await holdOf(db, t.id)).toMatchObject({ kind: 'loop_cap', rounds: 1 });
    const t2 = await createTask(db, '没登记', '验收', 'q');
    await engineTick(db, fake(), noAuto, { repoRoot: r });
    expect(await holdOf(db, t2.id)).toMatchObject({ kind: 'command_missing' });
  });
});

describe('人工节点：真正停住', () => {
  const flow = () => doc('p', [INTAKE(), agent('甲'), human('验收'), DONE()], { 进件: to('甲'), 甲: to('验收'), 验收: to('完成', '甲') });

  it('打回必须写意见；打回后意见随驳回带给对方；通过后流程继续到终点', async () => {
    const r = repo({ p: flow() });
    const db = await openDb(':memory:');
    const t = await createTask(db, '验收一单', '验收', 'p');
    const seen: AgentNodeArgs[] = [];
    const adapter = fake({ runAgentNode: async (a: AgentNodeArgs, _agent: unknown) => { seen.push(a); return ok([docArt('甲稿')]); } });
    await engineTick(db, adapter, noAuto, { repoRoot: r });
    expect(await getTask(db, t.id)).toMatchObject({ status: 'awaiting_human', station: '验收' });
    expect(await holdOf(db, t.id)).toMatchObject({ kind: 'signoff' });
    await expect(resolveSignoff(db, t.id, 'reject', '   ', r)).rejects.toThrow(/打回必须写意见/);
    await resolveSignoff(db, t.id, 'reject', '第 3 项缺验证办法', r);
    expect(await getTask(db, t.id)).toMatchObject({ status: 'implementing', station: '甲' });
    expect((await listArtifacts(db, t.id)).find(a => a.name === '验收意见')).toMatchObject({ kind: 'doc', producer: '验收', version: 1 });
    await engineTick(db, adapter, noAuto, { repoRoot: r });
    expect(seen[1].rework).toMatchObject({ from: '验收' });
    expect(seen[1].rework?.materials[0].content).toBe('第 3 项缺验证办法');
    expect(await getTask(db, t.id)).toMatchObject({ status: 'awaiting_human', station: '验收' });
    await resolveSignoff(db, t.id, 'approve', '', r);
    await engineTick(db, adapter, noAuto, { repoRoot: r });
    expect(await getTask(db, t.id)).toMatchObject({ status: 'completed', station: '完成' });
    await expect(resolveSignoff(db, t.id, 'approve', '', r)).rejects.toThrow(/只有「等人」状态/);
  });

  it('并发签收只成功一次；不在人工节点上不能签收', async () => {
    const r = repo({ p: flow() });
    const db = await openDb(':memory:');
    const t = await createTask(db, '并发签收', '验收', 'p');
    const adapter = fake({ runAgentNode: async () => ok([docArt('甲稿')]) });
    await engineTick(db, adapter, noAuto, { repoRoot: r });
    const results = await Promise.allSettled([resolveSignoff(db, t.id, 'approve', '', r), resolveSignoff(db, t.id, 'reject', '另一手', r)]);
    expect(results.filter(x => x.status === 'fulfilled')).toHaveLength(1);
    expect((await listEvents(db, t.id, 'node_result')).filter(e => e.payload.node === '验收')).toHaveLength(1);
    const other = await createTask(db, '没在人工节点', '验收', 'p');
    await expect(resolveSignoff(db, other.id, 'approve', '', r)).rejects.toThrow(/只有「等人」状态/);
  });
});

describe('合同：三类节点的参数规则', () => {
  const issuesOf = (d: unknown) => collectWorkflowIssues(d);
  const valid = () => doc('p', [INTAKE(), agent('前'), agent('甲', { outputs: ['flow:通过', 'reject:打回'], delivers: [{ name: '甲稿', kind: 'doc' }, { name: '甲清单', kind: 'file' }] }), script('构建'), human('验收'), DONE()],
    { 进件: to('前'), 前: to('甲'), 甲: to('构建', '前'), 构建: to('验收', '甲'), 验收: to('完成', '甲') });

  it('三类节点搭配的合法流程零问题；驳回可以出现在 Agent/脚本/人工节点上', () => {
    expect(issuesOf(valid())).toEqual([]);
  });

  it('Agent 节点：本步任务、Agent、交付物缺一不可；旧的平铺字段被指路；内联定义缺模型／执行器／行为档各有指路', () => {
    const d = valid();
    const node = d.nodes.find(x => x.name === '甲') as { parameters: Record<string, unknown> };
    // 整份换成旧写法：没有 parameters.agent，模型等留在节点上的平铺键里——合同层逐条指路
    node.parameters = { instruction: '', delivers: [], outputs: ['flow:通过', 'reject:打回'], mcps: ['x'], modelRef: '', access: 'read' };
    const issues = issuesOf(d);
    for (const s of ['还没写本步任务', '还没声明要交付的产物', 'parameters.agent 须为对象', '还留着旧的平铺字段（modelRef、access、mcps）']) {
      expect(issues.some(i => i.includes(s))).toBe(true);
    }
    // 模型、提示词、工作方式都归 Agent 定义：内联的缺哪样指哪样；交付物类型还是三种
    node.parameters = { ...node.parameters, agent: { type: 'inline', model: { id: 'm1' }, harness: 'dsh' }, delivers: [{ name: '甲稿', kind: 'excel' }] };
    const more = issuesOf(d);
    for (const s of ['内联的 Agent 没选行为档', '的类型只能是 doc（文档）']) expect(more.some(i => i.includes(s))).toBe(true);
    node.parameters = { ...node.parameters, agent: { type: 'inline', mode: 'ask' } };
    const noModel = issuesOf(d);
    for (const s of ['内联的 Agent 没选模型（parameters.agent.model.id）', '内联的 Agent 没选执行器（parameters.agent.harness 只认 pi/dsh）']) {
      expect(noModel.some(i => i.includes(s))).toBe(true);
    }
  });

  it('接收的产物必须有人交付、不能是自己的；不带工具读不了文件类产物', () => {
    const d = doc('p', [INTAKE(), agent('甲', { receives: ['甲稿', '不存在的东西', '乙改动'] }), agent('乙', { access: 'write', delivers: [{ name: '乙改动', kind: 'file' }] }), DONE()], { 进件: to('甲'), 甲: to('完成') });
    const issues = issuesOf(d);
    expect(issues.some(i => i.includes('「甲稿」是本节点自己交付的'))).toBe(true);
    expect(issues.some(i => i.includes('「不存在的东西」没有节点交付'))).toBe(true);
    expect(issues.some(i => i.includes('「乙改动」是文件类产物，不带工具的 Agent 读不了'))).toBe(true);
  });

  it('交付物名称全流程唯一（脚本的日志名也一样）', () => {
    const outputs = ['flow:通过', 'reject:失败'];
    const d = doc('p', [INTAKE(), agent('甲'), agent('乙', { delivers: [{ name: '甲稿', kind: 'doc' }] }),
      N('构建一', 'hardesk.gate.script', { command: '构建', logName: '同一份日志', outputs }),
      N('构建二', 'hardesk.gate.script', { command: '构建', logName: '同一份日志', outputs }), DONE()], { 进件: to('甲') });
    const issues = issuesOf(d);
    expect(issues.filter(i => i.includes('的重名'))).toHaveLength(2);
  });

  it('脚本节点必须选命令并声明「通过／失败」两个出口；人工节点接进流程后必须声明「通过／打回」', () => {
    const d = doc('p', [INTAKE(), N('构建', 'hardesk.gate.script', {}), N('验收', 'hardesk.human', {}), DONE()], { 进件: to('构建'), 构建: to('验收'), 验收: to('完成') });
    const issues = issuesOf(d);
    expect(issues.some(i => i.includes('还没选命令'))).toBe(true);
    expect(issues.some(i => i.includes('是脚本节点，必须声明两个出口'))).toBe(true);
    expect(issues.some(i => i.includes('是人工节点，接进流程后必须声明两个出口'))).toBe(true);
  });

  it('驳回出口必须真的往回走（Agent 节点也一样）；没接进流程的人工节点不受约束', () => {
    const d = doc('p', [INTAKE(), agent('甲', { outputs: ['flow:通过', 'reject:打回'] }), agent('乙'), DONE(), N('你', 'hardesk.human', {})], { 进件: to('甲'), 甲: to('乙', '完成'), 乙: to('完成') });
    const issues = issuesOf(d);
    expect(issues.some(i => i.includes('是驳回边，但「完成」沿连线走不回「甲」'))).toBe(true);
    expect(issues.some(i => i.includes('你'))).toBe(false);
  });

  it('Agent 节点的出口名不能重名（它按名字选路，没起名的按「完成／打回」算）；按下标走的脚本节点重名无妨', () => {
    const outputs = ['flow:完成', 'reject:打回', 'flow:打回'];
    const d = doc('p', [INTAKE(), agent('甲', { outputs }), N('构建', 'hardesk.gate.script', { command: '构建', outputs: ['flow:同名', 'reject:同名'] }), DONE()], { 进件: to('甲'), 甲: to('完成'), 构建: to('完成') });
    const issues = issuesOf(d);
    const dup = issues.filter(i => i.includes('的出口名和前面的出口重名'));
    expect(dup).toHaveLength(1);
    expect(dup[0]).toContain('nodes[1]（甲）.parameters.outputs[2]「flow:打回」');
    // 没起名的两个传递出口都叫「完成」，同样算重名
    const unnamed = issuesOf(doc('p', [INTAKE(), agent('甲', { outputs: ['flow', 'flow'] }), DONE()], { 进件: to('甲') }));
    expect(unnamed.some(i => i.includes('Agent 看到的都是「完成」'))).toBe(true);
  });

  it('接进流程的节点出口不许悬空：脚本／人工的两个出口、Agent 的每个出口都要连出去（没接进流程的不管）', () => {
    const outputs = ['flow:通过', 'reject:失败'];
    // Agent 的「打回」出口、脚本的「失败」出口都没连；「验收」压根没接进流程
    const d = doc('p', [INTAKE(), agent('甲', { outputs: ['flow:通过', 'reject:打回'] }), N('构建', 'hardesk.gate.script', { command: '构建', outputs }), DONE(), N('验收', 'hardesk.human', {})],
      { 进件: to('甲'), 甲: to('构建'), 构建: to('完成') });
    const issues = issuesOf(d);
    expect(issues.some(i => i.startsWith('nodes[1]（甲）的「打回」出口没有连线'))).toBe(true);
    expect(issues.some(i => i.startsWith('nodes[2]（构建）的「失败」出口没有连线'))).toBe(true);
    expect(issues.some(i => i.includes('验收') && i.includes('出口没有连线'))).toBe(false);
    // 人工节点接进流程后，「打回」出口悬空同样拦在保存前——别等任务跑到那一步才停下
    const d2 = doc('p', [INTAKE(), agent('甲'), N('验收', 'hardesk.human', { outputs: ['flow:通过', 'reject:打回'] }), DONE()], { 进件: to('甲'), 甲: to('验收'), 验收: to('完成') });
    expect(issuesOf(d2).some(i => i.startsWith('nodes[2]（验收）的「打回」出口没有连线'))).toBe(true);
  });
});

describe('合并与收尾', () => {
  it('没有老闸的手搭流程：合并节点不再要求「自检/复验/评审」全绿', async () => {
    const r = repo({ p: doc('p', [INTAKE(), agent('甲', { access: 'write' }), N('合并', 'hardesk.gate.merge'), DONE()], { 进件: to('甲'), 甲: to('合并'), 合并: to('完成') }) });
    const db = await openDb(':memory:');
    const t = await createTask(db, '手搭后合并', '验收', 'p');
    let merged = 0;
    await engineTick(db, fake({ runAgentNode: async () => ok([{ name: '甲稿', content: '稿' }, { name: '甲改动', files: ['a.c'] }]), mergeTask: async () => { merged++; return { ok: true, mergeCommit: 'abc123def456', stage: '', detail: '' }; } }), auto, { repoRoot: r });
    expect(await getTask(db, t.id)).toMatchObject({ status: 'merged', station: '完成', merge_commit: 'abc123def456' });
    expect(merged).toBe(1);
  });

  it('自动合并关着的手搭流程：走到合并节点后停在待签（awaiting_merge），之后每拍不动——不再报「不允许的迁移」原地打转', async () => {
    const r = repo({ p: doc('p', [INTAKE(), agent('甲'), N('合并', 'hardesk.gate.merge'), DONE()], { 进件: to('甲'), 甲: to('合并'), 合并: to('完成') }) });
    const db = await openDb(':memory:');
    const t = await createTask(db, '手搭后待签', '验收', 'p');
    let ran = 0;
    const adapter = fake({ runAgentNode: async (a: AgentNodeArgs, _agent: unknown) => { ran++; return ok([docArt(`${a.node.name}稿`)]); } });
    await engineTick(db, adapter, noAuto, { repoRoot: r }); // 交付 → 合并节点 → 自动合并关着 → 转待签
    expect(await getTask(db, t.id)).toMatchObject({ status: 'awaiting_merge', station: '合并' });
    expect((await listEvents(db, t.id)).filter(e => e.kind === 'state_change').map(e => (e.payload as { from: string; to: string }).to)).toEqual(['planning', 'implementing', 'awaiting_merge']);
    await engineTick(db, adapter, noAuto, { repoRoot: r }); // 待签的单不在推进集合里：不重跑、不报错
    expect(ran).toBe(1);
    expect(await getTask(db, t.id)).toMatchObject({ status: 'awaiting_merge', station: '合并' });
  });

  it('门禁命令的缺省只取 package.json 里真有的脚本：非 Node 仓库不套 pnpm typecheck/test（否则合并后复验必败）；显式 [] ＝不跑', () => {
    const bare = repo({ p: doc('p', [INTAKE(), DONE()], { 进件: to('完成') }) }, {});
    expect(resolveChecks(undefined, bare)).toEqual([]);
    writeFileSync(path.join(bare, 'package.json'), JSON.stringify({ name: 'x', scripts: { build: 'x', test: 'vitest run' } }));
    expect(resolveChecks(undefined, bare)).toEqual(['pnpm test']);
    writeFileSync(path.join(bare, 'package.json'), JSON.stringify({ scripts: { typecheck: 'tsc --noEmit', test: 'vitest run' } }));
    expect(resolveChecks(undefined, bare)).toEqual(['pnpm typecheck', 'pnpm test']);
    // 包清单在子目录（checkDir）
    mkdirSync(path.join(bare, 'app'));
    writeFileSync(path.join(bare, 'app', 'package.json'), JSON.stringify({ scripts: { test: 'x' } }));
    expect(resolveChecks(undefined, bare, 'app')).toEqual(['pnpm test']);
    // 显式声明（空数组也算）照写；写坏了给人话
    expect(resolveChecks([], bare)).toEqual([]);
    expect(resolveChecks(['make check'], bare)).toEqual(['make check']);
    expect(() => resolveChecks(['', 3], bare)).toThrow(/checks 须为命令字符串数组/);
  });

  it('指定了流程的任务，流程文件坏了就停下报错，不回退老开发线', async () => {
    const r = repo({ dev: doc('dev', [INTAKE(), agent('甲'), DONE()], { 进件: to('甲'), 甲: to('完成') }) });
    writeFileSync(path.join(r, 'workflows', 'x.json'), '{ 坏文件');
    const db = await openDb(':memory:');
    const t = await createTask(db, '点名流程', '验收', 'x');
    await engineTick(db, fake(), noAuto, { repoRoot: r });
    expect(await getTask(db, t.id)).toMatchObject({ status: 'awaiting_human' });
    expect(await holdOf(db, t.id)).toMatchObject({ kind: 'flow_broken' });
  });
});

describe('接口：提单选流程、产物、签收、保存检查', () => {
  const servers: Server[] = [];
  afterAll(async () => { for (const s of servers) await new Promise<void>(resolve => s.close(() => resolve())); });
  async function api(repoRoot: string) {
    const db = await openDb(':memory:');
    const s = await createTestServer({
      db, cfg: { repoRoot, baseBranch: 'master', checks: [] },
      policy: { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 20000 }, overrides: {},
    });
    servers.push(s);
    await new Promise<void>(resolve => s.listen(0, '127.0.0.1', () => resolve()));
    // base 只留给仍在 REST 上的文件合同（工作流 4 条）；任务动作走 createCaller
    return { db, c: callerOf(s), base: `http://127.0.0.1:${(s.address() as { port: number }).port}` };
  }
  const post = (base: string, path: string, body?: unknown) => fetch(`${base}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

  it('提单可以点名流程；点名了不存在的流程被拒', async () => {
    const r = repo({ p: doc('p', [INTAKE(), DONE()], { 进件: to('完成') }) });
    const { db, c } = await api(r);
    const filed = await c.fileTask({ title: '走手搭流程', acceptanceCriteria: '验收', workflow: 'p' });
    expect(filed).toMatchObject({ workflow: 'p' });
    const bad = await rest(c.fileTask({ title: '走不存在的流程', acceptanceCriteria: '验收', workflow: 'nope' }));
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toContain('流程「nope」不存在');
    expect((await listTasks(db)).map(t => t.workflow)).toEqual(['p']);
  });

  it('提单可带来源（2027-01-01）：指针、链接、合并附言原样记在任务上，回包带链接；链接不合法被拒；不带就是空', async () => {
    const r = repo({ p: doc('p', [INTAKE(), DONE()], { 进件: to('完成') }) });
    const { db, c } = await api(r);
    const external = { ref: 'github:octocat/hello#12', url: 'https://github.com/octocat/hello/issues/12', mergeNote: 'Closes octocat/hello#12' };
    const filed = await c.fileTask({ title: '从 Issue 来', acceptanceCriteria: '验收', workflow: 'p', external });
    expect(filed).toMatchObject({ workflow: 'p', externalUrl: external.url });
    expect(await listTasks(db).then(ts => ts.find(t => t.id === filed.filed))).toMatchObject({
      external_ref: external.ref, external_url: external.url, merge_note: external.mergeNote,
    });
    const bad = await rest(c.fileTask({ title: '坏链接', acceptanceCriteria: '验收', workflow: 'p', external: { url: 'javascript:alert(1)' } }));
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toContain('http');
    const empty = await rest(c.fileTask({ title: '空的来源', acceptanceCriteria: '验收', workflow: 'p', external: {} }));
    expect(empty.status).toBe(400); // 三样都没给＝不要带这个对象
    const plain = await c.fileTask({ title: '手工单', acceptanceCriteria: '验收', workflow: 'p' });
    expect(plain.externalUrl).toBeNull();
    expect(await listTasks(db).then(ts => ts.find(t => t.id === plain.filed)?.external_ref)).toBeNull();
  });

  it('产物：清单不带正文，正文按 id 取', async () => {
    const r = repo({ p: doc('p', [INTAKE(), agent('甲'), DONE()], { 进件: to('甲'), 甲: to('完成') }) });
    const { db, c } = await api(r);
    const t = await createTask(db, '产稿', '验收', 'p');
    await insertArtifact(db, { taskId: t.id, name: '甲稿', kind: 'doc', producer: '甲', content: '正文在这里' });
    const list = (await c.artifacts({ id: t.id })) as { artifacts: { id: number; name: string; size: number; content?: unknown }[] };
    expect(list.artifacts.map(a => [a.name, a.size])).toEqual([['任务单', taskSheetContent('产稿', '验收').length], ['甲稿', 5]]); // 清单第一份是进件自带的任务单
    expect(list.artifacts[1]).not.toHaveProperty('content');
    expect(((await c.artifact({ id: list.artifacts[1].id })) as { content: string }).content).toBe('正文在这里');
    expect((await rest(c.artifact({ id: 999999 }))).status).toBe(400);
  });

  it('进件：可附材料，各成一份产物；坏材料 400 并说人话', async () => {
    const r = repo({ p: doc('p', [INTAKE(), agent('甲'), DONE()], { 进件: to('甲'), 甲: to('完成') }) });
    const { db, c } = await api(r);
    const okRes = await c.fileTask({ title: '做选题', acceptanceCriteria: '两个', workflow: 'p', materials: [{ name: '种子主题', content: 'CDU 选型' }] });
    expect((await listArtifacts(db, okRes.filed)).map(a => [a.name, a.producer])).toEqual([['任务单', '进件'], ['种子主题', '进件']]);
    const dup = await rest(c.fileTask({ title: '重名', acceptanceCriteria: '验收', workflow: 'p', materials: [{ name: '甲', content: '1' }, { name: '甲', content: '2' }] }));
    expect(dup.status).toBe(400);
    expect(JSON.stringify(await dup.json())).toContain('和另一份材料重名');
    expect((await listTasks(db)).length).toBe(1); // 被拦下的没有落库
  });

  it('补交材料：缺材料停下的任务补齐后自动从原节点继续', async () => {
    const r = repo({ p: doc('p', [INTAKE(), agent('甲', { materials: ['种子主题'] }), DONE()], { 进件: to('甲'), 甲: to('完成') }) });
    const { db, c } = await api(r);
    const t = await createTask(db, '做选题', '两个', 'p');
    await engineTick(db, fake(), noAuto, { repoRoot: r });
    expect(await getTask(db, t.id)).toMatchObject({ status: 'awaiting_human', station: '甲' });
    // 入参类型已由 tRPC 给出；这里故意传各种坏形状去测服务层的校验与人话
    const add = async (materials: unknown) => rest(c.addMaterials({ id: t.id, materials: materials as never }));
    expect(((await (await add([])).json()) as { error?: string }).error).toContain('没有要补交的材料');
    expect(((await (await add([{ name: '别的', content: 'x' }])).json()) as { resumed?: boolean }).resumed).toBe(false); // 补的不是缺的那份：只落产物，不继续
    expect(await getTask(db, t.id)).toMatchObject({ status: 'awaiting_human' });
    expect(((await (await add([{ name: '种子主题', content: 'CDU 选型' }])).json()) as { resumed?: boolean }).resumed).toBe(true);
    expect(await getTask(db, t.id)).toMatchObject({ status: 'implementing' });
    expect((await listEvents(db, t.id, 'transition_note')).at(-1)?.payload.note).toContain('补交材料：《种子主题》');
  });

  it('签收：通过、打回必填意见；不在等人时再签被拒', async () => {
    const r = repo({ p: doc('p', [INTAKE(), agent('甲'), human('验收'), DONE()], { 进件: to('甲'), 甲: to('验收'), 验收: to('完成', '甲') }) });
    const { db, c } = await api(r);
    const t = await createTask(db, '签收', '验收', 'p');
    await engineTick(db, fake(), noAuto, { repoRoot: r });
    // 看板「等你拍板」要把人工节点的等人算进去（以前只数老线的 awaiting_merge，手搭流程停在人工节点时仍是 0）
    expect(((await c.stats()) as { awaiting: number }).awaiting).toBe(1);
    const noNote = await rest(c.signoff({ id: t.id, action: 'reject', note: '' }));
    expect(noNote.status).toBe(400);
    expect(((await noNote.json()) as { error: string }).error).toContain('打回必须写意见');
    expect((await rest(c.signoff({ id: t.id, action: 'maybe' as never }))).status).toBe(400);
    const approved = await c.signoff({ id: t.id, action: 'approve' });
    expect(approved).toMatchObject({ task: t.id, outcome: 'approved', station: '完成' });
    expect((await rest(c.signoff({ id: t.id, action: 'approve' }))).status).toBe(400);
  });

  it('保存流程时做项目级检查：模型没绑供应商、命令没登记都拦；修好能存', async () => {
    const r = repo({ p: doc('p', [INTAKE(), DONE()], { 进件: to('完成') }) }, {
      commands: [{ name: '构建', command: 'make' }],
      harnesses: { pi: { providers: { 测试: { baseURL: 'http://127.0.0.1:9', apiKeyEnv: 'X_KEY', models: ['m1'] } } } },
    });
    const { c, base } = await api(r);
    const good = doc('好流程', [INTAKE(), agent('甲'), script('构建'), DONE()], { 进件: to('甲'), 甲: to('构建'), 构建: to('完成', '甲') });
    expect((await post(base, '/api/workflow/validate', good)).status).toBe(200);
    const bad = { ...doc('坏流程', [INTAKE(), agent('甲', { agent: { type: 'inline', name: '甲', model: { id: '没绑定的模型' }, harness: 'pi', mode: 'ask', tools: [] } }), N('构建', 'hardesk.gate.script', { command: '没登记', outputs: ['flow:通过', 'reject:失败'] }), DONE()], good.connections) };
    expect((await post(base, '/api/workflow/validate', bad)).status).toBe(200); // 纯合同校验不看项目
    // 同一份文档存两次：REST 与 tRPC 同走服务层，回包逐字对齐
    const rejected = await rest(c.putWorkflow({ doc: bad as never }));
    expect(rejected.status).toBe(400);
    const errs = ((await rejected.json()) as { errors: string[] }).errors.join('；');
    expect(errs).toContain('没有绑定供应商');
    expect(errs).toContain('没有在项目里登记');
    const put = (body: unknown) => fetch(`${base}/api/workflow`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const saved = await put(good);
    expect(await saved.json()).toMatchObject({ saved: true, name: '好流程' });
    const restRejected = await put(bad);
    expect(restRejected.status).toBe(400);
    expect(((await restRejected.json()) as { errors: string[] }).errors).toEqual((await rejected.json()).errors);
    expect(existsSync(path.join(r, 'workflows', '好流程.json'))).toBe(true);
    expect(existsSync(path.join(r, 'workflows', '坏流程.json'))).toBe(false);
  });

  it('坏流程不从画布消失：清单里标 broken 照样列出，读取带着全部问题返回（能打开来修）；但提单不认它', async () => {
    const r = repo({
      good: doc('好', [INTAKE(), DONE()], { 进件: to('完成') }),
      bad: doc('坏', [INTAKE(), N('检查', 'hardesk.gate.script', { command: '构建', outputs: ['flow:通过', 'reject:失败'] }), DONE()], { 进件: to('检查'), 检查: to('完成') }),
    }, { commands: [{ name: '构建', command: 'make' }] });
    const { c, base } = await api(r);
    const list = await c.workflows() as { workflows: { file: string; broken?: boolean }[] };
    expect(list.workflows.map(w => [w.file, !!w.broken])).toEqual([['bad', true], ['good', false]]);
    const body = await c.workflow({ name: 'bad' }) as { name: string; issues: string[]; edgeKinds: Record<string, unknown> };
    expect(body.name).toBe('坏');
    expect(body.issues).toEqual(['nodes[1]（检查）的「失败」出口没有连线——脚本节点的通过、失败两个出口都要连出去（失败连到要返工的节点）']);
    expect(body.edgeKinds['检查']).toEqual({ '0': { kind: 'flow', label: '通过' }, '1': { kind: 'reject', label: '失败' } });
    expect((await rest(c.fileTask({ title: '提给坏流程', acceptanceCriteria: '验收', workflow: 'bad' }))).status).toBe(400);
    // 画都画不出来的（节点不成形）照旧报错、也不进清单（REST 与 tRPC 两个面同一句人话）
    writeFileSync(path.join(r, 'workflows', '散架.json'), JSON.stringify({ name: '散架', nodes: '不是数组', connections: {} }));
    const restErr = await fetch(`${base}/api/workflow?name=散架`);
    expect(restErr.status).toBe(400);
    const restMsg = ((await restErr.json()) as { error: string }).error;
    const trpcErr = await rest(c.workflow({ name: '散架' }));
    expect(trpcErr.status).toBe(400);
    expect(((await trpcErr.json()) as { error: string }).error).toBe(restMsg);
    const again = await c.workflows() as { workflows: { file: string }[] };
    expect(again.workflows.some(w => w.file === '散架')).toBe(false);
  });
});

describe('工具审批（permission_policy: always_ask）：Agent 申请→停下等人→任务台批准或拒绝→这一步重跑', () => {
  /** bash 设了 always_ask 的实施 Agent：别的内置工具照常放行 */
  const gated = () => agent('甲', { agent: { type: 'inline', name: '甲', model: { id: 'm1' }, harness: 'pi', mode: 'implement',
    tools: [{ type: 'builtin', configs: [{ name: 'bash', permission_policy: { type: 'always_ask' } }] }] } });
  const line = () => repo({ p: doc('p', [INTAKE(), gated(), DONE()], { 进件: to('甲'), 甲: to('完成') }) });
  const askTool = (tool: string, reason = '要跑测试'): AgentNodeRun => ({ outcome: { kind: 'ask_tool', tool, reason }, usage: { input: 0, output: 0 } });
  /** 第一次申请 bash，之后交付 */
  const asker = (seen: AgentNodeArgs[]) => fake({ runAgentNode: async (a: AgentNodeArgs) => { seen.push(a); return seen.length === 1 ? askTool('bash') : ok([docArt('甲稿')]); } });

  it('申请：停下等人（工具待批），等人期间不重跑；批准后节点带着那一个工具重跑并交付；用掉就失效', async () => {
    const r = line();
    const db = await openDb(':memory:');
    const t = await createTask(db, '要跑测试', '验收', 'p');
    const seen: AgentNodeArgs[] = [];
    const adapter = asker(seen);
    await engineTick(db, adapter, noAuto, { repoRoot: r });
    expect(await getTask(db, t.id)).toMatchObject({ status: 'awaiting_human', station: '甲' });
    expect(await holdOf(db, t.id)).toMatchObject({ kind: 'tool_approval', station: '甲', tool: 'bash', reason: '要跑测试' });
    expect(await pendingToolGrant(db, t.id, '甲')).toBeNull(); // 人还没批：什么都不放行
    await engineTick(db, adapter, noAuto, { repoRoot: r });
    expect(seen).toHaveLength(1); // 等人期间不自己重跑
    expect(seen[0]!.grantedTool).toBeNull();
    expect((await resolveToolApproval(db, t.id, 'approve', '', r)).outcome).toBe('approved');
    expect(await getTask(db, t.id)).toMatchObject({ status: 'implementing', station: '甲' });
    expect(await pendingToolGrant(db, t.id, '甲')).toBe('bash');
    expect((await listEvents(db, t.id, 'tool_approval')).map(e => e.payload)).toEqual([{ station: '甲', tool: 'bash', decision: 'approve' }]);
    await engineTick(db, adapter, noAuto, { repoRoot: r });
    expect(seen).toHaveLength(2);
    expect(seen[1]!.grantedTool).toBe('bash');
    expect(await getTask(db, t.id)).toMatchObject({ status: 'completed' });
    // 这一步交付完，这次批准就用掉了：同一节点再跑（比如被下游退回来）不再带着它
    expect(await pendingToolGrant(db, t.id, '甲')).toBeNull();
  });

  it('拒绝：可以带一句说明，作为《人工说明》交给这一步；节点不带那个工具重跑', async () => {
    const r = line();
    const db = await openDb(':memory:');
    const t = await createTask(db, '不许跑测试', '验收', 'p');
    const seen: AgentNodeArgs[] = [];
    const adapter = asker(seen);
    await engineTick(db, adapter, noAuto, { repoRoot: r });
    expect((await resolveToolApproval(db, t.id, 'reject', '别跑命令，按文档写', r)).outcome).toBe('rejected');
    expect(await pendingToolGrant(db, t.id, '甲')).toBeNull();
    await engineTick(db, adapter, noAuto, { repoRoot: r });
    expect(seen[1]!.grantedTool).toBeNull();
    expect(seen[1]!.humanNotes.map(n => [n.name, n.content])).toEqual([['人工说明', '未批准使用工具「bash」：别跑命令，按文档写']]);
    expect(await getTask(db, t.id)).toMatchObject({ status: 'completed' });
    expect((await listEvents(db, t.id, 'tool_approval')).map(e => e.payload.decision)).toEqual(['reject']);
  });

  it('不在「工具待批」上不能审批：执行中、停在别的停下等人（如提问）都人话拒，状态不动', async () => {
    const r = line();
    const db = await openDb(':memory:');
    const t = await createTask(db, '先问一句', '验收', 'p');
    await expect(resolveToolApproval(db, t.id, 'approve', '', r)).rejects.toThrow(/只有「等人」状态可以审批工具/);
    const seen: AgentNodeArgs[] = [];
    const asking = fake({ runAgentNode: async (a: AgentNodeArgs) => { seen.push(a); return { outcome: { kind: 'ask', question: '先确认目录？' }, usage: { input: 0, output: 0 } }; } });
    await engineTick(db, asking, noAuto, { repoRoot: r });
    expect(await getTask(db, t.id)).toMatchObject({ status: 'awaiting_human', station: '甲' });
    await expect(resolveToolApproval(db, t.id, 'approve', '', r)).rejects.toThrow(/当前停下的原因不是工具待批（ask）/);
    expect(await getTask(db, t.id)).toMatchObject({ status: 'awaiting_human', station: '甲' });
    expect(await listEvents(db, t.id, 'tool_approval')).toEqual([]);
  });
});

describe('自定义工具：Agent 发起调用→停下等人执行并回传→节点带着结果重跑', () => {
  const line = () => repo({ p: doc('p', [INTAKE(), agent('甲'), DONE()], { 进件: to('甲'), 甲: to('完成') }) });
  const call = (tool: string, input: Record<string, unknown>): AgentNodeRun => ({ outcome: { kind: 'custom_tool', tool, input }, usage: { input: 0, output: 0 } });

  it('请求：停下等人回传（等待期间不重跑）；人回传结果后节点带着《工具结果·X》重跑并交付', async () => {
    const r = line();
    const db = await openDb(':memory:');
    const t = await createTask(db, '查个库存', '验收', 'p');
    const seen: AgentNodeArgs[] = [];
    const adapter = fake({ runAgentNode: async (a: AgentNodeArgs) => { seen.push(a); return seen.length === 1 ? call('查库存', { sku: 'A-1' }) : ok([docArt('甲稿')]); } });
    await engineTick(db, adapter, noAuto, { repoRoot: r });
    expect(await getTask(db, t.id)).toMatchObject({ status: 'awaiting_human', station: '甲' });
    expect(await holdOf(db, t.id)).toMatchObject({ kind: 'custom_tool', station: '甲', tool: '查库存', input: { sku: 'A-1' } });
    await engineTick(db, adapter, noAuto, { repoRoot: r });
    expect(seen).toHaveLength(1); // 等人回传期间不自己重跑
    const back = await resolveCustomToolResult(db, t.id, '查库存', 'A-1 现货 12 件');
    expect(back.task.status).toBe('implementing');
    await engineTick(db, adapter, noAuto, { repoRoot: r });
    expect(seen).toHaveLength(2);
    expect(seen[1]!.toolResults.map(x => [x.name, x.kind, x.content])).toEqual([['工具结果·查库存', 'log', 'A-1 现货 12 件']]);
    expect(await getTask(db, t.id)).toMatchObject({ status: 'completed' });
    expect((await listArtifacts(db, t.id)).map(a => a.name)).toContain('工具结果·查库存');
  });

  it('回传的工具名要对得上这次等的那一个；不在等人时回传被拒；状态都不动', async () => {
    const r = line();
    const db = await openDb(':memory:');
    const t = await createTask(db, '查个库存', '验收', 'p');
    await expect(resolveCustomToolResult(db, t.id, '查库存', 'x')).rejects.toThrow(/只有「等人」状态/);
    const adapter = fake({ runAgentNode: async () => call('查库存', {}) });
    await engineTick(db, adapter, noAuto, { repoRoot: r });
    await expect(resolveCustomToolResult(db, t.id, '查物流', 'x')).rejects.toThrow(/这次等待回传的是「甲」请求的「查库存」，不是「查物流」/);
    expect(await getTask(db, t.id)).toMatchObject({ status: 'awaiting_human', station: '甲' });
    expect((await listArtifacts(db, t.id)).map(a => a.name)).not.toContain('工具结果·查物流');
  });

  it('停下的原因是别的（如提问）时回传被拒', async () => {
    const r = line();
    const db = await openDb(':memory:');
    const t = await createTask(db, '先问一句', '验收', 'p');
    const asking = fake({ runAgentNode: async () => ({ outcome: { kind: 'ask', question: '？' }, usage: { input: 0, output: 0 } }) });
    await engineTick(db, asking, noAuto, { repoRoot: r });
    await expect(resolveCustomToolResult(db, t.id, '查库存', 'x')).rejects.toThrow(/当前停下的原因不是等待自定义工具的结果（ask）/);
  });
});

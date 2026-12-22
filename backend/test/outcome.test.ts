// 验收目标闸（2026-12-22 丁档，规格 08「验收目标」）：假执行器全覆盖——夹具照 pipeline.test.ts 与
// node-sessions.test.ts。钉住的行为：没带目标直接放行；结论路由（satisfied→出口 0、needs_revision→
// 出口 1 且《验收结论》作为返工材料）；额度用完停下等人（outcome_unmet，行改记 max_iterations_reached）；
// 评估没跑成/被打断停下等人（outcome_failed，不占额度）；提单冻结评估者；流程没有闸或评估者不行 400 人话。
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb, getTask, listArtifacts, listEvents, type DB } from '../db.js';
import { createTask, engineTick, resumeTask, type EngineAdapter, type TickPolicy } from '../engine.js';
import { latestNodeSession, listSessionEvents } from '../sessions.js';
import { listOutcomeEvaluations, parseOutcomeVerdictDoc, runOutcomeStep } from '../outcome.js';
import { archiveLibraryAgent, saveLibraryAgent } from '../agents-library.js';
import { freezeOutcome, outcomeInputSchema, outcomeOf, type FrozenOutcome } from '../../shared/schemas/outcome.js';
import { collectWorkflowIssues, outcomeVerdictName, parseWorkflowDoc, type WorkflowNode } from '../workflow.js';
import { writeTestProject } from './project-fixture.js';
import { callerOf, createTestServer, rest } from './serve-fixture.js';
import { shutdownPool } from '../db/pg.js';

const tmps: string[] = [];
const servers: Server[] = [];
afterEach(() => {
  for (const t of tmps.splice(0)) { try { rmSync(t, { recursive: true, force: true }); } catch { /* 锁容忍 */ } }
});
afterAll(async () => {
  for (const s of servers.splice(0)) await new Promise<void>(resolve => s.close(() => resolve()));
  await shutdownPool();
});

const PROJECT = { harnesses: { pi: { providers: { 测试: { apiKeyEnv: 'TEST_KEY', baseURL: 'http://127.0.0.1:9/v1', models: ['m1'] } } } } };

function repo(files: Record<string, unknown>): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'hardesk-outcome-'));
  tmps.push(dir);
  mkdirSync(path.join(dir, '.git'));
  mkdirSync(path.join(dir, 'workflows'));
  for (const [name, doc] of Object.entries(files)) writeFileSync(path.join(dir, 'workflows', `${name}.json`), JSON.stringify(doc));
  writeTestProject(dir, PROJECT);
  return dir;
}

const N = (name: string, type: string, parameters: Record<string, unknown> = {}) => ({ name, type, typeVersion: 1, position: [0, 0] as [number, number], parameters });
const INTAKE = () => N('进件', 'hardesk.station.intake');
const DONE = () => N('完成', 'hardesk.station.done');
/** 甲：不带工具的执行 Agent（交一份文档《甲稿》），问 key 恒走这条 */
const inlineAgent = { type: 'inline', name: '甲', model: { id: 'm1' }, harness: 'pi', mode: 'ask', tools: [] };
const AGENT = () => N('甲', 'hardesk.station.agent', { instruction: '做 甲', delivers: [{ name: '甲稿', kind: 'doc' }], agent: inlineAgent });
/** 验收目标闸：声明通过／打回两个出口（打回连回甲） */
const GATE = (name = '验收闸') => N(name, 'hardesk.gate.outcome', { outputs: ['flow:通过', 'reject:打回'] });
const to = (...names: string[]) => ({ main: names.map(node => [{ node, type: 'main', index: 0 }]) });
const doc = (name: string, nodes: WorkflowNode[], connections: Record<string, unknown>) => ({ name, nodes, connections });

/** 带验收目标闸的标准流程：进件 → 甲 → 验收闸 →（通过）完成／（打回）甲 */
function gateRepo(): string {
  return repo({ p: doc('p', [INTAKE(), AGENT(), GATE(), DONE()], { 进件: to('甲'), 甲: to('验收闸'), 验收闸: to('完成', '甲') }) });
}

/** 库里的评估者（提单冻结用）：最小合法定义（存库形状里可省的字段都已补齐） */
const evaluatorAgent = {
  id: 'eva-1', name: '评估者', description: '', metadata: {}, model: { id: 'm1', params: {} },
  harness: 'pi' as const, mode: 'auto' as const, tools: [], system: '', skills: [], memory: [], limits: {}, version: 1,
};

const frozen = (over: Partial<{ maxIterations: number; rubric: string }> = {}): FrozenOutcome =>
  freezeOutcome(
    {
      description: '写一份稿子，正文提到海豚',
      rubric: over.rubric ?? '稿子存在；正文提到海豚',
      maxIterations: over.maxIterations ?? 3,
      evaluator: { id: evaluatorAgent.id, version: 1 },
    },
    { id: evaluatorAgent.id, version: 1, agent: evaluatorAgent },
  );

const noAuto: TickPolicy = { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 1 };
const ok = (artifacts: { name: string; content?: string }[]): { outcome: { kind: string; outlet: string | null; summary: string; artifacts: unknown }; usage: { input: number; output: number } } =>
  ({ outcome: { kind: 'deliver', outlet: null, summary: '好了', artifacts }, usage: { input: 10, output: 5 } });
const docArt = (name: string, content = `${name} 正文`) => ({ name, content });
const verdictDoc = (verdict: string, summary = '结论', gaps: string[] = []) =>
  ({ name: outcomeVerdictName('验收闸'), content: JSON.stringify({ verdict, summary, checks: [{ item: '稿子提到海豚', passed: verdict === 'satisfied', evidence: '稿.md' }], gaps }) });
const holdOf = async (db: DB, id: string) => (await listEvents(db, id, 'hold')).at(-1)?.payload;
const isEvaluator = (a: { node: WorkflowNode }) => String((a.node.parameters as Record<string, unknown>).instruction ?? '').includes('独立评估者');

/** 假执行器：甲交《甲稿》；评估者的结论由脚本决定（每次调用弹一个）。
 *  verdict=标准结论；fail=执行器没跑完；interrupt=被打断；rawText=交一段不是合法结论的正文。 */
type EvalScript = { verdict: string; summary?: string; gaps?: string[] } | { fail: string } | { interrupt: true } | { rawText: string };
function fakeWithVerdicts(scripts: EvalScript[], seen: { runs: { node: string; rework: unknown; agent: unknown }[] } = { runs: [] }): EngineAdapter {
  const queue = [...scripts];
  return {
    prepareWorktree: async () => '/wt/task',
    taskDiff: async () => 'diff',
    runSelfCheck: async () => ({ passed: true, detail: '绿' }),
    runRerun: async () => ({ passed: true, detail: '绿' }),
    unmergedChanges: async () => false,
    runAgentNode: async (a: Parameters<NonNullable<EngineAdapter['runAgentNode']>>[0], agent: unknown) => {
      seen.runs.push({ node: a.node.name, rework: a.rework, agent });
      if (isEvaluator(a)) {
        const next = queue.shift();
        if (!next) throw new Error('评估脚本用完了');
        if ('fail' in next) return { outcome: { kind: 'failed', reason: next.fail }, usage: { input: 1, output: 1 } } as never;
        if ('interrupt' in next) return { outcome: { kind: 'interrupted' }, usage: { input: 1, output: 1 } } as never;
        if ('rawText' in next) return ok([{ name: outcomeVerdictName('验收闸'), content: next.rawText }]) as never;
        return ok([verdictDoc(next.verdict, next.summary, next.gaps)]) as never;
      }
      return ok([docArt('甲稿')]) as never;
    },
  } as unknown as EngineAdapter;
}

describe('验收目标闸：引擎路由', () => {
  it('任务没带验收目标：闸直接放行，不叫评估者、不落评估档案', async () => {
    const r = gateRepo();
    const db = await openDb(':memory:');
    const t = await createTask(db, '没带目标', '做完', 'p');
    const seen = { runs: [] as { node: string; rework: unknown; agent: unknown }[] };
    await engineTick(db, fakeWithVerdicts([], seen), noAuto, { repoRoot: r });
    expect(await getTask(db, t.id)).toMatchObject({ status: 'completed', station: '完成' });
    expect(seen.runs.map(x => x.node)).toEqual(['甲']); // 评估者没被叫
    expect(await listOutcomeEvaluations(db, t.id)).toEqual([]);
  });

  it('评估达标（satisfied）：走出口 0 收官；评估行、产物《验收结论》、user.define_outcome 与两个 span 事件都在；评估会话 idle', async () => {
    const r = gateRepo();
    const db = await openDb(':memory:');
    const t = await createTask(db, '一次达标', '做完', 'p', [], undefined, frozen() as unknown as Record<string, unknown>);
    const seen = { runs: [] as { node: string; rework: unknown; agent: unknown }[] };
    await engineTick(db, fakeWithVerdicts([{ verdict: 'satisfied', summary: '达标了' }], seen), noAuto, { repoRoot: r });
    expect(await getTask(db, t.id)).toMatchObject({ status: 'completed', station: '完成' });
    // 评估者是冻结定义的强制只读版：mode=ask、只带内置工具集
    const evalRun = seen.runs.find(x => x.node === '验收闸')!;
    expect(evalRun.agent).toMatchObject({ mode: 'ask', tools: [{ type: 'builtin' }], id: 'eva-1' });
    // 档案与产物
    const evals = await listOutcomeEvaluations(db, t.id);
    expect(evals).toHaveLength(1);
    expect(evals[0]).toMatchObject({ iteration: 1, verdict: 'satisfied', summary: '达标了', gaps: [] });
    expect(evals[0]!.artifactId).not.toBeNull();
    expect((await listArtifacts(db, t.id)).filter(a => a.name === outcomeVerdictName('验收闸'))).toHaveLength(1);
    // 会话：目标下发（平台代发＝插入即已处理）、开始/结束进度、收口 idle
    const s = (await latestNodeSession(db, t.id, '验收闸'))!;
    expect(s).toMatchObject({ kind: 'node', status: 'idle', stop_reason: { type: 'end_turn' } });
    const { events } = await listSessionEvents(db, s.id, {});
    const define = events.find(e => e.name === 'user.define_outcome')!;
    expect(define).toBeTruthy();
    expect(define.processed_at).not.toBeNull();
    expect(define.payload).toEqual({ description: '写一份稿子，正文提到海豚', rubric: '稿子存在；正文提到海豚' });
    expect(events.find(e => e.name === 'span.outcome_evaluation_start')?.payload).toMatchObject({ iteration: 1, station: '验收闸' });
    expect(events.find(e => e.name === 'span.outcome_evaluation_end')?.payload).toMatchObject({ iteration: 1, verdict: 'satisfied', summary: '达标了' });
    // 人看的事件备注也有一条
    const notes = (await listEvents(db, t.id, 'transition_note')).map(e => String(e.payload?.note));
    expect(notes.some(n => n.includes('验收目标第 1 次评估：达标'))).toBe(true);
  });

  it('结论 needs_revision：沿驳回出口回到执行节点；《验收结论》作为返工材料带回；重评达标后收官；评估次数 +1', async () => {
    const r = gateRepo();
    const db = await openDb(':memory:');
    const t = await createTask(db, '打回一次', '做完', 'p', [], undefined, frozen({ maxIterations: 3 }) as unknown as Record<string, unknown>);
    const seen = { runs: [] as { node: string; rework: unknown; agent: unknown }[] };
    await engineTick(db, fakeWithVerdicts([{ verdict: 'needs_revision', summary: '没提海豚', gaps: ['稿.md 没提海豚，要求正文提到'] }, { verdict: 'satisfied', summary: '补上了' }], seen), noAuto, { repoRoot: r });
    expect(await getTask(db, t.id)).toMatchObject({ status: 'completed' });
    const evals = await listOutcomeEvaluations(db, t.id);
    expect(evals.map(e => [e.iteration, e.verdict])).toEqual([[1, 'needs_revision'], [2, 'satisfied']]);
    expect(evals[0]!.gaps).toEqual(['稿.md 没提海豚，要求正文提到']);
    // 甲第二次跑时收到了《验收结论》作为返工材料（from=验收闸）
    const secondRun = seen.runs.filter(x => x.node === '甲')[1]!;
    const rework = secondRun.rework as { from: string; materials: { name: string; content: string }[] } | null;
    expect(rework?.from).toBe('验收闸');
    expect(rework?.materials?.[0]).toMatchObject({ name: outcomeVerdictName('验收闸') });
    expect(String(rework?.materials?.[0]?.content)).toContain('needs_revision');
  });

  it('修订额度用完：停下等人 outcome_unmet，最后一行 verdict 改记 max_iterations_reached', async () => {
    const r = gateRepo();
    const db = await openDb(':memory:');
    const t = await createTask(db, '额度用完', '做完', 'p', [], undefined, frozen({ maxIterations: 1 }) as unknown as Record<string, unknown>);
    const seen = { runs: [] as { node: string; rework: unknown; agent: unknown }[] };
    await engineTick(db, fakeWithVerdicts([{ verdict: 'needs_revision', summary: '还是不行', gaps: ['缺 A'] }], seen), noAuto, { repoRoot: r });
    expect(await getTask(db, t.id)).toMatchObject({ status: 'awaiting_human', station: '验收闸' });
    expect(await holdOf(db, t.id)).toMatchObject({ kind: 'outcome_unmet' });
    const evals = await listOutcomeEvaluations(db, t.id);
    expect(evals).toHaveLength(1);
    expect(evals[0]).toMatchObject({ iteration: 1, verdict: 'max_iterations_reached', summary: '还是不行' });
    const hold = await holdOf(db, t.id);
    expect(String(hold?.reason)).toContain('共评了 1 次');
    expect(String(hold?.reason)).toContain('缺 A');
  });

  it('评估者没跑成：停下等人 outcome_failed、verdict failed、不占额度；点「继续」后这一闸重跑（第几次不变）', async () => {
    const r = gateRepo();
    const db = await openDb(':memory:');
    const t = await createTask(db, '评估炸了', '做完', 'p', [], undefined, frozen() as unknown as Record<string, unknown>);
    await engineTick(db, fakeWithVerdicts([{ fail: '模型调用未完成' }]), noAuto, { repoRoot: r });
    expect(await getTask(db, t.id)).toMatchObject({ status: 'awaiting_human', station: '验收闸' });
    expect(await holdOf(db, t.id)).toMatchObject({ kind: 'outcome_failed' });
    expect(await listOutcomeEvaluations(db, t.id)).toEqual([expect.objectContaining({ iteration: 1, verdict: 'failed' })]);
    // 继续：重跑这一闸，失败的没占额度——重评仍是第 1 次，达标收官
    await resumeTask(db, r, t.id, '');
    await engineTick(db, fakeWithVerdicts([{ verdict: 'satisfied', summary: '这回行了' }]), noAuto, { repoRoot: r });
    expect(await getTask(db, t.id)).toMatchObject({ status: 'completed' });
    const evals = await listOutcomeEvaluations(db, t.id);
    expect(evals.map(e => [e.iteration, e.verdict])).toEqual([[1, 'failed'], [1, 'satisfied']]);
  });

  it('评估被人打断：verdict interrupted、停下等人（outcome_failed），原因写明是被打断', async () => {
    const r = gateRepo();
    const db = await openDb(':memory:');
    const t = await createTask(db, '评估被打断', '做完', 'p', [], undefined, frozen() as unknown as Record<string, unknown>);
    await engineTick(db, fakeWithVerdicts([{ interrupt: true }]), noAuto, { repoRoot: r });
    expect(await getTask(db, t.id)).toMatchObject({ status: 'awaiting_human', station: '验收闸' });
    const hold = await holdOf(db, t.id);
    expect(hold).toMatchObject({ kind: 'outcome_failed' });
    expect(String(hold?.reason)).toContain('被人打断');
    expect(await listOutcomeEvaluations(db, t.id)).toEqual([expect.objectContaining({ iteration: 1, verdict: 'interrupted' })]);
  });

  it('评估者交的《验收结论》解析不出结论：按评估失败处理（不占额度，产物留着当证据）', async () => {
    const r = gateRepo();
    const db = await openDb(':memory:');
    const t = await createTask(db, '结论不是JSON', '做完', 'p', [], undefined, frozen() as unknown as Record<string, unknown>);
    const adapter = fakeWithVerdicts([{ rawText: '我觉得写得挺好，应该算过了。' }]);
    await engineTick(db, adapter, noAuto, { repoRoot: r });
    expect(await getTask(db, t.id)).toMatchObject({ status: 'awaiting_human', station: '验收闸' });
    expect(await holdOf(db, t.id)).toMatchObject({ kind: 'outcome_failed' });
    expect(await listOutcomeEvaluations(db, t.id)).toEqual([expect.objectContaining({ verdict: 'failed' })]);
    expect((await listArtifacts(db, t.id)).some(a => a.name === outcomeVerdictName('验收闸'))).toBe(true); // 证据还在
  });
});

describe('验收目标闸：结论解析（宽容取正文里第一个 {…}）', () => {
  it('包在文字与代码块里都认；verdict 不认识、坏 JSON、没有对象都＝null', () => {
    const good = parseOutcomeVerdictDoc('结论如下：\n```json\n{"verdict":"needs_revision","summary":"缺","gaps":["g1"]}\n```\n以上');
    expect(good).toEqual({ verdict: 'needs_revision', summary: '缺', gaps: ['g1'] });
    expect(parseOutcomeVerdictDoc('{"verdict":"satisfied","summary":"ok"}')).toEqual({ verdict: 'satisfied', summary: 'ok', gaps: [] });
    expect(parseOutcomeVerdictDoc('{"verdict":"failed","summary":"x"}')).toBeNull(); // 引擎不路由的结论
    expect(parseOutcomeVerdictDoc('{"verdict":"satisfied" broken')).toBeNull();
    expect(parseOutcomeVerdictDoc('没有对象')).toBeNull();
    expect(parseOutcomeVerdictDoc('{"summary":"gaps 缺了也行","verdict":"needs_revision"}')).toMatchObject({ gaps: [] });
  });
});

describe('验收目标闸：提单（fileTask）', () => {
  async function api(files: Record<string, unknown>) {
    const r = repo(files);
    const db = await openDb(':memory:');
    const s = await createTestServer({ db, cfg: { repoRoot: r, baseBranch: 'master', checks: [] }, policy: noAuto, overrides: {} });
    servers.push(s);
    await new Promise<void>(resolve => s.listen(0, '127.0.0.1', () => resolve()));
    return { repoRoot: r, db, c: callerOf(s) };
  }
  const withGate = () => doc('p', [INTAKE(), AGENT(), GATE(), DONE()], { 进件: to('甲'), 甲: to('验收闸'), 验收闸: to('完成', '甲') });
  const withoutGate = () => doc('nogate', [INTAKE(), AGENT(), DONE()], { 进件: to('甲'), 甲: to('完成') });

  it('带验收目标提单：评估者钉版冻结进 tasks.outcome——之后改库不影响这张单', async () => {
    const r = repo({ p: withGate() });
    const { repoRoot, db, c } = await api({ p: withGate() });
    await saveLibraryAgent({ repoRoot, db, patch: { id: 'eva-1', name: '评估者', model: { id: 'm1' }, harness: 'pi', mode: 'auto' }, actor: 't', via: 'test' });
    const filed = await c.fileTask({
      title: '带验收目标', acceptanceCriteria: '验收', workflow: 'p',
      outcome: { description: '写稿', rubric: '有稿', evaluator: { id: 'eva-1' } },
    });
    const first = outcomeOf(await getTask(db, filed.filed));
    expect(first).toMatchObject({ description: '写稿', rubric: '有稿', maxIterations: 3, evaluator: { id: 'eva-1', version: 1 } });
    expect((first!.evaluator.agent as { name: string }).name).toBe('评估者');
    // 库里升了一版（名字改了）：在跑的单还认提单那一刻的快照
    await saveLibraryAgent({ repoRoot, db, patch: { id: 'eva-1', name: '评估者二号', model: { id: 'm1' }, harness: 'pi', mode: 'auto' }, actor: 't', via: 'test' });
    const again = outcomeOf(await getTask(db, filed.filed));
    expect(again!.evaluator.version).toBe(1);
    expect((again!.evaluator.agent as { name: string }).name).toBe('评估者');
  });

  it('流程里没有验收目标闸：400 人话（验收目标无处检查）；评估者已归档／钉的版本不存在也被拦', async () => {
    const { repoRoot, db, c } = await api({ p: withGate(), nogate: withoutGate() });
    await saveLibraryAgent({ repoRoot, db, patch: { id: 'eva-1', name: '评估者', model: { id: 'm1' }, harness: 'pi', mode: 'auto' }, actor: 't', via: 'test' });
    const noGate = await rest(c.fileTask({
      title: '没有闸', acceptanceCriteria: '验收', workflow: 'nogate',
      outcome: { description: '写稿', rubric: '有稿', evaluator: { id: 'eva-1' } },
    }));
    expect(noGate.status).toBe(400);
    expect(((await noGate.json()) as { error: string }).error).toContain('没有验收目标闸');
    const archived = await rest(c.fileTask({
      title: '评估者归档了', acceptanceCriteria: '验收', workflow: 'p',
      outcome: { description: '写稿', rubric: '有稿', evaluator: { id: 'eva-1' } },
    }));
    expect(archived.status).toBe(200); // 还没归档：先让这张过，下一张再归档
    await archiveLibraryAgent({ repoRoot, db, id: 'eva-1', actor: 't', via: 'test' });
    const after = await rest(c.fileTask({
      title: '评估者归档了', acceptanceCriteria: '验收', workflow: 'p',
      outcome: { description: '写稿', rubric: '有稿', evaluator: { id: 'eva-1' } },
    }));
    expect(after.status).toBeGreaterThanOrEqual(400);
    expect(((await after.json()) as { error: string }).error).toContain('已归档');
    const missing = await rest(c.fileTask({
      title: '版本不存在', acceptanceCriteria: '验收', workflow: 'p',
      outcome: { description: '写稿', rubric: '有稿', evaluator: { id: 'eva-1', version: 9 } },
    }));
    expect(missing.status).toBeGreaterThanOrEqual(400);
    expect(((await missing.json()) as { error: string }).error).toContain('第 9 版');
  });

  it('outcomeGet：冻结的验收目标与历次评估（带《验收结论》产物 id）', async () => {
    const { repoRoot, db, c } = await api({ p: withGate() });
    await saveLibraryAgent({ repoRoot, db, patch: { id: 'eva-1', name: '评估者', model: { id: 'm1' }, harness: 'pi', mode: 'auto' }, actor: 't', via: 'test' });
    const filed = await c.fileTask({
      title: '查档案', acceptanceCriteria: '验收', workflow: 'p',
      outcome: { description: '写稿', rubric: '有稿', maxIterations: 2, evaluator: { id: 'eva-1' } },
    });
    await engineTick(db, fakeWithVerdicts([{ verdict: 'satisfied', summary: '达标' }]), noAuto, { repoRoot });
    const view = (await c.outcomeGet({ id: filed.filed })) as {
      outcome: FrozenOutcome | null;
      evaluations: { iteration: number; verdict: string; artifactId: number | null }[];
    };
    expect(view.outcome).toMatchObject({ description: '写稿', maxIterations: 2, evaluator: { id: 'eva-1', version: 1 } });
    expect(view.evaluations).toEqual([expect.objectContaining({ iteration: 1, verdict: 'satisfied', artifactId: expect.any(Number) })]);
    // 没带目标的任务：outcome=null、评估空
    const plain = await c.fileTask({ title: '没带目标', acceptanceCriteria: '验收', workflow: 'p' });
    expect((await c.outcomeGet({ id: plain.filed })) ).toMatchObject({ outcome: null, evaluations: [] });
  });
});

describe('验收目标闸：入参 schema（shared）', () => {
  it('修订上限 1–20；交付要求与评分标准非空；缺省上限在冻结时补 3', () => {
    const bad = (outcome: unknown) => outcomeInputSchema.safeParse(outcome).success;
    expect(bad({ description: 'a', rubric: 'b', maxIterations: 0, evaluator: { id: 'x' } })).toBe(false);
    expect(bad({ description: 'a', rubric: 'b', maxIterations: 21, evaluator: { id: 'x' } })).toBe(false);
    expect(bad({ description: ' ', rubric: 'b', evaluator: { id: 'x' } })).toBe(false);
    expect(bad({ description: 'a', rubric: '', evaluator: { id: 'x' } })).toBe(false);
    expect(bad({ description: 'a', rubric: 'b' })).toBe(false); // 评估者必点名
    expect(bad({ description: 'a', rubric: 'b', maxIterations: 20, evaluator: { id: 'x', version: 2 } })).toBe(true);
    const f = freezeOutcome({ description: 'a', rubric: 'b', evaluator: { id: 'x' } }, { id: 'x', version: 4, agent: evaluatorAgent });
    expect(f).toMatchObject({ maxIterations: 3, evaluator: { id: 'x', version: 4 } });
    expect(outcomeOf({ outcome: null })).toBeNull();
    expect(outcomeOf({ outcome: { junk: true } })).toBeNull();
    expect(outcomeOf({})).toBeNull();
  });
});

describe('验收目标闸：runOutcomeStep 直调（不经引擎的路由分支）', () => {
  it('冻结的评估者定义解析不了：停下等人 outcome_failed、不落档案、不叫执行器', async () => {
    const r = gateRepo();
    const db = await openDb(':memory:');
    const t = await createTask(db, '评估者坏了', '做完', 'p', [], undefined, {
      description: 'a', rubric: 'b', maxIterations: 3, evaluator: { id: 'x', version: 1, agent: { junk: true } },
    } as unknown as Record<string, unknown>);
    const task = (await getTask(db, t.id))!;
    const parsed = parseWorkflowDoc(JSON.parse(JSON.stringify(doc('p', [INTAKE(), AGENT(), GATE(), DONE()], { 进件: to('甲'), 甲: to('验收闸'), 验收闸: to('完成', '甲') }))));
    const gateNode = parsed.nodes.find(n => n.type === 'hardesk.gate.outcome')!;
    const res = await runOutcomeStep({ db, task, doc: parsed, node: gateNode, run: async () => { throw new Error('不该被调'); } });
    expect(res.held).toBe(true);
    expect(await holdOf(db, t.id)).toMatchObject({ kind: 'outcome_failed' });
    expect(await listOutcomeEvaluations(db, t.id)).toEqual([]);
  });
});

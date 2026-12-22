// 评测与自迭代（2026-12-22 丁档，规格 08）：服务层行为逐条钉住。执行器与评分者全用注入的假件（不依赖真模型）——
// 评测集的版本只在工作内容变了时 +1、删除连带运行；确定性核对的包含/序列判定与「无法判定」；
// AI 评分的宽容解析与逐条 passed/score 合成；汇总与对比（退化/修复、跨集 400）；自迭代全流程（baseline→分析→回测，
// 坏 JSON 整轮 failed 带人话）；草稿（候选定义只换 system）；接口权限（成员能读不能存）。
import { describe, it, expect, afterEach, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { openDb } from '../db.js';
import { shutdownPool } from '../db/pg.js';
import { saveLibraryAgent } from '../agents-library.js';
import { AccessError, makeIdentity, type Identity, type Viewer } from '../auth.js';
import { createHardeskServer, testAppRouterOf } from '../serve.js';
import { rest } from './serve-fixture.js';
import { readyArConfig } from './ar-config-fixture.js';
import { writeTestProject } from './project-fixture.js';
import {
  evalSetList, evalSetGet, evalSetSave, evalSetDelete, evalRunStart, evalRunGet, evalRunAbort,
  evalCompareRuns, iterateStart, iterateGet, evalDraft, parseLooseJson, evalCasePrompt, type EvalsIo, type EvalCaseResult,
} from '../evals.js';
import type { EvalCase } from '../../shared/schemas/evals.js';
import type { AgentDefinition } from '../../shared/schemas/agentDef.js';

const tmps: string[] = [];
afterEach(() => { for (const t of tmps.splice(0)) { try { rmSync(t, { recursive: true, force: true }); } catch { /* 容忍残留 */ } } });
afterAll(async () => { await shutdownPool(); });

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function makeIo(): Promise<EvalsIo> {
  const db = await openDb(':memory:');
  const repoRoot = mkdtempSync(path.join(tmpdir(), 'hardesk-evals-'));
  tmps.push(repoRoot);
  writeTestProject(repoRoot); // 供应商配置（agents-library 保存时要核对模型绑了谁）
  return { db, repoRoot, projectKey: db.schema };
}

/** 库里放一份 Agent（走真保存道：文件+版本快照都在），返回它的版本号 */
async function putAgent(io: EvalsIo, id: string, system: string): Promise<number> {
  const { agent } = await saveLibraryAgent({
    repoRoot: io.repoRoot, db: io.db, actor: 'test', via: 'test',
    patch: { id, name: `测试Agent·${id}`, description: '', metadata: {}, model: { id: 'glm-5.4' }, harness: 'pi', mode: 'auto', tools: [], system, skills: [], memory: [], limits: {} },
  });
  return agent.version;
}

/** 按调用顺序回脚本里每一条（跑完脚本体后重复最后一条；工具轨迹缺省空、用量缺省 10/5），记下每次的 query/位次 */
function scriptedCases(script: Array<{ response: string; toolTrace?: string[] }>) {
  const calls: Array<{ query: string; index: number }> = [];
  let n = 0;
  const run = async (_def: unknown, query: string, meta: { index: number }) => {
    calls.push({ query, index: meta.index });
    const step = script[Math.min(n, script.length - 1)];
    n += 1;
    return { response: step!.response, toolTrace: step!.toolTrace ?? [], usage: { input: 10, output: 5 } };
  };
  return { runCase: run as NonNullable<EvalsIo['runCase']>, calls };
}

/** 评分者/分析师/编辑者：按调用顺序回每一段文本（收下每段提示词，测试里核对喂了什么） */
function scriptedText(outputs: string[]) {
  const prompts: string[] = [];
  let n = 0;
  const run = async (_def: unknown, prompt: string) => {
    prompts.push(prompt);
    const out = outputs[Math.min(n, outputs.length - 1)];
    n += 1;
    return { text: out!, usage: { input: 3, output: 2 } };
  };
  return { run: run as NonNullable<EvalsIo['runText']>, prompts };
}

/** 轮询到收口（done/failed）：与界面同一条路（evalRunGet） */
async function untilSettled(io: EvalsIo, runId: string, timeoutMs = 8000) {
  const t0 = Date.now();
  for (;;) {
    const { run } = await evalRunGet(io.db, runId);
    if (run.status === 'done' || run.status === 'failed') return run;
    if (Date.now() - t0 > timeoutMs) throw new Error(`运行 ${runId} 没在 ${timeoutMs}ms 内收口（status=${run.status}）`);
    await sleep(20);
  }
}

/** 等自迭代跑到位：轮询 iterateGet，直到 predicate 满足（有超时，防挂死） */
async function untilIterate(io: EvalsIo, baselineRunId: string, ok: (r: Awaited<ReturnType<typeof iterateGet>>) => boolean) {
  const t0 = Date.now();
  for (;;) {
    const r = await iterateGet(io.db, baselineRunId);
    if (ok(r)) return r;
    if (Date.now() - t0 > 8000) throw new Error(`自迭代 ${baselineRunId} 没在 8000ms 内到预期状态`);
    await sleep(20);
  }
}

const caseA: EvalCase = { id: 'a', query: '海豚是什么', expectedAnswer: '哺乳动物' };
const caseB: EvalCase = { id: 'b', query: '列出工具', expectedToolTrace: ['read', 'grep'] };
const caseE: EvalCase = { id: 'e', query: '自由发挥' };
const caseF: EvalCase = { id: 'f', query: '关键词题', expectedAnswer: '关键词' };

const judgeOk = JSON.stringify({
  rules: [{ rule: '回答完整', passed: true, note: '有' }, { rule: '提到来源', passed: false, note: '没有出处' }],
  score: 0.5,
  dimensions: { 准确性: 0.8, 完整性: 0.4 },
});

describe('评测集', () => {
  it('保存：新建=第 1 版；内容没变不出新版本；名字/规则/用例真变了才 +1；空话规则给提醒不拦', async () => {
    const io = await makeIo();
    const cases = [caseA, caseB];
    const first = await evalSetSave(io.db, { name: '冒烟集', rubric: '回答里出现「哺乳动物」', cases });
    expect(first.set.version).toBe(1);
    expect(first.warnings).toEqual([]);

    const same = await evalSetSave(io.db, { id: first.set.id, name: '冒烟集', rubric: '回答里出现「哺乳动物」', cases });
    expect(same.set.version).toBe(1); // 内容没变：不 +1
    expect(same.warnings).toEqual([]);

    const renamed = await evalSetSave(io.db, { id: first.set.id, name: '冒烟集·改', rubric: '回答里出现「哺乳动物」', cases });
    expect(renamed.set.version).toBe(2); // 名字变了：+1

    const rescored = await evalSetSave(io.db, { id: first.set.id, name: '冒烟集·改', rubric: '回答里出现「哺乳动物」', cases: [...cases, caseE] });
    expect(rescored.set.version).toBe(3); // 用例变了：+1
    expect((await evalSetGet(io.db, first.set.id)).set.cases).toHaveLength(3);

    const vague = await evalSetSave(io.db, { id: first.set.id, name: '冒烟集·改', rubric: '回答准确、质量高', cases });
    expect(vague.set.version).toBe(4);
    expect(vague.warnings.length).toBeGreaterThan(0);
    expect(vague.warnings[0]).toContain('准确');
  });

  it('删除连带运行记录（运行离开评测集就没了对照组）', async () => {
    const io = await makeIo();
    const { set } = await evalSetSave(io.db, { name: '要删的集', rubric: 'r', cases: [caseA] });
    await putAgent(io, 'del-target', 's');
    const { run } = await evalRunStart(io, { agentId: 'del-target', setId: set.id });
    await untilSettled(io, run.id);
    await evalSetDelete(io.db, set.id);
    expect((await evalSetList(io.db)).sets).toEqual([]);
    const r = io.db.t.eval_runs;
    expect(await io.db.d.select().from(r).where(eq(r.set_id, set.id))).toEqual([]);
    await expect(evalRunGet(io.db, run.id)).rejects.toMatchObject({ status: 404 });
    await expect(evalSetGet(io.db, set.id)).rejects.toMatchObject({ status: 404 });
  });
});

describe('确定性核对与逐条 passed/score', () => {
  it('期望回答按包含判定、期望工具轨迹按序列判定、两者都没有且无评分者=无法判定；汇总正确', async () => {
    const io = await makeIo();
    await putAgent(io, 'det-target', 's');
    const { set } = await evalSetSave(io.db, { name: '确定性集', rubric: 'r', cases: [caseA, caseB, caseE] });
    const { runCase, calls } = scriptedCases([
      { response: '海豚是哺乳动物，生活在水里。' },
      { response: '调过工具', toolTrace: ['read', 'grep'] },
      { response: '随口一说' },
    ]);
    const io2: EvalsIo = { ...io, runCase };
    const { run } = await evalRunStart(io2, { agentId: 'det-target', setId: set.id });
    expect(run.status).toBe('queued'); // 不等跑完，回包立刻返回
    const done = await untilSettled(io2, run.id);
    expect(done.status).toBe('done');
    expect(calls.map(c => c.index)).toEqual([1, 2, 3]); // 逐条串行、位次从 1 起
    const results = done.results as EvalCaseResult[];
    expect(results.map(r => r.caseId)).toEqual(['a', 'b', 'e']);
    expect(results[0]).toMatchObject({ checks: { answer: true }, passed: true, score: 1, usage: { input: 10, output: 5 } });
    expect(results[1]).toMatchObject({ checks: { trace: true }, passed: true, score: 1 });
    expect(results[1]!.toolTrace).toEqual(['read', 'grep']);
    expect(results[2]).toMatchObject({ checks: {}, passed: null, score: null }); // 无法判定
    expect(done.summary).toMatchObject({ n: 3, passed: 2, failed: 0, unjudged: 1, passRate: 2 / 3, meanScore: 1, usage: { input: 30, output: 15 } });
  });

  it('包含判定去首尾空白、序列判定要完全相等（多一个/换顺序都算不过）', async () => {
    const io = await makeIo();
    await putAgent(io, 'edge-target', 's');
    const { set } = await evalSetSave(io.db, {
      name: '核对边界', rubric: 'r',
      cases: [
        { id: 't1', query: 'q', expectedAnswer: '  哺乳动物  ' },
        { id: 't2', query: 'q', expectedToolTrace: ['read', 'grep', 'ls'] },
        { id: 't3', query: 'q', expectedToolTrace: ['grep', 'read'] },
      ],
    });
    const { runCase } = scriptedCases([{ response: ' 前缀：哺乳动物。' }, { response: 'x', toolTrace: ['read', 'grep'] }, { response: 'x', toolTrace: ['read', 'grep'] }]);
    const io2: EvalsIo = { ...io, runCase };
    const done = await untilSettled(io2, (await evalRunStart(io2, { agentId: 'edge-target', setId: set.id })).run.id);
    const rs = done.results as EvalCaseResult[];
    expect(rs[0]).toMatchObject({ checks: { answer: true }, passed: true }); // 去空白后包含
    expect(rs[1]).toMatchObject({ checks: { trace: false }, passed: false, score: 0 }); // 少一个工具
    expect(rs[2]).toMatchObject({ checks: { trace: false }, passed: false, score: 0 }); // 顺序不对
    expect(done.summary).toMatchObject({ passed: 1, failed: 2, unjudged: 0 });
  });

  it('失败不拖垮整轮：单条报错记进该条 error，其余照常', async () => {
    const io = await makeIo();
    await putAgent(io, 'boom-target', 's');
    const { set } = await evalSetSave(io.db, { name: '出错集', rubric: 'r', cases: [caseA, caseE] });
    let n = 0;
    const io2: EvalsIo = { ...io, runCase: async () => { n += 1; if (n === 1) throw new Error('模型端点炸了'); return { response: 'x', toolTrace: [], usage: { input: 1, output: 1 } }; } };
    const { run } = await evalRunStart(io2, { agentId: 'boom-target', setId: set.id });
    const done = await untilSettled(io2, run.id);
    expect(done.status).toBe('done');
    const rs = done.results as EvalCaseResult[];
    expect(rs[0]).toMatchObject({ passed: null, error: '模型端点炸了' });
    expect(rs[1]).toMatchObject({ passed: null, score: null });
    expect(done.summary).toMatchObject({ n: 2, unjudged: 2 });
  });

  it('协作取消：跑动中的运行在当前这条跑完后停，failed「已取消」', async () => {
    const io = await makeIo();
    await putAgent(io, 'abort-target', 's');
    const { set } = await evalSetSave(io.db, { name: '取消集', rubric: 'r', cases: [caseA, caseE] });
    let release: (() => void) | null = null;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const io2: EvalsIo = { ...io, runCase: async (_d, q) => { if (q === caseA.query) await gate; return { response: 'x', toolTrace: [], usage: { input: 1, output: 1 } }; } };
    const { run } = await evalRunStart(io2, { agentId: 'abort-target', setId: set.id });
    for (let i = 0; i < 200 && (await evalRunGet(io2.db, run.id)).run.status !== 'running'; i++) await sleep(10);
    await evalRunAbort(io2.db, run.id);
    release!();
    const done = await untilSettled(io2, run.id);
    expect(done.status).toBe('failed');
    expect(done.error).toBe('已取消');
    // 已收口的再取消＝空操作，不报错
    expect((await evalRunAbort(io2.db, run.id)).run.status).toBe('failed');
  });
});

describe('AI 评分与逐条合成', () => {
  it('评分者的规则与确定性核对合成 passed；score=规则通过比例；维度进汇总', async () => {
    const io = await makeIo();
    await putAgent(io, 'judge-target', 's');
    await putAgent(io, 'judge', '你是评分者');
    const { set } = await evalSetSave(io.db, { name: '评分集', rubric: '回答完整；提到来源', cases: [caseA, caseE] });
    const { runCase } = scriptedCases([{ response: '海豚是哺乳动物' }, { response: '随便' }]);
    const { run: textRun, prompts } = scriptedText([judgeOk, judgeOk]);
    const io2: EvalsIo = { ...io, runCase, runText: textRun };
    const { run } = await evalRunStart(io2, { agentId: 'judge-target', setId: set.id, judge: { id: 'judge' } });
    const done = await untilSettled(io2, run.id);
    expect(done.status).toBe('done');
    const rs = done.results as EvalCaseResult[];
    // 第 1 条：确定性过 + 评分者两条规则一过一不过 → passed=false、score=1/2
    expect(rs[0]).toMatchObject({ checks: { answer: true }, judge: { score: 0.5, dimensions: { 准确性: 0.8, 完整性: 0.4 } }, passed: false, score: 0.5 });
    // 第 2 条：没有期望，只看评分者规则（一过一不过）→ passed=false、score=0.5
    expect(rs[1]).toMatchObject({ checks: {}, passed: false, score: 0.5 });
    expect(prompts[0]).toContain('回答完整；提到来源'); // 评分者拿到了冻住的规则
    expect(prompts[0]).toContain('海豚是什么'); // 与用例原文
    expect(done.summary).toMatchObject({ passed: 0, failed: 2, meanScore: 0.5, dimensions: { 准确性: 0.8, 完整性: 0.4 } });
    expect((done.judge as { system?: string }).system).toBe('你是评分者'); // 评分者快照随开跑冻进行里
  });

  it('评分者坏档（坏 JSON）只记 judge.error，passed 回落确定性核对', async () => {
    const io = await makeIo();
    await putAgent(io, 'badjudge-target', 's');
    await putAgent(io, 'badjudge', 'j');
    const { set } = await evalSetSave(io.db, { name: '坏档集', rubric: 'r', cases: [caseA, caseE] });
    const { runCase } = scriptedCases([{ response: '海豚是哺乳动物' }, { response: 'x' }]);
    const { run: textRun } = scriptedText(['我觉得挺好，不给你 JSON。']);
    const io2: EvalsIo = { ...io, runCase, runText: textRun };
    const { run } = await evalRunStart(io2, { agentId: 'badjudge-target', setId: set.id, judge: { id: 'badjudge' } });
    const done = await untilSettled(io2, run.id);
    const rs = done.results as EvalCaseResult[];
    expect(rs[0]!.judge?.error).toContain('JSON');
    expect(rs[0]).toMatchObject({ passed: true, score: 1 }); // 回落：确定性核对全对
    expect(rs[1]).toMatchObject({ passed: null, score: null }); // 两边都没有＝无法判定
    expect(done.summary).toMatchObject({ passed: 1, unjudged: 1, meanScore: 1, dimensions: {} });
  });

  it('宽容解析：正文里夹着说明文字也能取到第一个 JSON 对象', () => {
    const text = '好的，以下是我的评分：\n{"rules":[{"rule":"r","passed":true}],"score":0.9,"dimensions":{"准确性":1}}\n以上。';
    expect(parseLooseJson(text)).toMatchObject({ score: 0.9 });
    expect(() => parseLooseJson('完全没有对象')).toThrow('JSON');
    expect(() => parseLooseJson('{"a": 1')).toThrow('闭合');
  });
});

describe('对比评测', () => {
  it('同集两次运行：退化/修复逐条列对、delta=B−A', async () => {
    const io = await makeIo();
    await putAgent(io, 'cmp-target', 's');
    const { set } = await evalSetSave(io.db, { name: '对比集', rubric: 'r', cases: [caseA, caseF] });
    // 基线：a 过、f 没过；回测：a 退化、f 修复
    const ioBase: EvalsIo = { ...io, runCase: scriptedCases([{ response: '包含 哺乳动物' }, { response: '什么都没有' }]).runCase };
    const a = await untilSettled(ioBase, (await evalRunStart(ioBase, { agentId: 'cmp-target', setId: set.id })).run.id);
    const ioCand: EvalsIo = { ...io, runCase: scriptedCases([{ response: '不合期望' }, { response: '带 关键词 的回复' }]).runCase };
    const b = await untilSettled(ioCand, (await evalRunStart(ioCand, { agentId: 'cmp-target', setId: set.id })).run.id);
    const cmp = await evalCompareRuns(io.db, a.id, b.id);
    expect(cmp.a).toMatchObject({ passed: 1, failed: 1, passRate: 0.5, meanScore: 0.5 });
    expect(cmp.b).toMatchObject({ passed: 1, failed: 1, passRate: 0.5, meanScore: 0.5 });
    expect(cmp.regressions).toEqual(['a']); // A 过 B 没过
    expect(cmp.fixes).toEqual(['f']); // A 没过 B 过
    expect(cmp.delta).toEqual({ passRate: 0, meanScore: 0 });
    expect(cmp.byCase).toHaveLength(2);
    expect(cmp.byCase[0]).toMatchObject({ caseId: 'a', a: { passed: true }, b: { passed: false } });
  });

  it('不同评测集/用例被改过/没跑完的两次运行不能比（400 人话）；运行不存在 404', async () => {
    const io = await makeIo();
    await putAgent(io, 'cmp2-target', 's');
    const s1 = await evalSetSave(io.db, { name: '集一', rubric: 'r', cases: [caseA] });
    const s2 = await evalSetSave(io.db, { name: '集二', rubric: 'r', cases: [caseA] });
    const { runCase } = scriptedCases([{ response: '包含 哺乳动物' }]);
    const io2: EvalsIo = { ...io, runCase };
    const ra = (await evalRunStart(io2, { agentId: 'cmp2-target', setId: s1.set.id })).run;
    const rb = (await evalRunStart(io2, { agentId: 'cmp2-target', setId: s2.set.id })).run;
    await untilSettled(io2, ra.id);
    await untilSettled(io2, rb.id);
    await expect(evalCompareRuns(io.db, ra.id, rb.id)).rejects.toMatchObject({ status: 400 });
    // 同名集、冻结的用例不一致：同样不能比
    await evalSetSave(io.db, { id: s1.set.id, name: '集一', rubric: 'r', cases: [caseA, caseE] });
    const rc = (await evalRunStart(io2, { agentId: 'cmp2-target', setId: s1.set.id })).run;
    await untilSettled(io2, rc.id);
    await expect(evalCompareRuns(io.db, ra.id, rc.id)).rejects.toMatchObject({ status: 400 });
    // 没跑完不能比：第一条吊着，第二条排在队列里（queued）
    let release: (() => void) | null = null;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const ioHang: EvalsIo = { ...io, runCase: async (_d, q) => { if (q === caseA.query) await gate; return { response: 'x', toolTrace: [], usage: { input: 0, output: 0 } }; } };
    const rh = (await evalRunStart(ioHang, { agentId: 'cmp2-target', setId: s2.set.id })).run;
    const rq = (await evalRunStart(ioHang, { agentId: 'cmp2-target', setId: s2.set.id })).run;
    for (let i = 0; i < 200 && (await evalRunGet(ioHang.db, rh.id)).run.status !== 'running'; i++) await sleep(10);
    await expect(evalCompareRuns(io.db, ra.id, rq.id)).rejects.toMatchObject({ status: 400 });
    release!();
    await untilSettled(ioHang, rh.id);
    await untilSettled(ioHang, rq.id);
    await expect(evalCompareRuns(io.db, ra.id, 'nope')).rejects.toMatchObject({ status: 404 });
  });
});

describe('自迭代', () => {
  it('全流程：baseline → 分析提案 → 回测 candidate（base_run_id、summary.iteration 存提案与对比）', async () => {
    const io = await makeIo();
    const version = await putAgent(io, 'iter-target', '原提示词');
    const { set } = await evalSetSave(io.db, { name: '迭代集', rubric: 'r', cases: [caseA, caseF] });
    // 基线：a 过、f 没过（对不上期望）；回测：两条都过
    const { runCase: caseRun } = scriptedCases([
      { response: '包含 哺乳动物' }, { response: '没答对' },
      { response: '包含 哺乳动物' }, { response: '补上 关键词 的回答' },
    ]);
    const proposal = JSON.stringify({ rationale: '补上关键词题的要求', candidate: { system: '新提示词' } });
    const { run: textRun, prompts } = scriptedText([proposal]);
    const io2: EvalsIo = { ...io, runCase: caseRun, runText: textRun };
    const { baselineRunId } = await iterateStart(io2, { agentId: 'iter-target', setId: set.id });
    const it = await untilIterate(io2, baselineRunId, r => !!r.proposal);
    expect(it.baseline.kind).toBe('baseline');
    expect(it.baseline.status).toBe('done');
    expect(it.candidate).toBeDefined();
    expect(it.candidate!.kind).toBe('candidate');
    expect(it.candidate!.base_run_id).toBe(baselineRunId);
    expect(it.candidate!.agent_version).toBe(version); // 候选基于基线那一版
    expect(it.proposal).toEqual({ rationale: '补上关键词题的要求', system: '新提示词' });
    const iteration = (it.candidate!.summary as { iteration?: { proposal?: unknown; compare?: { fixes: string[]; regressions: string[] } } }).iteration!;
    expect(iteration.compare!.fixes).toEqual(['f']); // f 从不过到过=修复
    expect(iteration.compare!.regressions).toEqual([]); // a 保持过=无退化
    expect(prompts[0]).toContain('原提示词'); // 分析师读到了当前 system
    expect(prompts[0]).toContain('没答对'); // 分析师读到了失败用例的回复
    // 候选定义＝基线只换 system：id 不变、version 不变
    const candDef = it.candidate!.candidate as { id: string; version: number; system: string };
    expect(candDef.id).toBe('iter-target');
    expect(candDef.version).toBe(version);
    expect(candDef.system).toBe('新提示词');
  });

  it('基线全过：不烧分析也不回测（迭代停在基线）', async () => {
    const io = await makeIo();
    await putAgent(io, 'iter2-target', 's');
    const { set } = await evalSetSave(io.db, { name: '全过集', rubric: 'r', cases: [caseA] });
    const { runCase } = scriptedCases([{ response: '包含 哺乳动物' }]);
    const { run: textRun, prompts } = scriptedText(['不该被调到']);
    const io2: EvalsIo = { ...io, runCase, runText: textRun };
    const { baselineRunId } = await iterateStart(io2, { agentId: 'iter2-target', setId: set.id });
    const it = await untilIterate(io2, baselineRunId, r => !!(r.baseline.summary as { iteration?: unknown } | null)?.iteration);
    expect(it.candidate).toBeUndefined();
    expect((it.baseline.summary as { iteration?: { skipped?: string } }).iteration?.skipped).toContain('全部用例已通过');
    expect(prompts).toHaveLength(0); // 分析师没被调用
  });

  it('分析师坏 JSON：整轮 failed 带人话，不产生候选', async () => {
    const io = await makeIo();
    await putAgent(io, 'iter3-target', 's');
    const { set } = await evalSetSave(io.db, { name: '坏分析集', rubric: 'r', cases: [caseA, caseF] });
    const { runCase } = scriptedCases([{ response: '包含 哺乳动物' }, { response: '没答对' }]);
    const { run: textRun } = scriptedText(['{"rationale":"说了理由但忘了给候选"}']);
    const io2: EvalsIo = { ...io, runCase, runText: textRun };
    const { baselineRunId } = await iterateStart(io2, { agentId: 'iter3-target', setId: set.id });
    const baseline = await untilSettled(io2, baselineRunId);
    expect(baseline.status).toBe('failed');
    expect(baseline.error).toContain('candidate'); // 人话：说清缺的是什么
    const it = await iterateGet(io2.db, baselineRunId);
    expect(it.candidate).toBeUndefined();
    expect(it.proposal).toBeUndefined();
  });
});

describe('自然语言改草稿', () => {
  it('生成 draft 运行：候选定义只换 system、其余字段照旧；summary.proposal 存改写说明', async () => {
    const io = await makeIo();
    const version = await putAgent(io, 'draft-target', '旧提示词');
    const { run: textRun, prompts } = scriptedText([JSON.stringify({ rationale: '按指令加了开头白', candidate: { system: '新提示词' } })]);
    const io2: EvalsIo = { ...io, runText: textRun };
    const { run } = await evalDraft(io2, { agentId: 'draft-target', instruction: '回答前先问一句好' });
    expect(run.kind).toBe('draft');
    const done = await untilSettled(io2, run.id);
    expect(done.status).toBe('done');
    expect(done.agent_version).toBe(version); // 草稿基于那一版
    const draft = done.candidate as { id: string; version: number; system: string; name: string; model: { id: string }; tools: unknown[] };
    expect(draft.system).toBe('新提示词');
    expect(draft.id).toBe('draft-target');
    expect(draft.version).toBe(version);
    expect(draft.name).toBe('测试Agent·draft-target');
    expect(draft.model).toEqual({ id: 'glm-5.4', params: {} });
    expect(draft.tools).toEqual([]);
    expect((done.summary as { proposal?: { rationale: string; system: string } }).proposal).toEqual({ rationale: '按指令加了开头白', system: '新提示词' });
    expect(prompts[0]).toContain('旧提示词');
    expect(prompts[0]).toContain('回答前先问一句好');
  });

  it('编辑者坏 JSON：draft 运行 failed 带人话，不产生候选', async () => {
    const io = await makeIo();
    await putAgent(io, 'draft-bad', 's');
    const { run: textRun } = scriptedText(['说不清楚']);
    const io2: EvalsIo = { ...io, runText: textRun };
    const { run } = await evalDraft(io2, { agentId: 'draft-bad', instruction: '改一下' });
    const done = await untilSettled(io2, run.id);
    expect(done.status).toBe('failed');
    expect(done.error).toContain('JSON');
    expect(done.candidate).toBeNull();
  });
});

describe('接口权限（tRPC）', () => {
  it('成员能读（评测集清单）不能存（403）', async () => {
    const db = await openDb(':memory:');
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'hardesk-evals-rbac-'));
    tmps.push(repoRoot);
    writeTestProject(repoRoot);
    const member: Viewer = { id: 'member-1', name: 'member-1', email: 'member@example.test', isAdmin: false };
    const identity: Identity = {
      ...makeIdentity(),
      viewer: async () => member,
      role: async () => 'member',
      // 成员：session/read/file/approve 过，manage 拦（403）
      require: async (user, action) => {
        if (!user) throw new AccessError(401);
        if (action === 'session' || action === 'read' || action === 'file' || action === 'approve') return user;
        throw new AccessError(403);
      },
    };
    const server = await createHardeskServer({
      db,
      cfg: { repoRoot, baseBranch: 'master', checks: [] },
      policy: { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 20000 },
      overrides: {},
      identity,
      arConfig: () => readyArConfig(),
    });
    const caller = testAppRouterOf(server)!.createCaller({ viewer: member });
    expect((await caller.evalSets({})).sets).toEqual([]);
    await expect(rest(caller.evalSetSave({ name: 'x', rubric: 'r', cases: [{ id: 'a', query: 'q' }] }))).resolves.toMatchObject({ status: 403 });
    await expect(rest(caller.evalRunStart({ agentId: 'a', setId: 's' }))).resolves.toMatchObject({ status: 403 });
    await expect(rest(caller.evalSetDelete({ id: 'x' }))).resolves.toMatchObject({ status: 403 });
    await server.close();
  });
});

describe('评测用例的人设前置（2026-12-22 验收修正）', () => {
  // 执行器只收 prompt、没有 system 通道：Agent 定义的 system 必须前置进用例 prompt，
  // 否则「改 system 再回测」永远测不出差异（验收时真环境实测：基线两条都没遵守「回答末尾加喵」）。
  const def = (system: string) =>
    ({ id: 'a', name: 'A', description: '', metadata: {}, model: { id: 'glm-5.4', params: {} }, harness: 'pi', mode: 'ask', tools: [], system, skills: [], memory: [], limits: {}, version: 1 }) as AgentDefinition;
  it('有 system：人设段前置，query 原样跟着', () => {
    expect(evalCasePrompt(def('你用一句话回答，末尾加喵。'), '海豚是哺乳动物吗？'))
      .toBe('【人设】你用一句话回答，末尾加喵。\n\n海豚是哺乳动物吗？');
  });
  it('空 system：query 原样（不加空人设段）', () => {
    expect(evalCasePrompt(def('  '), 'q')).toBe('q');
    expect(evalCasePrompt(def(''), 'q')).toBe('q');
    expect(evalCasePrompt(def(undefined as unknown as string), 'q')).toBe('q');
  });
});

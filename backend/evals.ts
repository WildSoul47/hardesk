// 评测与自迭代（2026-12-22 丁档，规格 docs/agent-definition/08-roadmap.md「评测与自迭代」）：控制台里的一组质量工具。
// - 评测：固定的 Agent 版本 × 评测集 × 评分规则，逐条串行跑，得出得分、通过率与逐条结果；不改 Agent。
// - 自迭代：评基线 → 分析师读没过/低分的用例生成候选 System Prompt → 候选回测 → 存差异与提案；产生候选版本，
//   人确认才应用（前端调 agentsSave）。本批优化范围只有 System Prompt；Skills 的改写留作后续。
// - 交互式编辑：编辑者按自然语言指令改出草稿定义（kind=draft，不进 Agent 库）；要评它就 evalRunStart 带 candidateRunId。
// 对比前后必须固定评测集、评分标准和运行资源：开跑时把用例与规则冻进行里（cases/rubric），对比先核这两样。
// 执行器与评分者都是可注入的依赖（runCase/runText）：缺省走会话运行器（与聊天一轮同一路，强制只读），
// 测试注入假的，不依赖真模型。服务层只抛 ContractError，tRPC 一个调用方。
import { randomUUID } from 'node:crypto';
import { and, desc, eq } from 'drizzle-orm';
import { formatZodError } from '../shared/schemas/format.js';
import { agentDefinitionSchema } from '../shared/schemas/agentDefinition.js';
import type { AgentDefinition } from '../shared/schemas/agentDef.js';
import type { PlatformEventName } from '../shared/schemas/sessions.js';
import type { EvalCase } from '../shared/schemas/evals.js';
import { resolveAgentVersion } from './agents-library.js';
import { ContractError } from './contract-error.js';
import type { ProjectSchema } from './db/project-schema.js';
import type { DbHandle } from './db/pg.js';
import { agentProfileOf, toolsOf } from './engine.js';
import { runHarness } from './harness/runner.js';
import type { RunOpts } from './harness/runner.js';
import { withPersona } from './harness/prompts.js';
import { bindSession, sessionRunner, type SessionRunnerDeps } from './session-run.js';
import type { SessionHandle } from './pipeline.js';
import { createSession, emitSessionEvent, listSessionEvents, setSessionStatus } from './sessions.js';

export type EvalRunRow = ProjectSchema['eval_runs']['$inferSelect'];
export type EvalRunInsert = ProjectSchema['eval_runs']['$inferInsert'];
export type EvalSetRow = ProjectSchema['eval_sets']['$inferSelect'];
export type EvalRunStatus = EvalRunRow['status'];

/** 一条用例的用量（token；只记被评 Agent 的，评分者/分析师的用量不进逐条结果） */
export interface EvalUsage { input: number; output: number }

/** 单条评测的执行：跑 query、回最终回复与工具轨迹（会话事件里工具调用的 name 顺序）。index＝用例在冻结清单里的位次（1 起） */
export type EvalCaseRunner = (def: AgentDefinition, query: string, meta: { runId: string; caseId: string; index: number }) => Promise<EvalCaseOutput>;
export interface EvalCaseOutput { response: string; toolTrace: string[]; usage: EvalUsage; sessionId?: string }

/** 评分者/分析师/编辑者的执行：一段提示词进、一段文本出 */
export type EvalTextRunner = (def: AgentDefinition, prompt: string) => Promise<{ text: string; usage: EvalUsage }>;

/** 服务层的依赖（tRPC 每次调用按项目组装一份）：db、主仓根、并行隔离键；执行器可注入（测试用假的） */
export interface EvalsIo {
  db: DbHandle;
  /** 主仓根：被评 Agent 从库里的这份仓解析；单条评测也在它根目录跑（与聊天同款） */
  repoRoot: string;
  /** 同项目串行的键（项目 schema 名）：一个项目同一时间只跑一个评测运行，后到的排队 */
  projectKey: string;
  /** 单条评测的执行器；缺省＝建会话走会话运行器 */
  runCase?: EvalCaseRunner;
  /** 评分者/分析师/编辑者的执行器；缺省＝一次性 runHarness（只读工具） */
  runText?: EvalTextRunner;
}

/** 评分者对一条用例的逐规则结论与打分（宽容解析后的形状；解析不了只留 error） */
export interface EvalJudgeResult {
  rules: Array<{ rule: string; passed: boolean; note?: string }>;
  score: number;
  dimensions: Record<string, number>;
  note?: string;
  error?: string;
}

/** 一条用例的逐条结果（存进 eval_runs.results jsonb） */
export interface EvalCaseResult {
  caseId: string;
  query: string;
  expectedAnswer?: string;
  response: string;
  toolTrace: string[];
  checks: { answer?: boolean; trace?: boolean };
  judge?: EvalJudgeResult;
  /** 确定性核对全对且（有评分者时）规则全过＝true；有核对不过＝false；既没有期望也没有可用评分者＝null（无法判定） */
  passed: boolean | null;
  /** 有评分者＝规则通过比例；没有＝确定性核对通过比例；两者都没有＝null */
  score: number | null;
  sessionId: string;
  usage: EvalUsage;
  error?: string;
}

/** 一轮运行的汇总（存进 eval_runs.summary；自迭代的差异与提案并进同一格的 iteration 键） */
export interface EvalSummary {
  n: number;
  passed: number;
  failed: number;
  unjudged: number;
  passRate: number;
  meanScore: number;
  dimensions: Record<string, number>;
  usage: EvalUsage;
}

/** 对比评测的回包：退化（A 过 B 没过）与修复（A 没过 B 过）逐条列出——候选回测看这两样，不能只看平均分 */
export interface EvalComparison {
  a: EvalSummary;
  b: EvalSummary;
  delta: { passRate: number; meanScore: number };
  regressions: string[];
  fixes: string[];
  byCase: Array<{ caseId: string; query: string; a: { passed: boolean | null; score: number | null }; b: { passed: boolean | null; score: number | null } }>;
}

/** 单条超时（规格：单条 10 分钟；超时记进该条的 error，不拖垮整轮） */
const CASE_TIMEOUT_MS = 10 * 60_000;

const errMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err)).slice(0, 2000);

/** Agent 定义 → jsonb 列的值（定义是 interface，jsonb 列收 Record<string, unknown>；形状由 agentDefinitionSchema 把关） */
const snap = (def: AgentDefinition): Record<string, unknown> => def as unknown as Record<string, unknown>;

// —— 评测集 ————————————————————————————————————————————————

/** 「准确」「质量高」这类空话不可检查：保存时提醒（不拦） */
export function rubricWarnings(rubric: string): string[] {
  const hit = ['准确', '质量高'].filter(word => rubric.includes(word));
  return hit.length ? [`评分规则里出现了空话（${hit.join('、')}）——规则要写成可检查的样子（如「回答包含数字 42」「先调 read 再回答」），AI 评分与人工核对才有着落`] : [];
}

function caseKey(c: EvalCase): string {
  return JSON.stringify([c.id, c.query, c.expectedAnswer ?? null, c.expectedToolTrace ?? null]);
}

function casesChanged(a: unknown[], b: EvalCase[]): boolean {
  if (a.length !== b.length) return true;
  return a.some((row, i) => caseKey(row as EvalCase) !== caseKey(b[i]!));
}

export async function evalSetList(db: DbHandle): Promise<{ sets: EvalSetRow[] }> {
  const rows = await db.d.select().from(db.t.eval_sets).orderBy(desc(db.t.eval_sets.updated_at));
  return { sets: rows };
}

export async function evalSetGet(db: DbHandle, id: string): Promise<{ set: EvalSetRow }> {
  const [row] = await db.d.select().from(db.t.eval_sets).where(eq(db.t.eval_sets.id, id));
  if (!row) throw new ContractError(404, `找不到评测集「${id}」——可能 id 传错了，或它已被删除`);
  return { set: row };
}

async function mustGetSet(db: DbHandle, id: string): Promise<EvalSetRow> {
  return (await evalSetGet(db, id)).set;
}

/** 保存（id 省略＝新建；给了 id 而库里没有＝按这个 id 新建）：内容真变了版本才 +1，没变不出新版本 */
export async function evalSetSave(
  db: DbHandle,
  input: { id?: string; name: string; description?: string; rubric: string; cases: EvalCase[] },
): Promise<{ set: EvalSetRow; warnings: string[] }> {
  const description = input.description ?? '';
  const warnings = rubricWarnings(input.rubric);
  const [current] = input.id
    ? await db.d.select().from(db.t.eval_sets).where(eq(db.t.eval_sets.id, input.id))
    : [];
  if (!current) {
    const [row] = await db.d.insert(db.t.eval_sets).values({
      id: input.id ?? randomUUID(), name: input.name, description, rubric: input.rubric, cases: input.cases, version: 1,
    }).returning();
    return { set: row!, warnings };
  }
  const changed = current.name !== input.name || current.description !== description
    || current.rubric !== input.rubric || casesChanged(current.cases, input.cases);
  if (!changed) return { set: current, warnings }; // 无变化检测：不出新版本，也不动 updated_at
  const [row] = await db.d.update(db.t.eval_sets).set({
    name: input.name, description, rubric: input.rubric, cases: input.cases, version: current.version + 1, updated_at: new Date(),
  }).where(eq(db.t.eval_sets.id, current.id)).returning();
  return { set: row!, warnings };
}

/** 删除评测集，连带删它的运行记录（运行离开了评测集就没了对照组） */
export async function evalSetDelete(db: DbHandle, id: string): Promise<{ deleted: string }> {
  await mustGetSet(db, id);
  await db.d.delete(db.t.eval_runs).where(eq(db.t.eval_runs.set_id, id));
  await db.d.delete(db.t.eval_sets).where(eq(db.t.eval_sets.id, id));
  return { deleted: id };
}

// —— 运行：串行队列与协作取消 ——————————————————————————————————————

/** 同项目一次只跑一个评测运行：每项目一条 promise 链，后到的排在后面（状态停在 queued 等轮到） */
const queues = new Map<string, Promise<void>>();
/** 协作取消的请求：正在跑的那条跑完就停（不掐执行器），队列里的整轮不启动 */
const abortRequests = new Set<string>();

function enqueue(io: EvalsIo, runId: string, job: () => Promise<void>): void {
  const prev = queues.get(io.projectKey) ?? Promise.resolve();
  const next = prev.then(job).catch(err => {
    console.error(`[evals] 项目 ${io.projectKey} 的评测运行 ${runId} 没跑起来：${errMessage(err)}`);
  });
  queues.set(io.projectKey, next);
  void next.finally(() => { if (queues.get(io.projectKey) === next) queues.delete(io.projectKey); });
}

async function insertRun(db: DbHandle, values: EvalRunInsert): Promise<EvalRunRow> {
  const [row] = await db.d.insert(db.t.eval_runs).values(values).returning();
  return row!;
}

async function patchRun(db: DbHandle, id: string, patch: Partial<EvalRunInsert>): Promise<EvalRunRow> {
  const [row] = await db.d.update(db.t.eval_runs).set(patch).where(eq(db.t.eval_runs.id, id)).returning();
  if (!row) throw new ContractError(404, `找不到评测运行 ${id}——可能 id 传错了，或它已随评测集删除`);
  return row;
}

export async function mustGetRun(db: DbHandle, id: string): Promise<EvalRunRow> {
  const [row] = await db.d.select().from(db.t.eval_runs).where(eq(db.t.eval_runs.id, id));
  if (!row) throw new ContractError(404, `找不到评测运行 ${id}——可能 id 传错了，或它已随评测集删除`);
  return row;
}

export async function evalRunGet(db: DbHandle, id: string): Promise<{ run: EvalRunRow }> {
  return { run: await mustGetRun(db, id) };
}

export type EvalRunListItem = Omit<EvalRunRow, 'results'>;

/** 运行清单（新的在前，50 条）：逐条明细不进清单（界面点开一条再 evalRunGet） */
export async function evalRunList(db: DbHandle, agentId?: string): Promise<{ runs: EvalRunListItem[] }> {
  const r = db.t.eval_runs;
  const rows = await db.d.select().from(r)
    .where(agentId !== undefined ? eq(r.agent_id, agentId) : undefined)
    .orderBy(desc(r.created_at)).limit(50);
  return { runs: rows.map(({ results: _results, ...rest }) => rest) };
}

/** 协作取消：当前这条跑完就停，状态 failed、error「已取消」；已在队列里的整轮不启动 */
export async function evalRunAbort(db: DbHandle, id: string): Promise<{ run: EvalRunRow }> {
  const run = await mustGetRun(db, id);
  if (run.status === 'queued' || run.status === 'running') abortRequests.add(id);
  return { run };
}

// —— 起一次评测运行 ————————————————————————————————————————————

export async function evalRunStart(io: EvalsIo, input: {
  agentId: string; version?: number; setId: string;
  judge?: { id: string; version?: number };
  candidateRunId?: string;
}): Promise<{ run: EvalRunRow }> {
  const set = await mustGetSet(io.db, input.setId);
  let def: AgentDefinition;
  let agentId: string;
  let agentVersion: number;
  if (input.candidateRunId !== undefined) {
    // 评草稿/候选：用那次运行里存下来的定义（kind=draft/candidate 且已跑完才有 candidate 格）
    const base = await mustGetRun(io.db, input.candidateRunId);
    if (base.status !== 'done') {
      throw new ContractError(400, `运行 ${input.candidateRunId} 还没跑完（现在是 ${base.status}）——候选/草稿定义在它收口后才存下来，等一等再评`);
    }
    const parsed = agentDefinitionSchema.safeParse(base.candidate);
    if (!parsed.success) {
      const failure = formatZodError(parsed.error, { root: 'candidate' });
      throw new ContractError(400, `运行 ${input.candidateRunId} 里存的候选定义不合规格：${failure.error}`, { errors: failure.errors });
    }
    def = parsed.data;
    agentId = base.agent_id;
    agentVersion = base.agent_version; // 候选＝它基于的那一版
  } else {
    def = await resolveAgentVersion(io.db, io.repoRoot, input.agentId, input.version);
    agentId = def.id;
    agentVersion = def.version;
  }
  const judge = input.judge
    ? await resolveAgentVersion(io.db, io.repoRoot, input.judge.id, input.judge.version)
    : null;
  const run = await insertRun(io.db, {
    id: randomUUID(), agent_id: agentId, agent_version: agentVersion, set_id: set.id, kind: 'eval',
    status: 'queued', candidate: snap(def), judge: judge ? snap(judge) : null, cases: set.cases, rubric: set.rubric,
  });
  enqueue(io, run.id, () => executeEvalRun(io, run.id));
  return { run }; // 不等跑完：界面轮询 evalRunGet
}

// —— 逐条执行 ————————————————————————————————————————————————

/** 强制只读：行为档压到 ask（预设只留读/搜/列目录）、工具只剩内置集——评测、评分者、分析师、编辑者都这么跑（不联网） */
export function forceReadOnly(def: AgentDefinition): AgentDefinition {
  return { ...def, mode: 'ask', tools: [{ type: 'builtin', configs: [] }] };
}

/** 评测用例的提示词（2026-12-22 验收修正）：人设前置＋原 query——执行器只收 prompt，Agent 定义的
 *  system 不拼进去就评的是裸模型，「改 system 再回测」永远测不出差异。空 system 原样返回。 */
export function evalCasePrompt(def: AgentDefinition, query: string): string {
  return withPersona(query, def.system);
}

/** 缺省的单条执行：建一个会话（kind=node，metadata 记 evalRunId/caseId），置 running，绑定会话运行器跑单轮（不带历史），
 *  从会话事件里取工具轨迹，收口回 idle。与 backend/session-runs.ts 的聊天一轮同一路（bindSession + sessionRunner）。 */
function defaultCaseRunner(io: EvalsIo, setName: string): EvalCaseRunner {
  const base: SessionRunnerDeps & { emitFinal: boolean } = {
    db: io.db, emitFinal: true, repoRoot: io.repoRoot,
    base: async (prompt, opts) => {
      const r = await runHarness({ ...opts, repoRoot: io.repoRoot }, prompt);
      return { text: r.text, usage: r.usage };
    },
  };
  return async (def, query, meta) => {
    const execDef = forceReadOnly(def);
    const session = await createSession(io.db, {
      kind: 'node', taskId: null,
      nodeName: `评测 · ${setName}`,
      title: `${def.name || def.id} · ${setName} · #${meta.index}`,
      snapshot: { agent: execDef, environment: { type: 'local' } },
      metadata: { evalRunId: meta.runId, caseId: meta.caseId },
    });
    await setSessionStatus(io.db, session.id, 'running');
    const handle: SessionHandle = { id: session.id, emit: (name, payload) => emitSessionEvent(io.db, session.id, name as PlatformEventName, payload) };
    const profile = { ...agentProfileOf(def.name || def.id, execDef), systemPrompt: execDef.system };
    const opts: RunOpts & { timeoutMs: number } = { cwd: io.repoRoot, timeoutMs: CASE_TIMEOUT_MS, profile, tools: toolsOf(execDef).allowed };
    try {
      // 人设前置（2026-12-22 验收修正）：执行器只收 prompt——Agent 定义的 system 不拼进去就评的是裸模型
      const r = await bindSession(handle, () => sessionRunner(base)(evalCasePrompt(def, query), opts));
      return { response: r.text, toolTrace: await sessionToolTrace(io.db, session.id), usage: { input: r.usage.input, output: r.usage.output }, sessionId: session.id };
    } catch (err) {
      // 会话 id 随错带出：逐条结果里留得住（界面上能回看这次跑了什么）
      throw Object.assign(err instanceof Error ? err : new Error(String(err)), { sessionId: session.id });
    } finally {
      await setSessionStatus(io.db, session.id, 'idle').catch(() => { /* 收口尽力而为：失败已在逐条结果里 */ });
    }
  };
}

async function sessionToolTrace(db: DbHandle, sessionId: string): Promise<string[]> {
  const { events } = await listSessionEvents(db, sessionId, { names: ['agent.tool_use', 'agent.mcp_tool_use'], limit: 500 });
  return events.map(e => String((e.payload as { name?: unknown }).name ?? ''));
}

/** 缺省的评分者/分析师/编辑者执行：一次性 runHarness，只读工具，在主仓根目录跑（不建会话——它们是内部的帮手） */
function defaultTextRunner(io: EvalsIo): EvalTextRunner {
  return async (def, prompt) => {
    const execDef = forceReadOnly(def);
    const profile = { ...agentProfileOf(def.name || def.id, execDef), systemPrompt: execDef.system };
    const r = await runHarness(
      { cwd: io.repoRoot, repoRoot: io.repoRoot, timeoutMs: CASE_TIMEOUT_MS, profile, tools: toolsOf(execDef).allowed },
      // 人设前置（2026-12-22 验收修正）：评分者/分析师/编辑者也是库里选的 Agent，定义里的 system 一并生效
      withPersona(prompt, execDef.system),
    );
    return { text: r.text, usage: { input: r.usage.input, output: r.usage.output } };
  };
}

// —— 确定性核对与 AI 评分 ——————————————————————————————————————

function deterministicChecks(c: EvalCase, response: string, toolTrace: string[]): { answer?: boolean; trace?: boolean } {
  const checks: { answer?: boolean; trace?: boolean } = {};
  if (c.expectedAnswer !== undefined) checks.answer = response.trim().includes(c.expectedAnswer.trim());
  if (c.expectedToolTrace !== undefined) {
    const want = c.expectedToolTrace;
    checks.trace = toolTrace.length === want.length && want.every((name, i) => toolTrace[i] === name);
  }
  return checks;
}

/** 评分者的输出合同（宽容解析后的形状校验）：rules 必须是数组，score/dimensions 顺手钳到 0–1 */
function normalizeJudge(parsed: unknown): EvalJudgeResult {
  const raw = parsed as { rules?: unknown; score?: unknown; dimensions?: unknown; note?: unknown };
  if (!Array.isArray(raw.rules)) throw new Error('评分者的输出里没有 rules 数组（应输出 {"rules":[{"rule","passed","note"}],"score","dimensions"}）');
  const rules = raw.rules.map((r): { rule: string; passed: boolean; note?: string } => {
    const item = (r ?? {}) as { rule?: unknown; passed?: unknown; note?: unknown };
    if (typeof item.rule !== 'string' || typeof item.passed !== 'boolean') {
      throw new Error('评分者的 rules 里有一条缺 rule/passed（rule 须为文本、passed 须为布尔）');
    }
    return { rule: item.rule, passed: item.passed, ...(typeof item.note === 'string' && item.note ? { note: item.note } : {}) };
  });
  const clamp = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0);
  const dimensions: Record<string, number> = {};
  if (raw.dimensions && typeof raw.dimensions === 'object' && !Array.isArray(raw.dimensions)) {
    for (const [k, v] of Object.entries(raw.dimensions as Record<string, unknown>)) dimensions[k] = clamp(v);
  }
  return { rules, score: clamp(raw.score), dimensions, ...(typeof raw.note === 'string' && raw.note ? { note: raw.note } : {}) };
}

/** 宽容解析：取正文里第一个平衡的 {…}（字符串里的括号不计数），解析不了给人话 */
export function parseLooseJson(text: string): unknown {
  const start = text.indexOf('{');
  if (start < 0) throw new Error('输出里没有 JSON 对象');
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, i + 1));
        } catch (err) {
          throw new Error(`JSON 解析不了：${errMessage(err)}`);
        }
      }
    }
  }
  throw new Error('输出里的 JSON 没有闭合');
}

/** 分析师/编辑者的输出合同：{"rationale":"为什么这样改","candidate":{"system":"<新的系统提示词>"}} */
function normalizeProposal(parsed: unknown): { rationale: string; system: string } {
  const raw = parsed as { rationale?: unknown; candidate?: { system?: unknown } };
  const system = raw.candidate?.system;
  if (typeof system !== 'string' || !system.trim()) {
    throw new Error('输出里没有候选的新系统提示词（应输出 {"rationale":"…","candidate":{"system":"…"}}）');
  }
  return { rationale: typeof raw.rationale === 'string' ? raw.rationale : '', system };
}

function judgePrompt(args: { rubric: string; c: EvalCase; response: string; toolTrace: string[] }): string {
  const trace = args.toolTrace.length ? args.toolTrace.join(' → ') : '（没有调用任何工具）';
  return `你是 Hardesk 的评测评分者。逐条核对下面这轮回答是否满足评分规则，只输出一个 JSON 对象（不要输出别的文字）：
{"rules":[{"rule":"规则原文","passed":true或false,"note":"核对说明"}],"score":0到1之间的小数,"dimensions":{"维度名":0到1之间的小数}}

评分规则：
${args.rubric}

用例：
问题：${args.c.query}
期望回答：${args.c.expectedAnswer ?? '（未给）'}
期望工具轨迹：${args.c.expectedToolTrace?.join(' → ') ?? '（未给）'}

Agent 的回答：
${args.response}

Agent 实际调用的工具：${trace}`;
}

/** 逐条结果合成：确定性核对 × 评分者规则。passed/score 的口径见 EvalCaseResult 的注释 */
function composeResult(base: {
  caseId: string; query: string; expectedAnswer?: string; response: string; toolTrace: string[]; sessionId: string; usage: EvalUsage;
}, checks: { answer?: boolean; trace?: boolean }, judge: EvalJudgeResult | undefined): EvalCaseResult {
  const det = Object.values(checks);
  const detPass = det.length ? det.every(Boolean) : undefined;
  const detScore = det.length ? det.filter(Boolean).length / det.length : null;
  if (judge && !judge.error && judge.rules.length > 0) {
    const rulesPass = judge.rules.every(r => r.passed);
    return {
      ...base, checks, judge,
      passed: detPass === undefined ? rulesPass : detPass && rulesPass,
      score: judge.rules.filter(r => r.passed).length / judge.rules.length,
    };
  }
  // 没给评分者、或评分者坏档（judge.error）：只认确定性核对；两边都没有＝无法判定
  return { ...base, ...(judge ? { judge } : {}), checks, passed: detPass ?? null, score: detScore };
}

/** 汇总：通过率与平均分之外，各维度的平均与用量合计；退化的判断交给 evalCompareRuns（不只看平均分） */
export function summarize(results: EvalCaseResult[]): EvalSummary {
  const n = results.length;
  const passed = results.filter(r => r.passed === true).length;
  const scores = results.map(r => r.score).filter((s): s is number => s !== null);
  const dims: Record<string, { sum: number; count: number }> = {};
  for (const r of results) {
    if (!r.judge || r.judge.error) continue;
    for (const [k, v] of Object.entries(r.judge.dimensions)) {
      dims[k] = { sum: (dims[k]?.sum ?? 0) + v, count: (dims[k]?.count ?? 0) + 1 };
    }
  }
  const dimensions: Record<string, number> = {};
  for (const [k, { sum, count }] of Object.entries(dims)) dimensions[k] = count ? sum / count : 0;
  return {
    n,
    passed,
    failed: results.filter(r => r.passed === false).length,
    unjudged: results.filter(r => r.passed === null).length,
    passRate: n ? passed / n : 0,
    meanScore: scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : 0,
    dimensions,
    usage: {
      input: results.reduce((a, r) => a + r.usage.input, 0),
      output: results.reduce((a, r) => a + r.usage.output, 0),
    },
  };
}

/** 跑一轮评测（队列里的活）：置 running → 逐条串行（每条写回进度）→ 汇总收口。
 *  整轮起不来（意外异常）→ failed 带人话；单条的失败记进该条的 error，不拖垮整轮。
 *  finalize=false（自迭代的基线用）：用例跑完不收口，停在 running——分析/回测还没做完，先标 done
 *  再翻成 failed 会让界面闪一下「完成」；收口由 iterateStart 统一做（成功 done、分析师坏档 failed）。 */
async function executeEvalRun(io: EvalsIo, runId: string, opts: { finalize?: boolean } = {}): Promise<void> {
  try {
    const run = await mustGetRun(io.db, runId);
    const def = run.candidate as unknown as AgentDefinition;
    const cases = run.cases as EvalCase[];
    const judgeDef = run.judge as unknown as AgentDefinition | null;
    let setName = run.set_id;
    if (run.set_id) {
      const [set] = await io.db.d.select({ name: io.db.t.eval_sets.name }).from(io.db.t.eval_sets).where(eq(io.db.t.eval_sets.id, run.set_id));
      if (set) setName = set.name; // 评测集可能已被删（连带本行也该被删了；防御一下，会话名不空着）
    }
    const runCase = io.runCase ?? defaultCaseRunner(io, setName);
    const runText = io.runText ?? defaultTextRunner(io);
    await patchRun(io.db, runId, { status: 'running' });
    const results: EvalCaseResult[] = [];
    let aborted = false;
    for (const [i, c] of cases.entries()) {
      if (abortRequests.has(runId)) { aborted = true; break; }
      results.push(await runOneCase(io, { run, def, judgeDef, rubric: run.rubric }, c, i + 1, runCase, runText));
      await patchRun(io.db, runId, { results, status: 'running' }); // 每条写回：界面能看到进度（第 i/n 条）
    }
    if (aborted || abortRequests.has(runId)) {
      abortRequests.delete(runId);
      await patchRun(io.db, runId, { status: 'failed', error: '已取消', finished_at: new Date() });
      return;
    }
    if (opts.finalize === false) return; // 基线不在此收口：结果已在行里，交给 iterateStart 定 done/failed
    await patchRun(io.db, runId, { status: 'done', summary: summarize(results) as unknown as Record<string, unknown>, finished_at: new Date() });
  } finally {
    abortRequests.delete(runId); // 起不来/跑完都清：这个 id 的取消请求不留到下一次
  }
}

async function runOneCase(
  io: EvalsIo,
  ctx: { run: EvalRunRow; def: AgentDefinition; judgeDef: AgentDefinition | null; rubric: string },
  c: EvalCase,
  index: number,
  runCase: EvalCaseRunner,
  runText: EvalTextRunner,
): Promise<EvalCaseResult> {
  const base = {
    caseId: c.id,
    query: c.query,
    ...(c.expectedAnswer !== undefined ? { expectedAnswer: c.expectedAnswer } : {}),
  };
  // ① 跑这条：失败记进该条的 error（不拖垮整轮），会话 id 能捞就捞
  let out: EvalCaseOutput;
  let sessionId = '';
  try {
    out = await runCase(ctx.def, c.query, { runId: ctx.run.id, caseId: c.id, index });
  } catch (err) {
    sessionId = typeof (err as { sessionId?: unknown }).sessionId === 'string' ? (err as { sessionId: string }).sessionId : '';
    return {
      ...base, response: '', toolTrace: [], checks: {}, passed: null, score: null,
      sessionId, usage: { input: 0, output: 0 }, error: errMessage(err),
    };
  }
  sessionId = out.sessionId ?? '';
  const usage = { input: out.usage.input, output: out.usage.output };
  const meta = { ...base, response: out.response, toolTrace: out.toolTrace, sessionId, usage };
  // ② 确定性核对
  const checks = deterministicChecks(c, out.response, out.toolTrace);
  // ③ AI 评分（给了评分者才做；坏档只记 judge.error，不拦确定性结论）
  let judge: EvalJudgeResult | undefined;
  if (ctx.judgeDef) {
    try {
      const { text } = await runText(ctx.judgeDef, judgePrompt({ rubric: ctx.rubric, c, response: out.response, toolTrace: out.toolTrace }));
      judge = normalizeJudge(parseLooseJson(text));
    } catch (err) {
      judge = { rules: [], score: 0, dimensions: {}, error: `评分者输出用不上：${errMessage(err)}` };
    }
  }
  return composeResult(meta, checks, judge);
}

// —— 对比评测 ————————————————————————————————————————————————

function summaryOf(run: EvalRunRow): EvalSummary {
  return run.summary as unknown as EvalSummary;
}

function comparisonOf(a: EvalRunRow, b: EvalRunRow): EvalComparison {
  const byId = new Map((a.results as EvalCaseResult[]).map(r => [r.caseId, r]));
  const byCase = (b.results as EvalCaseResult[]).map(rb => {
    const ra = byId.get(rb.caseId);
    return {
      caseId: rb.caseId,
      query: rb.query,
      a: { passed: ra?.passed ?? null, score: ra?.score ?? null },
      b: { passed: rb.passed, score: rb.score },
    };
  });
  const sa = summaryOf(a);
  const sb = summaryOf(b);
  return {
    a: sa,
    b: sb,
    delta: { passRate: sb.passRate - sa.passRate, meanScore: sb.meanScore - sa.meanScore },
    regressions: byCase.filter(x => x.a.passed === true && x.b.passed === false).map(x => x.caseId),
    fixes: byCase.filter(x => x.a.passed === false && x.b.passed === true).map(x => x.caseId),
    byCase,
  };
}

/** 对比两次运行：必须同一个评测集（set_id 相同且冻结的用例一致）、都跑完——条件一致才能把差异读成能力变化 */
export async function evalCompareRuns(db: DbHandle, runAId: string, runBId: string): Promise<EvalComparison> {
  const [a, b] = await Promise.all([mustGetRun(db, runAId), mustGetRun(db, runBId)]);
  if (a.set_id !== b.set_id) {
    throw new ContractError(400, `两次运行不在同一份评测集上（${runAId} 在「${a.set_id}」，${runBId} 在「${b.set_id}」）——对比只在同一份评测集的两次运行之间做`);
  }
  if (JSON.stringify(a.cases) !== JSON.stringify(b.cases)) {
    throw new ContractError(400, `两次运行虽然同名评测集，但冻结的用例不一致（评测集在两次运行之间被改过）——改过的评测集要重跑基线再比`);
  }
  const notDone = [a, b].find(r => r.status !== 'done');
  if (notDone) {
    throw new ContractError(400, `运行 ${notDone.id} 还没跑完（现在是 ${notDone.status}）——等它收口再比`);
  }
  return comparisonOf(a, b);
}

// —— 自迭代 ————————————————————————————————————————————————

const ANALYST_SYSTEM = `你是 Hardesk 的自迭代分析师。任务：读完失败用例与评分规则，分析现有系统提示词的问题，提出新的系统提示词，让 Agent 修复这些失败而不丢失已有能力。
只输出一个 JSON 对象（不要输出别的文字）：
{"rationale":"为什么这样改（对准失败原因，一条一条说）","candidate":{"system":"<完整的新系统提示词>"}}
只改系统提示词（System Prompt）；技能（Skills）的改写暂不支持。新提示词要完整可独立使用，不要输出 diff。`;

const EDITOR_SYSTEM = `你是 Hardesk 的交互式编辑助手。按用户的指令改写给出的系统提示词，产出完整的新提示词（可独立使用，不要输出 diff）。
只输出一个 JSON 对象（不要输出别的文字）：
{"rationale":"按指令做了哪些改动","candidate":{"system":"<完整的新系统提示词>"}}`;

/** 分析师缺省＝被评 Agent 自己的模型配置（模型/执行器/参数照旧），人设换成分析师；给了 analyst 就用它（同样强制只读） */
function analystDefOf(base: AgentDefinition, analyst?: { id: string; version?: number }): (io: EvalsIo) => Promise<AgentDefinition> {
  return async (io: EvalsIo) => {
    if (analyst) return forceReadOnly(await resolveAgentVersion(io.db, io.repoRoot, analyst.id, analyst.version));
    return { ...forceReadOnly(base), name: `${base.name || base.id} · 分析师`, system: ANALYST_SYSTEM };
  };
}

function failureDigest(results: EvalCaseResult[]): string {
  return results
    .filter(r => r.passed === false || (r.passed === null && r.score !== null && r.score < 1))
    .map((r, i) => {
      const lines = [
        `【用例 ${i + 1}】${r.caseId}`,
        `问题：${r.query}`,
        `Agent 的回复：${r.response || `（这一条没跑出来：${r.error ?? '未知错误'}）`}`,
        `期望回答：${r.expectedAnswer ?? '（未给）'}`,
        `核对结果：${r.passed === false ? '没过' : '低分/无法判定'}${r.score !== null ? `（得分 ${r.score.toFixed(2)}）` : ''}`,
      ];
      for (const rule of r.judge?.rules ?? []) lines.push(`规则「${rule.rule}」：${rule.passed ? '过' : '没过'}${rule.note ? `——${rule.note}` : ''}`);
      if (r.judge?.error) lines.push(`评分者：${r.judge.error}`);
      return lines.join('\n');
    })
    .join('\n\n');
}

/** 自迭代（异步）：基线评测 → 分析师提案 → 候选回测 → 差异与提案存进回测运行的 summary.iteration。
 *  返回基线运行 id；界面轮询 iterateGet。候选定义＝基线定义只换 system（id 不变、version 仍是基于的那一版）。 */
export async function iterateStart(io: EvalsIo, input: {
  agentId: string; version?: number; setId: string;
  judge?: { id: string; version?: number };
  analyst?: { id: string; version?: number };
}): Promise<{ baselineRunId: string }> {
  const set = await mustGetSet(io.db, input.setId);
  const baseDef = await resolveAgentVersion(io.db, io.repoRoot, input.agentId, input.version);
  const judge = input.judge ? await resolveAgentVersion(io.db, io.repoRoot, input.judge.id, input.judge.version) : null;
  const analystOf = analystDefOf(baseDef, input.analyst);
  const baselineId = randomUUID();
  await insertRun(io.db, {
    id: baselineId, agent_id: baseDef.id, agent_version: baseDef.version, set_id: set.id, kind: 'baseline',
    status: 'queued', candidate: snap(baseDef), judge: judge ? snap(judge) : null, cases: set.cases, rubric: set.rubric,
  });
  enqueue(io, baselineId, async () => {
    try {
      // ① 基线（不在此收口：分析/回测完成前基线保持 running，界面不会看到「完成」闪一下再变「失败」）
      await executeEvalRun(io, baselineId, { finalize: false });
      const baseline = await mustGetRun(io.db, baselineId);
      if (baseline.status !== 'running') return; // failed（含已取消）：整轮到此为止，失败原因已在行里
      const results = baseline.results as EvalCaseResult[];
      const summary = summarize(results);
      if (!results.some(r => r.passed === false || (r.passed === null && r.score !== null && r.score < 1))) {
        // 基线全过：没有要修的失败，不烧分析也不回测——迭代停在基线（界面看到「没有要修的失败」）
        await patchRun(io.db, baselineId, { status: 'done', summary: { ...summary, iteration: { skipped: '基线全部用例已通过：没有要修的失败，未生成候选' } } as unknown as Record<string, unknown>, finished_at: new Date() });
        return;
      }
      // ② 分析：产出提案（坏 JSON/缺候选 → 整轮 failed 带人话）
      const analystDef = await analystOf(io);
      const runText = io.runText ?? defaultTextRunner(io);
      const { text } = await runText(analystDef, `当前 Agent 的系统提示词：
${baseDef.system || '（空）'}

评分规则：
${baseline.rubric}

没过或低分的用例：
${failureDigest(results)}

请分析失败原因并提出新的系统提示词。`);
      const proposal = normalizeProposal(parseLooseJson(text));
      // 基线收口（到这里迭代才算成立：往后是回测与差异，都在回测行上继续）
      await patchRun(io.db, baselineId, { status: 'done', summary: summary as unknown as Record<string, unknown>, finished_at: new Date() });
      // ③ 回测：候选定义再跑一轮（kind=candidate，base_run_id 指向基线）
      const candidateDef: AgentDefinition = { ...baseDef, system: proposal.system };
      const candidateId = randomUUID();
      await insertRun(io.db, {
        id: candidateId, agent_id: baseDef.id, agent_version: baseDef.version, set_id: set.id, kind: 'candidate',
        status: 'queued', candidate: snap(candidateDef), judge: judge ? snap(judge) : null, cases: baseline.cases, rubric: baseline.rubric, base_run_id: baselineId,
      });
      await executeEvalRun(io, candidateId);
      const candidate = await mustGetRun(io.db, candidateId);
      if (candidate.status !== 'done') return; // 回测失败/被取消：提案还在候选行的候选定义里，差异等重跑
      // ④ 差异：对照基线看「原有成功有没有退化、关键失败有没有修复」，连同提案存进回测运行
      const compare = await evalCompareRuns(io.db, baselineId, candidateId);
      await patchRun(io.db, candidateId, { summary: { ...(candidate.summary ?? {}), iteration: { proposal: { rationale: proposal.rationale, system: proposal.system }, compare } } });
    } catch (err) {
      // 分析师坏档等整轮级的失败：落在基线行上（iterateGet 就是轮询它）
      await patchRun(io.db, baselineId, { status: 'failed', error: errMessage(err), finished_at: new Date() }).catch(() => { /* 行可能已被删 */ });
    }
  });
  return { baselineRunId: baselineId };
}

export interface IterateProposal { rationale: string; system: string }

export async function iterateGet(db: DbHandle, baselineRunId: string): Promise<{
  baseline: EvalRunRow;
  candidate?: EvalRunRow;
  proposal?: IterateProposal;
}> {
  const baseline = await mustGetRun(db, baselineRunId);
  if (baseline.kind !== 'baseline') {
    throw new ContractError(400, `运行 ${baselineRunId} 不是自迭代的基线（kind=${baseline.kind}）——从 iterateStart 返回的 baselineRunId 轮询`);
  }
  const r = db.t.eval_runs;
  const [candidate] = await db.d.select().from(r)
    .where(and(eq(r.kind, 'candidate'), eq(r.base_run_id, baselineRunId)))
    .orderBy(desc(r.created_at)).limit(1);
  if (!candidate) return { baseline };
  const iteration = (candidate.summary as { iteration?: { proposal?: IterateProposal } } | null)?.iteration;
  return {
    baseline,
    candidate,
    ...(iteration?.proposal ? { proposal: iteration.proposal } : {}),
  };
}

// —— 自然语言改草稿 ————————————————————————————————————————————

/** 草稿（异步）：编辑者按指令改写当前 system，产出草稿定义（不进 Agent 库）。status done 时 candidate 存草稿、
 *  summary.proposal 存改写说明；要评测它就 evalRunStart { candidateRunId }，要应用就在界面二次确认后调 agentsSave。 */
export async function evalDraft(io: EvalsIo, input: { agentId: string; version?: number; instruction: string }): Promise<{ run: EvalRunRow }> {
  const def = await resolveAgentVersion(io.db, io.repoRoot, input.agentId, input.version);
  const editorDef: AgentDefinition = { ...forceReadOnly(def), name: `${def.name || def.id} · 编辑`, system: EDITOR_SYSTEM };
  const runId = randomUUID();
  const run = await insertRun(io.db, {
    id: runId, agent_id: def.id, agent_version: def.version, set_id: '', kind: 'draft',
    status: 'queued', candidate: null, judge: null, cases: [], rubric: '',
  });
  enqueue(io, runId, async () => {
    try {
      await patchRun(io.db, runId, { status: 'running' });
      const runText = io.runText ?? defaultTextRunner(io);
      const { text } = await runText(editorDef, `当前的系统提示词：
${def.system || '（空）'}

用户的指令：${input.instruction}

请按指令改写系统提示词。`);
      const proposal = normalizeProposal(parseLooseJson(text));
      await patchRun(io.db, runId, {
        status: 'done',
        candidate: snap({ ...def, system: proposal.system }),
        summary: { proposal: { rationale: proposal.rationale, system: proposal.system } },
        finished_at: new Date(),
      });
    } catch (err) {
      await patchRun(io.db, runId, { status: 'failed', error: errMessage(err), finished_at: new Date() }).catch(() => { /* 行可能已被删 */ });
    }
  });
  return { run };
}

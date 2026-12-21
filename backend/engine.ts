// hardesk 引擎：状态机 + 编排。
// 执行约束：评审反馈线（意见写 transition_note）、连续打回 3 轮帽
// （基线=最近升级/重入后）、自检 2 次帽、空 diff P1、规划者真工位、tick 单飞、
// merge-base diff、合并闭环（--no-ff+复验+删支清坞位）。
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { and, desc, eq, sql } from 'drizzle-orm';
import { txHandle, dbError, type DbHandle } from './db/pg.js';
/** 错误消息：先还原驱动原始错误（Drizzle 包装的消息带 SQL 与参数值），再取人话 */
function messageOf(err: unknown): string {
  const e = dbError(err);
  return e instanceof Error ? e.message : String(e);
}
import {
  EventRow, TaskRow, TaskStatus, TERMINAL_STATUSES, TRANSITIONS, AgentMode, AgentRow,
  getTask, insertEscalation, closeEscalations, listEvents, listTasks, updateTask,
  getAgent, getSetting, setSetting, insertProposal, insertEvent, insertArtifact, insertBrief, writeIntakeArtifacts, type IntakeMaterial, openBriefExists, openUrgentBriefs, autoResolveBriefs, recordOp, recentRejectedProposals, todayProposalCount, nextProposalRound, consecutiveDryRounds, consecutiveFailedAutoTasks,
} from './db.js';
import { RepoConfig, ensureTaskWorktree, mergeTaskBranch, runCheckCommands, taskDiff, commitTaskWork, taskBranch, classifyMergeFailure, runProjectCommand, worktreeHead, diffSince, taskHasUnmergedChanges, taskWorktreePath, type TaskMergeResult, type MergeFailureKind } from './worktree.js';
import { acquireMergeLease, MergeInProgressError } from './merge-lock.js';
import { parseKnowledge, parseGlobalKnowledge, knowledgeBriefTwoLayer, appendKnowledge } from './knowledge.js';
import { createHarness, type HarnessKind, type IntegrationVerdict, type ReviewDecision } from './harness/adapter.js';
import { evaluateMergeTier, changedFilesFromDiff, globMatch } from './risk.js';
import { loadSkills, pinnedSkillPrompt, modePrompt, normalizeBindings } from './skills.js';
import { readAgentMemory, appendAgentMemory } from './memory.js';
import { parseWorkflowDoc, collectWorkflowIssues, repairableWorkflowView, AGENT_NODE, SCRIPT_NODE, HUMAN_NODE, agentSpecOf, humanSpecOf, stepChangesName, type WorkflowDoc } from './workflow.js';
import { resolveNodeAgent } from './workflow-project.js';
import { agentMcpServers, agentWritesWorkspace, builtinEntryOf, type AgentDefinition } from '../shared/schemas/agentDef.js';
import { openMcpRun } from './mcp.js';
import { readProjectCommands } from './config.js';
import {
  runAgentStep, runScriptStep, enterHumanStep, followOutlet, holdForHuman, latestHold, outletsOf, outletTarget, nodeOf as nodeIn,
  GENERIC_NODES, HUMAN_NOTE_ARTIFACT, STEP_DIFF_MAX, type AgentNodeArgs, type AgentNodeRun,
} from './pipeline.js';
import { agentNodePrompt, type HarnessProfileSpec } from './harness/prompts.js';
import { limitsOf, type RunLimits } from '../shared/schemas/limits.js';

const MAX_SELF_CHECK_RETRIES = 2;
const MAX_REVIEW_REJECTS = 3;
const TICK_TASK_LIMIT = 5;

// —— 拍级看门狗兜底（2026-11-18）：单拍 45 分钟运行预算 ——
// 预算数学：一拍最多 TICK_TASK_LIMIT(5) 任务×站帽叠乘（roles.ts IMPL/INTEGRATE 各 30min、
// REVIEW 6min、PLANNER 10min）可以正当超过 45min（5×30min=150min）——本帽定位是「悬挂兜底」
// 而非吞吐 SLA：健康慢拍误命中走 escalated 人工重驱动（拍级超时 ≠ 内容不合格），合法长拍场景
// 用 HARDESK_TICK_TIMEOUT_MS 上调（或 0 关闭）。层级：拍层帽 > 站层帽（roles.ts/runner.ts 不动，
// 站帽继续各自拦截单工位悬挂；本帽只拦「整拍永不收官」的失速——两帽互补不混淆）。
export const TICK_TIMEOUT_MS = 45 * 60_000;
/** 看门狗轮询步长：不挂真实 45min 定时器（测试需假时钟注入 now，见 EngineTickOpts） */
const TICK_WATCHDOG_POLL_MS = 1_000;

function resolveTickTimeoutMs(override?: number): number {
  if (override !== undefined) return override;
  const v = Number(process.env.HARDESK_TICK_TIMEOUT_MS ?? '');
  return Number.isFinite(v) && v > 0 ? v : TICK_TIMEOUT_MS;
}

export const REQUIRED_GATES = ['self_check', 'rerun', 'review'] as const;
export type GateKind = (typeof REQUIRED_GATES)[number];

// —— 状态机服务 ——

export function assertTransition(from: TaskStatus, to: TaskStatus): void {
  if (TERMINAL_STATUSES.includes(from)) throw new Error(`终态任务不允许迁移（当前 ${from}）`);
  if (!TRANSITIONS[from].includes(to)) {
    throw new Error(`不允许的迁移：${from} → ${to}（合法目标：${TRANSITIONS[from].join('/')}）`);
  }
}

export async function transitionTask(db: DbHandle, id: string, to: TaskStatus, note?: string, actor?: HumanActor, doc?: WorkflowDoc | null): Promise<TaskRow> {
  const current = await getTask(db, id);
  if (!current) throw new Error(`task ${id} not found`);
  assertTransition(current.status, to);
  if (to === 'merged') {
    // 出口闸：这条流程要求的门禁最新全绿（手工调用同样被拦）——合并由 CLI 在此之前跑 git 闭环
    const gates = foldGateStatus(await listEvents(db, id));
    const notGreen = unpassedGates(gates, doc ?? null);
    if (notGreen.length > 0) throw new Error(`门禁未全绿，禁止合并（未通过：${notGreen.join('/')}）`);
  }
  await updateTask(db, id, { status: to });
  await insertEvent(db, id, 'state_change', { from: current.status, to });
  if (current.status === 'escalated' && to !== 'escalated') {
    await closeEscalations(db, id); // 离开升级态=人已处理，关升级单（Slice 2.8）
    await autoResolveBriefs(db, id, `任务离开升级态（→${to}）`); // 该任务战报随之闭环——human-waiting 不假性卡死
  }
  if (note) await insertEvent(db, id, 'transition_note', { from: current.status, to, note });
  // auth 拍板批 3：带 actor 的人工状态迁移（resume/revert/abandon/reopen 等外部动词）落人工审计行，
  // 实迁成功才记（守卫拒=零残留零审计）；from/to 即「记录状态」——resume 审计（escalated→implementing 等）
  // 由本行覆盖。引擎拍内自动迁移不传 actor=零新行（与自动闸既有的 state_change auto:true 分流）。
  if (actor) await recordHumanDecision(db, id, 'transition', actor, { from: current.status, to, ...(note ? { note } : {}) });
  return (await getTask(db, id))!;
}

export async function recordGate(db: DbHandle, taskId: string, gate: GateKind | 'design_review' | 'integration_check', passed: boolean, detail?: string): Promise<void> {
  await insertEvent(db, taskId, 'gate_result', { gate, passed, ...(detail ? { detail } : {}) });
}

/** 合并成功战报（Slice 2.8 抄 hub handoff 结构）：v1=模板组装（三闸事实+验收+下一步），LLM 总结 Slice 3 后升级 */
export async function mergeBrief(db: DbHandle, task: TaskRow, mergeCommit: string, auto: boolean): Promise<void> {
  const id8 = task.id.slice(0, 8);
  const summary = [
    `【handoff】`,
    `- 结果：${auto ? 'T0 自动合并' : '人签合并'}——commit ${mergeCommit.slice(0, 12)}`,
    `- 验收：${task.acceptance_criteria.replace(/\n+/g, ' ').slice(0, 200)}`,
    `- 下一步：${task.parent_task_id ? `子单收官，回灌父单 ${task.parent_task_id.slice(0, 8)} 聚合` : '无父单——如需后续走新进件'}`,
  ].join('\n');
  await insertBrief(db, {
    task_id: task.id, type: 'result', priority: 'normal',
    title: `已合 ${id8}：${task.title.slice(0, 60)}`,
    summary, source: 'engine',
    artifacts: [{ kind: 'commit', ref: mergeCommit.slice(0, 40), branch: task.branch ?? undefined }],
  });
}

export async function escalateTask(db: DbHandle, taskId: string, severity: 'P0' | 'P1' | 'P2', reason: string, actions?: string[]): Promise<void> {  const current = await getTask(db, taskId);
  if (!current) throw new Error(`task ${taskId} not found`);
  assertTransition(current.status, 'escalated');
  await updateTask(db, taskId, { status: 'escalated' });
  await insertEscalation(db, taskId, severity, reason);
  await insertEvent(db, taskId, 'escalation', { severity, reason: reason.slice(0, 900) });
  // Slice 2.8 战报：升级即汇报（P0/P1=紧急——未决时自动提案被 human-waiting 卡住；P2=知会级）
  const title = `[${severity}] ${reason.split('\n')[0].slice(0, 80)}`;
  if (!(await openBriefExists(db, taskId, title))) {
    await insertBrief(db, {
      task_id: taskId, type: 'error', priority: severity === 'P2' ? 'info' : 'urgent',
      title, summary: reason.slice(0, 1000), source: 'engine',
      actions: actions ?? (severity === 'P0' ? ['观察窗 resume 带定向 note 重做', '或 abandoned 止损'] : ['观察窗 resume / revert 处置']),
    });
  }
}

async function getReviewDecision(run: () => Promise<ReviewDecision>): Promise<ReviewDecision> {
  try {
    return await run();
  } catch (err) {
    return { passed: null, comments: err instanceof Error ? err.message : String(err), retryable: (err as NodeJS.ErrnoException)?.code === 'ETIMEDOUT' };
  }
}

/** 无评审结论不记 gate_result，也不触发施工。仅可识别的超时重试一次。 */
async function holdReviewFailure(db: DbHandle, taskId: string, gate: 'review' | 'design_review', result: ReviewDecision): Promise<boolean> {
  const events = await listEvents(db, taskId);
  const previous = events.reverse().find(e => e.kind === 'escalation' ||
    ((e.kind === 'gate_result' || e.kind === 'review_execution_failed') && e.payload.gate === gate));
  const retry = result.retryable === true && previous?.kind !== 'review_execution_failed';
  const detail = result.comments.slice(0, 900);
  await insertEvent(db, taskId, 'review_execution_failed', { gate, detail, retry });
  if (!retry) {
    const name = gate === 'review' ? '工程评审' : '设计评审';
    await escalateTask(db, taskId, 'P1', `${name}未取得有效结论（非打回）：${detail}`,
      ['检查评审运行器或卡片配置；施工结果未被打回']);
  }
  return !retry;
}

/** 瞬态合并失败重试预算：环境性失败（树脏/锁/进程/网络/git 临时故障）自动重跑次数上限。
 *  动机：2026-11-13 主树 EOF 假脏挡 ff-only 合并致 P2 升级案——环境复原即可过，叫人打回是误伤。 */
export const MAX_MERGE_RETRIES = 2;
export const MERGE_RETRY_DELAY_MS = 5_000; // 重试前短退避（lock/进程释放窗口；测试用 HARDESK_MERGE_RETRY_DELAY_MS=0 调速）

function resolveRetryDelayMs(override?: number): number {
  if (override !== undefined) return override;
  const v = Number(process.env.HARDESK_MERGE_RETRY_DELAY_MS ?? '');
  return Number.isFinite(v) && v >= 0 ? v : MERGE_RETRY_DELAY_MS;
}

export interface MergeRetryOpts {
  /** 每次重试前的退避毫秒（缺省 MERGE_RETRY_DELAY_MS，可被 HARDESK_MERGE_RETRY_DELAY_MS 覆写） */
  retryDelayMs?: number;
  /** 重试前钩子（拿失败信息做留痕/断言；默认空） */
  onRetry?: (info: { attempt: number; used: number; kind: MergeFailureKind; stage: string; detail: string }) => Promise<void> | void;
  /** 升级/重试留痕回调（缺省丢弃） */
  log?: (msg: string) => void;
  /** reason 前缀（T0 自动轨「自动合并」/签字轨「合并」），沿用旧文案口径 */
  reasonPrefix?: string;
  /** 内容冲突缓决（2026-11-13 冲突恢复边）：true=content 失败**不升 P2 不写升级事件**，
   *  改返回 outcome='conflict' 交调用方沿图路由整合工位——判定书/升级由整合工位语义产出，
   *  wrapper 不得抢先写 escalation（事件序污染：先升后翻回=事件流留鬼影 P2）。
   *  缺省 false=旧语义（content 立即升 P2 收口）。 */
  deferContent?: boolean;
}

/** 合并统一重试 wrapper（四轨收口：T0 自动轨 ×2 + 签字轨 + 桥侧）：
 *  - 内容性失败（冲突/复验红）→ deferContent 时返回 'conflict' 交调用方消化；否则立即升 P2（标「内容冲突」，不烧预算）
 *  - 环境性失败 → 预算内自动重试（短退避），成功归零计数；超限升 P2 标「环境故障」+处置建议（检查主树后「重试合并」，不是叫人打回施工）
 *  调用方保持旧语义：只拿到 ok 结果走成功分支，失败分支已在此升级收口。 */
export async function mergeWithRetry(
  db: DbHandle,
  taskId: string,
  attempt: () => Promise<TaskMergeResult>,
  opts: MergeRetryOpts = {},
): Promise<{ outcome: 'merged' | 'escalated' | 'conflict'; result: TaskMergeResult; kind: MergeFailureKind | null }> {
  const prefix = opts.reasonPrefix ?? '合并';
  let used = (await getTask(db, taskId))?.merge_retries ?? 0;
  for (let n = 1; ; n++) {
    const m = await attempt();
    if (m.ok) {
      if (used > 0) await updateTask(db, taskId, { merge_retries: 0 }); // 成功归零（预算不跨成功留存）
      return { outcome: 'merged', result: m, kind: null };
    }
    const kind = m.kind ?? classifyMergeFailure(m.stage, m.detail);
    if (kind === 'content') {
      if (opts.deferContent) {
        // 缓决：交整合工位消化（判定书/升级语义由工位产出）——wrapper 不写任何升级事件
        opts.log?.(`#${taskId.slice(0, 8)} ${prefix}内容冲突（${m.stage}）——不升 P2，沿冲突恢复边交整合工位产判定书`);
        return { outcome: 'conflict', result: m, kind: 'content' };
      }
      const reason = `${prefix}失败（内容冲突，${m.stage}）：${m.detail.slice(0, 280)}\n处置：冲突重试无意义——人工解决冲突后「重试合并」，或 resume 打回重做。`;
      await escalateTask(db, taskId, 'P2', reason, ['人工解决冲突后「重试合并」', '或 resume 打回重做']);
      opts.log?.(`#${taskId.slice(0, 8)} ${prefix}失败（内容冲突，${m.stage}），升级 P2`);
      return { outcome: 'escalated', result: m, kind: 'content' };
    }
    used += 1;
    await updateTask(db, taskId, { merge_retries: used });
    if (used > MAX_MERGE_RETRIES) {
      const reason = `${prefix}失败（环境故障——已自动重试 ${MAX_MERGE_RETRIES} 次仍失败，${m.stage}）：${m.detail.slice(0, 280)}\n处置：这是环境问题不是施工问题——检查主工作树（未提交改动/index.lock/进程占用）后用「重试合并」重跑即可。`;
      await escalateTask(db, taskId, 'P2', reason, ['检查主工作树后「重试合并」重跑', '确认不再处理后 abandoned 止损']);
      opts.log?.(`#${taskId.slice(0, 8)} ${prefix}失败（环境故障）超重试预算，升级 P2`);
      return { outcome: 'escalated', result: m, kind: 'env' };
    }
    opts.log?.(`#${taskId.slice(0, 8)} ${prefix}环境故障（${m.stage}）第 ${used}/${MAX_MERGE_RETRIES} 次自动重试…`);
    await opts.onRetry?.({ attempt: n, used, kind, stage: m.stage, detail: m.detail });
    const delay = resolveRetryDelayMs(opts.retryDelayMs);
    if (delay > 0) await new Promise(r => setTimeout(r, delay));
  }
}

export function foldGateStatus(events: EventRow[]): Record<GateKind, 'pass' | 'fail' | 'pending'> & { design_review?: 'pass' | 'fail' | 'pending' } {
  const gates: ReturnType<typeof foldGateStatus> = { self_check: 'pending', rerun: 'pending', review: 'pending' };
  for (const e of events) {
    if (e.kind === 'review_execution_failed') {
      const gate = e.payload.gate;
      if (gate === 'review' || gate === 'design_review') gates[gate] = 'pending';
      continue;
    }
    if (e.kind !== 'gate_result') continue;
    const gate = (e.payload as Record<string, unknown>).gate as string | undefined;
    if (!gate) continue;
    // M13 设计闸：动态第四闸——只对发生过 design_review 事件的任务出现（非前端任务不显示，不进出口必查清单）
    if (gate === 'design_review') {
      gates.design_review = (e.payload as Record<string, unknown>).passed ? 'pass' : 'fail';
      continue;
    }
    if (!(gate in gates)) continue;
    gates[gate as GateKind] = (e.payload as Record<string, unknown>).passed ? 'pass' : 'fail';
  }
  return gates;
}

/** 这条流程要求哪些老闸必须绿：图里有哪些检查节点就查哪些（手搭流程没有自检/复验/评审节点时不设必查项）；没有图=老开发线全查 */
function requiredGatesFor(doc: WorkflowDoc | null): readonly string[] {
  if (!doc) return REQUIRED_GATES;
  const has = (type: string) => doc.nodes.some(n => n.type === type);
  const out: string[] = [];
  if (has('hardesk.gate.selfcheck')) out.push('self_check');
  if (has('hardesk.gate.rerun')) out.push('rerun');
  if (has('hardesk.station.reviewer')) out.push('review');
  return out;
}

function unpassedGates(gates: ReturnType<typeof foldGateStatus>, doc: WorkflowDoc | null = null) {
  const base = requiredGatesFor(doc);
  const required: string[] = gates.design_review === undefined ? [...base] : [...base, 'design_review'];
  return required.filter(g => (gates as Record<string, string | undefined>)[g] !== 'pass');
}

export async function latestRejectNote(db: DbHandle, taskId: string): Promise<string | null> {
  const rejects = (await listEvents(db, taskId)).filter(
    e => e.kind === 'transition_note' && (e.payload as Record<string, unknown>).to === 'implementing',
  );
  const latest = rejects[rejects.length - 1];
  return latest ? String((latest.payload as Record<string, unknown>).note ?? '') : null;
}

// —— 编排 ——

export interface EngineAdapter {
  prepareWorktree(taskId: string): Promise<string>;
  runPlanner(args: { taskId: string; title: string; acceptanceCriteria: string; scoutBrief?: string | null; knowledgeBrief?: string | null; stationSkills?: string[]; station?: string }): Promise<{ plan: string; summary: string; halt?: string }>;
  /** 侦察段（军团化 M1.5，可选）：scout 卡实地看仓产简报；profile=引擎侧已解析的工位卡 */
  runScout?(args: { taskId: string; title: string; acceptanceCriteria: string; profile: SlotSpec }): Promise<{ brief: string; halt?: string }>;
  /** PM 初审+拆单（军团化 M2，可选）：profile=引擎侧已解析的 PM 卡 */
  runDecompose?(args: { taskId: string; title: string; acceptanceCriteria: string; profile: SlotSpec; knowledgeBrief?: string | null; workflows?: WorkflowSummary[] }): Promise<DecomposeDecision>;
  /** 项目知识检索（M8b，可选）：给任务文本返回 KNOWLEDGE/ 相关条目摘要，无知识库/无命中返回 null */
  knowledgeBrief?(query: string): string | null;
  /** 知识沉淀（Slice 5-β）：合并后自动调——评审+施工材料喂 knowledgeDraft 判值不值得入库+分 project/global 层 */
  knowledgeDraft?(args: { task: { id: string; title: string; acceptanceCriteria: string }; material: string; profile: { name: string; role: string; domain: string; modelRef: string } }): Promise<{ draft: { file: 'decisions' | 'pitfalls' | 'conventions' | ''; scope: 'project' | 'global' | 'agent'; title: string; body: string }; usage: { input: number; output: number } }>;
  /** 需求提出者（M10，可选）：愿景+现状 → 0~3 条提案 */
  runPropose?(args: { vision: string; backlog: string[]; recentMerged: string[]; recentRejected: { title: string; reason: string }[]; knowledgeBrief?: string | null; profile: SlotSpec }): Promise<{ proposals: { title: string; acceptanceCriteria: string; rationale?: string }[] }>;
  /** YAGNI 评审者（M10，可选）：单条提案四审 */
  runGatekeep?(args: { vision: string; proposal: { title: string; acceptanceCriteria: string; rationale?: string }; recentMerged: string[]; recentRejected: { title: string; reason: string }[]; knowledgeBrief?: string | null; profile: SlotSpec }): Promise<{ verdict: 'pass' | 'reject'; reason: string }>;
  runImplementer(args: { taskId: string; title: string; acceptanceCriteria: string; worktreePath: string; feedback: string | null; plan: string | null; stationSkills?: string[] }): Promise<{ finished: boolean; summary: string }>;
  runReviewer(args: { taskId: string; title: string; acceptanceCriteria: string; diff: string; stationSkills?: string[] }): Promise<ReviewDecision>;
  /** 设计评审闸（M13，可选）：designer 卡审前端 diff 的 UI/UX；profile=引擎侧已解析的设计师卡。
   *  M13b：screenshotPath=发现的页面截图（.hardesk/design/<taskId>.png），有则附图送审（zcode 轨多模态）。 */
  runDesignReview?(args: { taskId: string; title: string; acceptanceCriteria: string; diff: string; profile: SlotSpec; screenshotPath?: string }): Promise<ReviewDecision>;
  taskDiff(taskId: string): Promise<string>;
  commitWorktree(taskId: string): Promise<void>;
  runSelfCheck(worktreePath: string): Promise<{ passed: boolean; detail: string }>;
  runRerun(worktreePath: string): Promise<{ passed: boolean; detail: string }>;
  /** T0 自动合并（政策允许时引擎直呼）；缺省=无自动档 */
  mergeTask?(taskId: string): Promise<TaskMergeResult>;
  /** 整合工位（合并冲突恢复，可选）：消化两边产出，产结构化判定书（union|pick|escalate）；缺省=无整合档（冲突照旧升 P2）。
 *  分支拓扑（base/任务分支）由适配器自查（realAdapter 持 RepoConfig+tasks 表），引擎只供单据与冲突材料。 */
  runIntegrate?(args: {
    taskId: string;
    title: string;
    acceptanceCriteria: string;
    profile: { slug: string; name: string; role: string; modelRef: string; systemPrompt?: string; harness?: string };
    conflictDetail: string;
    diff: string;
  }): Promise<IntegrationVerdict>;
  /** 手搭管线（2026-12-04）：Agent 节点执行一次（可选）。引擎负责输入、核对交付、落产物和推进；适配器只跑执行器 */
  /** 跑一个 Agent 节点：agent 是解析好的那份定义（内联原样／引用读库／引用并覆盖已合并） */
  runAgentNode?(args: AgentNodeArgs, agent: AgentDefinition): Promise<AgentNodeRun>;
  /** 手搭管线：在工作区里跑一条登记的命令 */
  runScript?(args: { command: { name: string; command: string; cwd?: string }; worktreePath: string }): Promise<{ passed: boolean; log: string }>;
  /** Agent 交付的文件里哪些路径在工作区不存在（缺省=不核对） */
  missingPaths?(taskId: string, files: string[]): Promise<string[]>;
  /** 任务分支相对基线有没有未合并的改动（缺省=没有） */
  unmergedChanges?(taskId: string): Promise<boolean>;
  /** 可改工作区的 Agent 开跑前后：记下起点提交 → 提交改动并返回这一步的 diff（没改动=null）。缺省=不提交、不产 diff */
  stepBegin?(taskId: string): Promise<string | null>;
  stepEnd?(taskId: string, startedFrom: string | null, title: string): Promise<string | null>;
}

export interface EngineTickResult {
  processed: number;
  transitions: number;
  escalated: number;
  awaitingHuman: number;
  log: string[];
}

// —— 工作流换装（军团化 M1，2026-10-22 拍板：固定骨架可换装）———

/** hardesk.json workflow 段：四段语义不变，每段绑哪张 Agent 卡可配。 */
export interface WorkflowSlots {
  planner: string; // agent slug
  implementer: string;
  reviewer: string;
  scout?: string; // 军团化 M1.5：可选侦察段（planning 前），简报喂规划者
  designer?: string; // M13：可选设计评审段（前端 diff 命中 designPaths 时，review 绿后加一道 UI/UX 闸）
  reviewRejectCap?: number; // 连续打回升级帽，默认 3（review 与 design_review 各自计数共用此帽）
  humanGates?: string[]; // 目前支持 'post_review'（三闸绿后强制停人审，T0 政策之上的硬闸）
}

export const DEFAULT_WORKFLOW_SLOTS: WorkflowSlots = {
  planner: 'planner',
  implementer: 'implementer',
  reviewer: 'reviewer',
};

/** 绑定工位的 Agent 卡解析结果（喂 HarnessProfileSpec） */
export interface SlotSpec {
  slug: string;
  name: string;
  role: string;
  modelRef: string;
  systemPrompt?: string;
  harness?: string; // M11：卡级执行器（'pi'|'zcode'；缺省=全局 hardesk.json harness）
  thinking?: string; // 思考档位（2026-12-13）：卡上选的；没选＝执行器缺省
  mode?: AgentMode; // Slice 2.8：执行模式档（透传给界面/提示词；硬闸随 Slice 3）
  skills?: { identifier: string; mode: 'pinned' | 'auto' | 'disabled' }[]; // Slice 2.8：技能绑定（一化后）
  params?: Record<string, unknown>; // Slice 6a：模型参数（pi 轨透传；zcode 轨不支持）
  limits?: RunLimits; // 运行上限（卡 props.limits）：预算与自动重试次数
}

/** SlotSpec → 喂执行器的档案。选卡直接问、HR 分析、CLI 原先各手拼一份，卡上多一个字段就有一处不带
 *  （运行上限就是这么漏的）——合成这一处，各处按需覆盖个别字段。 */
export function harnessProfileOf(p: SlotSpec, overrides: Partial<HarnessProfileSpec> = {}): HarnessProfileSpec {
  return {
    name: p.name, role: p.role, domain: 'general', modelRef: p.modelRef,
    ...(p.systemPrompt ? { systemPrompt: p.systemPrompt } : {}),
    ...(p.params ? { params: p.params } : {}),
    ...(p.harness ? { harness: p.harness } : {}), ...(p.thinking ? { thinking: p.thinking } : {}),
    ...(p.limits ? { limits: p.limits } : {}),
    ...overrides,
  };
}

/** 解析工位卡：agents 表优先（含 hardesk.json 声明），缺则代码默认卡兜底
 *  （声明式全自定义团队没种默认卡也能解析），再缺=配置错误抛人话。
 *  Slice 2.8：带 repoRoot 时富化——pinned 技能正文与模式档提示拼进 systemPrompt（hub SkillContextProvider 同款）。 */
/** Agent 节点的运行档案：从解析出的 Agent 定义来——模型、推理强度、模型参数、执行器、运行上限 */
export function agentProfileOf(nodeName: string, agent: AgentDefinition): HarnessProfileSpec {
  return {
    name: agent.name || nodeName, role: 'agent', domain: 'general', modelRef: agent.model.id, harness: agent.harness,
    ...(agent.model.effort ? { thinking: agent.model.effort } : {}),
    ...(agent.model.params && Object.keys(agent.model.params).length ? { params: agent.model.params } : {}),
    ...(agent.limits && Object.keys(agent.limits).length ? { limits: agent.limits } : {}),
  };
}

/** 行为档推出的工具预设怎么落到执行器上：没带内置工具集＝不带工具；plan／ask＝只读；auto／implement＝读写 */
export function presetToolsOf(agent: AgentDefinition): 'none' | 'read' | 'write' {
  if (builtinEntryOf(agent) === undefined) return 'none';
  return agent.mode === 'plan' || agent.mode === 'ask' ? 'read' : 'write';
}

export async function resolveSlot(db: DbHandle, slug: string, repoRoot?: string): Promise<SlotSpec> {
  const enrich = (s: SlotSpec, a: AgentRow | undefined): SlotSpec => {
    if (!a || !repoRoot) return s;
    const skills = loadSkills(repoRoot);
    const bindings = normalizeBindings(a.skills);
    const extra = [pinnedSkillPrompt(skills, bindings), a.mode ? modePrompt(a.mode) : ''].filter(Boolean).join('\n\n');
    return {
      ...s,
      mode: a.mode ?? undefined,
      skills: bindings,
      systemPrompt: [s.systemPrompt, extra].filter(Boolean).join('\n\n') || undefined,
    };
  };
  const a = await getAgent(db, slug);
  if (a) {
    const limits = limitsOf(a.props);
    return enrich({ slug: a.slug, name: a.name, role: a.role, modelRef: a.model_ref, systemPrompt: a.props?.systemPrompt, ...(a.harness && a.harness !== 'pi' ? { harness: a.harness } : {}), ...(a.props?.thinking ? { thinking: a.props.thinking } : {}), ...(limits ? { limits } : {}) }, a);
  }
  // 没有内置的默认卡：空白项目里任何 slug 都解析不到，直说去哪配
  throw new Error(`workflow 引用未知 Agent 卡「${slug}」——这个项目里没有这张卡（新项目不带默认卡：先在项目设置的模型分区配好供应商，再到军团页建卡，或在 hardesk.json 的 agents 段里声明）`);
}

async function autoAssign(db: DbHandle, task: TaskRow, wf: WorkflowSlots): Promise<void> {
  // 军团化 M1：工位绑 Agent 卡（slug 存 tasks.*_profile_id 三列，零迁移轨）
  if (!task.planner_profile_id) await updateTask(db, task.id, { planner_profile_id: (await resolveSlot(db, wf.planner)).slug });
  if (!task.implementer_profile_id) await updateTask(db, task.id, { implementer_profile_id: (await resolveSlot(db, wf.implementer)).slug });
  if (!task.reviewer_profile_id) await updateTask(db, task.id, { reviewer_profile_id: (await resolveSlot(db, wf.reviewer)).slug });
}

let inflightTick: Promise<EngineTickResult> | null = null;

/** 拍级在飞探针：doEngineTick 每任务迭代（及 DAG 工位步进）更新——外层看门狗超时时据此留尸。 */
export interface TickInflightProbe {
  taskId: string | null;
  station: string | null; // DAG 轨=当前工位节点名；legacy 轨无工位置 null
  track: 'dag' | 'legacy' | null;
  phase: string | null; // 迭代起始粗粒度状态快照（留尸时以超时时刻库内实时状态为准）
  taskStartedAt: string | null;
}

/** 拍级看门狗超时拒绝（拒因唯一真相：留尸/升级已在拒绝前尽力落盘） */
export class TickTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TickTimeoutError';
  }
}

/** engineTick 注入项：now=同时控制留痕时间和看门狗预算的测试时钟；tickTimeoutMs≤0=关闭看门狗；pollMs=轮询步长 */
export interface EngineTickOpts {
  now?: () => number;
  tickTimeoutMs?: number;
  pollMs?: number;
  diagnosticsTimeoutMs?: number;
}

/** 拍级超时善后（强制 reject + 留尸）：在飞任务按 TRANSITIONS 合法性转 escalated（终态守卫——
 *  竞态下任务可能已收官，intake 也无 escalated 直达边），并落 engine_tick_timeout 留尸事件
 *  （无在飞任务时挂军团级哨位 'loop'，watchdog_restart 先例）。 */
async function onTickTimeout(db: DbHandle, probe: TickInflightProbe, t: { startedAtMs: number; timeoutMs: number; elapsedMs: number }): Promise<void> {
  const { elapsedMs } = t;
  const startedAtIso = new Date(t.startedAtMs).toISOString();
  const task = probe.taskId ? await getTask(db, probe.taskId) : undefined;
  const phase = task?.status ?? probe.phase;
  const whereCtx = probe.taskId
    ? `任务 #${probe.taskId.slice(0, 8)}（${probe.track === 'dag' ? `管线工位「${probe.station ?? '?'}」` : 'legacy 状态机轨'}，phase=${phase ?? '?'}）`
    : '拍内前置段（无任务在飞）';
  const note = [
    `拍级看门狗兜底：engineTick 单拍超过 ${Math.round(t.timeoutMs / 60_000)} 分钟帽被强制打断——环境性超时（拍级超时 ≠ 内容不合格）。`,
    `拍起始 ${startedAtIso}，超时帽 ${t.timeoutMs}ms，实际 elapsed ${elapsedMs}ms。`,
    `在飞上下文：${whereCtx}。`,
    `处置：这是悬挂兜底不是质量否决——人工检查环境（harness 进程/网络/工位挂起）后 resume 定向重驱动；合法长拍场景上调 HARDESK_TICK_TIMEOUT_MS。`,
  ].join('\n');
  const canEscalate = task ? TRANSITIONS[task.status].includes('escalated') : false;
  if (task && canEscalate) {
    await escalateTask(db, task.id, 'P1', note, ['人工检查环境后 resume 定向重驱动', '合法长拍上调 HARDESK_TICK_TIMEOUT_MS']);
    await insertEvent(db, task.id, 'transition_note', { from: task.status, to: 'escalated', note }); // 反馈线惯例：意见写 transition_note
  }
  await insertEvent(db, probe.taskId ?? 'loop', 'engine_tick_timeout', {
    taskId: probe.taskId,
    station: probe.station,
    track: probe.track,
    phase,
    taskStartedAt: probe.taskStartedAt,
    startedAt: startedAtIso,
    timeoutMs: t.timeoutMs,
    elapsedMs,
    escalated: canEscalate,
  });
}

export function engineTick(db: DbHandle, adapter: EngineAdapter, policy?: TickPolicy, tickCfg?: TickCfg, opts?: EngineTickOpts): Promise<EngineTickResult> {
  if (inflightTick) return inflightTick;
  const timeoutMs = resolveTickTimeoutMs(opts?.tickTimeoutMs);
  const now = opts?.now ?? Date.now;
  const pollMs = Math.max(1, opts?.pollMs ?? TICK_WATCHDOG_POLL_MS);
  const probe: TickInflightProbe = { taskId: null, station: null, track: null, phase: null, taskStartedAt: null };
  // 驱动错误原样上抛：去掉 Drizzle 的包装（SQL 全文与参数值不进调用方的日志/升级单，原始错误码保留，见 pg.ts dbError）
  const work = doEngineTick(db, adapter, policy, tickCfg, probe, now).catch(err => { throw dbError(err); });
  if (!(timeoutMs > 0)) { // 显式 ≤0=关闭看门狗（逃生门，缺省永远开）
    inflightTick = work.finally(() => { inflightTick = null; });
    return inflightTick;
  }
  const startedAtMs = now();
  const elapsedNow = opts?.now ?? (() => performance.now());
  const startedAt = elapsedNow();
  let lastPollAt = startedAt;
  let elapsedMs = 0;
  // 时钟跳变不消耗拍预算；Windows 单调时钟也可能计入睡眠。
  // 每次轮询最多计两格，给唤醒后到期的底层超时/回包先收尾的机会。
  // 孤儿 doEngineTick 不可取消——真超时仍先留尸再拒。
  const guarded = new Promise<EngineTickResult>((resolve, reject) => {
    let settled = false;
    work.then(
      v => { if (!settled) { settled = true; resolve(v); } },
      e => { if (!settled) { settled = true; reject(e); } },
    );
    void (async () => {
      while (!settled) {
        const polledAt = elapsedNow();
        elapsedMs = opts?.now
          ? polledAt - startedAt
          : elapsedMs + Math.min(Math.max(0, polledAt - lastPollAt), pollMs * 2);
        lastPollAt = polledAt;
        if (elapsedMs >= timeoutMs) {
          settled = true;
          const snapshot = { ...probe };
          let deadline: ReturnType<typeof setTimeout> | undefined;
          let recorded = false;
          try {
            recorded = await Promise.race([
              onTickTimeout(db, snapshot, { startedAtMs, timeoutMs, elapsedMs: Math.round(elapsedMs) }).then(() => true),
              new Promise<false>(resolve => { deadline = setTimeout(() => resolve(false), opts?.diagnosticsTimeoutMs ?? 5000); }),
            ]);
          } catch { /* 数据库可能正是挂起源，不能让诊断阻止退出 */ }
          finally { clearTimeout(deadline); }
          reject(new TickTimeoutError(
            `拍级看门狗兜底触发：engineTick 单拍超时（帽 ${timeoutMs}ms，任务=${snapshot.taskId ?? '无'}，工位=${snapshot.station ?? snapshot.phase ?? '无'}；${recorded ? '诊断已落盘' : '诊断未确认落盘'}）。本进程不再开新拍，请由外部监督重新启动。`,
          ));
          return;
        }
        await new Promise(r => setTimeout(r, pollMs));
      }
    })();
  });
  // 单飞闸收口：健康/底层失败=清闸照旧；超时=毒化（悬挂 promise 冻在闸上，后续调用快速显式失败，
  // 不静默复用更不双拍互踩同坞位）——进程级恢复交外部（start 非零退出/watchdog 拉起）。
  guarded.then(
    () => { if (inflightTick === guarded) inflightTick = null; },
    err => { if (!(err instanceof TickTimeoutError) && inflightTick === guarded) inflightTick = null; },
  );
  inflightTick = guarded;
  return guarded;
}

/** 测试专用：清拍级单飞闸/毒化态（模块态跨用例隔离用，生产不调） */
export function resetTickSingleFlightForTest(): void {
  inflightTick = null;
}

/** 阵列分诊 novel hold（2026-11-17）：PM 判「清单内无适配」→ 不硬塞现成管线，
 *  带「需阵列组装」标记转 awaiting_decompose 人审（复用拆解闸两段化 hold 位）。
 *  人审处置见 resolveNovel：强行路由指定管线 / 起草新阵列 / 废弃。 */
async function holdNovelForAssembly(db: DbHandle, result: EngineTickResult, task: TaskRow, doc: WorkflowDoc | null, dec: DecomposeDecision): Promise<void> {
  await insertEvent(db, task.id, 'decompose_draft', {
    fit: 'novel', reason: dec.reason.slice(0, 1000), subtasks: [],
  });
  await transitionTask(db, task.id, 'awaiting_decompose', `PM 阵列分诊：清单内管线均不适配（novel）——需阵列组装，待人审处置（强行路由/起草新阵列/废弃）`);
  if (doc) await updateTask(db, task.id, { station: stationByType(doc, 'hardesk.gate.decompose') }); // 同 split：闸位 hold
  const title = `需阵列组装：${task.title.slice(0, 60)}`;
  if (!(await openBriefExists(db, task.id, title))) {
    await insertBrief(db, {
      task_id: task.id, type: 'decision', priority: 'normal', title,
      summary: `PM 初审判 novel（清单内管线均不适配，不硬塞）：${dec.reason.slice(0, 500)}\n三处置：手动指定管线强行路由 / 起草新阵列（编排官单落地后自动衔接）/ 废弃。`, source: 'engine',
      actions: ['novel 处置：强行路由 {kind:"route",workflow} / 起草新阵列 {kind:"assemble"} / 废弃 {kind:"discard"}'],
    });
  }
  result.transitions += 1;
  result.log.push(`#${task.id.slice(0, 8)} PM 判 novel（清单无适配）→ 需阵列组装，等人审处置`);
}

/** 子单终态里算「做完」的：合入或完成（不经合并） */
const CHILD_DONE = new Set(['merged', 'completed']);

/** PM 父单收官（军团化 M2 预扫）：blocked 父单的子单全部终态（merged/abandoned/completed）→
 *  父单直书 merged。父单是规格容器无 diff 无分支，不走 transitionTask 的门禁校验
 *  （那是给有产物单的）；有子单 escalated → 保持 blocked 等人（M4 汇报线接手播报）。
 *  纯本地聚合关闭：外部回写轨已退役（Plane 桥删除）——legacy external_ref 行照常收官，无外呼。 */
async function closeFinishedParents(db: DbHandle, result: EngineTickResult): Promise<void> {
  const parents = (await listTasks(db, false)).filter(t => t.status === 'blocked');
  for (const p of parents) {
    const tk = db.t.tasks;
    const kids = await db.d.select({ status: tk.status }).from(tk).where(eq(tk.parent_task_id, p.id));
    if (kids.length === 0) continue; // 人工 blocked 的普通单，不是父单容器
    if (kids.every(k => k.status === 'merged' || k.status === 'abandoned' || k.status === 'completed')) {
      const merged = kids.filter(k => CHILD_DONE.has(k.status)).length;
      await updateTask(db, p.id, { status: 'merged' });
      await insertEvent(db, p.id, 'state_change', { from: 'blocked', to: 'merged', auto: true, note: `子单收官（${merged} 合入/${kids.length - merged} 废弃），父单聚合关闭` });
      result.transitions += 1;
      result.log.push(`#${p.id.slice(0, 8)} 父单收官：子单 ${merged}/${kids.length} 合入`);
    }
  }
}

export interface TickPolicy {
  autoMerge: boolean;
  sensitivePaths: string[];
  maxAutoDiffChars: number;
  workflow?: WorkflowSlots; // 军团化 M1：未声明=默认三卡（行为与换装前一致）
  pm?: string; // 军团化 M2：项目经理卡 slug；未声明=PM 不介入（行为零变化）
  proposer?: string; // M10：提出者卡 slug（与 gatekeeper 同时声明才激活自主循环）
  gatekeeper?: string; // M10：YAGNI 评审卡 slug
  proposerMaxBacklog?: number; // 提案补充后队列深度帽（默认 3）
  proposerDailyCap?: number; // 每日提案数帽（默认 6）
  proposerFuseRounds?: number; // 连毙熔断轮数（默认 3）
  proposerFuseFails?: number; // 自主任务连败熔断数（默认 3）
  designPaths?: string[]; // M13：设计评审触发路径（glob，默认 ['web/*']）——diff 命中才跑设计闸
}

/** PM 初审+拆单裁决（军团化 M2）：pass=直进规划 / split=拆子单 / reject=升 P1 等人补规格。
 *  Slice 3a：workflow=PM 选定的管线文件名（issue 级路由——读单选管线，不按项目归属）。
 *  阵列分诊（2026-11-17）：fit=routed（例行走线，缺省/非法都归此——旧 adapter 零变化）/
 *  novel（清单内无适配，需阵列组装，不硬塞现成管线→带标记进人审，见 resolveNovel）。 */
export interface DecomposeDecision {
  action: 'pass' | 'split' | 'reject';
  fit?: 'routed' | 'novel';
  reason: string;
  subtasks: { title: string; acceptanceCriteria: string }[];
  workflow?: string;
  /** 执行器没跑完（预算耗尽、重试耗尽）：带了它就不是裁决，引擎停下等人 */
  halt?: string;
}

/** 老工位线的工位上执行器没跑完（预算耗尽、重试耗尽，或施工没出结果）→ 停下等人，原因带执行器原话。
 *  与手搭节点的 run_failed 是同一种停法：任务台点「继续」回原工位重跑（卡上的预算改了即时生效）。
 *  以前这里是 throw：异常只被拍级兜底记一行日志，任务原地留在工位上，下一拍再跑一次——预算每拍重花一遍，没有尽头
 *  （2026-12-19 夜复查抓到）。 */
async function holdRunFailed(db: DbHandle, taskId: string, station: string, reason: string): Promise<void> {
  await holdForHuman(db, taskId, 'run_failed', `「${station}」没有跑完：${reason.slice(0, 400)}`.slice(0, 1000), { station });
}

// —— Slice 3a：工作流=执行真相（DAG 遍历）——
// workflows/*.json 是引擎的执行蓝图（Slice 2.7 起文件即真相，本刀起真吃）。
// 无 workflows 目录/坏文件 → 整拍走 legacy 状态机路径（测试与老仓行为零变化）。

export interface WorkflowSummary { file: string; name: string; description: string; broken?: boolean }

/** workflows/ 清单（轻解析：名称+描述给 PM 选管线用；坏文件跳过带警告）。
 *  includeBroken（画布用，2026-12-04）：不合法但画得出来的流程也列出来、标 broken——坏流程从页签里消失的话，
 *  人既看不见也修不了。提单、PM 选线那条路不开这个开关，坏流程照旧不算数。 */
export function listWorkflowFiles(repoRoot: string, opts: { warn?: (m: string) => void; includeBroken?: boolean } = {}): WorkflowSummary[] {
  const dir = path.join(repoRoot, 'workflows');
  if (!existsSync(dir)) return [];
  const out: WorkflowSummary[] = [];
  for (const f of readdirSync(dir).filter(f => f.endsWith('.json')).sort()) {
    const file = f.replace(/\.json$/, '');
    let raw: unknown;
    try { raw = JSON.parse(readFileSync(path.join(dir, f), 'utf8')); } catch (err) {
      opts.warn?.(`workflows/${f} 解析失败跳过：${err instanceof Error ? err.message.slice(0, 80) : String(err).slice(0, 80)}`);
      continue;
    }
    const issues = collectWorkflowIssues(raw);
    if (!issues.length) {
      const doc = parseWorkflowDoc(raw);
      out.push({ file, name: doc.name, description: doc.description ?? '' });
      continue;
    }
    const view = opts.includeBroken ? repairableWorkflowView(raw) : null;
    if (view) {
      out.push({ file, name: view.doc.name || file, description: view.doc.description ?? '', broken: true });
      continue;
    }
    opts.warn?.(`workflows/${f} 解析失败跳过：${issues[0].slice(0, 80)}`);
  }
  return out;
}

/** 画布读取一份流程（REST GET /workflow 与 tRPC 同源）：合法=解析后的文档＋空问题；
 *  不合法但画得出来=补过缺省的原文档＋全部问题（画布标红，改完再 PUT）；文件不存在/画不出来=抛人话。 */
export function loadWorkflowForCanvas(repoRoot: string, file: string): { doc: WorkflowDoc; issues: string[] } {
  const p = path.join(repoRoot, 'workflows', `${file}.json`);
  if (!existsSync(p)) throw new Error(`workflows/${file}.json 不存在（GET /api/workflows 看清单；工作流声明缺失——见 workflows/SCHEMA.md）`);
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(p, 'utf8')); } catch (err) { throw new Error(`工作流文件不合法：${String((err as Error).message)}`); }
  const issues = collectWorkflowIssues(raw);
  if (!issues.length) return { doc: parseWorkflowDoc(raw), issues };
  const view = repairableWorkflowView(raw);
  if (!view) throw new Error(`工作流文件不合法：${issues[0]}`);
  return view;
}

function loadWorkflowDoc(repoRoot: string, file: string): WorkflowDoc | null {
  const p = path.join(repoRoot, 'workflows', `${file}.json`);
  if (!existsSync(p)) return null;
  try {
    return parseWorkflowDoc(JSON.parse(readFileSync(p, 'utf8')));
  } catch {
    return null;
  }
}

/** 图助手：next(doc, 节点名, 出口下标) → 目标节点名（无=null） */
function nextStation(doc: WorkflowDoc, from: string, idx = 0): string | null {
  const branch = doc.connections[from]?.main?.[idx];
  return branch && branch.length > 0 ? branch[0].node : null;
}

/** 入口节点=无入边的 intake 型节点（须恰 1 个；装饰孤岛如「毙单退回」无入边不算入口——真跑实锤：
 *  dev.json 毙单退回孤岛曾使整图被判坏回退 legacy）。 */
function entryStation(doc: WorkflowDoc): string | null {
  const targets = new Set<string>();
  for (const outs of Object.values(doc.connections)) {
    for (const branch of outs.main ?? []) for (const t of branch ?? []) targets.add(t.node);
  }
  const entries = doc.nodes.filter(n => !targets.has(n.name) && n.type === 'hardesk.station.intake');
  return entries.length === 1 ? entries[0].name : null;
}

function nodeOf(doc: WorkflowDoc, name: string | null) {
  return name ? doc.nodes.find(n => n.name === name) ?? null : null;
}

function stationByType(doc: WorkflowDoc, type: string): string | null {
  return doc.nodes.find(n => n.type === type)?.name ?? null;
}

/** 工位节点声明的技能 id（string[]，空=不传）——processTaskDag 与 realAdapter 共用 */
function stationSkillsOf(stationSkills: string[] | undefined): string[] | undefined {
  return stationSkills && stationSkills.length > 0 ? stationSkills : undefined;
}

interface DagCtx {
  db: DbHandle;
  adapter: EngineAdapter;
  policy?: TickPolicy;
  cfg?: { repoRoot: string };
  result: EngineTickResult;
  wf: WorkflowSlots;
  rejectCap: number;
  summaries: WorkflowSummary[];
  file: string; // 当前走的管线文件名（PM 换线判定用）
  probe: TickInflightProbe | null; // 拍级看门狗探针：工位步进时更新 station（留尸上下文）
}

/** DAG 驱动单任务推进（Slice 3a）：工位处理器沿 connections 边走，逻辑与 legacy 等价迁移。
 *  粗粒度 status 照常落（板面/闸/观察窗语义不变）；station 列=图上精确位置。 */
async function processTaskDag(ctx: DagCtx, taskId: string, doc: WorkflowDoc): Promise<void> {
  const { db, adapter, policy, cfg, result, wf, rejectCap } = ctx;
  const entry = entryStation(doc)!;
  let task = (await getTask(db, taskId))!;
  // 初始化：intake 推进；无 station 的存量单按入口后继起步
  if (task.status === 'intake') {
    await transitionTask(db, taskId, 'planning');
    result.transitions += 1;
    await updateTask(db, taskId, { station: nextStation(doc, entry, 0) });
    task = (await getTask(db, taskId))!;
  } else if (!task.station) {
    await updateTask(db, taskId, { station: nextStation(doc, entry, 0) });
    task = (await getTask(db, taskId))!;
  }

  let station: string | null = task.station ?? null;
  let planText: string | null = task.plan && task.plan.trim() ? task.plan : null;
  let scoutBrief: string | null = null;

  while (station) {
    if (ctx.probe) ctx.probe.station = station; // 探针随工位步进（悬挂时留尸带准确工位）
    const node = nodeOf(doc, station);
    if (!node) { result.log.push(`#${taskId.slice(0, 8)} 工位「${station}」不在图上，停（等修图）`); return; }
    const advance = async (idx = 0) => {
      station = nextStation(doc, node.name, idx);
      await updateTask(db, taskId, { station });
    };

    switch (node.type) {
      case 'hardesk.station.intake': {
        await advance(0); // 入口穿越（初始化已处理，防御性推进）
        break;
      }
      case 'hardesk.station.pm': {
        await autoAssign(db, (await getTask(db, taskId))!, wf);
        const kbBrief = adapter.knowledgeBrief?.(`${task.title} ${task.acceptance_criteria}`) ?? null;
        if (policy?.pm && !task.parent_task_id && adapter.runDecompose) {
          const dec = await adapter.runDecompose({
            taskId, title: task.title, acceptanceCriteria: task.acceptance_criteria,
            profile: await resolveSlot(db, policy.pm, cfg?.repoRoot),
            knowledgeBrief: kbBrief,
            workflows: ctx.summaries, // Slice 3a：PM 读单选管线（issue 级路由）
          });
          if (dec.halt) {
            await holdRunFailed(db, taskId, node.name, dec.halt);
            result.awaitingHuman += 1;
            return;
          }
          if (dec.fit === 'novel') {
            // 阵列分诊：清单内无适配——先于选线/拆单拦截，novel 单不硬塞现成管线
            await holdNovelForAssembly(db, result, task, doc, dec);
            return; // hold：等人审处置（resolveNovel）
          }
          if (dec.workflow && dec.workflow !== ctx.file) {
            // PM 选了另一条管线：本拍停（station 清空），下拍按新图从入口后继起走——不跨图串门
            await updateTask(db, taskId, { workflow: dec.workflow });
            await updateTask(db, taskId, { station: null });
            result.log.push(`#${taskId.slice(0, 8)} PM 选定管线「${dec.workflow}」，下拍切换执行`);
            if (dec.action === 'pass') return;
          } else if (dec.workflow && !task.workflow) {
            await updateTask(db, taskId, { workflow: dec.workflow }); // 首次选定落库（同图）
          }
          if (dec.action === 'reject') {
            await escalateTask(db, taskId, 'P1', `PM 初审打回：${dec.reason.slice(0, 500)}`);
            await updateTask(db, taskId, { station: stationByType(doc, 'hardesk.station.escalated') });
            result.escalated += 1;
            result.log.push(`#${taskId.slice(0, 8)} PM 初审打回，升 P1 等人补规格`);
            return;
          }
          if (dec.action === 'split') {
            const valid = dec.subtasks.filter(st => st.title?.trim() && st.acceptanceCriteria?.trim());
            if (valid.length > 0) {
              await insertEvent(db, taskId, 'decompose_draft', {
                reason: dec.reason.slice(0, 1000),
                subtasks: valid.map(st => ({ title: st.title.trim().slice(0, 300), acceptanceCriteria: st.acceptanceCriteria.trim().slice(0, 8000) })),
              });
              await transitionTask(db, taskId, 'awaiting_decompose', `PM 拆单草案：${valid.length} 子单待人审（放行=建子单转容器；毙=退回重拆）`);
              await updateTask(db, taskId, { station: stationByType(doc, 'hardesk.gate.decompose') });
              const decTitle = `拆单待人审：${task.title.slice(0, 60)}（${valid.length} 子单）`;
              if (!(await openBriefExists(db, taskId, decTitle))) {
                await insertBrief(db, {
                  task_id: taskId, type: 'decision', priority: 'normal', title: decTitle,
                  summary: `${dec.reason.slice(0, 500)}\n草案 ${valid.length} 子单已落档——观察窗总览拆解抽屉放行（可改稿）或毙退重拆。`, source: 'engine',
                  actions: ['观察窗总览 → 拆解草案抽屉 → 放行/毙'],
                });
              }
              result.transitions += 1;
              result.log.push(`#${taskId.slice(0, 8)} PM 拆单草案落档（${valid.length} 子单）→ 等人审`);
              return; // hold：等人审
            }
            // 子单全空壳=按 pass 放行
          }
        }
        await advance(0);
        break;
      }
      case 'hardesk.gate.decompose': {
        if ((await getTask(db, taskId))!.status === 'awaiting_decompose') return; // hold：等人审（resolveDecompose 推进）
        await advance(0); // 放行后穿闸
        break;
      }
      case 'hardesk.station.scout': {
        const scout = node.parameters.card || wf.scout;
        if (scout && adapter.runScout) {
          const sc = await adapter.runScout({
            taskId, title: task.title, acceptanceCriteria: task.acceptance_criteria,
            profile: await resolveSlot(db, String(scout), cfg?.repoRoot),
          });
          if (sc.halt) {
            await holdRunFailed(db, taskId, node.name, sc.halt);
            result.awaitingHuman += 1;
            return;
          }
          scoutBrief = sc.brief.trim() ? sc.brief : null;
        }
        await advance(0);
        break;
      }
      case 'hardesk.station.planner': {
        const kbBrief = adapter.knowledgeBrief?.(`${task.title} ${task.acceptance_criteria}`) ?? null;
        const planned = await adapter.runPlanner({ taskId, title: task.title, acceptanceCriteria: task.acceptance_criteria, scoutBrief, knowledgeBrief: kbBrief, stationSkills: stationSkillsOf(node.parameters.skills as string[] | undefined), station: node.name });
        if (planned.halt) {
          await holdRunFailed(db, taskId, node.name, planned.halt);
          result.awaitingHuman += 1;
          return;
        }
        if (planned.plan.trim()) {
          planText = planned.plan.slice(0, 8000);
          await updateTask(db, taskId, { plan: planText });
          result.log.push(`#${taskId.slice(0, 8)} 规划完成（${planText.length} 字）`);
        } else {
          result.log.push(`#${taskId.slice(0, 8)} 规划无产出，按未规划直进：${planned.summary.slice(0, 80)}`);
        }
        if ((await getTask(db, taskId))!.status !== 'implementing') await transitionTask(db, taskId, 'implementing'); // legacy 遗留态直入时对齐（真跑实锤：implementing→implementing 非法迁移每拍炸成 plan 死循环）
        result.transitions += 1;
        await advance(0);
        break;
      }
      case 'hardesk.station.implementer': {
        await autoAssign(db, (await getTask(db, taskId))!, wf);
        // Slice 3.5 mode 硬闸：plan/ask 模式的卡不能干施工（Slice 2.8 留的半挂件在此落地）
        {
          const card = await getAgent(db, (await getTask(db, taskId))!.implementer_profile_id ?? '');
          if (card?.mode === 'plan' || card?.mode === 'ask') {
            await escalateTask(db, taskId, 'P1', `mode 硬闸：卡「${card.name}」是 ${card.mode} 模式（${card.mode === 'plan' ? '只出方案' : '只问答'}），不能绑施工工位——换一张 auto/implement 模式的卡`);
            result.escalated += 1;
            result.log.push(`#${taskId.slice(0, 8)} mode 硬闸拦下：${card.name} 是 ${card.mode} 模式`);
            return;
          }
        }
        if ((await getTask(db, taskId))!.status !== 'implementing') await transitionTask(db, taskId, 'implementing'); // 图跳跃进入时对齐（常规路 planner 已置）
        const worktreePath = await adapter.prepareWorktree(taskId);
        const feedback = await latestRejectNote(db, taskId);
        const impl = await adapter.runImplementer({
          taskId, title: task.title, acceptanceCriteria: task.acceptance_criteria,
          worktreePath, feedback, plan: planText, stationSkills: stationSkillsOf(node.parameters.skills as string[] | undefined),
        });
        if (!impl.finished) {
          await holdRunFailed(db, taskId, node.name, impl.summary);
          result.awaitingHuman += 1;
          return;
        }
        await adapter.commitWorktree(taskId);
        // 自检若为独立节点则交给闸；否则内联跑（无 gate.selfcheck 节点的简图）
        const selfNode = nextStation(doc, node.name, 0);
        const nextIsSelfGate = nodeOf(doc, selfNode)?.type === 'hardesk.gate.selfcheck';
        if (!nextIsSelfGate) {
          const selfCheck = await adapter.runSelfCheck(worktreePath);
          await recordGate(db, taskId, 'self_check', selfCheck.passed, selfCheck.detail.slice(0, 3000));
          if (!selfCheck.passed) {
            const retries = ((await getTask(db, taskId))!.retries ?? 0) + 1;
            await updateTask(db, taskId, { retries });
            if (retries >= MAX_SELF_CHECK_RETRIES) {
              await escalateTask(db, taskId, 'P1', `自检连续 ${retries} 次失败：${selfCheck.detail.slice(0, 300)}`);
              result.escalated += 1;
              result.log.push(`#${taskId.slice(0, 8)} 自检失败×${retries}，升级 P1`);
              return;
            }
            result.log.push(`#${taskId.slice(0, 8)} 自检失败（${retries}/${MAX_SELF_CHECK_RETRIES}），下拍重试`);
            return;
          }
        }
        result.transitions += 0;
        await advance(0);
        break;
      }
      case 'hardesk.gate.selfcheck': {
        const worktreePath = await adapter.prepareWorktree(taskId);
        const selfCheck = await adapter.runSelfCheck(worktreePath);
        await recordGate(db, taskId, 'self_check', selfCheck.passed, selfCheck.detail.slice(0, 3000));
        if (!selfCheck.passed) {
          const retries = ((await getTask(db, taskId))!.retries ?? 0) + 1;
          await updateTask(db, taskId, { retries });
          if (retries >= MAX_SELF_CHECK_RETRIES) {
            await escalateTask(db, taskId, 'P1', `自检连续 ${retries} 次失败：${selfCheck.detail.slice(0, 300)}`);
            result.escalated += 1;
            result.log.push(`#${taskId.slice(0, 8)} 自检失败×${retries}，升级 P1`);
            return;
          }
          result.log.push(`#${taskId.slice(0, 8)} 自检失败（${retries}/${MAX_SELF_CHECK_RETRIES}），下拍重试`);
          return; // hold：下拍重试（station 原地）
        }
        await transitionTask(db, taskId, 'reviewing');
        result.transitions += 1;
        await advance(0);
        break;
      }
      case 'hardesk.station.reviewer': {
        if ((await getTask(db, taskId))!.status !== 'reviewing') await transitionTask(db, taskId, 'reviewing'); // 打回重入对齐（首通 selfcheck 闸已置）
        const worktreePath = await adapter.prepareWorktree(taskId);
        const diff = await adapter.taskDiff(taskId);
        if (!diff.trim()) {
          await escalateTask(db, taskId, 'P1', '评审输入为空 diff：实现者未产生可评审改动（提交缺失或实现为空）');
          result.escalated += 1;
          result.log.push(`#${taskId.slice(0, 8)} 空 diff，升级 P1`);
          return;
        }
        const review = await getReviewDecision(() => adapter.runReviewer({ taskId, title: task.title, acceptanceCriteria: task.acceptance_criteria, diff, stationSkills: stationSkillsOf(node.parameters.skills as string[] | undefined) }));
        if (review.passed === null) {
          if (await holdReviewFailure(db, taskId, 'review', review)) result.escalated += 1;
          return;
        }
        const events = await listEvents(db, taskId);
        let baseline = 0;
        for (const e of events) {
          const p = e.payload as Record<string, unknown>;
          if (e.kind === 'escalation' || (e.kind === 'state_change' && p.from === 'escalated')) baseline = e.id;
        }
        const reviewGates = events.filter(e => e.kind === 'gate_result' && (e.payload as Record<string, unknown>).gate === 'review' && e.id > baseline);
        let trailingRejects = 0;
        for (let i = reviewGates.length - 1; i >= 0; i--) {
          if ((reviewGates[i].payload as Record<string, unknown>).passed === false) trailingRejects += 1;
          else break;
        }
        await recordGate(db, taskId, 'review', review.passed, review.comments.slice(0, 3000));
        if (!review.passed) {
          const consecutiveRejects = trailingRejects + 1;
          if (consecutiveRejects >= rejectCap) {
            const rounds = [...reviewGates.filter(e => (e.payload as Record<string, unknown>).passed === false).map(e => String((e.payload as Record<string, unknown>).detail ?? '').slice(0, 280)), review.comments.slice(0, 280)]
              .map((detail, idx) => `【第${idx + 1}轮】${detail}`)
              .join('\n');
            await escalateTask(db, taskId, 'P1', `评审连续 ${consecutiveRejects} 轮打回（不收敛信号：多半是规格有洞或标准打架，需人来裁）：\n${rounds.slice(0, 900)}`);
            result.escalated += 1;
            result.log.push(`#${taskId.slice(0, 8)} 评审连续 ${consecutiveRejects} 轮打回，升级 P1 叫人`);
            return;
          }
          // 打回：走 reject 边（main[1]）回施工——图真相处
          await transitionTask(db, taskId, 'implementing', `评审打回（连续第 ${consecutiveRejects} 轮）：${review.comments.slice(0, 2000)}`);
          result.transitions += 1;
          result.log.push(`#${taskId.slice(0, 8)} 评审打回（${consecutiveRejects}/${rejectCap}）：${review.comments.slice(0, 120)}`);
          station = nextStation(doc, node.name, 1) ?? station; // 无 reject 边=原地等下拍
          await updateTask(db, taskId, { station });
          return; // hold：下拍带反馈线重做
        }
        await advance(0);
        break;
      }
      case 'hardesk.station.designer': {
        const worktreePath = await adapter.prepareWorktree(taskId);
        const diff = await adapter.taskDiff(taskId);
        const designPaths = policy?.designPaths ?? ['web/*'];
        if (!changedFilesFromDiff(diff).some(f => designPaths.some(p => globMatch(p, f)))) {
          await advance(0); // 未命中=穿过
          break;
        }
        if (!adapter.runDesignReview) {
          await escalateTask(db, taskId, 'P1', 'workflow 声明了设计评审段但引擎适配器无 runDesignReview 工位（闸不可虚设，叫人）');
          result.escalated += 1;
          result.log.push(`#${taskId.slice(0, 8)} 设计闸缺工位（adapter 无实现），升级 P1`);
          return;
        }
        const screenshot = cfg ? path.join(cfg.repoRoot, '.hardesk', 'design', `${taskId}.png`) : undefined;
        const design = await getReviewDecision(async () => adapter.runDesignReview!({
          taskId, title: task.title, acceptanceCriteria: task.acceptance_criteria, diff,
          profile: await resolveSlot(db, String(node.parameters.card ?? wf.designer ?? ''), cfg?.repoRoot),
          ...(screenshot && existsSync(screenshot) ? { screenshotPath: screenshot } : {}),
        }));
        if (design.passed === null) {
          if (await holdReviewFailure(db, taskId, 'design_review', design)) result.escalated += 1;
          return;
        }
        await recordGate(db, taskId, 'design_review', design.passed, design.comments.slice(0, 3000));
        if (!design.passed) {
          const events = await listEvents(db, taskId);
          let baseline = 0;
          for (const e of events) {
            const p = e.payload as Record<string, unknown>;
            if (e.kind === 'escalation' || (e.kind === 'state_change' && p.from === 'escalated')) baseline = e.id;
          }
          const designGates = events.filter(e => e.kind === 'gate_result' && (e.payload as Record<string, unknown>).gate === 'design_review' && e.id > baseline);
          let designTrailing = 0;
          for (let i = designGates.length - 1; i >= 0; i--) {
            if ((designGates[i].payload as Record<string, unknown>).passed === false) designTrailing += 1;
            else break;
          }
          const designConsecutive = designTrailing + 1;
          if (designConsecutive >= rejectCap) {
            await escalateTask(db, taskId, 'P1', `设计评审连续 ${designConsecutive} 轮打回（实现与设计要求不收敛，需人裁）：\n${design.comments.slice(0, 900)}`);
            result.escalated += 1;
            result.log.push(`#${taskId.slice(0, 8)} 设计评审连续 ${designConsecutive} 轮打回，升级 P1 叫人`);
            return;
          }
          await transitionTask(db, taskId, 'implementing', `设计评审打回（连续第 ${designConsecutive} 轮）：${design.comments.slice(0, 2000)}`);
          result.transitions += 1;
          result.log.push(`#${taskId.slice(0, 8)} 设计评审打回（${designConsecutive}/${rejectCap}）：${design.comments.slice(0, 120)}`);
          station = nextStation(doc, node.name, 1) ?? station;
          await updateTask(db, taskId, { station });
          return;
        }
        result.log.push(`#${taskId.slice(0, 8)} 设计闸绿（前端 diff 已过 UI/UX 评审）`);
        await advance(0);
        break;
      }
      case 'hardesk.gate.rerun': {
        const worktreePath = await adapter.prepareWorktree(taskId);
        const rerun = await adapter.runRerun(worktreePath);
        await recordGate(db, taskId, 'rerun', rerun.passed, rerun.detail.slice(0, 3000));
        if (!rerun.passed) {
          const retries = ((await getTask(db, taskId))!.retries ?? 0) + 1;
          await updateTask(db, taskId, { retries });
          result.log.push(`#${taskId.slice(0, 8)} 复跑失败（第 ${retries} 次）`);
          return; // hold：下拍重试
        }
        await advance(0);
        break;
      }
      case 'hardesk.gate.merge': {
        const notGreen = unpassedGates(foldGateStatus(await listEvents(db, taskId)), doc);
        if (notGreen.length) {
          await escalateTask(db, taskId, 'P1', `门禁未全绿，禁止合并（未通过：${notGreen.join('/')}）`);
          result.escalated += 1;
          return;
        }
        const diff = await adapter.taskDiff(taskId);
        const humanGatePost = wf.humanGates?.includes('post_review') ?? false;
        if (humanGatePost) result.log.push(`#${taskId.slice(0, 8)} 三闸绿但 workflow 声明人闸 post_review，强制待人审`);
        if (policy?.autoMerge && adapter.mergeTask && !humanGatePost) {
          const tier = evaluateMergeTier(diff, { autoMerge: true, sensitivePaths: policy.sensitivePaths, maxAutoDiffChars: policy.maxAutoDiffChars });
          if (tier.tier === 'auto') {
            // 冲突恢复边（2026-11-13 双自愈碰撞案）：图声明 main[1]→整合工位时，内容冲突不升 P2、
            // 沿边改道交整合工位产判定书（无执行器/无卡/意图打架由工位自己升 P1 喊人，闸不可虚设）。
            const integratorStation = nextStation(doc, node.name, 1);
            let rw: Awaited<ReturnType<typeof mergeWithRetry>>;
            try {
              rw = await mergeWithRetry(db, taskId, () => adapter.mergeTask!(taskId), {
                reasonPrefix: '自动合并',
                log: msg => result.log.push(msg),
                ...(integratorStation ? { deferContent: true } : {}),
              });
            } catch (err) {
              // hold 语义（0430a4ef×942a65c3 并集）：租约在途=本拍跳过，不是失败、不进重试账
              if (err instanceof MergeInProgressError) {
                result.log.push(`#${taskId.slice(0, 8)} 撞合并闸（${err.message.slice(0, 80)}），本拍跳过等下一拍`);
                return;
              }
              throw err;
            }
            const m = rw.result;
            if (rw.outcome === 'merged') {
              await updateTask(db, taskId, { merge_commit: m.mergeCommit ?? null });
              await insertEvent(db, taskId, 'state_change', { from: 'reviewing', to: 'merged', auto: true, mergeCommit: m.mergeCommit });
              const destination = nodeOf(doc, nextStation(doc, node.name, 0));
              await updateTask(db, taskId, { status: 'merged', station: destination?.type === 'hardesk.station.done' ? destination.name : null });
              await mergeBrief(db, (await getTask(db, taskId))!, m.mergeCommit ?? '', true);
              await sedimentKnowledge(db, adapter, cfg ?? { repoRoot: process.cwd() }, policy, taskId); // Slice 5-β：回路闭合
              result.transitions += 1;
              result.log.push(`#${taskId.slice(0, 8)} 闸全绿+低风险，T0 自动合并 ${String(m.mergeCommit).slice(0, 12)}`);
              if (m.notes?.length) result.log.push(`#${taskId.slice(0, 8)} 合并预检：${m.notes.join('；').slice(0, 160)}`);
              return;
            }
            // 内容冲突缓决：沿冲突恢复边进驻整合工位（无升 P2 事件——判定书/升级由工位产出），
            // 冲突材料落 merge_conflict 事件供工位消费；hold 下一拍整合。
            if (rw.outcome === 'conflict' && integratorStation) {
              await updateTask(db, taskId, { station: integratorStation });
              await insertEvent(db, taskId, 'merge_conflict', { detail: m.detail.slice(0, 2000), branch: task.branch });
              await insertEvent(db, taskId, 'transition_note', { from: 'reviewing', to: 'reviewing', note: `合并冲突→沿恢复边进整合工位「${integratorStation}」（判定书待产，不升 P2）` });
              result.log.push(`#${taskId.slice(0, 8)} 合并冲突→沿冲突恢复边进整合工位「${integratorStation}」（判定书待产）`);
              return; // hold：下一拍整合
            }
            result.escalated += 1;
            return;
          }
          result.log.push(`#${taskId.slice(0, 8)} 三闸绿但转人审：${tier.reasons.join('；').slice(0, 120)}`);
        }
        await transitionTask(db, taskId, 'awaiting_merge');
        const signTitle = `待人签合并：${task.title.slice(0, 60)}`;
        if (!(await openBriefExists(db, taskId, signTitle))) {
          await insertBrief(db, {
            task_id: taskId, type: 'decision', priority: 'normal', title: signTitle,
            summary: '三闸全绿。观察窗待签列表点合并。', source: 'engine',
            actions: ['观察窗合并'],
          });
        }
        result.transitions += 1;
        return; // hold：T1 等人签（mergeAndCloseAsync 收尾）
      }
      case 'hardesk.station.integrator': {
        // 闸不可虚设（同拆解闸铁律）：无执行器/无卡/无前置冲突材料，冲突无人消化=升 P1 叫人，不空转。
        if (!adapter.runIntegrate) {
          await escalateTask(db, taskId, 'P1', `整合工位「${node.name}」无整合执行器（adapter 缺 runIntegrate）——合并冲突无法自动恢复，需人裁`);
          await updateTask(db, taskId, { station: stationByType(doc, 'hardesk.station.escalated') ?? station });
          result.escalated += 1;
          result.log.push(`#${taskId.slice(0, 8)} 整合工位无执行器，升 P1`);
          return;
        }
        const cardSlug = String(node.parameters?.card ?? 'integrator');
        let slot: Awaited<ReturnType<typeof resolveSlot>>;
        try {
          slot = await resolveSlot(db, cardSlug, cfg?.repoRoot);
        } catch (err) {
          await escalateTask(db, taskId, 'P1', `整合工位卡「${cardSlug}」解析失败：${String((err as Error).message).slice(0, 300)}——合并冲突无人消化，需人裁`);
          await updateTask(db, taskId, { station: stationByType(doc, 'hardesk.station.escalated') ?? station });
          result.escalated += 1;
          result.log.push(`#${taskId.slice(0, 8)} 整合卡 ${cardSlug} 解析失败，升 P1`);
          return;
        }
        // 前置材料：最近一次合并冲突（merge_conflict 事件）——整合工位的输入
        const conflictEv = (await listEvents(db, taskId)).filter(e => e.kind === 'merge_conflict').pop();
        if (!conflictEv) {
          await escalateTask(db, taskId, 'P1', `整合工位「${node.name}」开工但找不到前置合并冲突材料（merge_conflict 事件缺失）——需人裁`);
          await updateTask(db, taskId, { station: stationByType(doc, 'hardesk.station.escalated') ?? station });
          result.escalated += 1;
          return;
        }
        // 熔断帽：本任务已产 ≥2 份判定书仍再冲突=不收敛（ping-pong 风险），升 P1 人裁
        const priorVerdicts = (await listEvents(db, taskId)).filter(e => e.kind === 'integration_verdict');
        if (priorVerdicts.length >= 2) {
          await escalateTask(db, taskId, 'P1', `整合熔断：已连跑 ${priorVerdicts.length} 轮判定书仍冲突（不收敛，禁无限 ping-pong）——需人裁`);
          await updateTask(db, taskId, { station: stationByType(doc, 'hardesk.station.escalated') ?? station });
          result.escalated += 1;
          result.log.push(`#${taskId.slice(0, 8)} 整合熔断（${priorVerdicts.length} 轮），升 P1`);
          return;
        }
        const conflictDetail = String((conflictEv.payload as Record<string, unknown>).detail ?? '');
        const v = await adapter.runIntegrate({
          taskId, title: task.title, acceptanceCriteria: task.acceptance_criteria,
          profile: { slug: slot.slug, name: slot.name, role: slot.role, modelRef: slot.modelRef, ...(slot.systemPrompt ? { systemPrompt: slot.systemPrompt } : {}), ...(slot.harness ? { harness: slot.harness } : {}), ...(slot.thinking ? { thinking: slot.thinking } : {}) },
          conflictDetail, diff: await adapter.taskDiff(taskId),
        });
        // 判定书落流（验收：{策略, 两边意图, 安全性论证逐条对照两单验收标准, 验证结果}——结构化可查）
        await insertEvent(db, taskId, 'integration_verdict', {
          strategy: v.strategy, intents: v.intents, safety: v.safety, verification: v.verification,
          ...(v.resolution ? { resolution: v.resolution } : {}), station: node.name,
        });
        if (v.strategy === 'escalate') {
          // 意图打架=升级人审带判定书，禁静默并集（判定书正文进升级理由，人看得见两边论证）
          await escalateTask(db, taskId, 'P1', [
            `整合判定书：意图打架（禁静默并集），升级人审`,
            `两边意图——主线：${v.intents.base}`,
            `　　　　　　本分支：${v.intents.branch}`,
            `安全性论证：${v.safety}`,
            `验证结果：${v.verification}`,
          ].join('\n'));
          await updateTask(db, taskId, { station: stationByType(doc, 'hardesk.station.escalated') ?? station });
          result.escalated += 1;
          result.log.push(`#${taskId.slice(0, 8)} 整合判定=escalate（意图打架），升 P1 带判定书`);
          return;
        }
        // union/pick：引擎侧验证复核（卡的验证框架之外的第二道闸）——不绿不推进
        const worktreePath = await adapter.prepareWorktree(taskId);
        const verify = await adapter.runSelfCheck(worktreePath);
        await recordGate(db, taskId, 'integration_check', verify.passed, verify.detail.slice(0, 3000));
        if (!verify.passed) {
          await escalateTask(db, taskId, 'P1', `整合后验证未全绿（${v.strategy}），禁推进：\n${verify.detail.slice(0, 400)}`);
          await updateTask(db, taskId, { station: stationByType(doc, 'hardesk.station.escalated') ?? station });
          result.escalated += 1;
          result.log.push(`#${taskId.slice(0, 8)} 整合后验证红（${v.strategy}），升 P1`);
          return;
        }
        const next = nextStation(doc, node.name, 0);
        if (!next) {
          await escalateTask(db, taskId, 'P1', `整合工位「${node.name}」无 main[0] 出边（整合完无处去）——图不完整，需人修图`);
          result.escalated += 1;
          return;
        }
        await updateTask(db, taskId, { station: next });
        result.log.push(`#${taskId.slice(0, 8)} 整合判定=${v.strategy}，验证全绿→回「${next}」重合`);
        return; // hold：下一拍重跑合并闸
      }
      case AGENT_NODE: {
        if (!adapter.runAgentNode) {
          await holdForHuman(db, taskId, 'run_failed', `当前执行器不支持 Agent 节点「${node.name}」`, { station: node.name });
          result.awaitingHuman += 1;
          return;
        }
        const now = (await getTask(db, taskId))!;
        if (now.status !== 'implementing') await transitionTask(db, taskId, 'implementing');
        // 站的是谁：内联原样、引用读库、引用并覆盖按字段整体替换。保存时查过；这里再解析一遍，防库里后来变了（归档、改版、删了）
        const resolved = await resolveNodeAgent(db, cfg?.repoRoot ?? process.cwd(), node);
        if (!resolved.ok) {
          await holdForHuman(db, taskId, 'flow_broken', `「${node.name}」的 Agent 用不了：${resolved.problems.join('；')}`, { station: node.name, problems: resolved.problems });
          result.awaitingHuman += 1;
          return;
        }
        const agent = resolved.resolved.agent;
        const writes = agentWritesWorkspace(agent);
        const { held } = await runAgentStep({
          db, task: now, doc, workflow: ctx.file, node, writesWorkspace: writes,
          run: a => adapter.runAgentNode!(a, agent),
          missingFiles: adapter.missingPaths ? files => adapter.missingPaths!(taskId, files) : undefined,
          before: adapter.stepBegin ? () => adapter.stepBegin!(taskId) : undefined,
          afterDeliver: async (check, startedFrom) => {
            const ids: number[] = [];
            for (const a of check.artifacts) {
              ids.push((await insertArtifact(db, { taskId, name: a.name, kind: a.kind, producer: node.name, content: a.content ?? null, files: a.files ?? null })).id);
            }
            if (writes && adapter.stepEnd) {
              const diff = await adapter.stepEnd(taskId, startedFrom, `${task.title.slice(0, 60)}（${node.name}）`);
              if (diff) ids.push((await insertArtifact(db, { taskId, name: stepChangesName(node.name), kind: 'diff', producer: node.name, content: diff.slice(0, STEP_DIFF_MAX) })).id);
            }
            return ids;
          },
        });
        if (held) { result.awaitingHuman += 1; return; }
        result.transitions += 1;
        result.log.push(`#${taskId.slice(0, 8)} Agent 节点「${node.name}」已交付`);
        station = (await getTask(db, taskId))!.station ?? null;
        break;
      }
      case SCRIPT_NODE: {
        if (!adapter.runScript) {
          await holdForHuman(db, taskId, 'run_failed', `当前执行器不支持脚本节点「${node.name}」`, { station: node.name });
          result.awaitingHuman += 1;
          return;
        }
        const now = (await getTask(db, taskId))!;
        if (now.status !== 'implementing') await transitionTask(db, taskId, 'implementing');
        const { held, passed } = await runScriptStep({
          db, task: now, doc, node, commands: cfg ? readProjectCommands(cfg.repoRoot) : [],
          worktreeFor: id => adapter.prepareWorktree(id),
          run: (command, worktreePath) => adapter.runScript!({ command, worktreePath }),
        });
        if (held) { result.awaitingHuman += 1; return; }
        station = (await getTask(db, taskId))!.station ?? null;
        // 失败也是正常推进（沿失败出口退回对方），日志得说实话——以前不分成败一律写「已通过」
        result.log.push(passed
          ? `#${taskId.slice(0, 8)} 脚本节点「${node.name}」已通过`
          : `#${taskId.slice(0, 8)} 脚本节点「${node.name}」未通过，退回「${station ?? '?'}」`);
        break;
      }
      case HUMAN_NODE: {
        await enterHumanStep(db, (await getTask(db, taskId))!, node);
        result.awaitingHuman += 1;
        return;
      }
      case 'hardesk.station.done': {
        const cur = (await getTask(db, taskId))!;
        if (cur.status === 'merged') return;
        const hasMergeGate = doc.nodes.some(n => n.type === 'hardesk.gate.merge');
        const unmerged = adapter.unmergedChanges ? await adapter.unmergedChanges(taskId) : false;
        if (!hasMergeGate && !unmerged) {
          await transitionTask(db, taskId, 'completed', '流程走到终点：没有合并节点，也没有未合并的改动');
          result.transitions += 1;
          result.log.push(`#${taskId.slice(0, 8)} 已完成（不经合并）`);
          return;
        }
        await holdForHuman(db, taskId, 'unmerged', hasMergeGate
          ? `任务没有合并就走到了终点「${node.name}」——流程绕过了合并节点，或合并没有成功`
          : `任务有未合并的改动，但流程里没有合并节点——在画布上加「合并」节点，或废弃任务`, { station: node.name });
        result.awaitingHuman += 1;
        return;
      }
      case 'hardesk.station.escalated': {
        return; // 等人（resume 由外部动词推进 station）
      }
      default: {
        if (node.type === 'hardesk.note.sticky') return; // 非执行节点
        result.log.push(`#${taskId.slice(0, 8)} 未知工位类型 ${node.type}（「${node.name}」）穿过`);
        advance(0);
      }
    }
  }
}


/** Slice 5-β 知识回路闭合：合并后自动沉淀——评审意见+施工总结喂 knowledgeDraft → 有货 append 到 project/global 层。
 *  fire-and-forget（不阻合并、失败静默）；材料=最近评审 gate 的 detail + 最近 implement 的 summary。 */
async function sedimentKnowledge(db: DbHandle, adapter: EngineAdapter, cfg: { repoRoot: string }, policy: TickPolicy | undefined, taskId: string): Promise<void> {
  if (!adapter.knowledgeDraft) return;
  try {
    const task = await getTask(db, taskId);
    if (!task) return;
    const evs = await listEvents(db, taskId);
    const reviewDetail = String((evs.filter(e => e.kind === 'gate_result' && (e.payload as any).gate === 'review').pop()?.payload as any)?.detail ?? '');
    const op = db.t.operations;
    const implOp = (await db.d.select({ summary: op.summary }).from(op)
      .where(and(eq(op.task_id, taskId), eq(op.stage, 'implement'))).orderBy(desc(op.id)).limit(1))[0];
    const material = [
      reviewDetail ? `评审意见：\n${reviewDetail.slice(0, 2000)}` : '',
      implOp?.summary ? `施工总结：\n${implOp.summary.slice(0, 2000)}` : '',
    ].filter(Boolean).join('\n\n');
    if (!material.trim()) return;
    const profile = await resolveSlot(db, policy?.pm ?? 'pm', cfg.repoRoot);
    // 与其他工位同一处拼档案（harnessProfileOf）：卡上的运行上限、档位、人设都带上。以前这里手拼四个字段，limits 被漏掉
    const r = await adapter.knowledgeDraft({ task: { id: taskId, title: task.title, acceptanceCriteria: task.acceptance_criteria }, material, profile: harnessProfileOf(profile) });
    if (r.draft.file) {
      if (r.draft.scope === 'agent') {
        // Slice 6a：agent 个人经验→该卡的记忆文件（越用越聪明）
        const implSlug = task.implementer_profile_id ?? 'implementer';
        appendAgentMemory(cfg.repoRoot, implSlug, r.draft.title);
        await insertEvent(db, taskId, 'transition_note', { from: 'merged', to: 'merged', note: `Agent 记忆 ${implSlug}：${r.draft.title.slice(0, 60)}` });
      } else {
        const id = appendKnowledge(cfg.repoRoot, r.draft.file, { title: r.draft.title, body: r.draft.body }, r.draft.scope);
        await insertEvent(db, taskId, 'transition_note', { from: 'merged', to: 'merged', note: `知识沉淀 ${r.draft.scope}/${id}：${r.draft.title.slice(0, 60)}` });
      }
    }
  } catch { /* fire-and-forget：沉淀失败不影响合并 */ }
}

/** tick 附加配置：repoRoot=知识/工作流根（缺省=无知识库/无 DAG，legacy 状态机）。 */
export interface TickCfg { repoRoot?: string }

async function doEngineTick(db: DbHandle, adapter: EngineAdapter, policy?: TickPolicy, tickCfg?: TickCfg, probe: TickInflightProbe | null = null, now: () => number = Date.now): Promise<EngineTickResult> {
  const cfg = tickCfg?.repoRoot ? { repoRoot: tickCfg.repoRoot } : undefined; // repoRoot 缺省=无知识库/无 DAG（legacy 状态机）
  const result: EngineTickResult = { processed: 0, transitions: 0, escalated: 0, awaitingHuman: 0, log: [] };
  const wf = policy?.workflow ?? DEFAULT_WORKFLOW_SLOTS;
  const rejectCap = wf.reviewRejectCap ?? MAX_REVIEW_REJECTS;
  await closeFinishedParents(db, result);
  // M10 自主循环：backlog 空 + 双卡声明 + 帽内 + 未拔插头 → 提出者自产需求过 YAGNI 闸
  const activeBefore = await listTasks(db);
  // M10d 双熔断：入口先判（连毙轮/自主连败达标即拉闸，不花 pi 钱）；暂停只停自提，人工单照跑
  if (policy?.proposer && (await getSetting(db, 'proposerPaused')) !== '1') {
    const dry = await consecutiveDryRounds(db);
    const fails = await consecutiveFailedAutoTasks(db);
    const fuseRounds = policy.proposerFuseRounds ?? 3;
    const fuseFails = policy.proposerFuseFails ?? 3;
    const fuseReason = dry >= fuseRounds ? `提案枯竭：连续 ${dry} 轮零过闸` : fails >= fuseFails ? `执行空转：自主任务连续 ${fails} 单终态败` : null;
    if (fuseReason) {
      await setSetting(db, 'proposerPaused', '1');
      await setSetting(db, 'proposerPausedReason', fuseReason);
      await insertEvent(db, 'proposals', 'escalation', { severity: 'P1', reason: `自主循环熔断——${fuseReason}（hardesk proposer resume 人工恢复）` });
      if (!(await openBriefExists(db, 'proposals', `自主循环熔断：${fuseReason}`))) {
        await insertBrief(db, {
          task_id: null, type: 'error', priority: 'urgent', title: `自主循环熔断：${fuseReason}`,
          summary: `${fuseReason}。自动提案已暂停；观察窗「自主循环」页可 resume 恢复。`, source: 'proposer',
          actions: ['hardesk proposer resume（或观察窗恢复按钮）'],
        });
      }
      result.escalated += 1;
      result.log.push(`⚠ 自主提案熔断：${fuseReason}——已暂停，hardesk proposer resume 恢复`);
    }
  }
  // Slice 2.8 human-waiting（抄 hub）：未决紧急战报=人在环未清——自动提案不跑（手动单不受阻）。
  // 与 fuse 暂停相互独立：fuse=质量熔断，human-waiting=战报未决；紧急战报 resolve 后自动恢复。
  const waitingBriefs = await openUrgentBriefs(db);
  if (waitingBriefs > 0) {
    result.log.push(`[human-waiting] ${waitingBriefs} 条紧急战报未决，自动提案本拍跳过（战报收件箱处理后再跑）`);
  }
  if (
    policy?.proposer && adapter.runPropose && adapter.runGatekeep &&
    activeBefore.length === 0 &&
    (await todayProposalCount(db)) < (policy.proposerDailyCap ?? 6) &&
    (await getSetting(db, 'proposerDisabled')) !== '1' &&
    (await getSetting(db, 'proposerPaused')) !== '1' &&
    waitingBriefs === 0
  ) {
    const visionPath = path.join(cfg?.repoRoot ?? process.cwd(), 'VISION.md');
    if (!existsSync(visionPath)) {
      result.log.push('VISION.md 缺失，自主提案本拍跳过（创建愿景文件即激活）');
    } else {
      const vision = readFileSync(visionPath, 'utf8');
      const recentMerged = (await listTasks(db, false)).filter(t => t.status === 'merged').slice(-5).map(t => t.title);
      const recentRejected = (await recentRejectedProposals(db, 5)).map(p => ({ title: p.title, reason: p.reason ?? '' }));
      const kbBrief = adapter.knowledgeBrief?.(vision.slice(0, 500)) ?? null;
      const round = await nextProposalRound(db);
      const r = await adapter.runPropose({
        vision, backlog: activeBefore.map(t => t.title), recentMerged, recentRejected, knowledgeBrief: kbBrief,
        profile: await resolveSlot(db, policy.proposer, cfg?.repoRoot),
      });
      const cap = policy.proposerMaxBacklog ?? 3;
      for (const p of r.proposals.slice(0, cap)) {
        const g = await adapter.runGatekeep({
          vision, proposal: p, recentMerged, recentRejected, knowledgeBrief: kbBrief,
          profile: await resolveSlot(db, policy.gatekeeper ?? policy.proposer, cfg?.repoRoot),
        });
        if (g.verdict === 'pass') {
          const t = await createTask(db, p.title, p.acceptanceCriteria);
          await insertProposal(db, { id: randomUUID(), round, title: p.title, acceptance: p.acceptanceCriteria, verdict: 'pass', reason: g.reason, task_id: t.id });
          result.transitions += 1;
          result.log.push(`#${t.id.slice(0, 8)} 自主提案过闸入队：${p.title.slice(0, 40)}`);
        } else {
          await insertProposal(db, { id: randomUUID(), round, title: p.title, acceptance: p.acceptanceCriteria, verdict: 'reject', reason: g.reason });
          result.log.push(`提案被毙（${g.reason.slice(0, 60)}）：${p.title.slice(0, 30)}`);
        }
      }
      if (r.proposals.length === 0) result.log.push('提出者本轮零提案（宁缺毋滥）');
      // M10d：当轮裁决完再评估——全毙累积达帽立即熔断（不等下拍）
      const dryNow = await consecutiveDryRounds(db);
      if (dryNow >= (policy.proposerFuseRounds ?? 3)) {
        await setSetting(db, 'proposerPaused', '1');
        await setSetting(db, 'proposerPausedReason', `提案枯竭：连续 ${dryNow} 轮零过闸`);
        await insertEvent(db, 'proposals', 'escalation', { severity: 'P1', reason: `自主循环熔断——连续 ${dryNow} 轮零过闸` });
        if (!(await openBriefExists(db, 'proposals', `自主循环熔断：提案枯竭：连续 ${dryNow} 轮零过闸`))) {
          await insertBrief(db, {
            task_id: null, type: 'error', priority: 'urgent', title: `自主循环熔断：提案枯竭：连续 ${dryNow} 轮零过闸`,
            summary: `连续 ${dryNow} 轮零过闸。自动提案已暂停；观察窗「自主循环」页可 resume 恢复。`, source: 'proposer',
            actions: ['hardesk proposer resume（或观察窗恢复按钮）'],
          });
        }
        result.escalated += 1;
        result.log.push(`⚠ 自主提案熔断：连续 ${dryNow} 轮零过闸——已暂停`);
      }
    }
  }
  const workable = (await listTasks(db)).filter(
    t => !['merged', 'abandoned', 'completed', 'awaiting_merge', 'escalated', 'blocked', 'awaiting_decompose', 'awaiting_human'].includes(t.status),
  );

  // Slice 3a：workflows/ 存在且图可用 → DAG 驱动（PM 初审选管线落 task.workflow）；无/坏 → legacy 状态机
  const wfSummaries = cfg ? listWorkflowFiles(cfg.repoRoot, { warn: m => result.log.push(`[workflow] ${m}`) }) : [];

  for (const task of workable.slice(0, TICK_TASK_LIMIT)) {
    result.processed += 1;
    let fresh = (await getTask(db, task.id))!;
    const loadedDoc = cfg ? loadWorkflowDoc(cfg.repoRoot, fresh.workflow ?? 'dev') : null;
    const dagDoc = loadedDoc && entryStation(loadedDoc) ? loadedDoc : null; // 图不可用=null→legacy 轨
    if (probe) { // 拍级看门狗探针：每任务迭代开始更新（超时留尸/强制 reject 的上下文）
      probe.taskId = task.id;
      probe.track = dagDoc ? 'dag' : 'legacy';
      probe.station = fresh.station ?? null;
      probe.phase = fresh.status;
      probe.taskStartedAt = new Date(now()).toISOString();
    }
    if (!dagDoc && cfg && fresh.workflow) {
      // 指定了流程的任务：流程文件缺失或不合法 → 停下报错（不回退老开发线——那等于按开发线的规矩跑别人的流程）
      try {
        await holdForHuman(db, task.id, 'flow_broken', `流程「${fresh.workflow}」的文件缺失或不合法，任务停下等修——修好后在任务台点继续`, {});
        result.awaitingHuman += 1;
      } catch (err) {
        result.log.push(`#${task.id.slice(0, 8)} 流程「${fresh.workflow}」不可用，且停下失败：${messageOf(err).slice(0, 160)}`);
      }
      continue;
    }
    if (dagDoc) {
      try {
        await processTaskDag({ db, adapter, policy, cfg, result, wf, rejectCap, summaries: wfSummaries, file: fresh.workflow ?? 'dev', probe }, task.id, dagDoc);
      } catch (err) {
        result.log.push(`#${task.id.slice(0, 8)} 异常：${messageOf(err).slice(0, 200)}`);
      }
      continue;
    }
    try {
      if (fresh.status === 'intake') {
        await transitionTask(db, task.id, 'planning');
        fresh = (await getTask(db, task.id))!;
        result.transitions += 1;
      }
      let planText: string | null = fresh.plan && fresh.plan.trim() ? fresh.plan : null;
      if (fresh.status === 'planning') {
        await autoAssign(db, fresh, wf);
        // 项目知识摘要（M8b）：经 adapter 能力位检索 KNOWLEDGE/（前 3 条硬帽）——PM 与规划者共用
        const kbBrief = adapter.knowledgeBrief?.(`${fresh.title} ${fresh.acceptance_criteria}`) ?? null;
        // PM 初审+拆单（军团化 M2）：声明 pm 卡且本单非子单才介入；无 pm/adapter 不支持=零变化
        if (policy?.pm && !fresh.parent_task_id && adapter.runDecompose) {
          const dec = await adapter.runDecompose({
            taskId: task.id,
            title: fresh.title,
            acceptanceCriteria: fresh.acceptance_criteria,
            profile: await resolveSlot(db, policy.pm, cfg?.repoRoot),
            knowledgeBrief: kbBrief, // M8b：PM 拆单喂项目知识（防违背既有拍板）
          });
          if (dec.halt) {
            await holdRunFailed(db, task.id, 'PM 初审', dec.halt);
            result.awaitingHuman += 1;
            continue;
          }
          if (dec.action === 'reject') {
            await escalateTask(db, task.id, 'P1', `PM 初审打回：${dec.reason.slice(0, 500)}`);
            result.escalated += 1;
            result.log.push(`#${task.id.slice(0, 8)} PM 初审打回，升 P1 等人补规格`);
            continue;
          }
          if (dec.action === 'split') {
            // 拆解两段化（2026-11-05）：PM 只出草案落档，不立即建子单——人审放行/毙（观察窗抽屉/桥）。
            // 草案存事件流（kind=decompose_draft）；父单转 awaiting_decompose 等裁决（resolveDecompose）。
            const valid = dec.subtasks.filter(st => st.title?.trim() && st.acceptanceCriteria?.trim());
            if (valid.length > 0) {
              await insertEvent(db, task.id, 'decompose_draft', {
                reason: dec.reason.slice(0, 1000),
                subtasks: valid.map(st => ({
                  title: st.title.trim().slice(0, 300),
                  acceptanceCriteria: st.acceptanceCriteria.trim().slice(0, 8000),
                })),
              });
              await transitionTask(db, task.id, 'awaiting_decompose', `PM 拆单草案：${valid.length} 子单待人审（放行=建子单转容器；毙=退回重拆）`);
              const decTitle = `拆单待人审：${fresh.title.slice(0, 60)}（${valid.length} 子单）`;
              if (!(await openBriefExists(db, task.id, decTitle))) {
                await insertBrief(db, {
                  task_id: task.id, type: 'decision', priority: 'normal', title: decTitle,
                  summary: `${dec.reason.slice(0, 500)}\n草案 ${valid.length} 子单已落档——观察窗总览拆解抽屉放行（可改稿）或毙退重拆。`, source: 'engine',
                  actions: ['观察窗总览 → 拆解草案抽屉 → 放行/毙'],
                });
              }
              result.transitions += 1;
              result.log.push(`#${task.id.slice(0, 8)} PM 拆单草案落档（${valid.length} 子单）→ 等人审`);
              continue;
            }
            // 子单全空壳=按 pass 放行直进规划
          }
        }
        // 侦察段（可选，M1.5）：scout 卡先实地看仓，简报喂规划者（只报事实不设计方案）
        let scoutBrief: string | null = null;
        if (wf.scout) {
          if (adapter.runScout) {
            const sc = await adapter.runScout({
              taskId: task.id,
              title: fresh.title,
              acceptanceCriteria: fresh.acceptance_criteria,
              profile: await resolveSlot(db, wf.scout, cfg?.repoRoot),
            });
            if (sc.halt) {
              await holdRunFailed(db, task.id, '侦察', sc.halt);
              result.awaitingHuman += 1;
              continue;
            }
            scoutBrief = sc.brief.trim() ? sc.brief : null;
          } else {
            result.log.push(`#${task.id.slice(0, 8)} 声明 scout 段但 adapter 不支持，跳过侦察直进规划`);
          }
        }
        const planned = await adapter.runPlanner({ taskId: task.id, title: fresh.title, acceptanceCriteria: fresh.acceptance_criteria, scoutBrief, knowledgeBrief: kbBrief });
        if (planned.halt) {
          await holdRunFailed(db, task.id, '规划', planned.halt);
          result.awaitingHuman += 1;
          continue;
        }
        if (planned.plan.trim()) {
          planText = planned.plan.slice(0, 8000);
          await updateTask(db, task.id, { plan: planText });
          result.log.push(`#${task.id.slice(0, 8)} 规划完成（${planText.length} 字）`);
        } else {
          result.log.push(`#${task.id.slice(0, 8)} 规划无产出，按未规划直进：${planned.summary.slice(0, 80)}`);
        }
        await transitionTask(db, task.id, 'implementing');
        fresh = (await getTask(db, task.id))!;
        result.transitions += 1;
      }

      if (fresh.status === 'implementing') {
        await autoAssign(db, fresh, wf);
        const worktreePath = await adapter.prepareWorktree(task.id);
        const feedback = await latestRejectNote(db, task.id);
        const impl = await adapter.runImplementer({
          taskId: task.id,
          title: fresh.title,
          acceptanceCriteria: fresh.acceptance_criteria,
          worktreePath,
          feedback,
          plan: planText,
        });
        if (!impl.finished) {
          await holdRunFailed(db, task.id, '施工', impl.summary);
          result.awaitingHuman += 1;
          continue;
        }
        await adapter.commitWorktree(task.id);
        const selfCheck = await adapter.runSelfCheck(worktreePath);
        await recordGate(db, task.id, 'self_check', selfCheck.passed, selfCheck.detail.slice(0, 3000));
        if (!selfCheck.passed) {
          const retries = fresh.retries + 1;
          await updateTask(db, task.id, { retries });
          if (retries >= MAX_SELF_CHECK_RETRIES) {
            await escalateTask(db, task.id, 'P1', `自检连续 ${retries} 次失败：${selfCheck.detail.slice(0, 300)}`);
            result.escalated += 1;
            result.log.push(`#${task.id.slice(0, 8)} 自检失败×${retries}，升级 P1`);
            continue;
          }
          result.log.push(`#${task.id.slice(0, 8)} 自检失败（${retries}/${MAX_SELF_CHECK_RETRIES}），下拍重试`);
          continue;
        }
        await transitionTask(db, task.id, 'reviewing');
        fresh = (await getTask(db, task.id))!;
        result.transitions += 1;
      }

      if (fresh.status === 'reviewing') {
        const worktreePath = await adapter.prepareWorktree(task.id);
        const diff = await adapter.taskDiff(task.id);
        if (!diff.trim()) {
          await escalateTask(db, task.id, 'P1', '评审输入为空 diff：实现者未产生可评审改动（提交缺失或实现为空）');
          result.escalated += 1;
          result.log.push(`#${task.id.slice(0, 8)} 空 diff，升级 P1`);
          continue;
        }
        const review = await getReviewDecision(() => adapter.runReviewer({
          taskId: task.id,
          title: fresh.title,
          acceptanceCriteria: fresh.acceptance_criteria,
          diff,
        }));
        if (review.passed === null) {
          if (await holdReviewFailure(db, task.id, 'review', review)) result.escalated += 1;
          continue;
        }
        // 连续打回计数（先数尾部连败再记当前；基线=最近升级/自升级重入——人工干预开新循环）
        const events = await listEvents(db, task.id);
        let baseline = 0;
        for (const e of events) {
          const p = e.payload as Record<string, unknown>;
          if (e.kind === 'escalation' || (e.kind === 'state_change' && p.from === 'escalated')) baseline = e.id;
        }
        const reviewGates = events.filter(
          e => e.kind === 'gate_result' && (e.payload as Record<string, unknown>).gate === 'review' && e.id > baseline,
        );
        let trailingRejects = 0;
        for (let i = reviewGates.length - 1; i >= 0; i--) {
          if ((reviewGates[i].payload as Record<string, unknown>).passed === false) trailingRejects += 1;
          else break;
        }
        await recordGate(db, task.id, 'review', review.passed, review.comments.slice(0, 3000));
        if (!review.passed) {
          const consecutiveRejects = trailingRejects + 1;
          if (consecutiveRejects >= rejectCap) {
            const rounds = [...reviewGates.filter(e => (e.payload as Record<string, unknown>).passed === false).map(e => String((e.payload as Record<string, unknown>).detail ?? '').slice(0, 280)), review.comments.slice(0, 280)]
              .map((detail, idx) => `【第${idx + 1}轮】${detail}`)
              .join('\n');
            await escalateTask(db, task.id, 'P1', `评审连续 ${consecutiveRejects} 轮打回（不收敛信号：多半是规格有洞或标准打架，需人来裁）：\n${rounds.slice(0, 900)}`);
            result.escalated += 1;
            result.log.push(`#${task.id.slice(0, 8)} 评审连续 ${consecutiveRejects} 轮打回，升级 P1 叫人`);
            continue;
          }
          await transitionTask(db, task.id, 'implementing', `评审打回（连续第 ${consecutiveRejects} 轮）：${review.comments.slice(0, 2000)}`);
          result.transitions += 1;
          result.log.push(`#${task.id.slice(0, 8)} 评审打回（${consecutiveRejects}/${rejectCap}）：${review.comments.slice(0, 120)}`);
          continue;
        }
        const rerun = await adapter.runRerun(worktreePath);
        await recordGate(db, task.id, 'rerun', rerun.passed, rerun.detail.slice(0, 3000));
        if (!rerun.passed) {
          const retries = fresh.retries + 1;
          await updateTask(db, task.id, { retries });
          result.log.push(`#${task.id.slice(0, 8)} 复跑失败（第 ${retries} 次）`);
          continue;
        }
        // M13 设计评审闸（inline 在 rerun 绿后、T0 判定前——T0 自动合并绕过出口闸校验，必须前置拦截）：
        // 触发=声明 designer 卡 + diff 命中 designPaths；不过→打回 implementing（意见进反馈线）；独立打回帽防死循环互踢
        const designPaths = policy?.designPaths ?? ['web/*'];
        if (wf.designer && changedFilesFromDiff(diff).some(f => designPaths.some(p => globMatch(p, f)))) {
          if (!adapter.runDesignReview) {
            await escalateTask(db, task.id, 'P1', 'workflow 声明了设计评审段但引擎适配器无 runDesignReview 工位（闸不可虚设，叫人）');
            result.escalated += 1;
            result.log.push(`#${task.id.slice(0, 8)} 设计闸缺工位（adapter 无实现），升级 P1`);
            continue;
          }
          // M13b 截图送审：预放的页面截图（人放/实现者按验收标准产出）→ 附图给多模态设计师卡
          const screenshot = cfg ? path.join(cfg.repoRoot, '.hardesk', 'design', `${task.id}.png`) : undefined;
          const design = await getReviewDecision(async () => adapter.runDesignReview!({ taskId: task.id, title: fresh.title, acceptanceCriteria: fresh.acceptance_criteria, diff, profile: await resolveSlot(db, wf.designer!, cfg?.repoRoot), ...(screenshot && existsSync(screenshot) ? { screenshotPath: screenshot } : {}) }));
          if (design.passed === null) {
            if (await holdReviewFailure(db, task.id, 'design_review', design)) result.escalated += 1;
            continue;
          }
          await recordGate(db, task.id, 'design_review', design.passed, design.comments.slice(0, 3000));
          if (!design.passed) {
            const designGates = events.filter(e => e.kind === 'gate_result' && (e.payload as Record<string, unknown>).gate === 'design_review' && e.id > baseline);
            let designTrailing = 0;
            for (let i = designGates.length - 1; i >= 0; i--) {
              if ((designGates[i].payload as Record<string, unknown>).passed === false) designTrailing += 1;
              else break;
            }
            const designConsecutive = designTrailing + 1;
            if (designConsecutive >= rejectCap) {
              await escalateTask(db, task.id, 'P1', `设计评审连续 ${designConsecutive} 轮打回（实现与设计要求不收敛，需人裁）：\n${design.comments.slice(0, 900)}`);
              result.escalated += 1;
              result.log.push(`#${task.id.slice(0, 8)} 设计评审连续 ${designConsecutive} 轮打回，升级 P1 叫人`);
              continue;
            }
            await transitionTask(db, task.id, 'implementing', `设计评审打回（连续第 ${designConsecutive} 轮）：${design.comments.slice(0, 2000)}`);
            result.transitions += 1;
            result.log.push(`#${task.id.slice(0, 8)} 设计评审打回（${designConsecutive}/${rejectCap}）：${design.comments.slice(0, 120)}`);
            continue;
          }
          result.log.push(`#${task.id.slice(0, 8)} 设计闸绿（前端 diff 已过 UI/UX 评审）`);
        }
        // T0/T1 分层：政策允许 + 风险裁决 auto → 引擎直接合并；否则停人审口
        // 人闸声明（workflow.humanGates 'post_review'）在 T0 政策之上硬断：声明了就必停人
        const humanGatePost = wf.humanGates?.includes('post_review') ?? false;
        if (humanGatePost) {
          result.log.push(`#${task.id.slice(0, 8)} 三闸绿但 workflow 声明人闸 post_review，强制待人审`);
        }
        if (policy?.autoMerge && adapter.mergeTask && !humanGatePost) {
          const tier = evaluateMergeTier(diff, { autoMerge: true, sensitivePaths: policy.sensitivePaths, maxAutoDiffChars: policy.maxAutoDiffChars });
          if (tier.tier === 'auto') {
            let rw: Awaited<ReturnType<typeof mergeWithRetry>>;
            try {
              rw = await mergeWithRetry(db, task.id, () => adapter.mergeTask!(task.id), {
                reasonPrefix: '自动合并',
                log: msg => result.log.push(msg),
              });
            } catch (err) {
              if (err instanceof MergeInProgressError) {
                result.log.push(`#${task.id.slice(0, 8)} 撞合并闸（${err.message.slice(0, 80)}），本拍跳过等下一拍`);
                continue; // hold：另一端正在合——不是失败，绝不 P2
              }
              throw err;
            }
            const m = rw.result;
            if (rw.outcome === 'merged') {
              await updateTask(db, task.id, { merge_commit: m.mergeCommit ?? null });
              await insertEvent(db, task.id, 'state_change', { from: 'reviewing', to: 'merged', auto: true, mergeCommit: m.mergeCommit });
              await updateTask(db, task.id, { status: 'merged' });
              await mergeBrief(db, (await getTask(db, task.id))!, m.mergeCommit ?? '', true);
              result.transitions += 1;
              result.log.push(`#${task.id.slice(0, 8)} 闸全绿+低风险，T0 自动合并 ${String(m.mergeCommit).slice(0, 12)}`);
              if (m.notes?.length) result.log.push(`#${task.id.slice(0, 8)} 合并预检：${m.notes.join('；').slice(0, 160)}`);
              continue;
            }
            result.escalated += 1;
            continue;
          }
          result.log.push(`#${task.id.slice(0, 8)} 三闸绿但转人审：${tier.reasons.join('；').slice(0, 120)}`);
        }
        await transitionTask(db, task.id, 'awaiting_merge');
        const signTitle = `待人签合并：${fresh.title.slice(0, 60)}`;
        if (!(await openBriefExists(db, task.id, signTitle))) {
          await insertBrief(db, {
            task_id: task.id, type: 'decision', priority: 'normal', title: signTitle,
            summary: '三闸全绿。观察窗待签列表点合并。', source: 'engine',
            actions: ['观察窗合并'],
          });
        }
        result.transitions += 1;
        result.log.push(`#${task.id.slice(0, 8)} 闸全绿，待人审合并`);
      }
    } catch (err) {
      result.log.push(`#${task.id.slice(0, 8)} 异常：${messageOf(err).slice(0, 200)}`);
    }
  }
  if (probe) { probe.taskId = null; probe.station = null; probe.track = null; probe.phase = null; probe.taskStartedAt = null; } // 任务循环收官：尾段（汇报聚合）无在飞任务
  const all = await listTasks(db);
  result.awaitingHuman = all.filter(t => t.status === 'awaiting_merge' || t.status === 'escalated' || t.status === 'awaiting_human').length;
  return result;
}

export interface RealAdapterOpts {
  db: DbHandle;
  cfg: RepoConfig;
  /** M11：执行器选择（全局；卡级 harness 覆盖在角色层逐调用生效）。缺省=pi（老仓行为不变） */
  harness?: HarnessKind;
}

/** 生产适配器：harness 层（M11 可插拔：pi / zcode 双轨，bigmodel 套餐走 zcode=1.5 倍用量）。 */
export function realAdapter({ db, cfg, harness }: RealAdapterOpts): EngineAdapter {
  const roles = createHarness(harness ?? 'pi', { repoRoot: cfg.repoRoot });
  // 军团化 M1：工位卡从 agents 表按 slug 解析（tasks.*_profile_id 存 slug；
  // 老 uuid 档案引用解析不到 → null → 走各工位 fallback，老单优雅降级）
  // Slice 2.8：技能库一次装载全适配器共用（pinned 正文 + 模式档提示拼进 systemPrompt）
  const skillsCache = loadSkills(cfg.repoRoot);
  // Slice 3.5：台账轨道盖章（zcode/pi credit 倍率判据）+ 本工位技能 id 显形
  const track = harness ?? 'pi';
  const rec = (taskId: string | null, stage: string, usage: { input: number; output: number }, opts: Parameters<typeof recordOp>[4] = {}) =>
    recordOp(db, taskId, stage, usage, { harness: track, ...opts }); // async：调用点一律 await（顺序语义保持）
  // Slice 3.5：工位级技能（node.parameters.skills）∪ 卡片技能——跟岗走（copy 撰稿带文案规范，dev 施工不带）
  const withSkills = (slot: SlotSpec, stationSkills?: string[]): SlotSpec => {
    const ids = [...new Set([...(stationSkills ?? []).filter(Boolean), ...normalizeBindings(slot.skills).filter(b => b.mode !== 'disabled').map(b => b.identifier)])];
    if (ids.length === 0) return slot;
    return { ...slot, skills: ids.map(identifier => ({ identifier, mode: 'pinned' as const })), systemPrompt: [slot.systemPrompt, pinnedSkillPrompt(skillsCache, ids)].filter(Boolean).join('\n\n') || undefined };
  };
  const profileOf = async (id: string | null): Promise<SlotSpec | null> => {
    if (!id) return null;
    const a = await getAgent(db, id);
    if (!a) return null;
    const bindings = normalizeBindings(a.skills);
    const mem = readAgentMemory(cfg.repoRoot, a.slug);
    const memP = mem ? `【本卡经验】\n${mem}` : '';
    const extra = [pinnedSkillPrompt(skillsCache, bindings), a.mode ? modePrompt(a.mode) : '', memP].filter(Boolean).join('\n\n');
    const limits = limitsOf(a.props);
    return {
      slug: a.slug, name: a.name, role: a.role, modelRef: a.model_ref, mode: a.mode ?? undefined, skills: bindings,
      systemPrompt: [a.props?.systemPrompt, extra].filter(Boolean).join('\n\n') || undefined,
      params: a.props?.params && typeof a.props.params === 'object' ? a.props.params : undefined,
      ...(a.harness && a.harness !== 'pi' ? { harness: a.harness } : {}), ...(a.props?.thinking ? { thinking: a.props.thinking } : {}),
      ...(limits ? { limits } : {}),
    };
  };
  const spec = (p: SlotSpec) => harnessProfileOf(p);
  return {
    knowledgeBrief: (query: string) => knowledgeBriefTwoLayer(parseKnowledge(cfg.repoRoot), parseGlobalKnowledge(), query), // Slice 5-β 双层：项目在前+全局殿后
    async knowledgeDraft(args) {
      const t0 = Date.now();
      const r = await roles.knowledgeDraft({ task: args.task, material: args.material, profile: args.profile });
      await rec(args.task.id, 'knowledge', r.usage, { durationMs: Date.now() - t0, ok: Boolean(r.draft.file), summary: r.draft.file ? `${r.draft.scope}/${r.draft.file}：${r.draft.title.slice(0, 60)}` : '无新知识跳过' });
      return r;
    },
    async runPropose({ vision, backlog, recentMerged, recentRejected, knowledgeBrief: kb, profile }) {
      const slot = profile;
      const prof = spec(slot);
      const t0 = Date.now();
      const r = await roles.proposer({ pack: { vision, backlog, recentMerged, recentRejected, knowledgeBrief: kb ?? undefined }, profile: prof });
      await rec('proposals', 'proposer', r.usage, { modelRef: prof.modelRef, durationMs: Date.now() - t0, summary: r.proposals.map(p => p.title).join('；').slice(0, 200) });
      return { proposals: r.proposals };
    },
    async runGatekeep(args) {
      const t0 = Date.now();
      const r = await roles.gatekeeper({ pack: { vision: args.vision, proposal: args.proposal, recentMerged: args.recentMerged, recentRejected: args.recentRejected, knowledgeBrief: args.knowledgeBrief ?? undefined }, profile: spec(args.profile) });
      await rec('proposals', 'gatekeeper', r.usage, { durationMs: Date.now() - t0, ok: r.verdict === 'pass', summary: `${r.verdict}：${r.reason.slice(0, 120)}` });
      return { verdict: r.verdict, reason: r.reason };
    },
    async prepareWorktree(taskId) {
      const wt = await ensureTaskWorktree(cfg, taskId);
      await updateTask(db, taskId, { branch: wt.branch });
      return wt.path;
    },
    async runPlanner({ taskId, title, acceptanceCriteria, scoutBrief, knowledgeBrief, stationSkills, station }) {
      const task = (await getTask(db, taskId))!;
      const p0 = await profileOf(task.planner_profile_id);
      if (!p0) return { plan: '', summary: '无规划者档案，跳过' };
      const p = withSkills(p0, stationSkills);
      const t0 = Date.now();
      const mcp = (p.harness ?? track) === 'pi' ? await openMcpRun(
        db,
        async () => (await getAgent(db, p.slug))?.mcps ?? [],
        evidence => insertEvent(db, taskId, 'mcp_call', { agent: p.slug, station: station ?? task.station ?? 'planner', ...evidence }),
      ) : undefined;
      const r = await roles.planner({ task: { id: taskId, title, acceptanceCriteria }, profile: spec(p), scoutBrief: scoutBrief ?? undefined, knowledgeBrief: knowledgeBrief ?? undefined, mcp });
      await insertEvent(db, taskId, 'pi_spawn', { role: 'planner', ...r.spawn });
      await rec(taskId, 'plan', r.usage, { modelRef: p.modelRef, durationMs: Date.now() - t0, summary: r.plan.slice(0, 500), skills: normalizeBindings((await profileOf(task.planner_profile_id))?.skills).map(b => b.identifier) });
      return { plan: r.plan, summary: r.plan.slice(0, 200) || '规划无产出', ...(r.halt ? { halt: r.halt } : {}) };
    },
    async runScout({ taskId, title, acceptanceCriteria, profile }) {
      const t0 = Date.now();
      const r = await roles.scout({ task: { id: taskId, title, acceptanceCriteria }, profile: spec(profile), repoRoot: cfg.repoRoot });
      await rec(taskId, 'scout', r.usage, { durationMs: Date.now() - t0, summary: r.halt ?? r.brief.slice(0, 500) });
      return { brief: r.brief, ...(r.halt ? { halt: r.halt } : {}) };
    },
    async runDecompose({ taskId, title, acceptanceCriteria, profile, knowledgeBrief, workflows }) {
      const t0 = Date.now();
      const r = await roles.pm({ task: { id: taskId, title, acceptanceCriteria }, profile: spec(profile), knowledgeBrief: knowledgeBrief ?? undefined, workflows });
      await rec(taskId, 'pm', r.usage, { durationMs: Date.now() - t0, ok: r.halt ? false : undefined, summary: r.halt ?? `${r.decision.action}：${r.decision.reason.slice(0, 300)}` });
      return { ...r.decision, ...(r.halt ? { halt: r.halt } : {}) };
    },
    async runImplementer({ taskId, title, acceptanceCriteria, worktreePath, feedback, plan, stationSkills }) {
      const task = (await getTask(db, taskId))!;
      const pRaw = await profileOf(task.implementer_profile_id);
      const p = pRaw ? withSkills(pRaw, stationSkills) : null;
      // 没有缺省模型兜底：解析不到工位配置就明说去哪配，不悄悄拿一个写死的模型去跑
      if (!p) throw new Error(`任务 ${taskId} 解析不到施工工位的 Agent 配置——到军团页给施工位绑一张 Agent 卡（卡上的模型要在项目供应商的模型列表里）`);
      const profile = spec(p);
      const t0 = Date.now();
      const r = await roles.implementer({ task: { id: taskId, title, acceptanceCriteria }, profile, worktreePath, feedback, plan });
      await insertEvent(db, taskId, 'pi_spawn', { role: 'implement', ...r.spawn });
      await rec(taskId, 'implement', r.usage, { modelRef: profile.modelRef, durationMs: Date.now() - t0, ok: r.finished, summary: r.summary.slice(0, 2000), skills: normalizeBindings(p?.skills).map(b => b.identifier) });
      return { finished: r.finished, summary: r.summary };
    },
    async runReviewer({ taskId, title, acceptanceCriteria, diff, stationSkills }) {
      const task = (await getTask(db, taskId))!;
      const p0 = await profileOf(task.reviewer_profile_id);
      const p = p0 ? withSkills(p0, stationSkills) : null;
      if (!p) throw new Error(`任务 ${taskId} 解析不到评审工位的 Agent 配置——到军团页给评审位绑一张 Agent 卡（卡上的模型要在项目供应商的模型列表里）`);
      const profile = spec(p);
      const t0 = Date.now();
      const r = await roles.reviewer({ task: { id: taskId, title, acceptanceCriteria }, profile, diff });
      await insertEvent(db, taskId, 'pi_spawn', { role: 'review', ...r.spawn });
      await rec(taskId, 'review', r.usage, { modelRef: profile.modelRef, durationMs: Date.now() - t0, ok: r.passed === true, summary: r.comments.slice(0, 1000), ...(r.score !== undefined ? { score: r.score } : {}), skills: normalizeBindings(p?.skills).map(b => b.identifier) });
      return { passed: r.passed, comments: r.comments, retryable: r.retryable };
    },
    async runDesignReview({ taskId, title, acceptanceCriteria, diff, profile: slot, screenshotPath }) {
      const t0 = Date.now();
      const r = await roles.designer({ task: { id: taskId, title, acceptanceCriteria }, profile: spec(slot), diff, ...(screenshotPath ? { screenshotPath } : {}) });
      await insertEvent(db, taskId, 'pi_spawn', { role: 'design', ...r.spawn });
      await rec(taskId, 'design', r.usage, { durationMs: Date.now() - t0, ok: r.passed === true, summary: r.comments.slice(0, 1000), ...(r.score !== undefined ? { score: r.score } : {}), extra: screenshotPath ? { screenshot: true } : {} });
      return { passed: r.passed, comments: r.comments, retryable: r.retryable };
    },
    // —— 手搭管线（2026-12-04）：Agent 节点与脚本节点 ——
    async runAgentNode(args, agent) {
      const node = args.node;
      const spec = agentSpecOf(node);
      const task = (await getTask(db, args.taskId))!;
      const wtPath = taskWorktreePath(cfg, args.taskId);
      const writes = agentWritesWorkspace(agent);
      const tools = presetToolsOf(agent);
      // 可改工作区的节点必须有任务自己的工作区；只读／不带工具的节点看任务工作区（看得到上游的改动），没有就看主仓
      let cwd = cfg.repoRoot;
      if (writes) {
        const wt = await ensureTaskWorktree(cfg, args.taskId);
        await updateTask(db, args.taskId, { branch: wt.branch });
        cwd = wt.path;
      } else if (task.branch && existsSync(wtPath)) {
        cwd = wtPath;
      }
      // 行为档推出的工具预设生效（auto／implement＝读写都开；plan／ask＝只读；没带内置工具集＝不带工具）。
      // 逐工具的开关与审批、技能版本、模型参数透传、记忆挂载四样字段上都有、执行上还没接通（界面如实标、不拦保存）。
      const bindings = agent.skills.filter(s => s.mode !== 'disabled' && s.mode !== 'auto').map(s => ({ identifier: s.id, mode: (s.mode ?? 'pinned') as 'pinned' }));
      const systemPrompt = [agent.system, pinnedSkillPrompt(skillsCache, bindings), modePrompt(agent.mode)].filter(Boolean).join('\n\n');
      const prompt = agentNodePrompt({
        task: { id: args.taskId, title: args.title, acceptanceCriteria: args.acceptanceCriteria },
        nodeName: node.name, systemPrompt, instruction: spec.instruction, tools,
        outlets: args.outlets, delivers: spec.delivers, inputs: args.inputs, rework: args.rework,
        humanNotes: args.humanNotes, previous: args.previous, reminder: args.reminder,
      });
      // MCP 只在不带内置工具时挂（执行现状，界面照实标了）；带了内置工具又选了 MCP：这次不挂，记一笔说明
      const mcpIds = agentMcpServers(agent);
      const mcp = tools === 'none' && mcpIds.length
        ? await openMcpRun(db, async () => mcpIds, evidence => insertEvent(db, args.taskId, 'mcp_call', { agent: agent.id, station: node.name, ...evidence }))
        : undefined;
      if (tools !== 'none' && mcpIds.length) {
        await insertEvent(db, args.taskId, 'node_result', { node: node.name, note: `MCP「${mcpIds.join('、')}」这次没有挂上：带内置工具时暂不能同时挂 MCP（未接通）` });
      }
      const t0 = Date.now();
      const r = await roles.agentNode({ prompt, profile: agentProfileOf(node.name, agent), cwd, tools, mcp });
      const o = r.outcome;
      await insertEvent(db, args.taskId, 'pi_spawn', { role: 'agent', station: node.name, agent: agent.id, ...r.spawn });
      await rec(args.taskId, 'agent', r.usage, {
        modelRef: agent.model.id, harness: agent.harness, agentId: agent.id, durationMs: Date.now() - t0, ok: o.kind === 'deliver',
        summary: o.kind === 'deliver' ? `${node.name}：${o.summary || o.artifacts.map(a => a.name).join('、')}`.slice(0, 1000)
          : o.kind === 'ask' ? `${node.name} 提问：${o.question.slice(0, 200)}` : `${node.name}：${o.kind === 'failed' ? o.reason.slice(0, 300) : o.kind}`,
        extra: { station: node.name, agent: agent.id },
      });
      return { outcome: o, usage: r.usage };
    },
    async runScript({ command, worktreePath }) {
      return runProjectCommand(worktreePath, command);
    },
    async missingPaths(taskId, files) {
      const task = await getTask(db, taskId);
      const wt = taskWorktreePath(cfg, taskId);
      const base = task?.branch && existsSync(wt) ? wt : cfg.repoRoot;
      return files.filter(f => !existsSync(path.join(base, f)));
    },
    async unmergedChanges(taskId) {
      return taskHasUnmergedChanges(cfg, taskId);
    },
    async stepBegin(taskId) {
      const wt = await ensureTaskWorktree(cfg, taskId);
      await updateTask(db, taskId, { branch: wt.branch });
      return worktreeHead(wt.path);
    },
    async stepEnd(taskId, startedFrom, title) {
      await commitTaskWork(cfg, taskId, title);
      const wt = taskWorktreePath(cfg, taskId);
      const head = await worktreeHead(wt);
      if (!startedFrom || !head || head === startedFrom) return null;
      return diffSince(wt, startedFrom);
    },
    async taskDiff(taskId) {
      return taskDiff(cfg, taskId);
    },
    async commitWorktree(taskId) {
      const task = (await getTask(db, taskId))!;
      await commitTaskWork(cfg, taskId, task.title);
    },
    async runSelfCheck(worktreePath) {
      return runCheckCommands(worktreePath, cfg.checks, cfg.checkDir);
    },
    async runRerun(worktreePath) {
      const testCmd = cfg.checks.find(c => /test/.test(c)) ?? cfg.checks[cfg.checks.length - 1];
      return runCheckCommands(worktreePath, testCmd ? [testCmd] : cfg.checks, cfg.checkDir);
    },
    async mergeTask(taskId) {
      const t = (await getTask(db, taskId))!;
      // T0 直调旁路同闸（2026-11-13 案）：防 tick 自动合并与人签/CLI 并发互炸 merge 坞位
      const release = await acquireMergeLease(db, taskId);
      try {
        await insertEvent(db, taskId, 'merge_started', { auto: true });
        const r = await mergeTaskBranch(cfg, taskId, t.title);
        await insertEvent(db, taskId, 'merge_finished', { auto: true, ok: r.ok, stage: r.stage });
        return r;
      } finally {
        await release();
      }
    },
    async runIntegrate({ taskId, title, acceptanceCriteria, profile: slot, conflictDetail, diff }) {
      // 分支拓扑自查：worktree 就绪（顺带落 task.branch）+ 主线分支名（适配器持 RepoConfig）
      const wt = await ensureTaskWorktree(cfg, taskId);
      const worktreePath = wt.path;
      const t = (await getTask(db, taskId))!;
      const t0 = Date.now();
      const r = await roles.integrator({
        task: { id: taskId, title, acceptanceCriteria },
        profile: spec(slot),
        worktreePath,
        conflictDetail,
        diff,
        branches: { base: cfg.baseBranch, branch: t.branch ?? taskBranch(taskId) },
      });
      await insertEvent(db, taskId, 'pi_spawn', { role: 'integrate', ...r.spawn });
      await rec(taskId, 'integrate', r.usage, { modelRef: slot.modelRef, durationMs: Date.now() - t0, ok: r.verdict.strategy !== 'escalate', summary: `${r.verdict.strategy}：${r.verdict.safety.slice(0, 160)}` });
      return r.verdict;
    },
  };
}

// —— 人工决策审计（auth 拍板第一刀批 3：审批事件写服务端会话稳定身份+动作+项目，与自动闸分流）———

/** 人工决策者：HTTP 人审动作由适配层从 Better Auth 会话取——userId=稳定用户 ID（非 token/显示名），
 *  project=已解析 ProjectCtx 的 db.schema（授权与审计同源：显示名/路由别名/Plane ID 都不作数）。
 *  CLI 是部署操作者的本机入口，无会话——可不传 actor（引擎绝不伪造 'local' 兜底）。 */
export interface HumanActor {
  userId: string;
  project: string;
}

/** 人工决策审计行（引擎侧唯一写径；resume 等其余人工动词复用此 primitive）：
 *  events kind='human_decision'，载荷=动作+稳定身份+detail 摊平（时间由 events.created_at 自带——
 *  agent_config_updated 留痕同律）。与自动闸分流：自动闸走 gate_result/state_change(auto:true)，
 *  人做的决策记人做的事实，不冒充闸。kind 列是自由 TEXT（events 表零迁移原则不扩联合类型，
 *  消费方按已知 kind 过滤=零扰动），故 raw SQL 落行；db 可传项目池句柄或事务句柄包装
 *  （resolveDecompose 事务内传 { ...db, sql: tx }——裁决审计与状态变更同事务原子落盘）。 */
export async function recordHumanDecision(db: DbHandle, taskId: string, action: string, actor: HumanActor, detail?: Record<string, unknown>): Promise<void> {
  if (!actor.userId || !actor.project) throw new Error('人工决策审计缺稳定身份（actor.userId/actor.project 均必填——HTTP 轨必须传真实会话身份，不许 local 兜底）');
  await db.d.insert(db.t.events).values({
    task_id: taskId, kind: 'human_decision', payload: JSON.stringify({ action, userId: actor.userId, project: actor.project, ...(detail ?? {}) }), created_at: new Date().toISOString(),
  });
}

/** 人审合并 CLI 用：git 闭环 + 状态落 merged（闭环失败→P2，base 不动）。
 *  2026-11-13 幂等闸：入口先取任务级合并租约——进行中第二发人话拒（409 轨），
 *  不碰 git、不误 P2；成功/失败皆 finally 释放。
 *  auth 拍板批 3：actor=签字人稳定身份（HTTP 轨必传；CLI 本机轨可不传）。传时实合成功后落
 *  human_decision 'merge_sign' 审计行（失败不记——未完成的合并不写成成功，失败轨迹归
 *  merge_started/merge_finished/升级事件）；合并租约与 Git/DB 生命周期照旧不动。 */
export async function mergeAndCloseAsync(db: DbHandle, cfg: RepoConfig, taskId: string, actor?: HumanActor): Promise<{ task: TaskRow; mergeCommit: string }> {
  const task = await getTask(db, taskId);
  if (!task) throw new Error(`task ${taskId} not found`);
  const release = await acquireMergeLease(db, taskId);
  try {
    if (task.status !== 'awaiting_merge') throw new Error(`只允许合并 awaiting_merge 状态（当前 ${task.status}）`);
    const doc = loadWorkflowDoc(cfg.repoRoot, task.workflow ?? 'dev'); // 这条流程有哪些检查节点，就查哪些门禁
    const gates = foldGateStatus(await listEvents(db, taskId));
    const notGreen = unpassedGates(gates, doc);
    if (notGreen.length > 0) throw new Error(`门禁未全绿，禁止合并（未通过：${notGreen.join('/')}）`);
    await insertEvent(db, taskId, 'merge_started', { auto: false });
    const rw = await mergeWithRetry(db, taskId, () => mergeTaskBranch(cfg, taskId, task.title));
    if (rw.outcome !== 'merged') {
      await insertEvent(db, taskId, 'merge_finished', { auto: false, ok: false, stage: rw.result.stage });
      throw new Error(`合并失败（${rw.result.stage}）：${rw.result.detail.slice(0, 200)}`); // 升级已在 wrapper 内收口（分类/重试/战报）
    }
    const merge = rw.result;
    await insertEvent(db, taskId, 'merge_finished', { auto: false, ok: true, stage: merge.stage, mergeCommit: merge.mergeCommit });
    await updateTask(db, taskId, { merge_commit: merge.mergeCommit });
    await insertEvent(db, taskId, 'state_change', { from: 'awaiting_merge', to: 'merged', auto: false, mergeCommit: merge.mergeCommit });
    if (merge.notes?.length) {
      await insertEvent(db, taskId, 'transition_note', { from: 'awaiting_merge', to: 'merged', note: `合并预检：${merge.notes.join('；').slice(0, 280)}` });
    }
    await transitionTask(db, taskId, 'merged', undefined, undefined, doc);
    if (actor) await recordHumanDecision(db, taskId, 'merge_sign', actor, { mergeCommit: merge.mergeCommit! }); // 签字审计：实合成功才记（失败轨归 merge_started/merge_finished/升级事件）
    await mergeBrief(db, (await getTask(db, taskId))!, merge.mergeCommit!, false);
    await syncStation(db, cfg.repoRoot, taskId, 'done'); // Slice 3a：签字合并后工位归位终点
    return { task: (await getTask(db, taskId))!, mergeCommit: merge.mergeCommit! };
  } finally {
    await release();
  }}

/** 「重试合并」（观察窗按钮/REST/tRPC/CLI 四轨共用）：合并失败升级单（或待签单）在环境处置后重跑合并闭环。
 *  语义=重跑合并（预算归零），≠ resume（resume 永远=定向重做施工，语义不变）；
 *  升级单走合法转移 escalated→awaiting_merge（关升级单+闭环战报），门禁仍须全绿。
 *  auth 拍板批 3：actor=重试下令人的稳定身份（HTTP 轨必传；CLI 可不传）。传时实合成功后落
 *  human_decision 'retry_merge' 审计行——一次人审动作只记一行（内层 mergeAndCloseAsync 不传 actor，
 *  不与 merge_sign 双计）。 */
export async function retryTaskMerge(db: DbHandle, cfg: RepoConfig, taskId: string, actor?: HumanActor): Promise<{ task: TaskRow; mergeCommit: string }> {
  const task = await getTask(db, taskId);
  if (!task) throw new Error(`task ${taskId} not found`);
  if (task.status !== 'awaiting_merge' && task.status !== 'escalated') {
    throw new Error(`重试合并只适用于待签（awaiting_merge）或升级（escalated）态任务（当前 ${task.status}）——重做施工请用 resume`);
  }
  const gates = foldGateStatus(await listEvents(db, taskId));
  const notGreen = unpassedGates(gates, loadWorkflowDoc(cfg.repoRoot, task.workflow ?? 'dev'));
  if (notGreen.length > 0) throw new Error(`门禁未全绿，禁止合并（未通过：${notGreen.join('/')}）`);
  if (task.status === 'escalated') {
    await transitionTask(db, taskId, 'awaiting_merge', '重试合并：环境故障处置后重跑（升级单回待签，重试预算归零）');
  }
  await updateTask(db, taskId, { merge_retries: 0 }); // 人确认过环境，预算重新给满
  const r = await mergeAndCloseAsync(db, cfg, taskId); // 不传 actor：一次人审动作只记一行审计（retry_merge），不与 merge_sign 双计
  if (actor) await recordHumanDecision(db, taskId, 'retry_merge', actor, { mergeCommit: r.mergeCommit });
  return r;
}

/** workflow：提单时点名的流程文件名（手搭管线的入口）；缺省=老开发线（PM 分流或 dev） */
/** materials：提单时附带的文本材料（已过 parseIntakeMaterials）。任何任务一创建就自带「任务单」这份产物。 */
export async function createTask(db: DbHandle, title: string, acceptanceCriteria: string, parentTaskId?: string, workflow?: string | null, materials: IntakeMaterial[] = []): Promise<TaskRow> {
  const id = randomUUID();
  const now = new Date().toISOString();
  await db.d.insert(db.t.tasks).values({
    id, title, acceptance_criteria: acceptanceCriteria, status: 'intake', retries: 0, parent_task_id: parentTaskId ?? null,
    created_at: now, updated_at: now, workflow: workflow ?? null,
  });
  if (parentTaskId) {
    await insertEvent(db, parentTaskId, 'transition_note', { from: 'planning', to: 'blocked', note: `PM 拆出子单 ${id.slice(0, 8)}：${title.slice(0, 60)}` });
  }
  await writeIntakeArtifacts(db, id, title, acceptanceCriteria, materials);
  return (await getTask(db, id))!;
}

// ---------------------------------------------------------------------------
// 手搭管线的人工动词（2026-12-04）：签收与继续。
// 签收=人工节点的通过/打回（整笔单事务＋行锁，同 resolveDecompose）；继续=停下的任务回到执行，
// 停在通用节点上的留在原节点、说明作为《人工说明》交给它。任何人工决定之后回退次数重新计数。
// ---------------------------------------------------------------------------

/** 「继续」：等人/升级的单回到执行中。停在 Agent/脚本等通用节点上的留在原节点（说明交给它）；
 *  老开发线的单照旧回施工节点——除非是工位上执行器没跑完停下的（预算耗尽、重试耗尽）：那种留在原工位重跑，
 *  卡上的预算改了即时生效，不用从头再来。note 非空才落《人工说明》（缺省提示语不算说明）。 */
export async function resumeTask(db: DbHandle, repoRoot: string | undefined, taskId: string, note: string, actor?: HumanActor): Promise<TaskRow> {
  const task = await getTask(db, taskId);
  if (!task) throw new Error(`task ${taskId} not found`);
  const doc = repoRoot ? loadWorkflowDoc(repoRoot, task.workflow ?? 'dev') : null;
  const node = doc ? nodeIn(doc, task.station) : null;
  const generic = Boolean(node && GENERIC_NODES.has(node.type));
  const hold = await latestHold(db, taskId);
  const stoppedAt = hold?.kind === 'run_failed' ? hold.station : null;
  // 没有流程文件的老轨：PM、侦察、规划是一拍里顺序走的，停在它们任一上就回到「规划中」整段重排（不是直进施工）
  if (!doc && stoppedAt && stoppedAt !== '施工') {
    const back = await transitionTask(db, taskId, 'planning', note.trim() || '人工继续：重新规划', actor);
    await insertEvent(db, taskId, 'loop_reset', { reason: '人工决定后回退次数重新计数' });
    return back;
  }
  const rerun = stoppedAt !== null && node ? node : null;
  const moved = await transitionTask(db, taskId, 'implementing', note.trim() || (generic || rerun ? '人工继续' : '人工打回重做'), actor);
  await insertEvent(db, taskId, 'loop_reset', { reason: '人工决定后回退次数重新计数' });
  if (!generic && !rerun) {
    await syncStation(db, repoRoot, taskId, 'implementer');
    return moved;
  }
  if (note.trim()) {
    const art = await insertArtifact(db, { taskId, name: HUMAN_NOTE_ARTIFACT, kind: 'doc', producer: null, content: note.trim().slice(0, 8000) });
    await insertEvent(db, taskId, 'node_input', { node: node!.name, artifactId: art.id });
  }
  return moved;
}

/** 人工节点签收：通过沿通过出口走；打回必填意见，意见作为产物沿打回出口带给对方。
 *  只对「停在人工节点上等人」的任务有效；并发签收由任务行锁串行化，后到者人话拒。 */
export async function resolveSignoff(
  db: DbHandle, taskId: string, action: 'approve' | 'reject', note: string, repoRoot?: string, actor?: HumanActor,
): Promise<{ task: TaskRow; outcome: 'approved' | 'rejected' }> {
  return db.d.transaction(async (tx) => {
    const tdb = txHandle(db, tx); // 事务句柄：下面所有 db.ts 函数都走它（同一连接、同一事务）
    await tx.execute(sql`select id from ${db.t.tasks} where id = ${taskId} for update`);
    const task = await getTask(tdb, taskId);
    if (!task) throw new Error(`任务不存在：${taskId}`);
    if (task.status !== 'awaiting_human') throw new Error(`只有「等人」状态可以签收（当前 ${task.status}）`);
    const doc = repoRoot ? loadWorkflowDoc(repoRoot, task.workflow ?? 'dev') : null;
    const node = doc ? nodeIn(doc, task.station) : null;
    if (!doc || !node || node.type !== HUMAN_NODE) throw new Error('任务当前没有停在人工节点上——签收只针对人工验收');
    const hold = await latestHold(tdb, taskId);
    if (!hold || hold.kind !== 'signoff') throw new Error(`当前停下的原因不是等人验收（${hold?.kind ?? '未知'}），请用「继续」`);
    const idx = action === 'approve' ? 0 : 1;
    if (!outletTarget(doc, node, idx)) throw new Error(`人工节点「${node.name}」的${action === 'approve' ? '通过' : '打回'}出口没有连线，先在画布上补线`);
    let evidence: number[] = [];
    if (action === 'reject') {
      if (!note.trim()) throw new Error('打回必须写意见');
      const art = await insertArtifact(tdb, { taskId, name: humanSpecOf(node).noteName, kind: 'doc', producer: node.name, content: note.trim().slice(0, 8000) });
      evidence = [art.id];
    }
    if (actor) await recordHumanDecision(tdb, taskId, action === 'approve' ? 'signoff_approve' : 'signoff_reject', actor, { station: node.name, ...(action === 'reject' ? { note: note.trim().slice(0, 500) } : {}) });
    await insertEvent(tdb, taskId, 'loop_reset', { reason: '人工决定后回退次数重新计数' });
    const held = await followOutlet(tdb, taskId, doc, node, idx, action === 'approve' ? 'flow' : 'reject', evidence);
    const why = action === 'approve' ? `人工验收通过（「${node.name}」）` : `人工打回：${note.trim().slice(0, 300)}`;
    if (!held) await transitionTask(tdb, taskId, 'implementing', why);
    await autoResolveBriefs(tdb, taskId, why);
    return { task: (await getTask(tdb, taskId))!, outcome: action === 'approve' ? 'approved' : 'rejected' };
  });
}

// ---------------------------------------------------------------------------
// 拆解两段化（2026-11-05）：草案读取与人审裁决。
// PM split → decompose_draft 事件 + awaiting_decompose 态（不建子单）；
// resolveDecompose：approve（可带人工改稿）→ 建子单 + 父单转 blocked 容器；
// reject → escalated P1 退回重拆。仅 awaiting_decompose 态可裁决（幂等守卫）。
// auth 拍板批 3：裁决整笔（状态+子单+裁决事件）单项目事务原子写入（异常/守卫拒=全回滚零残留）；
// 并发裁决经任务行 FOR UPDATE 串行化（先到先决，后到者幂等守卫人话拒）。带 actor（HumanActor）
// 的裁决另落 human_decision 审计行——人做的决策记人做的事实，与自动闸分流。
// ---------------------------------------------------------------------------

export interface DecomposeDraftSubtask {
  title: string;
  acceptanceCriteria: string;
}

export interface DecomposeDraft {
  /** 阵列分诊（2026-11-17）：novel=需阵列组装草案（无子单，人审走 resolveNovel 三处置） */
  fit?: 'routed' | 'novel';
  reason: string;
  subtasks: DecomposeDraftSubtask[];
}

export async function latestDecomposeDraft(db: DbHandle, taskId: string): Promise<DecomposeDraft | null> {
  const ev = db.t.events;
  const rows = await db.d.select({ payload: ev.payload }).from(ev)
    .where(and(eq(ev.task_id, taskId), eq(ev.kind, 'decompose_draft'))).orderBy(desc(ev.id)).limit(1);
  if (rows.length === 0) return null;
  const p = JSON.parse(rows[0].payload) as Record<string, unknown>;
  return {
    ...(p.fit === 'novel' ? { fit: 'novel' as const } : {}),
    reason: String(p.reason ?? ''),
    subtasks: Array.isArray(p.subtasks)
      ? (p.subtasks as Record<string, unknown>[]).map(st => ({
          title: String(st.title ?? ''),
          acceptanceCriteria: String(st.acceptanceCriteria ?? ''),
        }))
      : [],
  };
}

/** Slice 3a：外部动词（拆解裁决/打回/签字合并）后的工位归位——按任务所属管线图同步 station。
 *  legacy 任务（无 workflow/图不可用）不动——station 留空即走 legacy 路径。 */
export async function syncStation(db: DbHandle, repoRoot: string | undefined, taskId: string, target: 'post_decompose' | 'implementer' | 'done' | 'escalated'): Promise<void> {
  const task = await getTask(db, taskId);
  if (!task || !repoRoot) return;
  const doc = loadWorkflowDoc(repoRoot, task.workflow ?? 'dev');
  if (!doc) return;
  if (target === 'post_decompose') {
    const gate = stationByType(doc, 'hardesk.gate.decompose');
    if (gate) await updateTask(db, taskId, { station: nextStation(doc, gate, 0) });
  } else if (target === 'done') {
    const current = nodeOf(doc, task.station ?? null);
    const destination = current?.type === 'hardesk.gate.merge' ? nodeOf(doc, nextStation(doc, current.name, 0)) : null;
    await updateTask(db, taskId, { station: destination?.type === 'hardesk.station.done' ? destination.name : null });
  } else {
    const type = target === 'implementer' ? 'hardesk.station.implementer' : 'hardesk.station.escalated';
    const st = stationByType(doc, type);
    if (st) await updateTask(db, taskId, { station: st });
  }
}

export async function resolveDecompose(
  db: DbHandle,
  taskId: string,
  action: 'approve' | 'reject',
  subtasks?: DecomposeDraftSubtask[],
  repoRoot?: string,
  actor?: HumanActor,
): Promise<{ task: TaskRow; children: string[]; outcome: 'approved' | 'rejected' }> {
  // 单事务原子裁决（auth 拍板批 3：拆解的状态、子单和裁决事件同一项目事务写入——半笔不落盘，
  // 异常/守卫拒=整笔回滚，调用方拿人话错误且库零残留）。并发裁决串行化：入口 SELECT ... FOR UPDATE
  // 行锁排队（先到先决；后到者锁放行后读新态=幂等守卫人话拒，不双份建子单/双份升级；跨进程同样
  // 成立——CLI 与 serve 各自的池在行锁上排队）。max:1 池纪律：事务句柄是本段唯一 DB 出口——事务内
  // 禁 withReserve/begin/reserve（自锁死）；所有 db.ts 函数经 tdb（txHandle 包的事务句柄）原样复用。
  return db.d.transaction(async (tx): Promise<{ task: TaskRow; children: string[]; outcome: 'approved' | 'rejected' }> => {
    const tdb = txHandle(db, tx);
    await tx.execute(sql`select id from ${db.t.tasks} where id = ${taskId} for update`); // 并发裁决串行化：行锁排队，先到先决
    const task = await getTask(tdb, taskId);
    if (!task) throw new Error(`任务不存在：${taskId}`);
    if (task.status !== 'awaiting_decompose') {
      throw new Error(`仅「等拆解」态可裁决（当前 ${task.status}；先等 PM 草案落档）`);
    }
    if ((await latestDecomposeDraft(tdb, taskId))?.fit === 'novel') {
      throw new Error('本单是阵列分诊 novel（需阵列组装）——走 novel 处置（resolveNovel：强行路由/起草新阵列/废弃），不走拆解放行/毙');
    }
    if (action === 'reject') {
      await escalateTask(tdb, taskId, 'P1', '人毙拆解草案：退回 PM 重拆或人接管改单（观察窗/CLI 可再进件）');
      await syncStation(tdb, repoRoot, taskId, 'escalated');
      if (actor) await recordHumanDecision(tdb, taskId, 'decompose_reject', actor); // 实毙成功才记（与升级同一事务）
      return { task: (await getTask(tdb, taskId))!, children: [], outcome: 'rejected' };
    }
    const draft = subtasks ?? (await latestDecomposeDraft(tdb, taskId))?.subtasks ?? [];
    const valid = draft.filter(st => st.title?.trim() && st.acceptanceCriteria?.trim());
    if (valid.length === 0) {
      throw new Error('草案无有效子单（标题与验收标准均非空）——请改稿后放行，或毙单退回');
    }
    const children: string[] = [];
    for (const st of valid) {
      children.push((await createTask(tdb, st.title.trim(), st.acceptanceCriteria.trim(), taskId)).id);
    }
    await transitionTask(
      tdb, taskId, 'blocked',
      `拆解放行：${children.length} 子单已立（父单转容器，子单收官后自动聚合关闭）${subtasks ? '——采用人工修改稿' : ''}`,
    );
    await insertEvent(tdb, taskId, 'gate_result', {
      gate: 'decompose_review', passed: true,
      detail: `人审放行 ${children.length} 子单${subtasks ? '（含人工修改）' : ''}`,
    });
    if (actor) await recordHumanDecision(tdb, taskId, 'decompose_approve', actor, { children }); // 实放行成功才记（与状态变更同一事务）
    await syncStation(tdb, repoRoot, taskId, 'post_decompose');
    return { task: (await getTask(tdb, taskId))!, children, outcome: 'approved' };
  });
}

// —— 阵列分诊 novel 人审处置（2026-11-17）：Agent 临时组装论点机制化第一步 ——
// novel 单带「需阵列组装」标记 hold 在拆解闸位（同 split 两段化），人可三处置：
//   route    =手动指定清单内管线强行路由（人拍板优先于模型重分诊，跳过 PM 重审直入该线）；
//   assemble =起草新阵列（编排官单落地后自动衔接——新管线入 workflows/ 后回此 route）；
//   discard  =废弃止损。仅 awaiting_decompose 且最新草案为 novel 的单可处置（幂等守卫）。
export type NovelDisposition = { kind: 'route'; workflow: string } | { kind: 'assemble' } | { kind: 'discard' };

export async function resolveNovel(
  db: DbHandle,
  taskId: string,
  disposition: NovelDisposition,
  repoRoot?: string,
  actor?: HumanActor,
): Promise<{ task: TaskRow; outcome: 'routed' | 'assembling' | 'discarded'; childTaskId?: string }> {
  const task = await getTask(db, taskId);
  if (!task) throw new Error(`任务不存在：${taskId}`);
  if (task.status !== 'awaiting_decompose') {
    throw new Error(`仅「等拆解」态可裁决（当前 ${task.status}；先等 PM 分诊/草案落档）`);
  }
  const draft = await latestDecomposeDraft(db, taskId);
  if (draft?.fit !== 'novel') {
    throw new Error('本单不是 novel 分诊单（需阵列组装）——拆解草案走 resolveDecompose 放行/毙');
  }
  if (disposition.kind === 'route') {
    const wf = disposition.workflow.trim();
    const doc = repoRoot ? loadWorkflowDoc(repoRoot, wf) : null;
    if (!doc) throw new Error(`强行路由只认清单内管线：workflows/${wf}.json 不存在或不可解析`);
    // 跳过 PM 重审：起点=拆解闸后继（无闸则 PM 后继）——人拍板不被模型重分诊拦截
    const skip = stationByType(doc, 'hardesk.gate.decompose') ?? stationByType(doc, 'hardesk.station.pm');
    await updateTask(db, taskId, { workflow: wf, station: skip ? nextStation(doc, skip, 0) : null });
    await transitionTask(db, taskId, 'planning', `人审强行路由：管线 ${wf}（novel 处置——跳过 PM 重审直入该线执行）`);
    await insertEvent(db, taskId, 'gate_result', { gate: 'novel_review', passed: true, detail: `人审强行路由 → ${wf}` });
    await autoResolveBriefs(db, taskId, `novel 人审强行路由 ${wf}`);
    if (actor) await recordHumanDecision(db, taskId, 'novel_route', actor, { workflow: wf }); // 实路由成功才记
    return { task: (await getTask(db, taskId))!, outcome: 'routed' };
  }
  if (disposition.kind === 'assemble') {
    // 编排官单（编排官工位落地前的手工形态）：立单起草新阵列，原单保持 hold 等新管线落地后回此 route
    const kid = await createTask(db, `起草新阵列：${task.title.slice(0, 60)}`, [
      `为下述 novel 单起草新阵列（workflows/ 新管线 JSON：n8n 同构、过 parseWorkflowDoc 校验、卡用现有卡或经军团页产道新立）。`,
      `原单标题：${task.title}`,
      `原单验收标准：${task.acceptance_criteria}`,
      `PM 分诊理由（novel）：${draft.reason.slice(0, 500)}`,
      `落地后：对原单 #${taskId.slice(0, 8)} 执行 novel 处置「强行路由」到新管线（自动衔接最后一公里）。`,
      `验收：workflows/ 出现新管线文件且引擎能加载（拍内无「解析失败」警告），原单可被强行路由到该管线。`,
    ].join('\n'));
    await insertEvent(db, taskId, 'gate_result', { gate: 'novel_review', passed: true, detail: `人审选择起草新阵列：编排官单 #${kid.id.slice(0, 8)} 已立（落地后回此强行路由）` });
    if (actor) await recordHumanDecision(db, taskId, 'novel_assemble', actor, { childTaskId: kid.id }); // 实立编排官单才记
    return { task: (await getTask(db, taskId))!, outcome: 'assembling', childTaskId: kid.id }; // 原单保持 hold，brief 不闭环
  }
  await transitionTask(db, taskId, 'abandoned', 'novel 人审废弃：需求不再组装阵列');
  await insertEvent(db, taskId, 'gate_result', { gate: 'novel_review', passed: false, detail: '人审废弃（novel 止损）' });
  await autoResolveBriefs(db, taskId, 'novel 人审废弃');
  if (actor) await recordHumanDecision(db, taskId, 'novel_discard', actor); // 实废弃成功才记
  return { task: (await getTask(db, taskId))!, outcome: 'discarded' };
}

// profiles 档案体系已退役（军团化 M1，2026-10-22）：工位绑卡走 agents 表
// （db.ts defaultAgentCards 继承了原 seedProfiles 的静态分档语义）。profiles
// 表保留只读兼容（CLI profiles 命令），不再种、不再读。

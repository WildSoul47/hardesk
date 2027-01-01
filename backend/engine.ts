// hardesk 引擎：状态机 + 编排（手搭管线单一真相，2026-12-21 起老开发线退役）。
// 执行约束：自检 2 次帽、复跑 2 次帽（bug 修：以前复跑失败无限重试）、tick 单飞、
// merge-base diff、合并闭环（--no-ff+复验+删支清坞位）。
// 合并闸与终点解耦：合并成功（T0 自动或人签）沿出口 0 走——终点是 done 就收官（终态 merged）；
// 出口 0 指向别的节点（如知识沉淀 Agent）就保持 merged 状态把剩余节点跑完，走到 done 才结束。
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { and, eq, sql } from 'drizzle-orm';
import { txHandle, dbError, type DbHandle } from './db/pg.js';
/** 错误消息：先还原驱动原始错误（Drizzle 包装的消息带 SQL 与参数值），再取人话 */
function messageOf(err: unknown): string {
  const e = dbError(err);
  return e instanceof Error ? e.message : String(e);
}
import {
  EventRow, TaskRow, TaskStatus, TERMINAL_STATUSES, TRANSITIONS, getTask, listEvents, listTasks, updateTask,
  insertEvent, insertArtifact, insertBrief, writeIntakeArtifacts, INTAKE_PRODUCER, type IntakeMaterial, openBriefExists, autoResolveBriefs, recordOp, parseIntakeMaterials,
} from './db.js';
import {
  RepoConfig, ensureTaskWorktree, mergeTaskBranch, runCheckCommands, taskDiff, commitTaskWork, classifyMergeFailure,
  runProjectCommand, worktreeHead, diffSince, taskHasUnmergedChanges, taskWorktreePath, git, discardMemoryChanges, type TaskMergeResult, type MergeFailureKind,
} from './worktree.js';
import { acquireMergeLease, MergeInProgressError } from './merge-lock.js';
import { createHarness, type HarnessKind } from './harness/adapter.js';
import { runHarness } from './harness/runner.js';
import type { RoleRun } from './harness/roles.js';
import { bindSession, sessionRunner } from './session-run.js';
import { pendingUserEvents } from './sessions.js';
import type { Roles } from './harness/roles.js';
import { commitMemoryStores, mountMemoryStores } from './memory-stores.js';
import { catalogOutputFiles, mountInputFiles, taskInputFiles } from './files.js';
import { snapshotOf, snapshotWorkflowAgents, type TaskSnapshots } from './snapshots.js';
import { nodeSessionLog, stopReasonOf } from './session-log.js';
import type { DeliverOutcome } from './harness/deliver.js';
import { evaluateMergeTier } from './risk.js';
import { loadSkills, modePrompt, resolveSkillMounts, type ResolvedSkillMount } from './skills.js';
import { parseWorkflowDoc, collectWorkflowIssues, repairableWorkflowView, AGENT_NODE, SCRIPT_NODE, HUMAN_NODE, agentSpecOf, humanSpecOf, stepChangesName, type WorkflowDoc } from './workflow.js';
import { collectProjectIssues, resolveNodeAgent } from './workflow-project.js';
import { resolveAgentVersion, assertAgentNotArchived, isAgentArchived } from './agents-library.js';
import { ContractError } from './contract-error.js';
import { externalInput, type ExternalInput } from '../shared/schemas/tasks.js';
import { OUTCOME_NODE } from '../shared/schemas/workflow.js';
import { freezeOutcome, type OutcomeInput } from '../shared/schemas/outcome.js';
import { agentMcpServers, agentWritesWorkspace, builtinEntryOf, customToolsOf, effectiveBuiltinTools, PI_TOOL_NAMES, WRITE_TOOLS, type AgentDefinition } from '../shared/schemas/agentDef.js';
import { verifyMcpBeforeRun } from './mcp.js';
// 与 self-tools 互相引用：两边都只在函数体里用对方，模块顶层不碰（self-tools 要这里的 fileCheckedTask，这里要它的 openAgentToolsRun）
import { openAgentToolsRun } from './self-tools.js';
import { readProjectCommands } from './config.js';
import {
  runAgentStep, runScriptStep, enterHumanStep, followOutlet, holdForHuman, latestHold, outletsOf, outletTarget, nodeOf as nodeIn,
  GENERIC_NODES, HUMAN_NOTE_ARTIFACT, STEP_DIFF_MAX, TOOL_RESULT_PREFIX, type AgentNodeArgs, type AgentNodeRun,
} from './pipeline.js';
import { agentNodePrompt, type HarnessProfileSpec } from './harness/prompts.js';
import { runOutcomeStep } from './outcome.js';
import { notify } from './webhooks.js';

const MAX_SELF_CHECK_RETRIES = 2;
export const MAX_RERUN_RETRIES = 2; // 复跑帽（2026-12-21 bug 修）：以前复跑失败无限重试，现在与自检同款 2 次后停下等人
const TICK_TASK_LIMIT = 5;

/** 任务状态里值得往外推的四种（Webhook 通知，2026-12-22 丁档）：其余状态变化不推，免得接收端被施工过程刷屏 */
const TASK_WEBHOOK_EVENTS: Partial<Record<TaskStatus, 'task.awaiting_human' | 'task.completed' | 'task.merged' | 'task.abandoned'>> = {
  awaiting_human: 'task.awaiting_human', completed: 'task.completed', merged: 'task.merged', abandoned: 'task.abandoned',
};
/** 通知只放任务 id 与摘要（收到后按 id 回查）；排通知出错绝不拖累状态迁移 */
function notifyTask(db: DbHandle, task: { id: string; title: string; workflow?: string | null }, status: TaskStatus, extra: Record<string, unknown> = {}): void {
  const event = TASK_WEBHOOK_EVENTS[status];
  if (!event) return;
  void notify(db, event, { id: task.id, title: task.title, status, workflow: task.workflow ?? null, ...extra }).catch(() => {});
}

// —— 拍级看门狗兜底（2026-11-18）：单拍 45 分钟运行预算 ——
// 预算数学：一拍最多 TICK_TASK_LIMIT(5) 任务×节点运行上限可以正当超过 45min——本帽定位是「悬挂兜底」
// 而非吞吐 SLA：健康慢拍误命中走 run_failed 停下等人（拍级超时 ≠ 内容不合格），合法长拍场景
// 用 HARDESK_TICK_TIMEOUT_MS 上调（或 0 关闭）。
export const TICK_TIMEOUT_MS = 45 * 60_000;
/** 看门狗轮询步长：不挂真实 45min 定时器（测试需假时钟注入 now，见 EngineTickOpts） */
const TICK_WATCHDOG_POLL_MS = 1_000;

function resolveTickTimeoutMs(override?: number): number {
  if (override !== undefined) return override;
  const v = Number(process.env.HARDESK_TICK_TIMEOUT_MS ?? '');
  return Number.isFinite(v) && v > 0 ? v : TICK_TIMEOUT_MS;
}

export const REQUIRED_GATES = ['self_check', 'rerun'] as const;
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
  notifyTask(db, current, to, { from: current.status, ...(note ? { note } : {}) });
  if (current.status === 'escalated' && to !== 'escalated') {
    await autoResolveBriefs(db, id, `任务离开升级态（→${to}）`); // 该任务战报随之闭环——human-waiting 不假性卡死
  }
  if (note) await insertEvent(db, id, 'transition_note', { from: current.status, to, note });
  // auth 拍板批 3：带 actor 的人工状态迁移（resume/revert/abandon/reopen 等外部动词）落人工审计行，
  // 实迁成功才记（守卫拒=零残留零审计）；from/to 即「记录状态」——resume 审计（escalated→implementing 等）
  // 由本行覆盖。引擎拍内自动迁移不传 actor=零新行（与自动闸既有的 state_change auto:true 分流）。
  if (actor) await recordHumanDecision(db, id, 'transition', actor, { from: current.status, to, ...(note ? { note } : {}) });
  return (await getTask(db, id))!;
}

export async function recordGate(db: DbHandle, taskId: string, gate: GateKind, passed: boolean, detail?: string): Promise<void> {
  await insertEvent(db, taskId, 'gate_result', { gate, passed, ...(detail ? { detail } : {}) });
}

/** 合并成功战报（Slice 2.8 抄 hub handoff 结构）：v1=模板组装（闸事实+验收），LLM 总结 Slice 3 后升级 */
export async function mergeBrief(db: DbHandle, task: TaskRow, mergeCommit: string, auto: boolean): Promise<void> {
  const id8 = task.id.slice(0, 8);
  const summary = [
    `【handoff】`,
    `- 结果：${auto ? 'T0 自动合并' : '人签合并'}——commit ${mergeCommit.slice(0, 12)}`,
    `- 验收：${task.acceptance_criteria.replace(/\n+/g, ' ').slice(0, 200)}`,
  ].join('\n');
  await insertBrief(db, {
    task_id: task.id, type: 'result', priority: 'normal',
    title: `已合 ${id8}：${task.title.slice(0, 60)}`,
    summary, source: 'engine',
    artifacts: [{ kind: 'commit', ref: mergeCommit.slice(0, 40), branch: task.branch ?? undefined }],
  });
}

/** 瞬态合并失败重试预算：环境性失败（树脏/锁/进程/网络/git 临时故障）自动重跑次数上限。
 *  动机：2026-11-13 主树 EOF 假脏挡 ff-only 合并案——环境复原即可过，叫人打回是误伤。 */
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
  /** 重试/停下留痕回调（缺省丢弃） */
  log?: (msg: string) => void;
  /** reason 前缀（T0 自动轨「自动合并」/签字轨「合并」），沿用旧文案口径 */
  reasonPrefix?: string;
  /** 冲突缓决（冲突恢复边）：true=content 失败不停下、改返回 outcome='conflict' 交调用方沿图路由——
   *  恢复节点（画布上合并闸出口 ≥1 指向的 Agent 节点）的语义由它产出。缺省 false=失败即停下等人。 */
  deferContent?: boolean;
}

/** 合并统一重试 wrapper（三轨收口：T0 自动轨 ×2 + 签字轨）：
 *  - 内容性失败（冲突/复验红）→ deferContent 时返回 'conflict' 交调用方沿冲突恢复边消化；否则停下等人（merge_failed）
 *  - 环境性失败 → 预算内自动重试（短退避），成功归零计数；超限停下等人（merge_failed，带处置指引）
 *  调用方只拿 ok 结果走成功分支；失败分支已在此停下等人。 */
export async function mergeWithRetry(
  db: DbHandle,
  taskId: string,
  attempt: () => Promise<TaskMergeResult>,
  opts: MergeRetryOpts = {},
): Promise<{ outcome: 'merged' | 'held' | 'conflict'; result: TaskMergeResult; kind: MergeFailureKind | null }> {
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
        // 缓决：交冲突恢复节点消化——wrapper 不写任何停下事件
        opts.log?.(`#${taskId.slice(0, 8)} ${prefix}内容冲突（${m.stage}）——沿冲突恢复边交恢复节点`);
        return { outcome: 'conflict', result: m, kind: 'content' };
      }
      await holdForHuman(db, taskId, 'merge_failed',
        `${prefix}失败（内容冲突，${m.stage}）：${m.detail.slice(0, 280)}。处置：冲突重试无意义——人工解决冲突后在任务台点「继续」重跑合并。`);
      return { outcome: 'held', result: m, kind: 'content' };
    }
    used += 1;
    await updateTask(db, taskId, { merge_retries: used });
    if (used > MAX_MERGE_RETRIES) {
      await holdForHuman(db, taskId, 'merge_failed',
        `${prefix}失败（环境故障——已自动重试 ${MAX_MERGE_RETRIES} 次仍失败，${m.stage}）：${m.detail.slice(0, 280)}。处置：这是环境问题不是施工问题——检查主工作树（未提交改动/index.lock/进程占用）后在任务台点「继续」重跑合并。`);
      return { outcome: 'held', result: m, kind: 'env' };
    }
    opts.log?.(`#${taskId.slice(0, 8)} ${prefix}环境故障（${m.stage}）第 ${used}/${MAX_MERGE_RETRIES} 次自动重试…`);
    await opts.onRetry?.({ attempt: n, used, kind, stage: m.stage, detail: m.detail });
    const delay = resolveRetryDelayMs(opts.retryDelayMs);
    if (delay > 0) await new Promise(r => setTimeout(r, delay));
  }
}

export function foldGateStatus(events: EventRow[]): Record<GateKind, 'pass' | 'fail' | 'pending'> {
  const gates: Record<GateKind, 'pass' | 'fail' | 'pending'> = { self_check: 'pending', rerun: 'pending' };
  for (const e of events) {
    if (e.kind !== 'gate_result') continue;
    const gate = (e.payload as Record<string, unknown>).gate as string | undefined;
    if (gate === 'self_check' || gate === 'rerun') {
      gates[gate] = (e.payload as Record<string, unknown>).passed ? 'pass' : 'fail';
    }
  }
  return gates;
}

/** 这条流程要求哪些老闸必须绿：图里有哪些检查节点就查哪些（手搭流程没有自检/复验节点时不设必查项） */
function requiredGatesFor(doc: WorkflowDoc | null): readonly string[] {
  if (!doc) return REQUIRED_GATES;
  const has = (type: string) => doc.nodes.some(n => n.type === type);
  const out: string[] = [];
  if (has('hardesk.gate.selfcheck')) out.push('self_check');
  if (has('hardesk.gate.rerun')) out.push('rerun');
  return out;
}

function unpassedGates(gates: ReturnType<typeof foldGateStatus>, doc: WorkflowDoc | null = null) {
  return requiredGatesFor(doc).filter(g => gates[g as GateKind] !== 'pass');
}

// —— 编排 ——

export interface EngineAdapter {
  prepareWorktree(taskId: string): Promise<string>;
  /** 手搭管线（2026-12-04）：Agent 节点执行一次。引擎负责输入、核对交付、落产物和推进；适配器只跑执行器 */
  /** 跑一个 Agent 节点：agent 是解析好的那份定义（内联原样／引用读库／引用并覆盖已合并） */
  runAgentNode?(args: AgentNodeArgs, agent: AgentDefinition): Promise<AgentNodeRun>;
  /** 手搭管线：在工作区里跑一条登记的命令 */
  runScript?(args: { command: { name: string; command: string; cwd?: string }; worktreePath: string }): Promise<{ passed: boolean; log: string }>;
  /** Agent 交付的文件里哪些路径在工作区不存在（缺省=不核对） */
  missingPaths?(taskId: string, files: string[]): Promise<string[]>;
  /** 交付的一份 file 类产物落库之后：把它点名的文件编目成可下载的产物文件（规格 08「文件」）。缺省=不编目 */
  catalogFiles?(taskId: string, artifactId: number, files: string[]): Promise<void>;
  /** 任务分支相对基线有没有未合并的改动（缺省=没有） */
  unmergedChanges?(taskId: string): Promise<boolean>;
  /** 可改工作区的 Agent 开跑前后：记下起点提交 → 提交改动并返回这一步的 diff（没改动=null）。缺省=不提交、不产 diff */
  stepBegin?(taskId: string): Promise<string | null>;
  stepEnd?(taskId: string, startedFrom: string | null, title: string): Promise<string | null>;
  taskDiff(taskId: string): Promise<string>;
  runSelfCheck(worktreePath: string): Promise<{ passed: boolean; detail: string }>;
  runRerun(worktreePath: string): Promise<{ passed: boolean; detail: string }>;
  /** T0 自动合并（政策允许时引擎直呼）；缺省=无自动档 */
  mergeTask?(taskId: string): Promise<TaskMergeResult>;
}

export interface EngineTickResult {
  processed: number;
  transitions: number;
  escalated: number;
  awaitingHuman: number;
  log: string[];
}

let inflightTick: Promise<EngineTickResult> | null = null;

/** 拍级在飞探针：doEngineTick 每任务迭代（及节点步进）更新——外层看门狗超时时据此留尸。 */
export interface TickInflightProbe {
  taskId: string | null;
  station: string | null; // 当前节点名
  track: 'dag' | null;
  phase: string | null; // 迭代起始粗粒度状态快照（留尸时以超时时刻库内实时状态为准）
  taskStartedAt: string | null;
}

/** 拍级看门狗超时拒绝（拒因唯一真相：留尸/停下已在拒绝前尽力落盘） */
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

/** 拍级超时善后（强制 reject + 留尸）：在飞任务按 TRANSITIONS 合法性停下等人（run_failed），并落
 *  engine_tick_timeout 留尸事件（无在飞任务时挂军团级哨位 'loop'，watchdog_restart 先例）。 */
async function onTickTimeout(db: DbHandle, probe: TickInflightProbe, t: { startedAtMs: number; timeoutMs: number; elapsedMs: number }): Promise<void> {
  const { elapsedMs } = t;
  const startedAtIso = new Date(t.startedAtMs).toISOString();
  const task = probe.taskId ? await getTask(db, probe.taskId) : undefined;
  const phase = task?.status ?? probe.phase;
  const whereCtx = probe.taskId
    ? `任务 #${probe.taskId.slice(0, 8)}（管线节点「${probe.station ?? '?'}」，phase=${phase ?? '?'}）`
    : '拍内前置段（无任务在飞）';
  const note = [
    `拍级看门狗兜底：engineTick 单拍超过 ${Math.round(t.timeoutMs / 60_000)} 分钟帽被强制打断——环境性超时（拍级超时 ≠ 内容不合格）。`,
    `拍起始 ${startedAtIso}，超时帽 ${t.timeoutMs}ms，实际 elapsed ${elapsedMs}ms。`,
    `在飞上下文：${whereCtx}。`,
    `处置：这是悬挂兜底不是质量否决——人工检查环境（harness 进程/网络/节点挂起）后在任务台点「继续」定向重驱动；合法长拍场景上调 HARDESK_TICK_TIMEOUT_MS。`,
  ].join('\n');
  const canHold = task ? TRANSITIONS[task.status].includes('awaiting_human') : false;
  if (task && canHold) {
    await holdForHuman(db, task.id, 'run_failed', note, { station: probe.station ?? undefined });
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
    held: canHold,
  });
}

export function engineTick(db: DbHandle, adapter: EngineAdapter, policy?: TickPolicy, tickCfg?: TickCfg, opts?: EngineTickOpts): Promise<EngineTickResult> {
  if (inflightTick) return inflightTick;
  const timeoutMs = resolveTickTimeoutMs(opts?.tickTimeoutMs);
  const now = opts?.now ?? Date.now;
  const pollMs = Math.max(1, opts?.pollMs ?? TICK_WATCHDOG_POLL_MS);
  const probe: TickInflightProbe = { taskId: null, station: null, track: null, phase: null, taskStartedAt: null };
  // 驱动错误原样上抛：去掉 Drizzle 的包装（SQL 全文与参数值不进调用方的日志/事件，原始错误码保留，见 pg.ts dbError）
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
            `拍级看门狗兜底触发：engineTick 单拍超时（帽 ${timeoutMs}ms，任务=${snapshot.taskId ?? '无'}，节点=${snapshot.station ?? snapshot.phase ?? '无'}；${recorded ? '诊断已落盘' : '诊断未确认落盘'}）。本进程不再开新拍，请由外部监督重新启动。`,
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

export interface TickPolicy {
  autoMerge: boolean;
  sensitivePaths: string[];
  maxAutoDiffChars: number;
}

/** Agent 节点的运行档案：从解析出的 Agent 定义来——模型、推理强度、模型参数、执行器、运行上限 */
export function agentProfileOf(nodeName: string, agent: AgentDefinition): HarnessProfileSpec {
  return {
    name: agent.name || nodeName, modelRef: agent.model.id, harness: agent.harness,
    ...(agent.model.effort ? { thinking: agent.model.effort } : {}),
    ...(agent.model.params && Object.keys(agent.model.params).length ? { params: agent.model.params } : {}),
    ...(agent.limits && Object.keys(agent.limits).length ? { limits: agent.limits } : {}),
  };
}

/** 这个 Agent 这次的工作方式与工具：行为档出预设，再按逐工具开关与审批算出实际放行的（effectiveBuiltinTools）。
 *  返回工作方式（给提示词与超时用）、放行的执行器工具名、没放行等人批准的。grantedTool＝人刚批准的那一个。 */
export function toolsOf(agent: AgentDefinition, grantedTool?: string | null): { access: 'none' | 'read' | 'write'; allowed: string[]; withheld: { name: string }[] } {
  const { allowed, withheld } = effectiveBuiltinTools(agent, grantedTool);
  const names = allowed.flatMap(tool => PI_TOOL_NAMES[tool]);
  const writes = allowed.some(tool => WRITE_TOOLS.includes(tool));
  return { access: names.length === 0 ? 'none' : writes ? 'write' : 'read', allowed: names, withheld: withheld.map(name => ({ name })) };
}

// —— Slice 3a：工作流=执行真相（DAG 遍历）——
// workflows/*.json 是引擎的执行蓝图。任务必须点名一条流程；文件缺失或不合法 → 停下报错（flow_broken）。

export interface WorkflowSummary { file: string; name: string; description: string; broken?: boolean }

/** workflows/ 清单（轻解析：名称+描述；坏文件跳过带警告）。
 *  includeBroken（画布用）：不合法但画得出来的流程也列出来、标 broken——坏流程从页签里消失的话，
 *  人既看不见也修不了。 */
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
  if (!file) return null;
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

/** 入口节点=无入边的 intake 型节点（须恰 1 个；装饰孤岛无入边不算入口）。 */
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

interface DagCtx {
  db: DbHandle;
  adapter: EngineAdapter;
  policy?: TickPolicy;
  cfg?: { repoRoot: string };
  result: EngineTickResult;
  file: string; // 当前走的管线文件名
  probe: TickInflightProbe | null; // 拍级看门狗探针：节点步进时更新 station（留尸上下文）
}

/** DAG 驱动单任务推进：节点处理器沿 connections 边走。
 *  粗粒度 status 照常落（板面/闸/观察窗语义不变）；station 列=图上精确位置。 */
async function processTaskDag(ctx: DagCtx, taskId: string, doc: WorkflowDoc): Promise<void> {
  const { db, adapter, policy, cfg, result } = ctx;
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

  while (station) {
    if (ctx.probe) ctx.probe.station = station; // 探针随节点步进（悬挂时留尸带准确位置）
    const node = nodeOf(doc, station);
    if (!node) {
      await holdForHuman(db, taskId, 'flow_broken', `任务停的工位「${station}」不在流程「${ctx.file}」的图上（被删了或改了名）——修图后在任务台点「继续」`, { station });
      return;
    }
    const advance = async (idx = 0) => {
      station = nextStation(doc, node.name, idx);
      await updateTask(db, taskId, { station });
    };

    switch (node.type) {
      case 'hardesk.station.intake': {
        await advance(0); // 入口穿越（初始化已处理，防御性推进）
        break;
      }
      case AGENT_NODE: {
        if (!adapter.runAgentNode) {
          await holdForHuman(db, taskId, 'run_failed', `当前执行器不支持 Agent 节点「${node.name}」`, { station: node.name });
          result.awaitingHuman += 1;
          return;
        }
        const now = (await getTask(db, taskId))!;
        // 合并后收尾阶段（status=merged）不转施工态——收尾节点照跑，终态保持 merged
        if (now.status !== 'implementing' && now.status !== 'merged') await transitionTask(db, taskId, 'implementing');
        // 站的是谁：提单时冻结过快照就用快照（规格 05「冻结快照」——之后改库、归档、升技能都不影响在跑的任务）；
        // 没有快照（提单早于本次施工，或提单后流程里新加了节点）才现解析：内联原样、引用读库、引用并覆盖按字段整体替换
        const frozen = snapshotOf(now, node.name);
        const resolved = frozen
          ? { ok: true as const, resolved: { ref: agentSpecOf(node).agent!, agent: frozen.agent, archived: false } }
          : await resolveNodeAgent(db, cfg?.repoRoot ?? process.cwd(), node);
        if (!resolved.ok) {
          await holdForHuman(db, taskId, 'flow_broken', `「${node.name}」的 Agent 用不了：${resolved.problems.join('；')}`, { station: node.name, problems: resolved.problems });
          result.awaitingHuman += 1;
          return;
        }
        const agent = resolved.resolved.agent;
        const writes = agentWritesWorkspace(agent);
        // 节点会话（规格 05）：开跑前建会话、置 running；收口时按执行结果定停止原因回到 idle
        const sessionLog = nodeSessionLog(db);
        const session = await sessionLog.start({ taskId, nodeName: node.name, title: `${task.title} · ${node.name}`, agent, skills: frozen?.skills ?? [] });
        let step: { held: boolean; outcome: DeliverOutcome | null } = { held: true, outcome: null };
        try {
          step = await runAgentStep({
            db, task: now, doc, workflow: ctx.file, node, writesWorkspace: writes, session,
            run: a => adapter.runAgentNode!(a, agent),
            missingFiles: adapter.missingPaths ? files => adapter.missingPaths!(taskId, files) : undefined,
            before: adapter.stepBegin ? () => adapter.stepBegin!(taskId) : undefined,
            afterDeliver: async (check, startedFrom) => {
              const ids: number[] = [];
              for (const a of check.artifacts) {
                const artifactId = (await insertArtifact(db, { taskId, name: a.name, kind: a.kind, producer: node.name, content: a.content ?? null, files: a.files ?? null })).id;
                ids.push(artifactId);
                // file 类产物（规格 08「文件」）：Agent 写出的文件由平台编目、可下载；编目失败不影响这次交付（产物行已经在）
                if (a.kind === 'file' && a.files?.length && adapter.catalogFiles) {
                  try { await adapter.catalogFiles(taskId, artifactId, a.files); }
                  catch (err) { await insertEvent(db, taskId, 'transition_note', { note: `产物《${a.name}》的文件没能编目（任务台里下载不到）：${messageOf(err)}` }); }
                }
              }
              if (writes && adapter.stepEnd) {
                const diff = await adapter.stepEnd(taskId, startedFrom, `${task.title.slice(0, 60)}（${node.name}）`);
                if (diff) ids.push((await insertArtifact(db, { taskId, name: stepChangesName(node.name), kind: 'diff', producer: node.name, content: diff.slice(0, STEP_DIFF_MAX) })).id);
              }
              return ids;
            },
          });
        } finally {
          // 会话一定要收口（这一步抛了异常也不例外）：带执行结果的停止原因，没跑完／没法开跑另记一条 session.error
          const outcome = step?.outcome ?? null;
          const failed = outcome && (outcome.kind === 'failed' || outcome.kind === 'blocked') ? (outcome as { reason: string }).reason : undefined;
          await sessionLog.finish(session, stopReasonOf(outcome), failed);
        }
        const { held } = step;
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
        if (now.status !== 'implementing' && now.status !== 'merged') await transitionTask(db, taskId, 'implementing');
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
      case 'hardesk.gate.selfcheck': {
        const worktreePath = await adapter.prepareWorktree(taskId);
        const selfCheck = await adapter.runSelfCheck(worktreePath);
        await recordGate(db, taskId, 'self_check', selfCheck.passed, selfCheck.detail.slice(0, 3000));
        if (!selfCheck.passed) {
          const retries = ((await getTask(db, taskId))!.retries ?? 0) + 1;
          await updateTask(db, taskId, { retries });
          if (retries >= MAX_SELF_CHECK_RETRIES) {
            await holdForHuman(db, taskId, 'gate_failed', `自检连续 ${retries} 次失败：${selfCheck.detail.slice(0, 300)}——修好后在任务台点「继续」重跑自检`, { station: node.name });
            result.awaitingHuman += 1;
            return;
          }
          result.log.push(`#${taskId.slice(0, 8)} 自检失败（${retries}/${MAX_SELF_CHECK_RETRIES}），下拍重试`);
          return; // hold：下拍重试（station 原地）
        }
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
          // 复跑帽（2026-12-21 bug 修）：以前失败无限重试，现在与自检同款 2 次后停下等人
          if (retries >= MAX_RERUN_RETRIES) {
            await holdForHuman(db, taskId, 'gate_failed', `复跑连续 ${retries} 次失败：${rerun.detail.slice(0, 300)}——修好后在任务台点「继续」重跑复验`, { station: node.name });
            result.awaitingHuman += 1;
            return;
          }
          result.log.push(`#${taskId.slice(0, 8)} 复跑失败（第 ${retries} 次），下拍重试`);
          return;
        }
        await advance(0);
        break;
      }
      case 'hardesk.gate.outcome': {
        // 验收目标闸（2026-12-22 丁档）：评估者对照工作区检查任务带的验收目标——
        // 达标走出口 0，有缺口沿出口 1 退回执行节点；细节（会话、档案、停下等人）都在 runOutcomeStep
        if (!adapter.runAgentNode) {
          await holdForHuman(db, taskId, 'run_failed', `当前执行器不支持验收目标闸「${node.name}」（评估者也是一份 Agent，要走执行器）`, { station: node.name });
          result.awaitingHuman += 1;
          return;
        }
        const now = (await getTask(db, taskId))!;
        if (now.status !== 'implementing' && now.status !== 'merged') await transitionTask(db, taskId, 'implementing');
        const outcome = await runOutcomeStep({
          db, task: now, doc, node,
          run: (a, evaluator) => adapter.runAgentNode!(a, evaluator),
        });
        if (outcome.held) { result.awaitingHuman += 1; return; }
        station = (await getTask(db, taskId))!.station ?? null;
        if (outcome.log) result.log.push(outcome.log);
        break;
      }
      case 'hardesk.gate.merge': {
        const notGreen = unpassedGates(foldGateStatus(await listEvents(db, taskId)), doc);
        if (notGreen.length) {
          await holdForHuman(db, taskId, 'gate_failed', `门禁未全绿，禁止合并（未通过：${notGreen.join('/')}）——检查闸的记录后点「继续」`, { station: node.name });
          result.awaitingHuman += 1;
          return;
        }
        const diff = await adapter.taskDiff(taskId);
        // 冲突恢复边（2026-11-13 双自愈碰撞案沿用）：图声明 main[1] 出口时，内容冲突不停下、
        // 沿边改道交恢复节点消化（无恢复边=失败即停下等人）
        const recovery = nextStation(doc, node.name, 1);
        if (policy?.autoMerge && adapter.mergeTask) {
          const tier = evaluateMergeTier(diff, { autoMerge: true, sensitivePaths: policy.sensitivePaths, maxAutoDiffChars: policy.maxAutoDiffChars });
          if (tier.tier === 'auto') {
            let rw: Awaited<ReturnType<typeof mergeWithRetry>>;
            try {
              rw = await mergeWithRetry(db, taskId, () => adapter.mergeTask!(taskId), {
                reasonPrefix: '自动合并',
                log: msg => result.log.push(msg),
                ...(recovery ? { deferContent: true } : {}),
              });
            } catch (err) {
              // hold 语义（0430a4ef×942a65c3 并集）：租约在途=本拍跳过，不是失败、不进重试账
              if (err instanceof MergeInProgressError) {
                result.log.push(`#${taskId.slice(0, 8)} 撞合并闸（${err.message.slice(0, 80)}），本拍跳过等下一拍`);
                return;
              }
              throw err;
            }
            if (rw.outcome === 'merged') {
              await finishMerge(db, doc, node.name, rw.result, taskId, result, true);
              return;
            }
            // 内容冲突缓决：沿冲突恢复边进驻恢复节点（不写停下事件——材料落 merge_conflict 事件供恢复节点消费）
            if (rw.outcome === 'conflict' && recovery) {
              await updateTask(db, taskId, { station: recovery });
              await insertEvent(db, taskId, 'merge_conflict', { detail: rw.result.detail.slice(0, 2000), branch: task.branch });
              await insertEvent(db, taskId, 'transition_note', { from: 'reviewing', to: 'reviewing', note: `合并冲突→沿恢复边进恢复节点「${recovery}」（判定待产）` });
              result.log.push(`#${taskId.slice(0, 8)} 合并冲突→沿冲突恢复边进恢复节点「${recovery}」`);
              return; // hold：下一拍恢复
            }
            return; // 失败已停下等人（merge_failed）
          }
          result.log.push(`#${taskId.slice(0, 8)} 闸全绿但转人审：${tier.reasons.join('；').slice(0, 120)}`);
        }
        await transitionTask(db, taskId, 'awaiting_merge');
        const signTitle = `待人签合并：${task.title.slice(0, 60)}`;
        if (!(await openBriefExists(db, taskId, signTitle))) {
          await insertBrief(db, {
            task_id: taskId, type: 'decision', priority: 'normal', title: signTitle,
            summary: '闸全绿。观察窗待签列表点合并。', source: 'engine',
            actions: ['观察窗合并'],
          });
        }
        result.transitions += 1;
        return; // hold：T1 等人签（mergeAndCloseAsync 收尾）
      }
      case 'hardesk.station.done': {
        const cur = (await getTask(db, taskId))!;
        if (cur.merge_commit) {
          // 已合并：终点收口（合并后收尾节点跑完了，或直达终点）——终态恒 merged
          if (cur.status !== 'merged') {
            await updateTask(db, taskId, { status: 'merged' });
            await insertEvent(db, taskId, 'state_change', { from: cur.status, to: 'merged', auto: true, note: '流程走到终点收官' });
            result.transitions += 1;
          }
          return;
        }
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
        return; // 等人（resume 沿本节点的传递出口继续走）
      }
      default: {
        if (node.type === 'hardesk.note.sticky') return; // 非执行节点
        result.log.push(`#${taskId.slice(0, 8)} 未知节点类型 ${node.type}（「${node.name}」）穿过`);
        await advance(0);
      }
    }
  }
}

/** 合并成功的图上收口：落 commit、状态置 merged（终态）、沿出口 0 走——
 *  终点=done 就收官；出口 0 指向别的节点（如知识沉淀 Agent）就停在那，下一拍继续跑剩余节点。 */
async function finishMerge(
  db: DbHandle, doc: WorkflowDoc, mergeNodeName: string, m: TaskMergeResult, taskId: string, result: EngineTickResult, auto: boolean,
): Promise<void> {
  await updateTask(db, taskId, { merge_commit: m.mergeCommit ?? null });
  const task = (await getTask(db, taskId))!;
  await insertEvent(db, taskId, 'state_change', { from: task.status, to: 'merged', auto, mergeCommit: m.mergeCommit });
  const destination = nodeOf(doc, nextStation(doc, mergeNodeName, 0));
  await updateTask(db, taskId, { status: 'merged', station: destination?.name ?? null });
  notifyTask(db, task, 'merged', { auto, mergeCommit: m.mergeCommit ?? null });
  await mergeBrief(db, (await getTask(db, taskId))!, m.mergeCommit ?? '', auto);
  result.transitions += 1;
  result.log.push(`#${taskId.slice(0, 8)} 闸全绿+低风险，T0 自动合并 ${String(m.mergeCommit).slice(0, 12)}${destination && destination.type !== 'hardesk.station.done' ? `，继续收尾节点「${destination.name}」` : ''}`);
  if (m.notes?.length) result.log.push(`#${taskId.slice(0, 8)} 合并预检：${m.notes.join('；').slice(0, 160)}`);
}

/** tick 附加配置：repoRoot=工作流根。 */
export interface TickCfg { repoRoot?: string }

async function doEngineTick(db: DbHandle, adapter: EngineAdapter, policy?: TickPolicy, tickCfg?: TickCfg, probe: TickInflightProbe | null = null, now: () => number = Date.now): Promise<EngineTickResult> {
  const cfg = tickCfg?.repoRoot ? { repoRoot: tickCfg.repoRoot } : undefined;
  const result: EngineTickResult = { processed: 0, transitions: 0, escalated: 0, awaitingHuman: 0, log: [] };
  const workable = (await listTasks(db, false)).filter(
    // 全表里自己筛：merged 也在列——合并后收尾阶段（出口 0 指向收尾节点）的单要继续跑；停在终点的在循环里跳过（不占拍预算）
    t => !['abandoned', 'completed', 'awaiting_merge', 'escalated', 'awaiting_human'].includes(t.status),
  );

  for (const task of workable.slice(0, TICK_TASK_LIMIT)) {
    result.processed += 1;
    const fresh = (await getTask(db, task.id))!;
    if (probe) { // 拍级看门狗探针：每任务迭代开始更新（超时留尸/强制 reject 的上下文）
      probe.taskId = task.id;
      probe.track = 'dag';
      probe.station = fresh.station ?? null;
      probe.phase = fresh.status;
      probe.taskStartedAt = new Date(now()).toISOString();
    }
    try {
      if (fresh.status === 'merged') {
        // 合并后收尾阶段：只跑还指着执行节点的单；停在终点/无图可走的单不占拍预算
        const doc = cfg ? loadWorkflowDoc(cfg.repoRoot, fresh.workflow ?? '') : null;
        const node = doc ? nodeOf(doc, fresh.station ?? null) : null;
        if (!node || node.type === 'hardesk.station.done') continue;
      }
      if (!cfg) {
        await holdForHuman(db, task.id, 'flow_broken', '引擎没有配置仓库根（repoRoot），流程加载不了——检查启动配置后在任务台点「继续」', {});
        continue;
      }
      if (!fresh.workflow) {
        await holdForHuman(db, task.id, 'flow_broken', '任务没有指定流程（workflow）——提单要选一条流程；在任务台补上流程名后点「继续」', {});
        continue;
      }
      const doc = loadWorkflowDoc(cfg.repoRoot, fresh.workflow);
      if (!doc || !entryStation(doc)) {
        // 指定了流程但文件缺失/不合法/没有入口：停下报错（不悄悄改道——那等于按别的流程的规矩跑这张单）
        await holdForHuman(db, task.id, 'flow_broken', `流程「${fresh.workflow}」的文件缺失或不合法，任务停下等修——修好后在任务台点「继续」`, {});
        continue;
      }
      await processTaskDag({ db, adapter, policy, cfg, result, file: fresh.workflow, probe }, task.id, doc);
    } catch (err) {
      result.log.push(`#${task.id.slice(0, 8)} 异常：${messageOf(err).slice(0, 200)}`);
    }
  }
  if (probe) { probe.taskId = null; probe.station = null; probe.track = null; probe.phase = null; probe.taskStartedAt = null; } // 任务循环收官：尾段无在飞任务
  const all = await listTasks(db);
  result.awaitingHuman = all.filter(t => t.status === 'awaiting_merge' || t.status === 'escalated' || t.status === 'awaiting_human').length;
  return result;
}

/** 记忆库写回（规格 03 §6、06 章）：把任务工作区里可写挂载的改动拷回项目库、逐文件记一条版本（memory_versions），
 *  再在主仓当前分支落一个只含这些路径的提交——工作区里别的改动与暂存一律不碰。
 *  Hardesk 独有的一条：记忆不走任务分支的合并闸——交付了就回项目库，任务后来被打回也不收回；工作区里 memory/ 下的
 *  改动随即收回（discardMemoryChanges），所以任务分支里没有记忆文件，两个任务先后写同一个记忆文件也不会在合并时冲突。
 *  任何一步失败都不影响这次交付本身：记一条备注给人看（版本已经记下的不会丢）。 */
async function writeBackMemory(db: DbHandle, repoRoot: string, worktreePath: string, taskId: string, station: string, agent: AgentDefinition): Promise<void> {
  const writable = agent.memory.filter(m => m.access === 'read_write');
  try {
    const written = await commitMemoryStores(repoRoot, db, worktreePath, writable, { taskId, actor: agent.id });
    if (!written.length) return;
    const label = written.map(w => `${w.store}/${w.path} 第 ${w.version} 版`).join('、');
    await insertEvent(db, taskId, 'transition_note', { note: `记忆库写回：${label}` });
    const commit = await commitMemoryPaths(repoRoot, written.map(w => `memory/${w.store}/${w.path}`), `memory: ${label} [task:${taskId}]`);
    if (commit.note) await insertEvent(db, taskId, 'transition_note', { note: `${commit.note}（${station}；${label}）` });
  } catch (err) {
    await insertEvent(db, taskId, 'transition_note', { note: `记忆库写回失败（${station}）：${messageOf(err)}` });
  }
}

/** 只把给定的相对路径（用 '/' 分隔，与 git 的写法一致）提交到主仓当前分支。不算事、静默跳过的三种：主仓不是 git 仓库；
 *  路径全被项目的 .gitignore 挡掉（记忆库进不进仓库由项目自己决定）；路径上没有可提交的变化。git 拒绝＝照实返回一句原因。 */
export async function commitMemoryPaths(repoRoot: string, relPaths: string[], message: string): Promise<{ committed: string | null; note: string | null }> {
  const none = { committed: null, note: null };
  if (!existsSync(path.join(repoRoot, '.git'))) return none;
  try {
    const ignored = new Set((await git(['check-ignore', '--', ...relPaths], { cwd: repoRoot }).catch(() => ({ stdout: '' }))).stdout.split('\n').filter(Boolean));
    const paths = relPaths.filter(p => !ignored.has(p));
    if (!paths.length) return none;
    await git(['add', '--', ...paths], { cwd: repoRoot });
    try {
      await git(['diff', '--cached', '--quiet', '--', ...paths], { cwd: repoRoot });
      return none;
    } catch { /* 有差异走提交 */ }
    const out = await git(['commit', '-m', message, '--', ...paths], { cwd: repoRoot, timeout: 30_000 });
    const sha = /[[\s]([0-9a-f]{7,40})\]/.exec(out.stdout)?.[1] ?? null;
    return { committed: sha, note: null };
  } catch (err) {
    return { committed: null, note: `记忆库文件已写回项目，但没有提交进仓库（${messageOf(err).slice(0, 300)}）` };
  }
}

export interface RealAdapterOpts {
  db: DbHandle;
  cfg: RepoConfig;
  /** M11：执行器选择（全局；Agent 定义的 harness 字段逐节点生效）。缺省=pi */
  harness?: HarnessKind;
  /** 执行原语（测试注入假的；缺省＝真执行器） */
  roles?: Roles;
}

/** 生产适配器：harness 层（可插拔：pi / dsh 双轨）。 */
export function realAdapter({ db, cfg, harness, roles: injected }: RealAdapterOpts): EngineAdapter {
  // 今天的执行器（json 模式，一次性）：没绑会话的调用照旧走它
  const baseRunner: RoleRun = async (prompt, opts) => {
    const r = await runHarness({ ...opts, repoRoot: cfg.repoRoot }, prompt);
    return { text: r.text, usage: r.usage, ...(r.spawn ? { spawn: r.spawn } : {}), ...(r.notices?.length ? { notices: r.notices } : {}) };
  };
  // 绑了会话的调用（节点会话，规格 05）走 RPC 会话：事件流进会话、可打断、可中途追加指令
  const roles = injected ?? createHarness(harness ?? 'pi', {
    repoRoot: cfg.repoRoot,
    run: sessionRunner({
      db, base: baseRunner, emitFinal: false, repoRoot: cfg.repoRoot,
      // worker 进程读人发的事件：这次运行开始之后写入的、还没人消费的（已消费过的不会被取走第二次）
      listUserEvents: (sessionId, sinceIso) => pendingUserEvents(db, sessionId, { sinceIso }),
      markProcessed: async eventId => { await db.d.update(db.t.session_events).set({ processed_at: new Date() }).where(eq(db.t.session_events.id, eventId)); },
    }),
  });
  // 台账轨道盖章 + 本节点技能 id 显形
  const track = harness ?? 'pi';
  const rec = (taskId: string | null, stage: string, usage: { input: number; output: number }, opts: Parameters<typeof recordOp>[4] = {}) =>
    recordOp(db, taskId, stage, usage, { harness: track, ...opts }); // async：调用点一律 await（顺序语义保持）
  return {
    async runAgentNode(args, agent) {
      const node = args.node;
      const spec = agentSpecOf(node);
      const task = (await getTask(db, args.taskId))!;
      const wtPath = taskWorktreePath(cfg, args.taskId);
      const { access, allowed, withheld } = toolsOf(agent, args.grantedTool);
      const withheldMcp: { name: string }[] = []; // 没放行等人批准的 MCP 工具（逐工具审批）
      const customTools = customToolsOf(agent); // 自定义工具：模型发起调用，人执行后回传结果
      const tools = access;
      // 能不能改工作区按这次实际放行的工具算（逐工具开关可能把一个 implement 的 Agent 的写工具关掉）
      const writes = allowed.some(t => t === 'write' || t === 'edit' || t === 'bash');
      // 输入文件（规格 08「文件」）：这个节点收到的 file 类进件材料是真文件（files 里存的是文件资源 id）——开跑前从
      // 项目文件库拷进任务工作区的 inputs/ 给 Agent 读；任务期间一直在，但不进任务分支（worktree.ts 提交时排除）。
      // 下游 Agent 交的 file 类产物里存的是工作区路径，本来就看得见，不用挂。
      const wantedFileIds = new Set(args.inputs.filter(i => i.kind === 'file' && i.producer === INTAKE_PRODUCER).flatMap(i => i.files ?? []));
      const inputFiles = wantedFileIds.size ? (await taskInputFiles(db, args.taskId)).filter(f => wantedFileIds.has(f.id)) : [];
      // 可改工作区的节点、挂了记忆库的节点、要读输入文件的节点必须在任务自己的工作区里跑（记忆库拷进去才谈得上写回与
      // 记版本——在主仓里跑等于直接改项目库）；只读／不带工具的节点看任务工作区（看得到上游的改动），没有就看主仓
      let cwd = cfg.repoRoot;
      if (writes || agent.memory.length > 0 || inputFiles.length > 0) {
        const wt = await ensureTaskWorktree(cfg, args.taskId);
        await updateTask(db, args.taskId, { branch: wt.branch });
        cwd = wt.path;
      } else if (task.branch && existsSync(wtPath)) {
        cwd = wtPath;
      }
      // 引用出了问题（技能版本没记录过、记忆库不存在、MCP 用前验证没过）＝这一步没法开跑：按「流程或引用出了问题」停下等人去修
      const notRun = (what: string, err: unknown): AgentNodeRun => ({ outcome: { kind: 'blocked', reason: `${what}：${messageOf(err)}` }, usage: { input: 0, output: 0 } });
      // 工具：行为档出预设，逐工具开关与审批照 Agent 定义生效（always_ask 的这次不放行，Agent 申请、人批准后放行那一个）。
      // 技能（规格 03 §5）：钉住的（mode 省略＝钉住）正文全文进系统提示词；钉了具体版本的取项目库里的快照（摘牌也拿得到），
      // 跟随最新的取现文件。技能池（mode=auto）的目录交给执行器按需取用（Pi 的 --skill）。disabled 的不挂。
      // 解析不了（钉住的版本没记录过、技能不在库里）＝这一步跑不了，停下等人并说明——不带着残缺的技能硬跑。
      let mounts: ResolvedSkillMount[] = [];
      try {
        mounts = await resolveSkillMounts(cfg.repoRoot, db, agent.skills.filter(s => s.mode !== 'disabled'));
      } catch (err) {
        return notRun('技能挂载解析不了', err);
      }
      const pinnedSkillText = mounts.filter(m => m.mode !== 'auto').map(m => {
        // 参考材料只对「跟随最新」的有意义（钉了旧版的，物化副本里只有 SKILL.md）；取自技能库的现文件
        const materials = loadSkills(cfg.repoRoot).find(s => s.identifier === m.id && s.version === m.version)?.resources ?? [];
        const listing = materials.length ? `\n（参考材料在 ${m.dir} 里：${materials.join('、')}——需要时自己去读）` : '';
        return `## 技能：${m.name}（第 ${m.version} 版）\n${m.text}${listing}`;
      }).join('\n\n');
      const skillDirs = mounts.filter(m => m.mode === 'auto').map(m => m.dir);
      // 记忆库挂载（规格 03 §6）：会话开始把项目里的库拷进任务工作区的 memory/<store>/，Agent 用普通文件工具读写；
      // instructions 进系统提示词。交付后可写挂载的改动写回项目库并记版本（见下面的写回）。
      if (agent.memory.length) {
        try {
          await mountMemoryStores(cfg.repoRoot, cwd, agent.memory);
        } catch (err) {
          return notRun('记忆库挂载不了', err);
        }
      }
      const memoryText = agent.memory.length ? [
        '【记忆库】',
        ...agent.memory.map(m => `- 「${m.store}」挂载在工作区的 memory/${m.store}/（${m.access === 'read_write' ? '可读写' : '只读——不要修改里面的文件'}）${m.instructions ? `：${m.instructions}` : ''}`),
        ...(agent.memory.some(m => m.access === 'read_write') ? ['可读写的库：把这次值得以后记住的事写进去（新建或修改 markdown 文件），要在交付之前写好——交付后引擎把改动写回项目并记版本，交付之后写的不会带走。'] : []),
      ].join('\n') : '';
      const systemPrompt = [agent.system, pinnedSkillText, memoryText, modePrompt(agent.mode)].filter(Boolean).join('\n\n');
      // MCP：Agent 工具里引用的已登记服务器（每次派发前复核选择／启用／核准，见 mcp.ts）；与内置工具可以并存。
      // MCP 工具的逐工具开关与审批：与内置工具同一套规则——这里按条目里的 configs 筛。先开 MCP 再拼提示词：
      // 被筛下等人批准的 MCP 工具要和内置的一样列进「需要批准才能用的工具」。
      const mcpIds = agentMcpServers(agent);
      // 用前验证（规格 06「凭据库」）：开跑前对引用的每台 MCP 解析凭据（OAuth 到期先刷新）并探一次连通——
      // 不过就不开跑：引用的东西连不上属于「流程或引用出了问题」，停下等人去检查连接与授权后点「继续」。
      if (mcpIds.length) {
        const verified = await verifyMcpBeforeRun(db, mcpIds);
        if (!verified.ok) return { outcome: { kind: 'blocked', reason: verified.problems.join('；') }, usage: { input: 0, output: 0 } };
      }
      const mcp = mcpIds.length
        ? await openAgentToolsRun({
            db, repoRoot: cfg.repoRoot, by: `agent:${agent.id}`, readPicks: async () => mcpIds,
            audit: evidence => insertEvent(db, args.taskId, 'mcp_call', { agent: agent.id, station: node.name, ...evidence }),
            allow: (serverId, tool) => {
              const entry = agent.tools.find((t): t is Extract<typeof t, { type: 'mcp' }> => t.type === 'mcp' && t.server === serverId);
              const cfg = (entry?.configs ?? []).find(c => c.name === tool.name);
              if (cfg?.enabled === false) return false;
              if (cfg?.permission_policy?.type === 'always_ask' && args.grantedTool !== tool.name) {
                withheldMcp.push({ name: tool.name });
                return false;
              }
              return true;
            },
          })
        : undefined;
      // 挂输入文件：拷进工作区 inputs/（任务期间一直在，每次开跑用原件覆盖——Agent 改了也会被还原；提交与「有没有
      // 未合并改动」的检查都把它排除在外，见 worktree.ts）；提示词里这些输入的「文件」列工作区里的路径（不是文件资源 id）
      const mountedInputs = inputFiles.length ? await mountInputFiles(cfg.repoRoot, cwd, inputFiles, db) : [];
      const mountedOf = new Map(inputFiles.map((f, i) => [f.id, mountedInputs[i]?.mountPath]));
      const inputs = mountedOf.size
        ? args.inputs.map(i => (i.kind === 'file' && i.producer === INTAKE_PRODUCER
          ? { ...i, files: (i.files ?? []).flatMap(f => mountedOf.get(f) ?? []) }
          : i))
        : args.inputs;
      const prompt = agentNodePrompt({
        task: { id: args.taskId, title: args.title, acceptanceCriteria: args.acceptanceCriteria },
        nodeName: node.name, systemPrompt, instruction: spec.instruction, tools,
        outlets: args.outlets, delivers: spec.delivers, inputs, rework: args.rework,
        humanNotes: args.humanNotes, previous: args.previous, reminder: args.reminder,
        withheldTools: [...withheld, ...withheldMcp], grantedTool: args.grantedTool,
        customTools, toolResults: args.toolResults, inputFiles: mountedInputs,
      });
      const t0 = Date.now();
      // 绑着这一步的会话调执行器（没绑就照旧）：运行中的事件经会话句柄进事件流；人发的打断／追加指令从会话事件表读到
      const r = await bindSession(args.session ?? null, () => roles.agentNode({ prompt, profile: agentProfileOf(node.name, agent), cwd, tools: allowed, skillDirs, withheldTools: [...withheld, ...withheldMcp], grantedTool: args.grantedTool, mcp }));
      let o = r.outcome;
      // 模型点了定义里没有的自定义工具：不让它空等——按提问停下，把可选的工具名告诉人，由人决定怎么继续
      const called = o.kind === 'custom_tool' ? o.tool : null;
      if (o.kind === 'custom_tool' && !customTools.some(t => t.name === called)) {
        o = { kind: 'ask', question: `我要调用的自定义工具「${called}」不在我的定义里（我有：${customTools.map(t => t.name).join('、') || '无'}）——请确认该用哪个，或让我直接交付` };
      }
      for (const notice of r.notices ?? []) await insertEvent(db, args.taskId, 'transition_note', { note: notice });
      // 会话里把这一轮的结果记成人话（规格 05）：交付＝摘要；提问＝问题；申请工具／发起自定义工具调用另记对应的 agent.* 事件；
      // 没交付块＝把执行器最后那条原样记下（让人看到它说了什么）。被打断、没跑完、没法开跑：会话收口时另记 session.error。
      if (args.session) {
        try {
          // 没有事件流的执行器（dsh、假执行器）：把这一轮的总用量补记一条，会话的累计用量才对（事件流记过就不补）
          if (!args.session.spansEmitted) await args.session.emit('span.model_request_end', { usage: { input: r.usage.input, output: r.usage.output } });
          if (o.kind === 'custom_tool') await args.session.emit('agent.custom_tool_use', { tool: o.tool, input: o.input });
          if (o.kind === 'ask_tool') await args.session.emit('agent.tool_use', { id: `pending:${o.tool}`, name: o.tool, input: null });
          const said = o.kind === 'deliver' ? o.summary || `交付：${o.artifacts.map(a => a.name).join('、')}`
            : o.kind === 'ask' ? o.question
            : o.kind === 'ask_tool' ? `申请使用工具「${o.tool}」：${o.reason || '（没说原因）'}`
            : o.kind === 'custom_tool' ? `请求执行自定义工具「${o.tool}」`
            : o.kind === 'missing' ? (r.rawText ?? '') : '';
          if (said.trim()) await args.session.emit('agent.message', { text: said.trim(), delta: false });
        } catch (err) { await insertEvent(db, args.taskId, 'transition_note', { note: `会话事件没记上：${messageOf(err)}` }); }
      }
      // 记忆库写回：这一轮正常收口（交付、提问、申请工具、没交付块）之后，把可写挂载里新增或有变的文件写回项目库并记版本；
      // 执行器没跑完（超时、供应商故障）不写回——进程可能半路被掐，文件写没写完说不清。只读挂载从不写回。
      if (agent.memory.some(m => m.access === 'read_write') && o.kind !== 'failed') {
        await writeBackMemory(db, cfg.repoRoot, cwd, args.taskId, node.name, agent);
      }
      // 记忆库不走任务分支：这一轮写回了（或不写回）之后，工作区里 memory/ 下的改动——拷进来的、Agent 改的——全部收回。
      // 下一个节点要用，开跑时会从项目库重新挂载。
      if (agent.memory.length) await discardMemoryChanges(cwd);
      await insertEvent(db, args.taskId, 'pi_spawn', { role: 'agent', station: node.name, agent: agent.id, ...r.spawn });
      await rec(args.taskId, 'agent', r.usage, {
        modelRef: agent.model.id, harness: agent.harness, agentId: agent.id, durationMs: Date.now() - t0, ok: o.kind === 'deliver',
        summary: o.kind === 'deliver' ? `${node.name}：${o.summary || o.artifacts.map(a => a.name).join('、')}`.slice(0, 1000)
          : o.kind === 'ask' ? `${node.name} 提问：${o.question.slice(0, 200)}`
          : o.kind === 'custom_tool' ? `${node.name} 请求执行自定义工具：${o.tool}`
          : `${node.name}：${o.kind === 'failed' || o.kind === 'blocked' ? o.reason.slice(0, 300) : o.kind}`,
        extra: { station: node.name, agent: agent.id },
        sessionId: args.session?.id,
      });
      // 输入文件只在这一步里可见：撤掉工作区里的 inputs/（原件在项目文件库），任务分支里不会出现材料的副本
      return { outcome: o, usage: r.usage };
    },
    /** 交付的 file 类产物编目（规格 08「文件」）：把点名的文件拷进项目文件库、登记成可下载的产物文件。
     *  Agent 把挂进来的输入原样当产物交（inputs/ 下的路径）也照样编目——那份副本从此可下载，原件仍只是输入。 */
    async catalogFiles(taskId, artifactId, files) {
      const task = (await getTask(db, taskId))!;
      const wtPath = taskWorktreePath(cfg, taskId);
      const base = task.branch && existsSync(wtPath) ? wtPath : cfg.repoRoot;
      await catalogOutputFiles(db, cfg.repoRoot, taskId, artifactId, base, files);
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
    async prepareWorktree(taskId) {
      const wt = await ensureTaskWorktree(cfg, taskId);
      await updateTask(db, taskId, { branch: wt.branch });
      return wt.path;
    },
    async taskDiff(taskId) {
      return taskDiff(cfg, taskId);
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
        const r = await mergeTaskBranch(cfg, taskId, t.title, { mergeNote: t.merge_note });
        // 失败时人话原因与 content/env 二分随事件留档（成功事件形状不变）——否则重试成功后第一次失败无从查起
        const finished: Record<string, unknown> = { auto: true, ok: r.ok, stage: r.stage };
        if (!r.ok) {
          finished.detail = r.detail.slice(0, 2000); // 与 merge_conflict 事件同一口径
          if (r.kind) finished.kind = r.kind;
        }
        await insertEvent(db, taskId, 'merge_finished', finished);
        return r;
      } finally {
        await release();
      }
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
 *  events kind='human_decision'，载荷=动作+稳定身份+detail 摊平（时间由 events.created_at 自带）。
 *  与自动闸分流：自动闸走 gate_result/state_change(auto:true)，人做的决策记人做的事实，不冒充闸。
 *  db 可传项目池句柄或事务句柄包装（resolveSignoff 事务内传 { ...db, sql: tx }——签收审计与状态变更同事务原子落盘）。 */
export async function recordHumanDecision(db: DbHandle, taskId: string, action: string, actor: HumanActor, detail?: Record<string, unknown>): Promise<void> {
  if (!actor.userId || !actor.project) throw new Error('人工决策审计缺稳定身份（actor.userId/actor.project 均必填——HTTP 轨必须传真实会话身份，不许 local 兜底）');
  await db.d.insert(db.t.events).values({
    task_id: taskId, kind: 'human_decision', payload: JSON.stringify({ action, userId: actor.userId, project: actor.project, ...(detail ?? {}) }), created_at: new Date().toISOString(),
  });
}

/** 人审合并 CLI 用：git 闭环 + 状态落 merged（闭环失败→停下等人，base 不动）。
 *  2026-11-13 幂等闸：入口先取任务级合并租约——进行中第二发人话拒（409 轨），
 *  不碰 git、不误伤；成功/失败皆 finally 释放。
 *  auth 拍板批 3：actor=签字人稳定身份（HTTP 轨必传；CLI 本机轨可不传）。传时实合成功后落
 *  human_decision 'merge_sign' 审计行（失败不记——未完成的合并不写成成功，失败轨迹归
 *  merge_started/merge_finished 事件）；合并租约与 Git/DB 生命周期照旧不动。 */
export async function mergeAndCloseAsync(db: DbHandle, cfg: RepoConfig, taskId: string, actor?: HumanActor): Promise<{ task: TaskRow; mergeCommit: string }> {
  const task = await getTask(db, taskId);
  if (!task) throw new Error(`task ${taskId} not found`);
  const release = await acquireMergeLease(db, taskId);
  try {
    if (task.status !== 'awaiting_merge') throw new Error(`只允许合并 awaiting_merge 状态（当前 ${task.status}）`);
    const doc = task.workflow ? loadWorkflowDoc(cfg.repoRoot, task.workflow) : null; // 这条流程有哪些检查节点，就查哪些门禁
    const gates = foldGateStatus(await listEvents(db, taskId));
    const notGreen = unpassedGates(gates, doc);
    if (notGreen.length > 0) throw new Error(`门禁未全绿，禁止合并（未通过：${notGreen.join('/')}）`);
    await insertEvent(db, taskId, 'merge_started', { auto: false });
    const rw = await mergeWithRetry(db, taskId, () => mergeTaskBranch(cfg, taskId, task.title, { mergeNote: task.merge_note }));
    if (rw.outcome !== 'merged') {
      // 失败时人话原因与 content/env 二分随事件留档（成功事件形状不变）——否则重试成功后第一次失败无从查起
      const finished: Record<string, unknown> = { auto: false, ok: false, stage: rw.result.stage };
      finished.detail = rw.result.detail.slice(0, 2000); // 与 merge_conflict 事件同一口径
      if (rw.result.kind) finished.kind = rw.result.kind;
      await insertEvent(db, taskId, 'merge_finished', finished);
      throw new Error(`合并失败（${rw.result.stage}）：${rw.result.detail.slice(0, 200)}`); // 停下等人已在 wrapper 内收口（分类/重试）
    }
    const merge = rw.result;
    await insertEvent(db, taskId, 'merge_finished', { auto: false, ok: true, stage: merge.stage, mergeCommit: merge.mergeCommit });
    await updateTask(db, taskId, { merge_commit: merge.mergeCommit });
    await insertEvent(db, taskId, 'state_change', { from: 'awaiting_merge', to: 'merged', auto: false, mergeCommit: merge.mergeCommit });
    if (merge.notes?.length) {
      await insertEvent(db, taskId, 'transition_note', { from: 'awaiting_merge', to: 'merged', note: `合并预检：${merge.notes.join('；').slice(0, 280)}` });
    }
    await transitionTask(db, taskId, 'merged', undefined, undefined, doc);
    if (actor) await recordHumanDecision(db, taskId, 'merge_sign', actor, { mergeCommit: merge.mergeCommit! }); // 签字审计：实合成功才记
    await mergeBrief(db, (await getTask(db, taskId))!, merge.mergeCommit!, false);
    // 合并成功沿出口 0 走（与 T0 自动轨同律）：终点=done 收官；指向别的节点（如知识沉淀）就停在那继续跑
    const cur = doc ? nodeOf(doc, task.station ?? null) : null;
    const destName = cur && cur.type === 'hardesk.gate.merge' ? nextStation(doc!, cur.name, 0) : null;
    await updateTask(db, taskId, { station: destName });
    return { task: (await getTask(db, taskId))!, mergeCommit: merge.mergeCommit! };
  } finally {
    await release();
  }}

/** 「重试合并」（观察窗按钮/REST/tRPC/CLI 四轨共用）：合并失败停下的单在环境处置后重跑合并闭环。
 *  语义=重跑合并（预算归零），≠ resume（resume 永远=定向重做施工，语义不变）；
 *  适用于待签（awaiting_merge）、升级（escalated）或合并失败停下等人（awaiting_human，hold=merge_failed）的任务，门禁仍须全绿。
 *  auth 拍板批 3：actor=重试下令人的稳定身份（HTTP 轨必传；CLI 可不传）。传时实合成功后落
 *  human_decision 'retry_merge' 审计行——一次人审动作只记一行（内层 mergeAndCloseAsync 不传 actor，
 *  不与 merge_sign 双计）。 */
export async function retryTaskMerge(db: DbHandle, cfg: RepoConfig, taskId: string, actor?: HumanActor): Promise<{ task: TaskRow; mergeCommit: string }> {
  const task = await getTask(db, taskId);
  if (!task) throw new Error(`task ${taskId} not found`);
  if (task.status === 'awaiting_human') {
    // 合并失败停下的单（hold=merge_failed）也可重试合并——「重试合并」正是它的处置动词
    const hold = await latestHold(db, taskId);
    if (hold?.kind !== 'merge_failed') {
      throw new Error(`重试合并只适用于待签（awaiting_merge）、升级（escalated）或合并失败（merge_failed）停下的任务（当前停因：${hold?.kind ?? '未知'}）——重做施工请用 resume`);
    }
  } else if (task.status !== 'awaiting_merge' && task.status !== 'escalated') {
    throw new Error(`重试合并只适用于待签（awaiting_merge）、升级（escalated）或合并失败停下的任务（当前 ${task.status}）——重做施工请用 resume`);
  }
  const doc = task.workflow ? loadWorkflowDoc(cfg.repoRoot, task.workflow) : null;
  const gates = foldGateStatus(await listEvents(db, taskId));
  const notGreen = unpassedGates(gates, doc);
  if (notGreen.length > 0) throw new Error(`门禁未全绿，禁止合并（未通过：${notGreen.join('/')}）`);
  if (task.status === 'escalated' || task.status === 'awaiting_human') {
    await transitionTask(db, taskId, 'awaiting_merge', '重试合并：环境故障处置后重跑（回待签，重试预算归零）');
  }
  await updateTask(db, taskId, { merge_retries: 0 }); // 人确认过环境，预算重新给满
  const r = await mergeAndCloseAsync(db, cfg, taskId); // 不传 actor：一次人审动作只记一行审计（retry_merge），不与 merge_sign 双计
  if (actor) await recordHumanDecision(db, taskId, 'retry_merge', actor, { mergeCommit: r.mergeCommit });
  return r;
}

/** workflow：提单时点名的流程文件名（手搭管线的入口；必填） */
/** materials：提单时附带的材料（文本或真文件，已过 parseIntakeMaterials）。任何任务一创建就自带「任务单」这份产物。 */
/** snapshots：冻结快照（规格 05）——提单那一刻按节点解析好的 Agent 定义；调用方用 snapshotWorkflowAgents 算好传进来。
 *  之后改库不影响这个任务。不传＝没有快照（旧调用点），运行时照旧现解析。 */
/** outcome：冻结的验收目标（2026-12-22 丁档，规格 08）——提单那一刻连评估者定义一起定死；形状见 shared/schemas/outcome.ts。
 *  不传＝任务没带验收目标，验收目标闸直接放行。 */
/** external：任务的来源（2027-01-01，Issue 当门）——指针、链接、合并附言三样，由提单的人或 Agent 填，这里原样存、不解释
 *  （那是哪个平台，提单的知道；Hardesk 不知道）。合并时 mergeNote 写进提交正文，见 worktree.ts 的 mergeTaskBranch。不传＝没有来源。 */
export interface TaskExternal { ref?: string | null; url?: string | null; mergeNote?: string | null }
export async function createTask(
  db: DbHandle, title: string, acceptanceCriteria: string, workflow?: string | null,
  materials: IntakeMaterial[] = [], snapshots?: TaskSnapshots, outcome?: Record<string, unknown> | null,
  external?: TaskExternal | null,
): Promise<TaskRow> {
  const id = randomUUID();
  const now = new Date().toISOString();
  await db.d.insert(db.t.tasks).values({
    id, title, acceptance_criteria: acceptanceCriteria, status: 'intake', retries: 0,
    created_at: now, updated_at: now, workflow: workflow ?? null,
    ...(snapshots ? { snapshots: snapshots as unknown as Record<string, unknown> } : {}),
    ...(outcome ? { outcome } : {}),
    ...(external?.ref ? { external_ref: external.ref } : {}),
    ...(external?.url ? { external_url: external.url } : {}),
    ...(external?.mergeNote ? { merge_note: external.mergeNote } : {}),
  });
  await writeIntakeArtifacts(db, id, title, acceptanceCriteria, materials);
  return (await getTask(db, id))!;
}

/** 提单的入参（fileTask 路由与 Agent 的 file_task 共用一份规则） */
export interface FilingInput {
  title: string;
  acceptanceCriteria: string;
  workflow: string;
  materials?: { name: string; content?: string; fileId?: string }[];
  outcome?: OutcomeInput;
  external?: ExternalInput;
}

/** 提单的完整检查与落库：标题＋硬验收标准、点名一条已有且现在能跑的流程、材料合法、冻结快照算得出、
 *  （带了）验收目标有处检查且评估者在库——任何一步不过都抛 ContractError(400) 带人话。过不了就拦在提单这一步，
 *  别等跑到那一步才停下。fileTask 路由（人提单）与 Agent 的 file_task（Agent 提单）都走这一份，规则不会分叉。 */
export async function fileCheckedTask(db: DbHandle, repoRoot: string, input: FilingInput): Promise<TaskRow> {
  const title = input.title.trim();
  const acceptanceCriteria = input.acceptanceCriteria.trim();
  if (!title || !acceptanceCriteria) throw new ContractError(400, 'body 缺 title 或 acceptanceCriteria（验收标准必须写硬：可验证、带命令、划边界）');
  const workflow = (input.workflow ?? '').trim();
  if (!workflow) throw new ContractError(400, 'body 缺 workflow（提单要选一条流程）');
  if (!listWorkflowFiles(repoRoot).some(w => w.file === workflow)) throw new ContractError(400, `流程「${workflow}」不存在或不可用——先在画布上建好并保存`);
  const { doc: wfDoc } = loadWorkflowForCanvas(repoRoot, workflow);
  const wfIssues = await collectProjectIssues(repoRoot, db, wfDoc);
  if (wfIssues.length) throw new ContractError(400, `流程「${workflow}」现在不能提单：${wfIssues.join('；')}`);
  const materials = parseIntakeMaterials(input.materials);
  if (!materials.ok) throw new ContractError(400, materials.error);
  // 冻结快照（规格 05）：提单那一刻按节点把 Agent 定义与技能版本定下来，之后改库不影响这个任务
  const frozen = await snapshotWorkflowAgents(db, repoRoot, wfDoc);
  if (frozen.problems.length) throw new ContractError(400, `流程「${workflow}」现在不能提单：${frozen.problems.join('；')}`);
  // 验收目标（2026-12-22 丁档，可选）：带了就先校验再冻结——流程里必须有验收目标闸（无处检查就提不了）；
  // 评估者必须是库里未归档的 Agent（钉了版本须有那一版），定义整份快照随目标冻结（之后改库、归档都不影响）
  let outcome: ReturnType<typeof freezeOutcome> | undefined;
  if (input.outcome) {
    const wanted = input.outcome;
    if (!wfDoc.nodes.some(n => n.type === OUTCOME_NODE)) {
      throw new ContractError(400, '这条流程里没有验收目标闸，验收目标无处检查——在画布上加一个，或去掉验收目标');
    }
    const evaluator = await resolveAgentVersion(db, repoRoot, wanted.evaluator.id, wanted.evaluator.version);
    assertAgentNotArchived(evaluator.id, await isAgentArchived(db, evaluator.id));
    outcome = freezeOutcome(wanted, { id: evaluator.id, version: evaluator.version, agent: evaluator });
  }
  // 来源（可选）：指针、链接、合并附言各过各的规则（shared/schemas/tasks.ts）。Hardesk 只存不解释——
  // 比如「Closes owner/repo#12 能让 GitHub 关单」是提单的 Agent 才知道的事，它自己写进合并附言
  let external: TaskExternal | null = null;
  if (input.external) {
    const parsed = externalInput.safeParse(input.external);
    if (!parsed.success) throw new ContractError(400, parsed.error.issues[0]?.message ?? '来源格式不对');
    const { ref, url, mergeNote } = parsed.data;
    external = { ref: ref || null, url: url || null, mergeNote: mergeNote || null };
  }
  // 材料里的真文件要挂到任务上：未知／已挂别处／超每任务上限由服务层拒（ContractError），调用方折成人话而不是 500
  const tk = await createTask(db, title.slice(0, 300), acceptanceCriteria.slice(0, 8000), workflow, materials.materials, frozen.snapshots, outcome ?? null, external);
  // Webhook 通知（丁档）：提单只推 id 与摘要；排通知出错不影响提单
  void notify(db, 'task.filed', { id: tk.id, title: tk.title, status: tk.status, workflow }).catch(() => {});
  return tk;
}

// ---------------------------------------------------------------------------
// 手搭管线的人工动词（2026-12-04）：签收与继续。
// 签收=人工节点的通过/打回（整笔单事务＋行锁）；继续=停下的任务回到执行，
// 停在通用节点上的留在原节点、说明作为《人工说明》交给它。任何人工决定之后回退次数重新计数。
// ---------------------------------------------------------------------------

/** 工具审批：Agent 申请用一个没放行的工具（permission_policy: always_ask），人批准或拒绝。
 *  批准：记一条批准事件——节点重跑时放行那一个工具，跑完（记了节点结果）即失效，不记住；任务回到执行中，下一拍重跑该节点。
 *  拒绝：意见（可选）作为《人工说明》交给节点，任务回到执行中，节点不带那个工具重跑。
 *  只对「因工具待批停下」的任务有效；并发审批由任务行锁串行化。 */
export async function resolveToolApproval(
  db: DbHandle, taskId: string, action: 'approve' | 'reject', note: string, repoRoot?: string, actor?: HumanActor,
): Promise<{ task: TaskRow; outcome: 'approved' | 'rejected' }> {
  return db.d.transaction(async (tx) => {
    const tdb = txHandle(db, tx);
    await tx.execute(sql`select id from ${db.t.tasks} where id = ${taskId} for update`);
    const task = await getTask(tdb, taskId);
    if (!task) throw new Error(`任务不存在：${taskId}`);
    if (task.status !== 'awaiting_human') throw new Error(`只有「等人」状态可以审批工具（当前 ${task.status}）`);
    const hold = await latestHold(tdb, taskId);
    if (!hold || hold.kind !== 'tool_approval') throw new Error(`当前停下的原因不是工具待批（${hold?.kind ?? '未知'}）`);
    const rows = await listEvents(tdb, taskId, 'hold');
    const last = rows[rows.length - 1];
    const tool = typeof last?.payload.tool === 'string' ? last.payload.tool : '';
    const station = task.station ?? null;
    if (actor) await recordHumanDecision(tdb, taskId, action === 'approve' ? 'tool_approve' : 'tool_reject', actor, { station, tool });
    await insertEvent(tdb, taskId, 'tool_approval', { station, tool, decision: action });
    await insertEvent(tdb, taskId, 'loop_reset', { reason: '人工决定后回退次数重新计数' });
    if (action === 'reject' && note.trim() && station) {
      const art = await insertArtifact(tdb, { taskId, name: HUMAN_NOTE_ARTIFACT, kind: 'doc', producer: null, content: `未批准使用工具「${tool}」：${note.trim().slice(0, 7800)}` });
      await insertEvent(tdb, taskId, 'node_input', { node: station, artifactId: art.id });
    }
    const why = action === 'approve' ? `人工批准「${station ?? '?'}」使用工具「${tool}」（只这一步有效）` : `人工拒绝「${station ?? '?'}」使用工具「${tool}」${note.trim() ? `：${note.trim().slice(0, 300)}` : ''}`;
    await transitionTask(tdb, taskId, 'implementing', why);
    await autoResolveBriefs(tdb, taskId, why);
    return { task: (await getTask(tdb, taskId))!, outcome: action === 'approve' ? 'approved' : 'rejected' };
  });
}

/** 人回传的自定义工具执行结果最长留这么多字符（再长的截断；足够放下命令输出、查询结果这类文本） */
const TOOL_RESULT_MAX = 200_000;

/** 人回传自定义工具的执行结果（规格 03 §4、05 章）：结果落成一份产物《工具结果·<工具名>》交给停着的节点，
 *  任务回到执行中，节点带着结果重跑。只对「因等待回传自定义工具结果停下」的任务有效，且工具名要对得上这次等的那一个；
 *  并发由任务行锁串行化，后到者人话拒。 */
export async function resolveCustomToolResult(
  db: DbHandle, taskId: string, tool: string, result: string, actor?: HumanActor,
): Promise<{ task: TaskRow; artifactId: number }> {
  return db.d.transaction(async (tx) => {
    const tdb = txHandle(db, tx);
    await tx.execute(sql`select id from ${db.t.tasks} where id = ${taskId} for update`);
    const task = await getTask(tdb, taskId);
    if (!task) throw new Error(`任务不存在：${taskId}`);
    if (task.status !== 'awaiting_human') throw new Error(`只有「等人」状态可以回传自定义工具的结果（当前 ${task.status}）`);
    const hold = await latestHold(tdb, taskId);
    if (!hold || hold.kind !== 'custom_tool') throw new Error(`当前停下的原因不是等待自定义工具的结果（${hold?.kind ?? '未知'}）`);
    const rows = await listEvents(tdb, taskId, 'hold');
    const last = rows[rows.length - 1];
    const waitingFor = typeof last?.payload.tool === 'string' ? last.payload.tool : '';
    const station = task.station ?? null;
    if (!station) throw new Error('任务没有停在任何节点上，没法回传');
    if (tool !== waitingFor) throw new Error(`这次等待回传的是「${station}」请求的「${waitingFor}」，不是「${tool}」`);
    if (actor) await recordHumanDecision(tdb, taskId, 'custom_tool_result', actor, { station, tool });
    const art = await insertArtifact(tdb, { taskId, name: `${TOOL_RESULT_PREFIX}${tool}`, kind: 'log', producer: null, content: result.slice(0, TOOL_RESULT_MAX) });
    await insertEvent(tdb, taskId, 'node_input', { node: station, artifactId: art.id });
    await insertEvent(tdb, taskId, 'loop_reset', { reason: '人工决定后回退次数重新计数' });
    const why = `人工回传了「${station}」请求的自定义工具「${tool}」的执行结果`;
    await transitionTask(tdb, taskId, 'implementing', why);
    await autoResolveBriefs(tdb, taskId, why);
    return { task: (await getTask(tdb, taskId))!, artifactId: art.id };
  });
}

/** 「继续」：等人/升级的单回到执行中。停在通用节点上的留在原节点（说明交给它）；
 *  停在闸/终点的留在原地（下一拍重跑闸）；停在升级位的沿它的传递出口继续走流程。
 *  note 非空才落《人工说明》（缺省提示语不算说明）。 */
export async function resumeTask(db: DbHandle, repoRoot: string | undefined, taskId: string, note: string, actor?: HumanActor): Promise<TaskRow> {
  const task = await getTask(db, taskId);
  if (!task) throw new Error(`task ${taskId} not found`);
  const doc = repoRoot && task.workflow ? loadWorkflowDoc(repoRoot, task.workflow) : null;
  const node = doc ? nodeIn(doc, task.station ?? null) : null;
  const generic = Boolean(node && GENERIC_NODES.has(node.type));
  const moved = await transitionTask(db, taskId, 'implementing', note.trim() || (generic ? '人工继续' : '人工打回重做'), actor);
  await insertEvent(db, taskId, 'loop_reset', { reason: '人工决定后回退次数重新计数' });
  // 升级位：沿传递出口继续走（通用节点/闸/终点留在原地——下一拍重跑或等人工动词）
  if (node && node.type === 'hardesk.station.escalated') {
    const target = outletTarget(doc!, node, 0);
    if (target) await updateTask(db, taskId, { station: target });
  }
  if (generic && note.trim()) {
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
    const doc = repoRoot && task.workflow ? loadWorkflowDoc(repoRoot, task.workflow) : null;
    const node = doc ? nodeIn(doc, task.station ?? null) : null;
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

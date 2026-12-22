// 定时任务（Deployment，2026-12-22 丁档，规格 08「定时任务（Deployment）」）：把钉版的 Agent 绑上 cron 与初始指令，
// 每次触发新建一个会话执行；Hardesk 独有——可再点名一条流程，触发时提一单进件、由引擎沿流程跑。
// 关键性质：没有 cron＝只能手动触发；可暂停/恢复/归档，暂停期间漏掉的触发不补跑、手动触发仍可用；
// 相邻触发间隔 ≥5 分钟；时区缺省 Asia/Shanghai；运行记录成功只表示会话/任务建起来了，不表示业务完成。
// 调度挂在 start 进程里、与引擎拍分开计时（cli.ts 用 resident-loops 另起一个计时器，每个到点调一次 tickSchedules——
// 排在引擎拍后面串行时，合并闸里一道几分钟的门禁检查会把到点的 cron 压晚）；接口面在 trpc/routers/schedules.ts，
// 入参 schema 在 shared/schemas/schedules.ts。cron 用 croner 的公开接口（Cron.validate / nextRuns）。
import { Cron } from 'croner';
import { and, desc, eq, isNotNull, lte } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { recordOp } from './db.js';
import { ContractError } from './contract-error.js';
import type { DbHandle } from './db/pg.js';
import { agentProfileOf, createTask, listWorkflowFiles, loadWorkflowForCanvas, toolsOf } from './engine.js';
import { resolveAgentVersion, getLibraryAgent, assertAgentNotArchived } from './agents-library.js';
import { withPersona, type HarnessProfileSpec } from './harness/prompts.js';
import { runHarness } from './harness/runner.js';
import type { RoleRun } from './harness/roles.js';
import type { PlatformEventName } from '../shared/schemas/sessions.js';
import type { SessionHandle } from './pipeline.js';
import { snapshotWorkflowAgents } from './snapshots.js';
import { createSession, emitSessionEvent, setSessionStatus } from './sessions.js';
import { ABORTED_CODE, bindSession, sessionRunner } from './session-run.js';
import { prepareStandaloneRun } from './standalone-run.js';
import type { AgentDefinition } from '../shared/schemas/agentDef.js';
import type { ScheduleStatus } from './db/project-schema.js';
import { notify } from './webhooks.js';

/** 定时任务的运行时依赖（可注入）：executor＝执行器那一步（测试注入假的，不依赖真模型）；pollMs＝读人发事件的间隔 */
export interface ScheduleDeps {
  executor?: RoleRun;
  pollMs?: number;
}

type ScheduleRow = DbHandle['t']['schedules']['$inferSelect'];
type ScheduleRunRow = DbHandle['t']['schedule_runs']['$inferSelect'];

// —— cron 校验与推算（croner 公开接口：Cron.validate 不抛错；new Cron 对非法式抛错；nextRuns 严格取之后）——

const SEGMENT_LABELS: Record<string, string> = {
  second: '秒', minute: '分', hour: '时', day: '日', month: '月', dayOfWeek: '星期', year: '年',
};

const MIN_INTERVAL_MS = 5 * 60_000;
export const DEFAULT_TIMEZONE = 'Asia/Shanghai';

/** IANA 时区名校验（规格：用 Intl.DateTimeFormat 试一下） */
export function assertTimezone(timezone: string): string {
  const tz = timezone.trim() || DEFAULT_TIMEZONE;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
  } catch {
    throw new ContractError(400, `时区「${timezone}」不是合法的 IANA 时区名——用形如 Asia/Shanghai 的名字（缺省就是它）`);
  }
  return tz;
}

/** 按调度自己的时区把一个时刻摆成人话（yyyy-MM-dd HH:mm）——标题、报错、界面共用 */
export function localStamp(date: Date, timezone: string): string {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(date);
}

/**
 * 解析并校验一条 cron（返回 croner 实例与从 now 起的后续 3 次触发）。
 * 人话逐项给：段数、时区、某一段的值、相邻触发间隔（写出那两次的时间）。
 */
export function parseCron(schedule: string, timezone: string, now: Date): { cron: Cron; fires: Date[] } {
  const tz = assertTimezone(timezone);
  const raw = schedule.trim();
  const segments = raw.split(/\s+/).filter(Boolean);
  if (segments.length !== 5) {
    throw new ContractError(400, `定时任务的 cron 必须是五段（分 时 日 月 周），现在给了 ${segments.length} 段——比如「30 9 * * *」是每天 9:30`);
  }
  const v = Cron.validate(raw, { timezone: tz });
  if (!v.valid) {
    const label = v.field ? SEGMENT_LABELS[v.field] : undefined;
    const where = label && v.value ? `，问题出在「${label}」这一段：「${v.value}」写不了` : '';
    throw new ContractError(400, `cron 不合法${where}——${v.message.replace(/^CronPattern:\s*/, '')}`);
  }
  let cron: Cron;
  try {
    cron = new Cron(raw, { timezone: tz });
  } catch (err) {
    throw new ContractError(400, `cron 不合法：${err instanceof Error ? err.message : String(err)}`);
  }
  const fires = cron.nextRuns(3, now);
  for (let i = 1; i < fires.length; i++) {
    const gap = fires[i].getTime() - fires[i - 1].getTime();
    if (gap < MIN_INTERVAL_MS) {
      throw new ContractError(400, `相邻触发间隔要 ≥5 分钟：${localStamp(fires[i - 1], tz)} 和 ${localStamp(fires[i], tz)}（${tz}）只隔了 ${Math.round(gap / 60_000)} 分钟——把 cron 放稀一点`);
    }
  }
  return { cron, fires };
}

/** now 之后的那一次触发（严格晚于 now；防执行耗时过点：往后推到未来那一次，漏掉的不补跑） */
function nextFireAfter(cron: Cron, after: Date): Date | null {
  let next = cron.nextRun(after);
  for (let guard = 0; next && next.getTime() <= after.getTime() && guard < 64; guard++) {
    next = cron.nextRun(next);
  }
  return next && next.getTime() > after.getTime() ? next : null;
}

/** active 且有 cron 的定时任务：下一次该跑的时刻；没有 cron（只能手动）＝null */
export function nextRunAtOf(schedule: string, timezone: string, now: Date): Date | null {
  const { cron } = parseCron(schedule, timezone, now);
  return nextFireAfter(cron, now);
}

/** cron 预览（编辑对话框的「接下来 5 次」）：不合法不抛错，人话放进 problem */
export function previewCron(schedule: string | undefined, timezone: string | undefined, now: Date): { fires: string[]; problem?: string } {
  const raw = (schedule ?? '').trim();
  if (!raw) return { fires: [] }; // 空或省略＝只能手动触发，没有「接下来」
  try {
    const { cron } = parseCron(raw, timezone ?? DEFAULT_TIMEZONE, now);
    return { fires: cron.nextRuns(5, now).map(d => d.toISOString()) };
  } catch (err) {
    const message = err instanceof ContractError ? err.message : String((err as Error)?.message ?? err);
    return { fires: [], problem: message };
  }
}

// —— 回包形状（前端类型一律从 tRPC 推导，这里的函数只做行 → 线格式的折算：时刻一律 ISO）——

export interface ScheduleWire {
  id: string;
  name: string;
  agentId: string;
  agentVersion: number;
  agentName: string;
  schedule: string | null;
  timezone: string;
  instruction: string;
  workflow: string | null;
  status: ScheduleStatus;
  nextRunAt: string | null;
  lastTriggeredAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ScheduleRunWire {
  id: string;
  scheduleId: string;
  trigger: 'cron' | 'manual';
  status: 'started' | 'finished' | 'failed';
  sessionId: string | null;
  taskId: string | null;
  agentVersion: number;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
}

const iso = (d: Date | null): string | null => d?.toISOString() ?? null;

/** Agent 名字：优先取钉版快照里的定义（快照就是当时的完整定义），取不到再退回 agent_id */
export function agentNameOf(row: Pick<ScheduleRow, 'agent_id' | 'agent_snapshot'>): string {
  const snap = row.agent_snapshot as { agent?: { name?: unknown } } | null;
  return typeof snap?.agent?.name === 'string' && snap.agent.name.trim() ? snap.agent.name : row.agent_id;
}

export function toScheduleWire(row: ScheduleRow): ScheduleWire {
  return {
    id: row.id, name: row.name, agentId: row.agent_id, agentVersion: row.agent_version,
    agentName: agentNameOf(row),
    schedule: row.schedule ?? null, timezone: row.timezone, instruction: row.instruction,
    workflow: row.workflow ?? null, status: row.status,
    nextRunAt: iso(row.next_run_at), lastTriggeredAt: iso(row.last_triggered_at),
    createdAt: iso(row.created_at)!, updatedAt: iso(row.updated_at)!,
  };
}

export function toRunWire(row: ScheduleRunRow): ScheduleRunWire {
  return {
    id: row.id, scheduleId: row.schedule_id, trigger: row.trigger, status: row.status,
    sessionId: row.session_id ?? null, taskId: row.task_id ?? null, agentVersion: row.agent_version,
    error: row.error ?? null, createdAt: iso(row.created_at)!, finishedAt: iso(row.finished_at),
  };
}

// —— 保存（新建 / 编辑）：钉版 + 冻结快照；新建恒 active；编辑不动状态，归档的不能改 ——

export interface ScheduleSaveInput {
  id?: string;
  name: string;
  agent: { id: string; version?: number };
  schedule?: string;
  timezone?: string;
  instruction: string;
  workflow?: string;
}

export async function saveSchedule(args: { db: DbHandle; repoRoot: string; input: ScheduleSaveInput; now?: Date }): Promise<ScheduleRow> {
  const { db, repoRoot, input } = args;
  const now = args.now ?? new Date();
  const schedule = (input.schedule ?? '').trim() || null; // 空或省略＝只能手动触发
  const timezone = assertTimezone(input.timezone?.trim() || DEFAULT_TIMEZONE);
  if (schedule) parseCron(schedule, timezone, now); // 不合法（段数/段值/最小间隔）就地 400
  const workflow = (input.workflow ?? '').trim() || null;
  if (workflow && !listWorkflowFiles(repoRoot).some(w => w.file === workflow)) {
    throw new ContractError(400, `流程「${workflow}」不存在或不可用——先在画布上建好并保存，或清掉这项（不点流程＝触发时直接开会话跑）`);
  }
  // Agent 在库里且未归档；钉版：点名了版本须存在，缺省钉保存那一刻的最新版。完整定义快照存进 agent_snapshot——
  // 之后更新 Agent 不影响已存的定时任务（规格：agent 是固定版本的引用）
  const { agent: current, archived } = await getLibraryAgent(repoRoot, db, input.agent.id);
  assertAgentNotArchived(input.agent.id, archived);
  const pinnedVersion = input.agent.version ?? current.version;
  const agent = pinnedVersion === current.version ? current : await resolveAgentVersion(db, repoRoot, input.agent.id, pinnedVersion);
  const snapshot = { agent } as Record<string, unknown>;

  const t = db.t.schedules;
  if (input.id) {
    const existing = (await db.d.select().from(t).where(eq(t.id, input.id)))[0];
    if (!existing) throw new ContractError(404, `找不到定时任务 ${input.id}`);
    if (existing.status === 'archived') throw new ContractError(400, '已归档的定时任务不能再改——它是终态；要继续用就新建一份');
    // 编辑不动状态：active 且有 cron 的重算下次触发（从现在起），没有 cron 清掉；paused/archived 恒为空
    const nextRunAt = existing.status === 'active' && schedule ? nextRunAtOf(schedule, timezone, now) : null;
    await db.d.update(t).set({
      name: input.name.trim(), agent_id: input.agent.id, agent_version: pinnedVersion, agent_snapshot: snapshot,
      schedule, timezone, instruction: input.instruction.trim(), workflow, next_run_at: nextRunAt, updated_at: now,
    }).where(eq(t.id, input.id));
    return (await db.d.select().from(t).where(eq(t.id, input.id)))[0]!;
  }
  const id = randomUUID();
  await db.d.insert(t).values({
    id, name: input.name.trim(), agent_id: input.agent.id, agent_version: pinnedVersion, agent_snapshot: snapshot,
    schedule, timezone, instruction: input.instruction.trim(), workflow,
    status: 'active', // 新建恒 active（有 cron 就排上，没有就等手动）
    next_run_at: schedule ? nextRunAtOf(schedule, timezone, now) : null,
    created_at: now, updated_at: now,
  });
  return (await db.d.select().from(t).where(eq(t.id, id)))[0]!;
}

// —— 状态动作：pause / resume / archive（trigger 在 manualTrigger）——

async function mustGetSchedule(db: DbHandle, id: string): Promise<ScheduleRow> {
  const row = (await db.d.select().from(db.t.schedules).where(eq(db.t.schedules.id, id)))[0];
  if (!row) throw new ContractError(404, `找不到定时任务 ${id}`);
  return row;
}

export const SCHEDULE_STATUS_LABEL: Record<ScheduleStatus, string> = { active: '启用中', paused: '已暂停', archived: '已归档' };

/** 暂停：next_run_at 清空；暂停期间到点的触发不补跑（恢复时从「现在」重算），手动触发仍可用 */
export async function pauseSchedule(db: DbHandle, id: string, now?: Date): Promise<ScheduleRow> {
  const row = await mustGetSchedule(db, id);
  if (row.status !== 'active') throw new ContractError(400, `只能暂停「启用中」的定时任务（当前${SCHEDULE_STATUS_LABEL[row.status]}）`);
  const at = now ?? new Date();
  await db.d.update(db.t.schedules).set({ status: 'paused', next_run_at: null, updated_at: at }).where(eq(db.t.schedules.id, id));
  return (await db.d.select().from(db.t.schedules).where(eq(db.t.schedules.id, id)))[0]!;
}

/** 恢复：回 active、从「现在」重算下次触发——暂停期间漏掉的不补跑 */
export async function resumeSchedule(db: DbHandle, id: string, now?: Date): Promise<ScheduleRow> {
  const row = await mustGetSchedule(db, id);
  if (row.status !== 'paused') throw new ContractError(400, `只能恢复「已暂停」的定时任务（当前${SCHEDULE_STATUS_LABEL[row.status]}）`);
  const at = now ?? new Date();
  const nextRunAt = row.schedule ? nextRunAtOf(row.schedule, row.timezone, at) : null;
  await db.d.update(db.t.schedules).set({ status: 'active', next_run_at: nextRunAt, updated_at: at }).where(eq(db.t.schedules.id, id));
  return (await db.d.select().from(db.t.schedules).where(eq(db.t.schedules.id, id)))[0]!;
}

/** 归档：终态。不能再恢复、不能再改、不能再触发；next_run_at 清空 */
export async function archiveSchedule(db: DbHandle, id: string, now?: Date): Promise<ScheduleRow> {
  const row = await mustGetSchedule(db, id);
  if (row.status === 'archived') throw new ContractError(400, '已归档的定时任务是终态，不能再归档一次');
  const at = now ?? new Date();
  await db.d.update(db.t.schedules).set({ status: 'archived', next_run_at: null, updated_at: at }).where(eq(db.t.schedules.id, id));
  return (await db.d.select().from(db.t.schedules).where(eq(db.t.schedules.id, id)))[0]!;
}

// —— 触发：落运行记录 → 点了流程提一单 / 没点流程建会话跑一轮。执行不阻塞调用方（tick 立刻返回）——

function runTitle(name: string, timezone: string, now: Date): string {
  return `${name} · ${localStamp(now, timezone)}`;
}

/** 创建一条运行记录（status started）。触发后立刻落——它就是「这次触发了」的凭据，收尾由 fireSchedule 改状态 */
async function startRun(db: DbHandle, scheduleId: string, trigger: 'cron' | 'manual', agentVersion: number): Promise<ScheduleRunRow> {
  const id = randomUUID();
  await db.d.insert(db.t.schedule_runs).values({ id, schedule_id: scheduleId, trigger, status: 'started', agent_version: agentVersion, created_at: new Date() });
  return (await db.d.select().from(db.t.schedule_runs).where(eq(db.t.schedule_runs.id, id)))[0]!;
}

async function finishRun(db: DbHandle, runId: string, patch: { status: 'finished' | 'failed'; sessionId?: string | null; taskId?: string | null; error?: string }): Promise<void> {
  const r = db.t.schedule_runs;
  await db.d.update(r).set({
    status: patch.status,
    ...(patch.sessionId !== undefined ? { session_id: patch.sessionId } : {}),
    ...(patch.taskId !== undefined ? { task_id: patch.taskId } : {}),
    ...(patch.error ? { error: patch.error.slice(0, 2000) } : {}),
    finished_at: new Date(),
  }).where(eq(r.id, runId));
}

/** 定时会话里真正调执行器的那一步（缺省实现）：真 runHarness。Pi RPC 路径由 sessionRunner 包它（事件流进会话） */
const defaultExecutor: RoleRun = async (prompt, opts) => {
  const r = await runHarness(opts, prompt);
  return { text: r.text, usage: r.usage, ...(r.spawn ? { spawn: r.spawn } : {}), ...(r.notices?.length ? { notices: r.notices } : {}) };
};

/**
 * 跑定时任务的一轮（会话已在 running）：正常收口→运行记录 finished、会话回 idle(end_turn)；
 * 出错→运行记录 failed＋人话、会话 idle(retries_exhausted) 并记 session.error；
 * 被人打断（PI_ABORTED）→运行记录 failed（error「被人打断」）、会话 idle(end_turn)。
 * 工具照 Agent 定义放行（toolsOf 的 allowed；always_ask 没放行的天然不在清单里＝不给——不给就不会停在等人）。
 */
async function runScheduleRound(args: {
  db: DbHandle; repoRoot: string; schedule: ScheduleRow; runId: string; sessionId: string;
  agent: AgentDefinition; instruction: string; deps: ScheduleDeps;
}): Promise<void> {
  const { db, repoRoot, schedule, runId, sessionId, agent, instruction, deps } = args;
  const handle: SessionHandle = { id: sessionId, emit: (name, payload) => emitSessionEvent(db, sessionId, name as PlatformEventName, payload) };
  const allowed = toolsOf(agent).allowed; // 没放行等人批准的（withheld）不在里面＝定时运行里这些工具直接不给
  const t0 = Date.now();
  let usage = { input: 0, output: 0 };
  let ok = true;
  let summary = '被人打断';
  // 技能、记忆库、MCP（与 Agent 节点同一套挂载，见 standalone-run.ts）：解析不了＝这一轮没法开跑，按失败收口
  const source = `schedule:${runId}`;
  const prepared = await prepareStandaloneRun({
    db, repoRoot, agent, source,
    onMcpCall: evidence => { void recordOp(db, null, 'mcp', { input: 0, output: 0 }, { modelRef: agent.model.id, harness: agent.harness, agentId: agent.id, sessionId, durationMs: evidence.durationMs, ok: evidence.outcome === 'success', summary: `MCP ${evidence.tool ?? ''} ${evidence.outcome}` }); },
  });
  if (!prepared.ok) {
    ok = false;
    summary = prepared.reason.slice(0, 200);
    await emitSessionEvent(db, sessionId, 'session.error', { message: prepared.reason.slice(0, 2000) }).catch(() => {});
    await finishRun(db, runId, { status: 'failed', sessionId, error: prepared.reason }).catch(() => {});
    await setSessionStatus(db, sessionId, 'idle', { type: 'retries_exhausted' }).catch(() => {});
    await recordOp(db, null, 'schedule', usage, {
      modelRef: agent.model.id, harness: agent.harness, agentId: agent.id, sessionId, durationMs: Date.now() - t0, ok, summary,
    }).catch(() => {});
    return;
  }
  const prep = prepared.prep;
  const profile: HarnessProfileSpec = { ...agentProfileOf(agent.name || schedule.name, agent), systemPrompt: prep.systemPrompt };
  const opts = { cwd: repoRoot, repoRoot, timeoutMs: 10 * 60_000, profile, tools: allowed, skillDirs: prep.skillDirs, ...(prep.mcp ? { mcp: prep.mcp } : {}) };
  // 人设前置（2026-12-22 验收修正）：执行器只收 prompt——prep.systemPrompt（Agent 定义 system＋钉住技能＋记忆＋行为档）
  // 拼好了却没进 prompt，定时一轮跑的就是裸模型。人设非空才前置（withPersona 空 system 原样）。
  const prompt = withPersona(instruction, prep.systemPrompt);
  try {
    if (agent.harness === 'pi' && !deps.executor) {
      // 真路径：Pi RPC 绑会话（事件流进会话、可打断可追加）——与聊天一轮同一路；最后那条助手消息记成完整消息
      const runner = sessionRunner({
        db, base: defaultExecutor, emitFinal: true, repoRoot,
        ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}),
      });
      const r = await bindSession(handle, () => runner(prompt, opts));
      usage = r.usage;
      summary = r.text.slice(0, 200);
    } else {
      // 注入的执行器（测试）或没有 RPC 会话的执行器（dsh）：一次性跑完，把最终回复记成一条完整消息；
      // 没有事件流就没有 span 用量——补一条，会话的累计用量才对（与引擎节点会话同款）
      const r = await (deps.executor ?? defaultExecutor)(prompt, opts);
      usage = r.usage;
      summary = r.text.slice(0, 200);
      if (!handle.spansEmitted) await handle.emit('span.model_request_end', { usage });
      await handle.emit('agent.message', { text: r.text, delta: false });
    }
    // 可写记忆库的改动记版本并提交到主仓当前分支（跨次运行的连续性靠它）；写回失败不改变这一轮的成败
    const memory = await prep.finishMemory().catch(err => ({ written: [], commit: null, note: `记忆库写回失败：${err instanceof Error ? err.message : String(err)}` }));
    if (memory.note) await emitSessionEvent(db, sessionId, 'session.error', { message: memory.note }).catch(() => {});
    // 会话先收口、运行记录后收尾：运行记录是这次触发最后落定的一样东西——看到它结束时会话一定已经空闲
    try { await setSessionStatus(db, sessionId, 'idle', { type: 'end_turn' }); }
    finally { await finishRun(db, runId, { status: 'finished', sessionId }); }
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === ABORTED_CODE) {
      // 被人打断：规格以 idle(end_turn) 收口；运行记录记 failed（error「被人打断」）——这次没跑完
      ok = false;
      usage = (err as { usage?: { input: number; output: number } }).usage ?? usage;
      try { await setSessionStatus(db, sessionId, 'idle', { type: 'end_turn' }).catch(() => {}); }
      finally { await finishRun(db, runId, { status: 'failed', sessionId, error: '被人打断' }).catch(() => {}); }
    } else {
      const message = err instanceof Error ? err.message : String(err);
      ok = false;
      summary = message.slice(0, 200);
      await emitSessionEvent(db, sessionId, 'session.error', { message: message.slice(0, 2000) }).catch(() => {});
      try { await setSessionStatus(db, sessionId, 'idle', { type: 'retries_exhausted' }).catch(() => {}); }
      finally { await finishRun(db, runId, { status: 'failed', sessionId, error: message }).catch(() => {}); }
    }
  }
  // 台账（与聊天一轮同款）：定时运行的花费也进 operations，能按时间聚合出无人值守的成本
  await recordOp(db, null, 'schedule', usage, {
    modelRef: agent.model.id, harness: agent.harness, agentId: agent.id, sessionId,
    durationMs: Date.now() - t0, ok, summary,
  }).catch(() => {});
}

/**
 * 执行一次已登记的触发（运行记录已由调用方落好）：
 * - 点了流程 → 提一单进件（标题「名字 · 本地时间」、验收标准＝初始指令、材料「定时指令」、冻结快照），运行记录写 task_id、
 *   status finished（任务由引擎沿流程跑；单建起来≠业务完成）；
 * - 没点流程 → 建节点会话（快照＝钉版定义，metadata 带 scheduleId/runId/trigger）置 running，用这份定义在主仓根目录
 *   跑一轮（提示词＝初始指令）。不抛错：出错写进运行记录——void 出去的路径里不能有未处理的拒绝。
 */
async function fireSchedule(args: {
  db: DbHandle; repoRoot: string; schedule: ScheduleRow; runId: string; trigger: 'cron' | 'manual'; now: Date; deps: ScheduleDeps;
}): Promise<void> {
  const { db, repoRoot, schedule, runId, trigger, now, deps } = args;
  const agent = (schedule.agent_snapshot as { agent?: AgentDefinition } | null)?.agent;
  if (!agent) {
    await finishRun(db, runId, { status: 'failed', error: '这份定时任务没有冻结的 Agent 定义（快照缺失）——删掉重建一份' });
    return;
  }
  const title = runTitle(schedule.name, schedule.timezone, now);
  await notify(db, 'schedule.triggered', {
    scheduleId: schedule.id, scheduleName: schedule.name, runId, trigger,
    status: 'started', agentVersion: schedule.agent_version,
  });
  try {
    if (schedule.workflow) {
      // 点了流程：像提单一样建任务，引擎沿流程跑（会话由引擎的节点会话负责，这里不建）
      const { doc } = loadWorkflowForCanvas(repoRoot, schedule.workflow);
      const frozen = await snapshotWorkflowAgents(db, repoRoot, doc);
      if (frozen.problems.length) throw new Error(`流程「${schedule.workflow}」现在跑不了：${frozen.problems.join('；')}`);
      const tk = await createTask(db, title.slice(0, 300), schedule.instruction.slice(0, 8000), schedule.workflow,
        [{ name: '定时指令', content: schedule.instruction }], frozen.snapshots);
      await finishRun(db, runId, { status: 'finished', taskId: tk.id });
    } else {
      const session = await createSession(db, {
        kind: 'node', taskId: null, nodeName: `定时 · ${schedule.name}`, title,
        snapshot: { agent }, metadata: { scheduleId: schedule.id, runId, trigger },
      });
      await db.d.update(db.t.schedule_runs).set({ session_id: session.id }).where(eq(db.t.schedule_runs.id, runId));
      await setSessionStatus(db, session.id, 'running');
      await runScheduleRound({ db, repoRoot, schedule, runId, sessionId: session.id, agent, instruction: schedule.instruction, deps });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await finishRun(db, runId, { status: 'failed', error: message }).catch(() => {});
  } finally {
    const run = (await db.d.select().from(db.t.schedule_runs).where(eq(db.t.schedule_runs.id, runId)))[0];
    await notify(db, 'schedule.run_finished', {
      scheduleId: schedule.id, scheduleName: schedule.name, runId, trigger,
      status: run?.status ?? 'failed', sessionId: run?.session_id ?? null, taskId: run?.task_id ?? null,
      agentVersion: run?.agent_version ?? schedule.agent_version, error: run?.error ?? null,
    }).catch(() => {});
  }
}

/** 立即手动触发一次（paused 也能触发；archived 不行——终态）。不改 next_run_at；上次触发时间照实更新 */
export async function manualTrigger(args: { db: DbHandle; repoRoot: string; id: string; now?: Date; deps?: ScheduleDeps }): Promise<ScheduleRunRow> {
  const { db, repoRoot, id } = args;
  const now = args.now ?? new Date();
  const row = await mustGetSchedule(db, id);
  if (row.status === 'archived') throw new ContractError(400, '已归档的定时任务不能再触发——它是终态；要继续用就新建一份');
  const run = await startRun(db, row.id, 'manual', row.agent_version);
  await db.d.update(db.t.schedules).set({ last_triggered_at: now, updated_at: now }).where(eq(db.t.schedules.id, row.id));
  // 手动触发不阻塞接口回包：执行 void 出去（内部自己收尾）
  void fireSchedule({ db, repoRoot, schedule: row, runId: run.id, trigger: 'manual', now, deps: args.deps ?? {} });
  return run;
}

/**
 * 每拍看一次有没有到点的定时任务（active、有 cron、next_run_at ≤ now）：各触发一次并立刻返回触发了哪些 id。
 * - 触发本身 void 出去不阻塞循环（fireSchedule 内部自己收尾，出错写进运行记录）；
 * - 触发后 last_triggered_at = now、next_run_at = now 之后的那一次（过点的不补跑）；
 * - 开机自愈：每拍先把 started 超过 24 小时的运行记录标成 failed（执行引擎重启没收尾的）。
 */
export async function tickSchedules(args: { db: DbHandle; repoRoot: string; now?: Date; deps?: ScheduleDeps }): Promise<{ triggered: string[] }> {
  const { db, repoRoot } = args;
  const now = args.now ?? new Date();
  const deps = args.deps ?? {};
  const triggered: string[] = [];

  // 开机自愈：上一进程启动的运行、超过 24 小时还没收尾＝进程没了，标 failed（error 固定人话）
  const staleBefore = new Date(now.getTime() - 24 * 60 * 60_000);
  const stale = await db.d.select({ id: db.t.schedule_runs.id }).from(db.t.schedule_runs)
    .where(and(eq(db.t.schedule_runs.status, 'started'), lte(db.t.schedule_runs.created_at, staleBefore)));
  for (const s of stale) {
    await db.d.update(db.t.schedule_runs).set({ status: 'failed', error: '执行引擎重启，这次运行没有收尾', finished_at: now })
      .where(eq(db.t.schedule_runs.id, s.id));
  }

  const t = db.t.schedules;
  const due = await db.d.select().from(t)
    .where(and(eq(t.status, 'active'), isNotNull(t.next_run_at), lte(t.next_run_at, now)));
  for (const row of due) {
    try {
      if (!row.schedule) continue; // 只能手动的：next_run_at 本应为空，防御一下
      const { cron } = parseCron(row.schedule, row.timezone, now);
      const next = nextFireAfter(cron, now);
      // 乐观认领：仍「到点」（next_run_at ≤ now）才改——别处先抢到的话 next_run_at 已被推到未来，这里就改不到
      const claimed = await db.d.update(t)
        .set({ last_triggered_at: now, next_run_at: next, updated_at: now })
        .where(and(eq(t.id, row.id), lte(t.next_run_at, now)))
        .returning({ id: t.id });
      if (!claimed.length) continue;
      const run = await startRun(db, row.id, 'cron', row.agent_version);
      triggered.push(row.id);
      void fireSchedule({ db, repoRoot, schedule: row, runId: run.id, trigger: 'cron', now, deps });
    } catch (err) {
      // 单条任务的 cron 坏了不该拖垮整拍：记日志、清掉它的下次触发（等人在界面上改）
      console.error(`[schedules] 定时任务 ${row.name} 触发失败：${err instanceof Error ? err.message : String(err)}`);
      await db.d.update(t).set({ next_run_at: null, updated_at: now }).where(eq(t.id, row.id)).catch(() => {});
    }
  }
  return { triggered };
}

// —— 读取（router 用）：清单与详情＋最近 50 条运行记录 ——

export async function listSchedules(db: DbHandle): Promise<ScheduleRow[]> {
  return db.d.select().from(db.t.schedules).orderBy(desc(db.t.schedules.created_at));
}

export async function getScheduleWithRuns(db: DbHandle, id: string): Promise<{ schedule: ScheduleRow; runs: ScheduleRunRow[] }> {
  const schedule = await mustGetSchedule(db, id);
  const runs = await db.d.select().from(db.t.schedule_runs)
    .where(eq(db.t.schedule_runs.schedule_id, id)).orderBy(desc(db.t.schedule_runs.created_at)).limit(50);
  return { schedule, runs };
}

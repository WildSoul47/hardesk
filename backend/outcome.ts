// 验收目标闸（2026-12-22 丁档，规格 08「验收目标」）：任务带着冻结的验收目标（tasks.outcome）走到
// hardesk.gate.outcome 时，由提单时冻结的评估者（一份库里的 Agent，强制只读）对照工作区里的实际文件
// 逐项检查评分标准，交一份《验收结论（<节点名>）》（正文是 JSON 结论）。引擎按结论路由：
//   达标 → 出口 0；有缺口且额度没用完 → 出口 1（驳回），《验收结论》作为返工材料带回执行节点；
//   额度用完仍未达标 → 停下等人（outcome_unmet，已有文件保留人工处置）；评估本身没跑成/被人打断 →
//   停下等人（outcome_failed，不占额度，人点「继续」后这一闸重跑）。
// 评估进度走会话里的 span.outcome_evaluation_* 事件；目标本身经 user.define_outcome 落进评估会话
// （平台代客户端下发，插入即算已处理）。评估档案落 outcome_evaluations，逐条可查（tRPC outcomeGet）。
import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray } from 'drizzle-orm';
import type { DbHandle } from './db/pg.js';
import { getTask, insertArtifact, insertEvent, latestArtifact, type TaskRow } from './db.js';
import { OUTCOME_NODE, outcomeVerdictName, type WorkflowDoc, type WorkflowNode } from './workflow.js';
import { followOutlet, holdForHuman, runAgentStep, type AgentNodeArgs, type AgentNodeRun } from './pipeline.js';
import { nodeSessionLog, stopReasonOf } from './session-log.js';
import { emitSessionEvent } from './sessions.js';
import type { DeliverOutcome } from './harness/deliver.js';
import { agentDefinitionSchema } from '../shared/schemas/agentDefinition.js';
import type { AgentDefinition } from '../shared/schemas/agentDef.js';
import { defineOutcomePayload, outcomeOf, type FrozenOutcome, type OutcomeVerdict } from '../shared/schemas/outcome.js';

// —— 评估档案（outcome_evaluations）—————————————————————————————————————

/** 计入修订额度的评估次数：这一闸上 verdict ∈ {satisfied, needs_revision} 的行数。
 *  failed / interrupted 不占额度（评估没跑成不算评过），max_iterations_reached 只在最后一次改记。 */
export async function settledEvaluations(db: DbHandle, taskId: string, station: string): Promise<number> {
  const oe = db.t.outcome_evaluations;
  const rows = await db.d.select({ id: oe.id }).from(oe)
    .where(and(eq(oe.task_id, taskId), eq(oe.station, station), inArray(oe.verdict, ['satisfied', 'needs_revision'])));
  return rows.length;
}

/** 落一次评估的档案；返回行 id（needs_revision 超额度时要改记 max_iterations_reached）。
 *  created_at 显式取应用时钟（与产物的时间戳同一只表）：档案要和《验收结论》产物按时间对号。 */
export async function insertEvaluation(
  db: DbHandle,
  row: { taskId: string; station: string; iteration: number; verdict: OutcomeVerdict; summary: string; gaps: string[]; sessionId: string | null },
): Promise<string> {
  const oe = db.t.outcome_evaluations;
  const id = randomUUID();
  await db.d.insert(oe).values({
    id, task_id: row.taskId, station: row.station, iteration: row.iteration, verdict: row.verdict,
    summary: row.summary.slice(0, 2000), gaps: row.gaps, session_id: row.sessionId, created_at: new Date(),
  });
  return id;
}

/** 单次评估给人看的档案（任务台用）：结论、摘要、缺项、当时的评估会话与那份《验收结论》产物 */
export interface OutcomeEvaluationView {
  id: string;
  iteration: number;
  verdict: OutcomeVerdict;
  summary: string;
  gaps: string[];
  sessionId: string | null;
  createdAt: string;
  /** 这一轮交的《验收结论（<节点名>）》产物 id（按时间区间对出来；评估没跑成＝null） */
  artifactId: number | null;
}

/** 任务名下的全部评估（第几次在前）。产物对法：outcome_evaluations 没记产物 id（表在骨架里定死），
 *  用时间区间——《验收结论》是评估跑完、落行之前交的，所以这一行认 (上一行, 本行] 里交付的那份。
 *  行的 created_at 与产物同为应用时钟（insertEvaluation 显式写），ISO 串直接比序（同格式）。 */
export async function listOutcomeEvaluations(db: DbHandle, taskId: string): Promise<OutcomeEvaluationView[]> {
  const oe = db.t.outcome_evaluations;
  const rows = await db.d.select().from(oe).where(eq(oe.task_id, taskId)).orderBy(asc(oe.created_at), asc(oe.iteration));
  if (!rows.length) return [];
  // 每个闸节点自己的《验收结论》产物（名称带节点名，天然按闸分开了）
  const stations = [...new Set(rows.map(r => r.station))];
  const ar = db.t.artifacts;
  const byStation = new Map<string, { id: number; created_at: string }[]>();
  for (const station of stations) {
    const arts = await db.d.select({ id: ar.id, created_at: ar.created_at }).from(ar)
      .where(and(eq(ar.task_id, taskId), eq(ar.name, outcomeVerdictName(station))))
      .orderBy(asc(ar.created_at), asc(ar.id));
    byStation.set(station, arts);
  }
  const views: OutcomeEvaluationView[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const at = row.created_at.toISOString();
    const prevSameStation = [...rows.slice(0, i)].reverse().find(r => r.station === row.station);
    const since = prevSameStation ? prevSameStation.created_at.toISOString() : null;
    const hit = (byStation.get(row.station) ?? []).filter(a => a.created_at <= at && (since === null || a.created_at > since)).at(-1);
    views.push({
      id: row.id,
      iteration: row.iteration,
      verdict: row.verdict,
      summary: row.summary,
      gaps: Array.isArray(row.gaps) ? row.gaps.filter((g): g is string => typeof g === 'string') : [],
      sessionId: row.session_id,
      createdAt: at,
      artifactId: hit?.id ?? null,
    });
  }
  return views.sort((a, b) => a.iteration - b.iteration);
}

// —— 评估者 ——————————————————————————————————————————————————————————

/** 评估者强制只读：行为档钉成 ask（只放行读类内置工具），工具清单只留内置一项、清掉逐工具配置
 *  （always_ask、停用开关、MCP、自定义工具一律不带走）。冻结的定义解析不了＝null（闸按引用坏了停下）。 */
function readOnlyEvaluator(raw: Record<string, unknown>): AgentDefinition | null {
  const parsed = agentDefinitionSchema.safeParse(raw);
  if (!parsed.success) return null;
  return { ...parsed.data, mode: 'ask', tools: [{ type: 'builtin', configs: [] }] };
}

/** 评估者的本步任务：目标（交付要求＋评分标准）全写在指令里（会话里的 user.define_outcome 是正式下发渠道，
 *  指令是它每次运行都看得见的保底），交付格式钉死成单个 JSON 对象——引擎要机器可读的结论。 */
function evaluatorInstruction(goal: FrozenOutcome, verdictName: string): string {
  return [
    '你是独立评估者：只检查，不许修改、新建或删除任何文件。',
    '【交付要求（给执行者写的口径）】',
    goal.description,
    '【评分标准（照它逐项对照工作区里的实际文件检查）】',
    goal.rubric,
    '工作区就是本任务的工作区（当前目录）。评估不联网：标准里引用的外部基准应已备成工作区或材料里的可读材料。',
    `检查完交付《${verdictName}》（doc），正文必须只是一个 JSON 对象，不要包任何别的文字：`,
    '{"verdict":"satisfied 或 needs_revision","summary":"一句话结论","checks":[{"item":"评分标准的一项","passed":true,"evidence":"你在哪个文件看到了什么"}],"gaps":["缺什么、在哪个文件、要求是什么"]}',
    'verdict 只许 satisfied（达标）或 needs_revision（有缺口）；gaps 只在 needs_revision 时给，每条写清缺什么、在哪个文件、要求是什么。',
  ].join('\n');
}

/** 《验收结论》正文 → 结论（宽容：取正文里第一个完整的 {…}——前后带文字、包在代码块里都认）。
 *  解析不出、verdict 不是可路由的两种＝null，按评估失败处理。 */
export function parseOutcomeVerdictDoc(content: string): { verdict: 'satisfied' | 'needs_revision'; summary: string; gaps: string[] } | null {
  const start = content.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < content.length; i++) {
    const ch = content[i]!;
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth !== 0) continue;
      let parsed: unknown;
      try { parsed = JSON.parse(content.slice(start, i + 1)); } catch { return null; }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      const o = parsed as Record<string, unknown>;
      if (o.verdict !== 'satisfied' && o.verdict !== 'needs_revision') return null;
      return {
        verdict: o.verdict,
        summary: typeof o.summary === 'string' ? o.summary : '',
        gaps: Array.isArray(o.gaps) ? o.gaps.filter((g): g is string => typeof g === 'string') : [],
      };
    }
  }
  return null;
}

// —— 目标下发 ——————————————————————————————————————————————————————————

/** 单调时间戳（与 sessions.ts 同一套做法，各自的序列）：事件流的 (created_at,id) 稳定序不落在随机 uuid 上 */
let lastStamp = 0;
function nextStamp(): Date {
  const t = Math.max(Date.now(), lastStamp + 1);
  lastStamp = t;
  return new Date(t);
}

/** 平台代客户端把验收目标落进评估会话（user.define_outcome）：插入即算已处理（processed_at=created_at）——
 *  它不该出现在「待消费」清单里（pendingUserEvents 只认 interrupt/message，天然不含）。
 *  不走 appendUserEvents：那里的交互状态闸只放行人发的交互事件（message/interrupt/回传/审批），
 *  这是平台在开跑评估前的下发，不是交互；载荷照 shared 的 schema 校验（冻结时已过 zod，坏形状不挡评估）。 */
async function dispatchDefineOutcome(db: DbHandle, sessionId: string, goal: FrozenOutcome): Promise<void> {
  const parsed = defineOutcomePayload.safeParse({ description: goal.description, rubric: goal.rubric });
  if (!parsed.success) return;
  const now = nextStamp();
  await db.d.insert(db.t.session_events).values({
    id: randomUUID(),
    session_id: sessionId,
    name: 'user.define_outcome',
    payload: { description: parsed.data.description, rubric: parsed.data.rubric },
    created_at: now,
    processed_at: now,
  });
}

// —— 闸的一步 ——————————————————————————————————————————————————————————

export interface OutcomeStepResult {
  held: boolean;
  /** 这一闸的结论：没带验收目标（直接放行）＝null；其余是评估档案最终记下的那一种 */
  verdict: OutcomeVerdict | null;
  /** 给 tick 日志的一句人话（引擎原样收进 result.log） */
  log?: string;
}

/** 验收目标闸跑一步（引擎的 case 'hardesk.gate.outcome' 调它）。评估照 Agent 节点同一条路
 *  （runAgentStep＋执行器的 runAgentNode，合成一个单出口节点），评估者冻结定义强制只读。
 *  评估者交付后先落在闸自己身上（自环文档），结论解析出来再按 verdict 走真出口——
 *  路由由引擎按机器可读的结论决定，不让评估者自己选出口。 */
export async function runOutcomeStep(args: {
  db: DbHandle;
  task: TaskRow;
  doc: WorkflowDoc;
  node: WorkflowNode;
  run: (a: AgentNodeArgs, evaluator: AgentDefinition) => Promise<AgentNodeRun>;
}): Promise<OutcomeStepResult> {
  const { db, task, doc, node, run } = args;
  const taskId = task.id;
  const station = node.name;
  const verdictName = outcomeVerdictName(station);
  // 1. 任务没带验收目标（旧任务、提单没选）：这一闸直接放行
  const goal = outcomeOf(task);
  if (!goal) {
    const held = await followOutlet(db, taskId, doc, node, 0, 'flow');
    return { held, verdict: null, log: `#${taskId.slice(0, 8)} 验收目标闸「${station}」通过（任务没带验收目标）` };
  }
  const evaluator = readOnlyEvaluator(goal.evaluator.agent);
  if (!evaluator) {
    // 冻结的评估者定义解析不了（提单后被手改过库）：按「流程或引用出了问题」停下等人，不占额度
    await holdForHuman(db, taskId, 'outcome_failed',
      `验收目标闸「${station}」的评估者定义解析不了（冻结快照坏了）——重新提单带验收目标，或在任务台废弃后重提`, { station });
    return { held: true, verdict: null };
  }
  // 2. 第几次评估：只数计入额度的两种结论（失败/中断不占额度，人点继续后同一轮重跑）
  const iteration = (await settledEvaluations(db, taskId, station)) + 1;
  // 3. 节点会话（评估者这一轮的档案）：开跑前建、收口按执行结果停
  const sessionLog = nodeSessionLog(db);
  const session = await sessionLog.start({ taskId, nodeName: station, title: `${task.title} · ${station}`, agent: evaluator, skills: [] });
  const emit = async (name: Parameters<typeof emitSessionEvent>[2], payload: Record<string, unknown>) => {
    if (!session) return;
    try { await emitSessionEvent(db, session.id, name, payload); } catch (err) {
      await insertEvent(db, taskId, 'transition_note', { note: `评估进度事件没记上：${err instanceof Error ? err.message : String(err)}` }).catch(() => {});
    }
  };
  // 4. 评估进度：在跑评估之前先把开始事件发了；目标经 user.define_outcome 下发进评估会话
  await emit('span.outcome_evaluation_start', { iteration, station });
  if (session) await dispatchDefineOutcome(db, session.id, goal);
  // 评估者的合成节点：单出口（真路由由引擎按结论走）；交付物就是那份《验收结论》
  const evalNode: WorkflowNode = {
    name: station, type: OUTCOME_NODE, typeVersion: node.typeVersion, position: node.position,
    parameters: { instruction: evaluatorInstruction(goal, verdictName) },
  };
  // 自环文档：出口表按节点名查（edgeKindsOf），所以合成节点要连 nodes 里的同名条目一起换掉——
  // 评估者看到的就是一个单出口节点。它交付后 runAgentStep 沿 0 号出口走——回到闸自己（station 不动），
  // 结论落定后下面再按 verdict 走真出口；自环的 flow 结果顺带把闸的连续驳回计数清零（修订节奏归 maxIterations 管）
  const gatedDoc: WorkflowDoc = {
    ...doc,
    nodes: doc.nodes.map(n => (n.name === station ? evalNode : n)),
    connections: { ...doc.connections, [station]: { main: [[{ node: station, type: 'main', index: 0 }]] } },
  };
  let step: { held: boolean; outcome: DeliverOutcome | null } = { held: true, outcome: null };
  try {
    step = await runAgentStep({
      db, task, doc: gatedDoc, workflow: task.workflow ?? '', node: evalNode,
      writesWorkspace: false, // 评估者只读：不提交改动、不产「本步改动」
      session,
      run: a => run(a, evaluator),
      afterDeliver: async check => {
        const ids: number[] = [];
        for (const a of check.artifacts) {
          ids.push((await insertArtifact(db, { taskId, name: a.name, kind: a.kind, producer: station, content: a.content ?? null })).id);
        }
        return ids;
      },
    });
  } catch (err) {
    // 评估这一步自己炸了（库/执行器抛出）：会话按没跑完收口，档案落 failed，再原样上抛给引擎的兜底
    const message = err instanceof Error ? err.message : String(err);
    await insertEvaluation(db, { taskId, station, iteration, verdict: 'failed', summary: `评估没跑起来：${message}`.slice(0, 500), gaps: [], sessionId: session?.id ?? null });
    await insertEvent(db, taskId, 'transition_note', { note: `验收目标第 ${iteration} 次评估：失败。评估没跑起来：${message.slice(0, 300)}` });
    await sessionLog.finish(session, { type: 'retries_exhausted' }, message.slice(0, 2000)).catch(() => {});
    throw err;
  }
  const o = step.outcome;
  // 5. 评估没跑成（执行器失败/提问/要审批/交不齐）或被人打断：落行（不占额度）→ 停下等人。
  //    runAgentStep 已按它自己的规则停过一次（run_failed/ask/…）；这里补一条 outcome_failed，
  //    让任务台按验收目标闸的语义出「继续」（人点继续后这一闸重跑，评估次数不变）。
  if (step.held || !o || o.kind !== 'deliver') {
    const interrupted = o?.kind === 'interrupted';
    const reason = !o ? '评估这一步没有产出结果'
      : o.kind === 'failed' || o.kind === 'blocked' ? o.reason
      : o.kind === 'ask' ? `评估者提问：${o.question}`
      : o.kind === 'ask_tool' ? `评估者申请使用工具「${o.tool}」：${o.reason || '（没说原因）'}——评估者强制只读，不该有这一步`
      : o.kind === 'custom_tool' ? `评估者请求执行自定义工具「${o.tool}」——评估者强制只读，不该有这一步`
      : o.kind === 'interrupted' ? '评估被人打断，这一轮没有做完'
      : o.kind === 'missing' ? '评估者跑完了但没有交付《验收结论》（最后一条消息里没有交付块）'
      : '评估者交付不齐（缺正文或超限），提醒一次后仍然没有';
    const verdict: OutcomeVerdict = interrupted ? 'interrupted' : 'failed';
    await insertEvaluation(db, { taskId, station, iteration, verdict, summary: reason.slice(0, 2000), gaps: [], sessionId: session?.id ?? null });
    await emit('span.outcome_evaluation_end', { iteration, verdict, summary: reason.slice(0, 1000), gaps: [] });
    await insertEvent(db, taskId, 'transition_note', { note: `验收目标第 ${iteration} 次评估：${interrupted ? '被打断' : '失败'}。${reason.slice(0, 300)}（不占修订额度；点「继续」后这一闸重跑）` });
    await holdForHuman(db, taskId, 'outcome_failed',
      `「${station}」的第 ${iteration} 次评估${interrupted ? '被人打断' : '没跑成'}：${reason.slice(0, 400)}。不占修订额度——处置后在任务台点「继续」，这一闸重新评估`, { station, iteration });
    const failed = o && (o.kind === 'failed' || o.kind === 'blocked') ? o.reason : interrupted ? undefined : reason;
    await sessionLog.finish(session, stopReasonOf(o), failed?.slice(0, 2000));
    return { held: true, verdict };
  }
  // 6. 评估者交了《验收结论》：读最新那份解析 JSON（宽容；解析不了按评估失败处理——产物已落库当证据）
  const art = await latestArtifact(db, taskId, verdictName);
  const parsed = parseOutcomeVerdictDoc(art?.content ?? '');
  if (!parsed) {
    const reason = `评估者交付的《${verdictName}》解析不出结论（正文要是一个 JSON 对象，verdict 须为 satisfied 或 needs_revision）`;
    await insertEvaluation(db, { taskId, station, iteration, verdict: 'failed', summary: reason, gaps: [], sessionId: session?.id ?? null });
    await emit('span.outcome_evaluation_end', { iteration, verdict: 'failed', summary: reason.slice(0, 1000), gaps: [] });
    await insertEvent(db, taskId, 'transition_note', { note: `验收目标第 ${iteration} 次评估：失败。${reason}（不占修订额度；点「继续」后这一闸重跑）` });
    await holdForHuman(db, taskId, 'outcome_failed',
      `「${station}」的第 ${iteration} 次评估没跑成：${reason}。《验收结论》已落库可查。不占修订额度——处置后在任务台点「继续」，这一闸重新评估`, { station, iteration });
    await sessionLog.finish(session, stopReasonOf(o));
    return { held: true, verdict: 'failed' };
  }
  if (parsed.verdict === 'satisfied') {
    // 达标：落档案（gaps 空）→ 发结束事件 → 走出口 0
    await insertEvaluation(db, { taskId, station, iteration, verdict: 'satisfied', summary: parsed.summary, gaps: [], sessionId: session?.id ?? null });
    await emit('span.outcome_evaluation_end', { iteration, verdict: 'satisfied', summary: parsed.summary.slice(0, 1000), gaps: [] });
    await insertEvent(db, taskId, 'transition_note', { note: `验收目标第 ${iteration} 次评估：达标。${parsed.summary.slice(0, 300)}` });
    const held = await followOutlet(db, taskId, doc, node, 0, 'flow');
    await sessionLog.finish(session, stopReasonOf(o));
    return { held, verdict: 'satisfied', log: `#${taskId.slice(0, 8)} 验收目标闸「${station}」第 ${iteration} 次评估达标，沿通过出口走` };
  }
  // 有缺口：落档案 → 发结束事件 → 额度没用完走出口 1（驳回，结论作为返工材料带回执行节点）；用完了停下等人
  await insertEvaluation(db, { taskId, station, iteration, verdict: 'needs_revision', summary: parsed.summary, gaps: parsed.gaps, sessionId: session?.id ?? null });
  await emit('span.outcome_evaluation_end', { iteration, verdict: 'needs_revision', summary: parsed.summary.slice(0, 1000), gaps: parsed.gaps });
  const gapsText = parsed.gaps.length ? parsed.gaps.join('；').slice(0, 600) : '（评估者没给缺项清单，看《验收结论》里的逐项核对）';
  if (iteration >= goal.maxIterations) {
    // 额度用完：把这一行的 verdict 改记 max_iterations_reached，停下等人（已有文件保留，人工处置）
    await db.d.update(db.t.outcome_evaluations).set({ verdict: 'max_iterations_reached' })
      .where(and(eq(db.t.outcome_evaluations.task_id, taskId), eq(db.t.outcome_evaluations.station, station), eq(db.t.outcome_evaluations.iteration, iteration)));
    await insertEvent(db, taskId, 'transition_note', { note: `验收目标第 ${iteration} 次评估：修订额度用完仍未达标（共评了 ${iteration} 次）。缺项：${gapsText.slice(0, 300)}` });
    await holdForHuman(db, taskId, 'outcome_unmet',
      `「${station}」的验收目标修订额度用完仍未达标（共评了 ${iteration} 次，上限 ${goal.maxIterations}）。缺项：${gapsText}。已有文件都保留着——处置：改验收目标重新提单、让执行者继续修（点「继续」再评一次），或废弃`, { station, iteration, gaps: parsed.gaps });
    await sessionLog.finish(session, stopReasonOf(o));
    return { held: true, verdict: 'max_iterations_reached', log: `#${taskId.slice(0, 8)} 验收目标闸「${station}」第 ${iteration} 次评估仍有缺口，修订额度（${goal.maxIterations}）用完，停下等人` };
  }
  const evidence = art ? [art.id] : [];
  const held = await followOutlet(db, taskId, doc, node, 1, 'reject', evidence);
  await insertEvent(db, taskId, 'transition_note', { note: `验收目标第 ${iteration} 次评估：有缺口（额度 ${iteration}/${goal.maxIterations}）。缺项：${gapsText.slice(0, 300)}——《${verdictName}》已作为返工材料退回执行节点` });
  await sessionLog.finish(session, stopReasonOf(o));
  return {
    held,
    verdict: 'needs_revision',
    log: `#${taskId.slice(0, 8)} 验收目标闸「${station}」第 ${iteration} 次评估有缺口（额度 ${iteration}/${goal.maxIterations}），退回「${(await getTask(db, taskId))?.station ?? '?'}」`,
  };
}

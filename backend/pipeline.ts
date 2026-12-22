// 手搭管线（2026-12-04）：Agent／脚本／人工三类节点的执行语义。
// engine.ts 的 processTaskDag 只管「走到哪个节点」；节点里的事在这里：
//   - Agent 节点：收产物 → 跑执行器 → 对照声明核对交付 → 没交齐自动提醒一次 → 交齐后落产物、沿出口走
//   - 脚本节点：跑一条登记的命令 → 交日志 → 通过／失败出口
//   - 人工节点：停下等人签收
// 「停下等人」和「回退上限」是三类节点共用的规则（用户 2026-12-04 拍板）：
//   Agent 跑完不等于交付；同一个出口连续退回同一个节点达到上限就停；任何人工决定之后重新计数。
import {
  getTask, updateTask, insertEvent, listEvents, latestArtifact, getArtifact, insertArtifact, insertBrief, openBriefExists,
  ARTIFACT_MAX_CHARS, type TaskRow, type ArtifactRow, type ArtifactKind,
} from './db.js';
import type { DbHandle } from './db/pg.js';
import {
  AGENT_NODE, SCRIPT_NODE, HUMAN_NODE, agentSpecOf, scriptSpecOf, loopCapOf, edgeKindsOf,
  type WorkflowDoc, type WorkflowNode, type EdgeKind,
} from './workflow.js';
import type { ProjectCommand } from './worktree.js';
import { transitionTask } from './engine.js';
import type { DeliverOutcome } from './harness/deliver.js';

/** 停下等人的原因（任务台据此显示该给人哪些操作） */
export type HoldKind =
  | 'signoff' // 人工节点：等人签字
  | 'deliver' // Agent 跑完了但交付不齐（提醒过一次）
  | 'ask' // Agent 提问
  | 'loop_cap' // 同一个出口连续退回达到上限
  | 'flow_broken' // 流程文件坏了，或出口没有连到任何节点
  | 'unmerged' // 有未合并的改动却走到了终点
  | 'run_failed' // 执行器没跑完
  | 'gate_failed' // 闸（自检/复跑/门禁）反复失败，停下等人
  | 'merge_failed' // 合并失败（内容冲突/环境故障），停下等人
  | 'input_missing' // 要接收的产物还没人交
  | 'command_missing' // 脚本节点选的命令没有登记
  | 'tool_approval' // Agent 申请使用一个没放行的工具（always_ask），等人批准或拒绝
  | 'custom_tool' // Agent 发起一次自定义工具调用，等人执行并回传结果
  | 'interrupted' // 人打断了正在跑的这一步（会话回到空闲）：等人决定继续（这一步重跑）还是废弃
  | 'outcome_unmet' // 验收目标闸：修订额度用完仍未达标（2026-12-22 丁档），保留已有文件人工处置
  | 'outcome_failed'; // 验收目标闸：评估没跑成或被打断（不占额度），人点「继续」后这一闸重跑

/** 通用节点类型：停在它们上面的任务，「继续」时留在原节点（老开发线的节点照旧回施工） */
export const GENERIC_NODES = new Set<string>([AGENT_NODE, SCRIPT_NODE, HUMAN_NODE]);
/** 「继续」时人写的说明，作为一份产物交给停着的节点 */
export const HUMAN_NOTE_ARTIFACT = '人工说明';
/** 人回传的自定义工具执行结果：每个工具一份产物《工具结果·<工具名>》，交给发起调用的那个节点 */
export const TOOL_RESULT_PREFIX = '工具结果·';
/** 脚本节点交付的日志只留末尾这么多 */
export const SCRIPT_LOG_TAIL = 20 * 1024;
/** 可改工作区的 Agent 留给下游的「本步改动」上限 */
export const STEP_DIFF_MAX = 60 * 1024;

const KIND_LABEL: Record<string, string> = { doc: '文档', file: '文件', log: '命令输出', diff: '代码改动' };

export interface NodeInput {
  name: string;
  kind: string;
  producer: string | null;
  version: number;
  content: string | null;
  files: string[] | null;
}

/** 节点会话的句柄（2026-12-21 乙档，规格 05「会话」）：引擎在 Agent 节点开跑前建一个会话（冻结这次的 Agent 定义），
 *  把它交给适配器——运行中的「平台→客户端」事件（agent.message／agent.thinking／agent.tool_use…）经它记进会话事件流；
 *  适配器把运行中的句柄登记进会话运行登记表，人发的 user.interrupt／user.message 才找得到这个正在跑的进程。 */
export interface SessionHandle {
  id: string;
  /** 记一条「平台→客户端」事件；返回事件行 */
  emit: (name: string, payload: Record<string, unknown>) => Promise<unknown>;
  /** 这次运行里执行器的事件流有没有记过「单次模型请求的用量」（span.model_request_end）：没有事件流的执行器（dsh、假执行器）
   *  由适配器在收口时把这一轮的总用量补记一条，会话的累计用量才对；记过就不补（不重复计） */
  spansEmitted?: boolean;
}

export interface AgentNodeArgs {
  taskId: string;
  title: string;
  acceptanceCriteria: string;
  workflow: string; // 流程文件名（Agent 经验记忆按「流程×节点」存）
  outlets: string[]; // 出口名清单（提示词里告诉 Agent 可选哪些）
  node: WorkflowNode; // 节点配置：Agent 自己的模型/提示词/技能/MCP、本步任务、工作方式、出口
  inputs: NodeInput[]; // 接收的产物（最新版）
  rework: { from: string; materials: NodeInput[] } | null; // 被谁退回、带了什么
  humanNotes: NodeInput[]; // 人点「继续」时写的说明
  previous: NodeInput[]; // 自己上一版交付的产物
  reminder: string | null; // 上一次没交齐时提醒的话
  grantedTool: string | null; // 人刚批准的这一步可用的那一个工具（只这一步有效；没有＝null）
  toolResults: NodeInput[]; // 人回传的自定义工具执行结果（自这个节点上一次交付以来）
  session?: SessionHandle | null; // 这一步的节点会话（缺省／假适配器／旧调用点＝null：不记会话事件）
}

export interface AgentNodeRun {
  outcome: DeliverOutcome;
  usage: { input: number; output: number };
}

// —— 图上的小工具（engine.ts 里的同名函数不导出，这里各留一份最小的）——

export function nodeOf(doc: WorkflowDoc, name: string | null | undefined): WorkflowNode | null {
  return name ? doc.nodes.find(n => n.name === name) ?? null : null;
}

export function outletTarget(doc: WorkflowDoc, node: WorkflowNode, idx: number): string | null {
  const branch = doc.connections[node.name]?.main?.[idx];
  return branch && branch.length > 0 ? branch[0].node : null;
}

export interface Outlet { kind: EdgeKind; label: string }

/** 节点的出口表（声明的；没声明的节点=一个传递出口）。要求文档已过校验 */
export function outletsOf(doc: WorkflowDoc, node: WorkflowNode): Outlet[] {
  const table = edgeKindsOf(doc)[node.name] ?? {};
  return Object.keys(table).map(Number).sort((a, b) => a - b).map(i => {
    const o = table[String(i)]!;
    return { kind: o.kind, label: o.label ?? (o.kind === 'reject' ? '打回' : o.kind === 'trigger' ? '触发' : '完成') };
  });
}

function toInput(a: ArtifactRow): NodeInput {
  return { name: a.name, kind: a.kind, producer: a.producer, version: a.version, content: a.content, files: a.files };
}

// —— 停下等人 ——

/** 最近一次「停下等人」：种类、原因、缺的材料，以及停在哪个节点（工位上执行器没跑完时记下，「继续」据此回原工位重跑） */
export async function latestHold(db: DbHandle, taskId: string): Promise<{ kind: HoldKind; reason: string; missing: string[]; station: string | null } | null> {
  const rows = await listEvents(db, taskId, 'hold');
  const last = rows[rows.length - 1];
  if (!last) return null;
  // missing：input_missing 停下列出的缺项（产物名＋材料名），补交材料后据此判断能不能继续
  const missing = Array.isArray(last.payload.missing) ? (last.payload.missing as string[]) : [];
  const station = typeof last.payload.station === 'string' ? last.payload.station : null;
  return { kind: String(last.payload.kind) as HoldKind, reason: String(last.payload.reason ?? ''), missing, station };
}

/** 任务转入「等人」并记下原因；已经在等人就只追加原因。
 *  合并后收尾阶段（status=merged）的单也允许停下等人：引擎直转 awaiting_human（merged 是终态，
 *  不经状态机闸）——人工「继续」把它带回执行，收尾节点跑完回到 done 收官（终态恒 merged）。 */
export async function holdForHuman(db: DbHandle, taskId: string, kind: HoldKind, reason: string, extra: Record<string, unknown> = {}): Promise<void> {
  const task = await getTask(db, taskId);
  if (!task) return;
  if (task.status !== 'awaiting_human') {
    if (task.status === 'merged') {
      await updateTask(db, taskId, { status: 'awaiting_human' });
      await insertEvent(db, taskId, 'state_change', { from: 'merged', to: 'awaiting_human', auto: true, note: '合并后收尾节点需要人介入' });
    } else {
      await transitionTask(db, taskId, 'awaiting_human', reason.slice(0, 500));
    }
  }
  await insertEvent(db, taskId, 'hold', { kind, reason: reason.slice(0, 1000), ...extra });
}

/** 人刚批准、还没用掉的工具：这个节点最近一次 relevant 事件若是「批准」（之后还没有新的节点结果），就放行那一个工具。
 *  节点跑完会记 node_result，批准随之失效——只对批准后的那一次运行有效，不记住。 */
export async function pendingToolGrant(db: DbHandle, taskId: string, nodeName: string): Promise<string | null> {
  const events = await listEvents(db, taskId);
  let tool: string | null = null;
  for (const e of events) {
    if (e.kind === 'tool_approval' && e.payload.station === nodeName) {
      tool = e.payload.decision === 'approve' && typeof e.payload.tool === 'string' ? e.payload.tool : null;
    } else if (e.kind === 'node_result' && e.payload.node === nodeName) {
      tool = null;
    }
  }
  return tool;
}

/** 自这个节点上一次交付以来，人回传的自定义工具执行结果（《工具结果·<工具名>》，每份产物按名称各取最新一版） */
export async function pendingToolResults(db: DbHandle, taskId: string, nodeName: string): Promise<NodeInput[]> {
  const notes = await pendingHumanNotes(db, taskId, nodeName);
  return notes.filter(n => n.name.startsWith(TOOL_RESULT_PREFIX));
}

// —— 出口与回退上限 ——

const RESET_KINDS = new Set(['human_decision', 'loop_reset']);

/** 自最近一次人工决定以来，节点同一个出口连续驳回的次数（节点自己出了非驳回结果就清零） */
export async function consecutiveReturns(db: DbHandle, taskId: string, nodeName: string, idx: number): Promise<number> {
  const events = await listEvents(db, taskId);
  let n = 0;
  for (const e of events) {
    if (RESET_KINDS.has(e.kind)) { n = 0; continue; }
    if (e.kind !== 'node_result' || e.payload.node !== nodeName) continue;
    n = e.payload.kind === 'reject' && e.payload.outlet === idx ? n + 1 : 0;
  }
  return n;
}

/**
 * 节点产出结果后沿出口走：记 node_result；驳回且同一出口连续退回达到上限 → 停在目标节点等人；
 * 否则把任务的 station 移到目标。返回 held（true=已停下等人，调用方不要再往下走）。
 * evidence=随驳回带给对方的产物 id（失败日志、人工意见）。
 */
export async function followOutlet(db: DbHandle, taskId: string, doc: WorkflowDoc, node: WorkflowNode, idx: number, kind: 'flow' | 'reject', evidence: number[] = []): Promise<boolean> {
  const target = outletTarget(doc, node, idx);
  const outlet = outletsOf(doc, node)[idx];
  await insertEvent(db, taskId, 'node_result', { node: node.name, outlet: idx, kind, to: target, ...(evidence.length ? { evidence } : {}) });
  if (!target) {
    await holdForHuman(db, taskId, 'flow_broken', `「${node.name}」的出口「${outlet?.label ?? String(idx)}」没有连到任何节点——流程走不下去了，请在画布上补线`, { station: node.name });
    return true;
  }
  const rounds = kind === 'reject' ? await consecutiveReturns(db, taskId, node.name, idx) : 0;
  await updateTask(db, taskId, { station: target });
  if (kind === 'reject' && rounds >= loopCapOf(doc)) {
    await holdForHuman(db, taskId, 'loop_cap', `「${node.name}」的「${outlet?.label ?? '驳回'}」出口连续 ${rounds} 次退回「${target}」，已停下不再自动重跑——看完材料后继续、改流程，或废弃`, { station: target, from: node.name, rounds });
    return true;
  }
  return false;
}

// —— Agent 节点的输入 ——

export async function gatherInputs(db: DbHandle, taskId: string, names: string[]): Promise<{ inputs: NodeInput[]; missing: string[] }> {
  const inputs: NodeInput[] = [];
  const missing: string[] = [];
  for (const name of names) {
    const a = await latestArtifact(db, taskId, name);
    if (a) inputs.push(toInput(a)); else missing.push(name);
  }
  return { inputs, missing };
}

async function artifactsOf(db: DbHandle, ids: unknown): Promise<NodeInput[]> {
  const out: NodeInput[] = [];
  for (const id of Array.isArray(ids) ? ids : []) {
    const a = typeof id === 'number' ? await getArtifact(db, id) : null;
    if (a) out.push(toInput(a));
  }
  return out;
}

/** 节点是不是「刚被退回来」：最近一次指向它的结果是驳回，且它自己之后没有再产出过结果 */
export async function pendingRework(db: DbHandle, taskId: string, nodeName: string): Promise<{ from: string; materials: NodeInput[] } | null> {
  let lastIn: { id: number; kind: unknown; node: unknown; evidence: unknown } | null = null;
  let lastOwnId = 0;
  for (const e of await listEvents(db, taskId)) {
    if (e.kind !== 'node_result') continue;
    if (e.payload.to === nodeName) lastIn = { id: e.id, kind: e.payload.kind, node: e.payload.node, evidence: e.payload.evidence };
    if (e.payload.node === nodeName) lastOwnId = e.id;
  }
  if (!lastIn || lastIn.kind !== 'reject' || lastOwnId > lastIn.id) return null;
  return { from: String(lastIn.node), materials: await artifactsOf(db, lastIn.evidence) };
}

/** 人点「继续」时写给这个节点的说明（节点出过结果之前的那份） */
export async function pendingHumanNotes(db: DbHandle, taskId: string, nodeName: string): Promise<NodeInput[]> {
  let lastOwnId = 0;
  const ids: unknown[] = [];
  for (const e of await listEvents(db, taskId)) {
    if (e.kind === 'node_result' && e.payload.node === nodeName) lastOwnId = e.id;
    if (e.kind === 'node_input' && e.payload.node === nodeName && e.id > lastOwnId) ids.push(e.payload.artifactId);
  }
  return artifactsOf(db, ids);
}

// —— 交付核对 ——

export type DeliverCheck =
  | { ok: true; outletIndex: number; summary: string; artifacts: { name: string; kind: ArtifactKind; content?: string | null; files?: string[] | null }[] }
  | { ok: false; problems: string[] };

const safeRel = (p: string): boolean => Boolean(p) && !pathIsAbsolute(p) && !p.split(/[\\/]/).includes('..');

function pathIsAbsolute(p: string): boolean {
  return /^(?:[a-zA-Z]:[\\/]|\/|\\\\)/.test(p);
}

/** 对照节点声明核对 Agent 的交付：出口选对、必交的产物齐、文件真实存在。只认声明过的产物 */
export function checkDeliver(doc: WorkflowDoc, node: WorkflowNode, outcome: Extract<DeliverOutcome, { kind: 'deliver' }>, exists: (rel: string) => boolean = () => true): DeliverCheck {
  const outlets = outletsOf(doc, node);
  const problems: string[] = [];
  let outletIndex = -1;
  const labels = outlets.map(o => `「${o.label}」`).join('、');
  if (outlets.length === 1) outletIndex = 0;
  else if (outcome.outlet) {
    outletIndex = outlets.findIndex(o => o.label === outcome.outlet);
    if (outletIndex < 0) problems.push(`没有叫「${outcome.outlet}」的出口（可选：${labels}）`);
  } else {
    problems.push(`有多个出口，但没有选（可选：${labels}）`);
  }
  const given = new Map(outcome.artifacts.map(a => [a.name, a]));
  const artifacts: Extract<DeliverCheck, { ok: true }>['artifacts'] = [];
  for (const d of agentSpecOf(node).delivers) {
    const a = given.get(d.name);
    if (!a) { problems.push(`缺《${d.name}》（${KIND_LABEL[d.kind]}）`); continue; }
    if (d.kind === 'file') {
      const files = (a.files ?? []).map(s => s.trim()).filter(Boolean);
      if (files.length === 0) problems.push(`《${d.name}》要交文件，但没有给 files 路径清单`);
      else {
        const bad = files.filter(f => !safeRel(f) || !exists(f));
        if (bad.length) problems.push(`《${d.name}》里这些路径在工作区里不存在（或不是工作区内的相对路径）：${bad.join('、')}`);
      }
      artifacts.push({ name: d.name, kind: 'file', files });
    } else {
      if (typeof a.content !== 'string' || !a.content.trim()) problems.push(`《${d.name}》缺正文（content）`);
      else if (Buffer.byteLength(a.content) > ARTIFACT_MAX_CHARS) problems.push(`《${d.name}》超过 ${ARTIFACT_MAX_CHARS / 1024}KB，请拆小`);
      artifacts.push({ name: d.name, kind: d.kind, content: a.content ?? '' });
    }
  }
  return problems.length ? { ok: false, problems } : { ok: true, outletIndex, summary: outcome.summary, artifacts };
}

// —— 三类节点 ——

/** Agent 节点跑一步。没交齐自动提醒一次；提问、两次没交齐、执行器没跑完、输入缺失都停下等人。
 *  交齐后：afterDeliver 落产物（返回要作为返工证据带下去的产物 id）→ 沿 Agent 选的出口走（驳回同样受回退上限约束） */
export async function runAgentStep(args: {
  db: DbHandle;
  task: TaskRow;
  doc: WorkflowDoc;
  workflow: string;
  node: WorkflowNode;
  run: (a: AgentNodeArgs) => Promise<AgentNodeRun>;
  /** 文件类产物里哪些路径在工作区里不存在（缺省=不核对） */
  missingFiles?: (files: string[]) => Promise<string[]>;
  /** 这个节点的 Agent 改不改工作区（调用方按解析出的 Agent 定义算：带了内置工具集且行为档是 auto／implement） */
  writesWorkspace: boolean;
  /** 可改工作区的节点：开跑前记下当前提交（用来截取「本步改动」） */
  before?: () => Promise<string | null>;
  /** 交齐后由调用方落产物、提交改动；返回要作为返工证据带下去的产物 id */
  afterDeliver: (check: Extract<DeliverCheck, { ok: true }>, startedFrom: string | null) => Promise<number[]>;
  /** 这一步的节点会话（规格 05）：有就交给适配器记会话事件；缺省＝没有（旧调用点、假适配器） */
  session?: SessionHandle | null;
}): Promise<{ held: boolean; outcome: DeliverOutcome | null }> {
  /** 停下等人的那几次都带上「执行器最后一次交回的结果」（引擎据此给这一步的会话定停止原因）；缺输入时执行器没跑＝null */
  const stopped = (outcome: DeliverOutcome | null): { held: boolean; outcome: DeliverOutcome | null } => ({ held: true, outcome });
  const { db, task, doc, workflow, node, run, missingFiles, before, afterDeliver, writesWorkspace } = args;
  const session = args.session ?? null;
  const taskId = task.id;
  const spec = agentSpecOf(node);
  const outlets = outletsOf(doc, node);
  const got = await gatherInputs(db, taskId, [...spec.receives, ...spec.materials]);
  const inputs = got.inputs;
  const missing = got.missing;
  if (missing.length) {
    const lost = (names: string[]) => names.map(m => `《${m}》`).join('、');
    const lostArtifacts = missing.filter(m => spec.receives.includes(m));
    const lostMaterials = missing.filter(m => spec.materials.includes(m));
    const parts: string[] = [];
    if (lostArtifacts.length) parts.push(`要接收的产物还没有人交：${lost(lostArtifacts)}——流程可能没有经过交付它们的节点，请在画布上检查连线`);
    if (lostMaterials.length) parts.push(`提单时没有附带材料：${lost(lostMaterials)}——在任务页「补交材料」后会从这一点继续`);
    await holdForHuman(db, taskId, 'input_missing', `「${node.name}」${parts.join('；')}。`, { station: node.name, missing, missingMaterials: lostMaterials });
    return stopped(null);
  }
  const rework = await pendingRework(db, taskId, node.name);
  const humanNotes = await pendingHumanNotes(db, taskId, node.name);
  const previous: NodeInput[] = [];
  if (rework) for (const d of spec.delivers) { const a = await latestArtifact(db, taskId, d.name); if (a) previous.push(toInput(a)); }
  const startedFrom = writesWorkspace && before ? await before() : null;
  const grantedTool = await pendingToolGrant(db, taskId, node.name);
  const toolResults = await pendingToolResults(db, taskId, node.name);
  let reminder: string | null = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const r = await run({ taskId, title: task.title, acceptanceCriteria: task.acceptance_criteria, workflow, outlets: outlets.map(o => o.label), node, inputs, rework, humanNotes, previous, reminder, grantedTool, toolResults, session });
    const o = r.outcome;
    if (o.kind === 'failed') {
      await holdForHuman(db, taskId, 'run_failed', `「${node.name}」没有跑完：${o.reason}`, { station: node.name });
      return stopped(o);
    }
    // 人打断了这一步：不提醒重跑、不当「没跑完」——停下等人决定（继续＝这一步从头重跑，或废弃）
    if (o.kind === 'interrupted') {
      await holdForHuman(db, taskId, 'interrupted', `「${node.name}」被人打断，这一步没有做完`, { station: node.name });
      return stopped(o);
    }
    // 这一步根本没法开跑（引用的技能版本、记忆库、MCP 有问题）：属于「流程或引用出了问题」，人去修了再点「继续」
    if (o.kind === 'blocked') {
      await holdForHuman(db, taskId, 'flow_broken', `「${node.name}」没法开跑：${o.reason}`, { station: node.name });
      return stopped(o);
    }
    if (o.kind === 'ask') {
      await holdForHuman(db, taskId, 'ask', `「${node.name}」要问你：${o.question}`, { station: node.name, question: o.question });
      return stopped(o);
    }
    if (o.kind === 'ask_tool') {
      await holdForHuman(db, taskId, 'tool_approval', `「${node.name}」申请使用工具「${o.tool}」：${o.reason || '（没说原因）'}`, { station: node.name, tool: o.tool, reason: o.reason });
      return stopped(o);
    }
    if (o.kind === 'custom_tool') {
      await holdForHuman(db, taskId, 'custom_tool', `「${node.name}」请求执行自定义工具「${o.tool}」——执行后把结果回传，它带着结果继续`, { station: node.name, tool: o.tool, input: o.input });
      return stopped(o);
    }
    if (o.kind === 'missing') {
      if (attempt === 1) { reminder = '上一条消息里没有交付块。请按「怎么结束这一步」的格式重新交付。'; continue; }
      await holdForHuman(db, taskId, 'deliver', `「${node.name}」跑完了，但没有交付（最后一条消息里没有交付块）；提醒过一次仍然没有`, { station: node.name });
      return stopped(o);
    }
    const files = o.artifacts.flatMap(a => a.files ?? []);
    const absent = new Set(missingFiles && files.length ? await missingFiles(files) : []);
    const check = checkDeliver(doc, node, o, rel => !absent.has(rel));
    if (!check.ok) {
      if (attempt === 1) { reminder = `上一次交付不合格：\n${check.problems.map(p => `- ${p}`).join('\n')}\n请补齐后重新交付。`; continue; }
      await holdForHuman(db, taskId, 'deliver', `「${node.name}」交付不齐（提醒过一次）：${check.problems.join('；')}`, { station: node.name, problems: check.problems });
      return stopped(o);
    }
    const evidence = await afterDeliver(check, startedFrom);
    const outlet = outlets[check.outletIndex];
    const held = await followOutlet(db, taskId, doc, node, check.outletIndex, outlet?.kind === 'reject' ? 'reject' : 'flow', evidence);
    return { held, outcome: o };
  }
  return stopped(null);
}

/** 脚本节点：跑一条登记的命令，交付日志，走通过／失败出口（失败时日志随驳回带给对方） */
export async function runScriptStep(args: {
  db: DbHandle;
  task: TaskRow;
  doc: WorkflowDoc;
  node: WorkflowNode;
  commands: ProjectCommand[];
  worktreeFor: (taskId: string) => Promise<string>;
  run: (command: ProjectCommand, worktreePath: string) => Promise<{ passed: boolean; log: string }>;
}): Promise<{ held: boolean; passed: boolean }> {
  const { db, task, doc, node, commands, worktreeFor, run } = args;
  const taskId = task.id;
  const { command: name, logName } = scriptSpecOf(node);
  const command = commands.find(c => c.name === name);
  if (!command) {
    await holdForHuman(db, taskId, 'command_missing', `「${node.name}」要跑的命令「${name}」没有在项目里登记——到平台设置的「命令」里补上，或在节点里换一条`, { station: node.name });
    return { held: true, passed: false };
  }
  let passed: boolean;
  let log: string;
  try {
    const worktreePath = await worktreeFor(taskId);
    const r = await run(command, worktreePath);
    passed = r.passed;
    log = r.log;
  } catch (err) {
    passed = false;
    log = `命令没能启动：${err instanceof Error ? err.message : String(err)}`;
  }
  log = log.slice(-SCRIPT_LOG_TAIL);
  const art = await insertArtifact(db, { taskId, name: logName, kind: 'log', producer: node.name, content: log });
  await insertEvent(db, taskId, 'gate_result', { gate: `script:${node.name}`, passed, detail: log.slice(-1500) });
  const held = await followOutlet(db, taskId, doc, node, passed ? 0 : 1, passed ? 'flow' : 'reject', passed ? [] : [art.id]);
  return { held, passed };
}

/** 人工节点：真正停住，等人签字 */
export async function enterHumanStep(db: DbHandle, task: TaskRow, node: WorkflowNode): Promise<void> {
  await holdForHuman(db, task.id, 'signoff', `等你在「${node.name}」签字`, { station: node.name });
  const title = `待验收：${task.title.slice(0, 60)}`;
  if (!(await openBriefExists(db, task.id, title))) {
    await insertBrief(db, {
      task_id: task.id, type: 'decision', priority: 'normal', title,
      summary: `流程停在「${node.name}」。在任务台查看产物后点通过，或打回并写明意见。`, source: 'engine',
      actions: ['任务台 → 通过 / 打回'],
    });
  }
}

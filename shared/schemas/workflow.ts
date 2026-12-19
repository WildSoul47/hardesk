// 工作流文档合同（Slice 2.7 起；批 8 起放仓库根 shared/，前后端共用同一份）：n8n 同构格式的类型、常量、
// 校验器与节点参数的读取函数。合同书见 workflows/SCHEMA.md（与其逐条对应；测试锁样例防文档腐烂）。
// - 校验是带顺序与提前返回的图校验（顶层不全就不往下查、节点结构坏了就不查连线……），所以规则本体是纯函数
//   （本文件不依赖 zod：画布只要它，不该为此把 zod 打进包里）。对外的 Zod 入口在 ./workflowDoc.ts：
//   safeParse 通过=类型化文档，不通过=带路径的问题清单。
// - 画布的即时校验直接在前端跑同一份规则，不再防抖打服务器；保存时服务端仍全量校验（另查三支柱就绪与在途单工位）。
// - 每条问题除了人话消息（以路径开头，点名目标时目标名放在第一个「」里——合同书与 Agent 自纠都靠它），
//   还带结构化位置（where）：画布据此标红与定位，不解析消息文字。
// 约束同 shared/schemas/common.ts：只依赖 shared/ 内部的相对路径，不碰 Node 与浏览器 API。
import { TASK_SHEET_ARTIFACT } from './intake.js';
import { limitsOf, limitsProblems, type RunLimits } from './limits.js';

/** 一条校验问题的结构化位置：哪一项有值，画布就标哪一项 */
export interface WorkflowIssueWhere {
  /** 点名的节点 */
  node?: string;
  /** 点名的那条边（源节点、出口下标；出错消息里点名了目标时带 target） */
  edge?: { source: string; outlet: number; target?: string };
  /** 源节点从这个出口下标起（含）的出边全部出事（源头级问题，如超出 outputs 声明长度） */
  outletsFrom?: number;
}
export interface WorkflowIssue {
  message: string;
  where: WorkflowIssueWhere;
}

export interface WorkflowNode {
  name: string;
  type: string;
  typeVersion: number;
  position: [number, number];
  parameters: Record<string, unknown>;
}

export interface WorkflowConnection {
  node: string;
  type: string;
  index: number;
}

/** connections[源名][输出类型][输出下标] = 目标列表 */
export type WorkflowConnections = Record<string, Record<string, (WorkflowConnection[] | null)[]>>;

export interface WorkflowDoc {
  name: string;
  description?: string;
  nodes: WorkflowNode[];
  connections: WorkflowConnections;
  settings?: Record<string, unknown>;
}

/** 合法类型表（与 SCHEMA.md 同步；渲染与校验共用） */
export const NODE_TYPES = {
  'hardesk.station.intake': { kind: 'station' },
  'hardesk.station.pm': { kind: 'station' },
  'hardesk.station.planner': { kind: 'station' },
  'hardesk.station.scout': { kind: 'station' },
  'hardesk.station.implementer': { kind: 'station' },
  'hardesk.station.reviewer': { kind: 'station' },
  'hardesk.station.designer': { kind: 'station' },
  'hardesk.station.integrator': { kind: 'station' },
  'hardesk.station.done': { kind: 'station' },
  'hardesk.station.escalated': { kind: 'station' },
  // 手搭管线（2026-12-04）：一个节点一个独立的 Agent；脚本=跑一条登记的命令；人工=真正停住等人签字
  'hardesk.station.agent': { kind: 'station' },
  'hardesk.gate.script': { kind: 'gate' },
  'hardesk.gate.decompose': { kind: 'gate' },
  'hardesk.gate.selfcheck': { kind: 'gate' },
  'hardesk.gate.rerun': { kind: 'gate' },
  'hardesk.gate.merge': { kind: 'gate' },
  'hardesk.human': { kind: 'human' },
  'hardesk.note.sticky': { kind: 'note' },
} as const;
export const AGENT_NODE = 'hardesk.station.agent';
export const SCRIPT_NODE = 'hardesk.gate.script';
export const HUMAN_NODE = 'hardesk.human';

// —— 类型化出口（批 B，2026-11-24）：边的类型 ≡ 源工位出口的类型，写在 parameters.outputs 里 ——
// 每项写成 "<kind>:<中文名字>"；边上不另加类型字段（杜绝两个真相源）。
/** 出口类型全集。上抛、拆解引擎还没接线（后续批次），现在只认 WIRED 四种——画布上连得出来的线，引擎都得认。 */
export const EDGE_KINDS = ['flow', 'reject', 'approve', 'escalate', 'delegate', 'trigger'] as const;
export type EdgeKind = (typeof EDGE_KINDS)[number];
/** 引擎现在就会走的四种：传递、驳回、审批、触发（后两种是给现有行为起名字，引擎按目标节点类型处理）。
 *  字面量元组声明——画布用它派生自己认的边类型。 */
export const WIRED_KINDS = ['flow', 'reject', 'approve', 'trigger'] as const satisfies readonly EdgeKind[];
const WIRED_LIST = WIRED_KINDS.join('|');
/** 引擎按下标 1 走驳回的工位类型：驳回出口只许是它们的第 2 个出口 */
const REJECT_STATIONS = new Set(['hardesk.station.reviewer', 'hardesk.station.designer']);
/** 驳回出口可以出现在任意下标的节点：Agent 节点由 Agent 交付时选出口，脚本节点固定「通过／失败」，人工节点固定「通过／打回」 */
const REJECT_ANY_STATION = new Set([AGENT_NODE, SCRIPT_NODE, HUMAN_NODE]);
/** 审批边的合法终点：签字只发生在人审闸或人审节点 */
const APPROVE_TARGETS = new Set(['hardesk.gate.decompose', 'hardesk.human']);
const INTAKE = 'hardesk.station.intake';
const STICKY = 'hardesk.note.sticky';
const MERGE_GATE = 'hardesk.gate.merge';
const INTEGRATOR = 'hardesk.station.integrator';
const HOW_TO_WRITE = `写成 "<kind>:<中文名字>"，如 "flow:通过"、"reject:打回"（kind ∈ ${WIRED_LIST}）`;

export interface OutletInfo {
  kind: EdgeKind;
  label: string | null;
}
/** 节点名 → 出口下标 → 类型与名字。所有非便签节点都有；未声明的给默认出口（进件=触发，其余=传递） */
export type EdgeKinds = Record<string, Record<string, OutletInfo>>;

function parseOutlet(entry: string): { kind: string; label: string | null } {
  const m = /^([a-z_]+)(?::(.*))?$/.exec(entry.trim());
  return m ? { kind: m[1], label: m[2] || null } : { kind: entry, label: null }; // "flow:" 等于没起名字
}

/** 已接线的四种边类型（类型化出口声明与画布用的就是它） */
export type WiredEdgeKind = (typeof WIRED_KINDS)[number];

/** 单条出口声明的读法（画布的编辑覆盖层直接用它）：没接线或认不出的类型按传递算（校验器另有指路） */
export function parseOutletString(entry: string): { kind: WiredEdgeKind; label: string | null } {
  const p = parseOutlet(entry);
  const kind = (WIRED_KINDS as readonly string[]).includes(p.kind) ? (p.kind as WiredEdgeKind) : 'flow';
  return { kind, label: p.label };
}

/** 已声明的出口（类型＋名字）；没声明或声明形状不对 = null。只认已接线的四种，没接线或认不出的按传递算（校验器另有指路） */
function declaredOutlets(node: WorkflowNode): OutletInfo[] | null {
  const out = node.parameters?.outputs;
  if (!Array.isArray(out) || !out.every(x => typeof x === 'string')) return null;
  return out.map(x => parseOutletString(x as string));
}

/** 出口声明的类型规则（声明层，逐条收集；全都指向所在的那个节点） */
function outletIssues(node: WorkflowNode, i: number): WorkflowIssue[] {
  const issues: WorkflowIssue[] = [];
  const add = (message: string) => issues.push({ message, where: { node: node.name } });
  const out = node.parameters?.outputs;
  if (out === undefined) return [];
  const at = `nodes[${i}]（${node.name}）`;
  if (node.type === INTAKE) {
    add(`${at} 是进件，不得声明 outputs——入口恒为「触发」出口（删掉这项声明即可）`);
    return issues;
  }
  if (!Array.isArray(out) || !out.every(x => typeof x === 'string')) {
    add(`${at}.parameters.outputs 须为字符串数组，每项${HOW_TO_WRITE}`);
    return issues;
  }
  out.forEach((entry, k) => {
    const { kind } = parseOutlet(entry as string);
    const where = `${at}.parameters.outputs[${k}]「${String(entry)}」`;
    if (kind === 'escalate' || kind === 'delegate') {
      add(`${where} 的类型「${kind}」引擎还没接线（上抛、拆解到后续批次才生效）——现在只能用 ${WIRED_LIST}`);
    } else if (!(WIRED_KINDS as readonly string[]).includes(kind)) {
      add(`${where} 不是可用的出口类型——${HOW_TO_WRITE}`);
    } else if (kind === 'trigger') {
      add(`${where}：触发类型只属于进件（入口免声明），别的工位请用 flow|reject|approve`);
    } else if (kind === 'reject' && !(REJECT_STATIONS.has(node.type) && k === 1) && !REJECT_ANY_STATION.has(node.type)) {
      add(`${where} 用了驳回类型，但驳回出口只许是评审/设计评审的第 2 个出口，或出现在 Agent/脚本/人工节点上（引擎只认这些）`);
    } else if (REJECT_STATIONS.has(node.type) && k === 1 && kind !== 'reject') {
      add(`${where}：评审/设计评审的第 2 个出口必须是驳回（引擎按下标 1 走驳回）——写成 "reject:<中文名字>"`);
    }
  });
  // Agent 节点由 Agent 交付时按出口名选路（没起名的按类型缺省：传递=完成、驳回=打回）——
  // 名字撞了，后一个出口永远选不到，等于白画。引擎按下标走的其余节点不受影响，不在此列。
  if (node.type === AGENT_NODE) {
    const seen = new Set<string>();
    out.forEach((entry, k) => {
      const { kind, label } = parseOutlet(entry as string);
      const name = label ?? (kind === 'reject' ? '打回' : kind === 'trigger' ? '触发' : '完成');
      if (seen.has(name)) {
        add(`${at}.parameters.outputs[${k}]「${String(entry)}」的出口名和前面的出口重名（Agent 看到的都是「${name}」）——Agent 按名字选出口，重名的后一个永远选不到，给它改个名`);
      }
      seen.add(name);
    });
  }
  return issues;
}

// —— 手搭管线（2026-12-04）：Agent／脚本／人工三类节点的参数合同 ——————————————————————————————
// 节点就是 Agent：模型、提示词、技能、MCP 都写在节点上，没有「卡」这一层。
// 产物交接强制显式：节点声明自己交付什么（delivers），下游点名要接收什么（receives）；名称全流程唯一。

/** Agent 的工作方式：不带工具（只凭收到的产物思考，可用 MCP）／只读（能读工作区文件）／可改工作区 */
export type AgentAccess = 'none' | 'read' | 'write';
export const AGENT_ACCESS: readonly AgentAccess[] = ['none', 'read', 'write'];
export const DELIVER_KINDS = ['doc', 'file', 'log'] as const;
export type DeliverKind = (typeof DELIVER_KINDS)[number];
export const ARTIFACT_KINDS = [...DELIVER_KINDS, 'diff'] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];
export interface DeliverSpec { name: string; kind: ArtifactKind }
/** 同一个出口连续退回同一个节点的上限（settings.loopCap 可覆盖）：达到就停下等人，不再自动重跑 */
export const DEFAULT_LOOP_CAP = 3;
export const HUMAN_NOTE_DEFAULT = '验收意见';

type SkillPick = string | { identifier: string; mode?: 'pinned' | 'auto' | 'disabled' };
export interface AgentNodeSpec {
  modelRef: string;
  thinking?: string; // 思考档位（2026-12-13）：这个节点自己选的；没选＝执行器缺省
  systemPrompt: string;
  skills: SkillPick[];
  mcps: string[];
  instruction: string;
  access: AgentAccess;
  receives: string[]; // 接收的产物：由流程里的节点（或进件的任务单）交付，名称全流程唯一
  materials: string[]; // 需要的进件材料：提单时附带，名称由提单人定，这里自由填写
  delivers: { name: string; kind: DeliverKind }[];
  limits?: RunLimits; // 运行上限（parameters.limits）：一次调用的预算与自动重试次数，见 limits.ts
}

/** 可改工作区的 Agent 完成后，引擎自动留一份这一步的代码改动给下游（名称带节点名，天然唯一） */
export const stepChangesName = (nodeName: string): string => `本步改动（${nodeName}）`;

function text(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

/** 节点声明的交付物。Agent＝手填的 delivers（可改工作区时另加「本步改动」）；脚本＝运行日志；人工＝打回意见。
 *  未接进流程的人工节点（如开发线上那个装饰用的「你」）不声明任何东西。 */
export function deliverablesOf(node: WorkflowNode, connected = true): DeliverSpec[] {
  const p = (node.parameters ?? {}) as Record<string, unknown>;
  if (node.type === INTAKE) return [{ name: TASK_SHEET_ARTIFACT, kind: 'doc' }]; // 进件固定交付「任务单」（2026-12-11）
  if (node.type === AGENT_NODE) {
    const own = (Array.isArray(p.delivers) ? p.delivers : [])
      .filter(d => d && typeof d === 'object' && text((d as Record<string, unknown>).name))
      .map(d => ({ name: text((d as Record<string, unknown>).name)!, kind: (d as Record<string, unknown>).kind as ArtifactKind }));
    return (p.access === undefined || p.access === 'write') ? [...own, { name: stepChangesName(node.name), kind: 'diff' }] : own;
  }
  if (node.type === SCRIPT_NODE) return [{ name: scriptSpecOf(node).logName, kind: 'log' }];
  if (node.type === HUMAN_NODE) {
    const explicit = text(p.noteName);
    return explicit ? [{ name: explicit, kind: 'doc' }] : connected ? [{ name: HUMAN_NOTE_DEFAULT, kind: 'doc' }] : [];
  }
  return [];
}

/** Agent 节点参数的规范化读取（引擎与保存检查共用；缺省：可改工作区、空技能、空 MCP） */
export function agentSpecOf(node: WorkflowNode): AgentNodeSpec {
  const p = (node.parameters ?? {}) as Record<string, unknown>;
  const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
  const limits = limitsOf(p);
  return {
    modelRef: text(p.modelRef) ?? '',
    ...(text(p.thinking) ? { thinking: text(p.thinking)! } : {}),
    systemPrompt: typeof p.systemPrompt === 'string' ? p.systemPrompt : '',
    skills: list(p.skills) as SkillPick[],
    mcps: list(p.mcps).filter((x): x is string => typeof x === 'string'),
    instruction: typeof p.instruction === 'string' ? p.instruction : '',
    access: p.access === 'none' || p.access === 'read' ? p.access : 'write',
    receives: list(p.receives).filter((x): x is string => typeof x === 'string'),
    materials: list(p.materials).filter((x): x is string => typeof x === 'string'),
    delivers: deliverablesOf(node).filter((d): d is { name: string; kind: DeliverKind } => d.kind !== 'diff'),
    ...(limits ? { limits } : {}),
  };
}

export function scriptSpecOf(node: WorkflowNode): { command: string; logName: string } {
  const p = (node.parameters ?? {}) as Record<string, unknown>;
  return { command: text(p.command) ?? '', logName: text(p.logName) ?? `${node.name} 日志` };
}

export function humanSpecOf(node: WorkflowNode): { views: string[]; noteName: string } {
  const p = (node.parameters ?? {}) as Record<string, unknown>;
  return {
    views: (Array.isArray(p.views) ? p.views : []).filter((x): x is string => typeof x === 'string'),
    noteName: text(p.noteName) ?? HUMAN_NOTE_DEFAULT,
  };
}

export function loopCapOf(doc: WorkflowDoc): number {
  const v = doc.settings?.loopCap;
  return Number.isInteger(v) && (v as number) > 0 ? (v as number) : DEFAULT_LOOP_CAP;
}

/** 出现在 connections 两端的节点名（-source 或 target） */
function edgeNames(o: Record<string, unknown>): Set<string> {
  const names = new Set<string>();
  const conns = o.connections;
  if (!conns || typeof conns !== 'object' || Array.isArray(conns)) return names;
  for (const [src, byType] of Object.entries(conns as Record<string, Record<string, unknown> | null>)) {
    names.add(src);
    for (const outs of Object.values(byType ?? {})) {
      if (!Array.isArray(outs)) continue;
      for (const targets of outs as unknown[][]) {
        if (!Array.isArray(targets)) continue;
        for (const t of targets as Record<string, unknown>[]) if (t && typeof t.node === 'string') names.add(t.node);
      }
    }
  }
  return names;
}

/** 三类节点的参数规则＋交付物名称唯一＋引用必须有人声明（人话＋路径，路径形如 nodes[k]（名字）…；通过=[]。
 *  每条都指向所在的那个节点。 */
function pipelineIssues(nodes: WorkflowNode[], connected: Set<string>): WorkflowIssue[] {
  const issues: WorkflowIssue[] = [];
  const owner = new Map<string, WorkflowNode>();
  const atOf = (n: WorkflowNode) => `nodes[${nodes.indexOf(n)}]（${n.name}）`;
  const add = (n: WorkflowNode, message: string) => issues.push({ message, where: { node: n.name } });
  for (const n of nodes) {
    for (const d of deliverablesOf(n, connected.has(n.name))) {
      const holder = owner.get(d.name);
      if (holder && holder.type === INTAKE && n.type === INTAKE) continue; // 多个进件由「只能有一个进件」那条规则报，这里不报成任务单重名
      if (holder) add(n, `${atOf(n)}的交付物「${d.name}」和「${holder.name}」的重名——交付物名称在整条流程里要唯一，改一个`);
      else owner.set(d.name, n);
    }
  }
  // 点名接收的东西必须有人交付；不带工具的 Agent 读不了文件类产物
  const checkPicks = (n: WorkflowNode, raw: unknown, key: string, noTools: boolean) => {
    const at = atOf(n);
    (Array.isArray(raw) ? raw : []).forEach((x, k) => {
      const name = text(x);
      const where = `${at}.parameters.${key}[${k}]`;
      if (!name) { add(n, `${where} 须为交付物名称字符串`); return; }
      const from = owner.get(name);
      if (!from) add(n, `${where}「${name}」没有节点交付——先让上游在「交付的产物」里声明它`);
      else if (from === n) add(n, `${where}「${name}」是本节点自己交付的，不能在这里选`);
      else if (noTools && from.type === AGENT_NODE && agentSpecOf(from).delivers.some(d => d.name === name && d.kind === 'file')) {
        add(n, `${where}「${name}」是文件类产物，不带工具的 Agent 读不了——把工作方式改成只读/可改工作区，或不选它`);
      }
    });
  };
  for (const n of nodes) {
    const p = (n.parameters ?? {}) as Record<string, unknown>;
    const at = atOf(n);
    if (n.type === AGENT_NODE) {
      if (!text(p.instruction)) add(n, `${at} 还没写本步任务（parameters.instruction）`);
      if (!text(p.modelRef)) add(n, `${at} 的 Agent 还没选模型（parameters.modelRef）`);
      if (p.harness !== undefined && p.harness !== 'pi') add(n, `${at}.parameters.harness 本阶段只支持 pi`);
      if (p.access !== undefined && !(AGENT_ACCESS as readonly string[]).includes(p.access as string)) {
        add(n, `${at}.parameters.access 只能是 none（不带工具）、read（只读）或 write（可改工作区）`);
      }
      // 运行上限（规则与人话见 limits.ts，与卡上那一份是同一份）
      if (p.limits !== undefined) for (const problem of limitsProblems(p.limits)) add(n, `${at}.parameters.limits ${problem}`);
      if (!Array.isArray(p.delivers) || p.delivers.length === 0) {
        add(n, `${at} 还没声明要交付的产物（parameters.delivers 至少一项：名称＋类型 doc/file/log）`);
      }
      (Array.isArray(p.delivers) ? p.delivers : []).forEach((d, k) => {
        const kind = (d as Record<string, unknown> | null)?.kind;
        if (!d || typeof d !== 'object' || !text((d as Record<string, unknown>).name)) add(n, `${at}.parameters.delivers[${k}] 缺名称`);
        else if (!(DELIVER_KINDS as readonly string[]).includes(kind as string)) add(n, `${at}.parameters.delivers[${k}]「${text((d as Record<string, unknown>).name)}」的类型只能是 doc（文档）、file（文件）或 log（命令输出）`);
      });
      if (Array.isArray(p.mcps) && p.mcps.length && agentSpecOf(n).access !== 'none') {
        add(n, `${at} 选了 MCP，但 MCP 只在「不带工具」时可用——把 access 改成 none，或去掉 mcps`);
      }
      checkPicks(n, p.receives, 'receives', agentSpecOf(n).access === 'none');
      if (p.materials !== undefined && !Array.isArray(p.materials)) add(n, `${at}.parameters.materials 须为材料名数组`);
      const matSeen = new Set<string>();
      (Array.isArray(p.materials) ? p.materials : []).forEach((x, k) => {
        const name = text(x);
        if (!name) add(n, `${at}.parameters.materials[${k}] 须为材料名称字符串`);
        else if (name === TASK_SHEET_ARTIFACT) add(n, `${at}.parameters.materials[${k}]「${TASK_SHEET_ARTIFACT}」是任务自带的产物——到「接收的产物」里勾它`);
        else if (matSeen.has(name)) add(n, `${at}.parameters.materials[${k}]「${name}」重复了`);
        else matSeen.add(name);
      });
    } else if (n.type === SCRIPT_NODE) {
      if (!text(p.command)) add(n, `${at} 还没选命令（parameters.command 填项目登记的命令名）`);
      const outs = declaredOutlets(n);
      if (!outs || outs.length !== 2 || outs[0].kind !== 'flow' || outs[1].kind !== 'reject') {
        add(n, `${at} 是脚本节点，必须声明两个出口：第 1 个传递（通过）、第 2 个驳回（失败），如 ["flow:通过","reject:失败"]`);
      }
    } else if (n.type === HUMAN_NODE && connected.has(n.name)) {
      const outs = declaredOutlets(n);
      if (!outs || outs.length !== 2 || outs[0].kind !== 'flow' || outs[1].kind !== 'reject') {
        add(n, `${at} 是人工节点，接进流程后必须声明两个出口：通过（传递）和打回（驳回），如 ["flow:通过","reject:打回"]`);
      }
      checkPicks(n, p.views, 'views', false);
    }
  }
  return issues;
}

/** 沿非驳回的边，from 能否走到 target */
function walksBack(adj: Map<string, { dst: string; reject: boolean }[]>, from: string, target: string): boolean {
  const seen = new Set<string>([from]);
  const queue = [from];
  while (queue.length) {
    const cur = queue.shift()!;
    for (const e of adj.get(cur) ?? []) {
      if (e.reject || seen.has(e.dst)) continue;
      if (e.dst === target) return true;
      seen.add(e.dst);
      queue.push(e.dst);
    }
  }
  return false;
}

/**
 * 一次收集全部问题（人话＋结构化位置）；通过 = []。parseWorkflowDoc、保存与 /validate、画布共用这一份规则。
 * 消息一律以 nodes[k]（名字）… 或 connections["源"].main[i][j]… 开头，点名目标时目标名放在第一个「」里——
 * Agent 自纠靠这个约定；画布改用每条问题带的 where 定位，不再解析消息文字。
 */
function collectIssues(raw: unknown): WorkflowIssue[] {
  const issues: WorkflowIssue[] = [];
  const plain = (message: string): WorkflowIssue => ({ message, where: {} });
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return [plain('工作流文档须为 JSON 对象')];
  const o = raw as Record<string, unknown>;
  for (const f of ['name', 'nodes', 'connections'] as const) {
    if (o[f] === undefined) issues.push(plain(`顶层缺必填字段 ${f}（合同见 workflows/SCHEMA.md）`));
  }
  if (issues.length) return issues; // 顶层都不全，后面的检查无从谈起
  if (typeof o.name !== 'string' || !o.name.trim()) issues.push(plain('顶层 name 须为非空字符串'));
  if (!Array.isArray(o.nodes) || o.nodes.length === 0) {
    issues.push(plain('nodes 须为非空数组'));
    return issues;
  }

  const names = new Set<string>();
  const sticky = new Set<string>();
  const typeOf = new Map<string, string>();
  const nodeByName = new Map<string, WorkflowNode>();
  let broken = false; // 结构坏（节点自身不合法）：连线检查全靠节点表，等修好再看
  (o.nodes as unknown[]).forEach((n, i) => {
    const label = (n as { name?: unknown } | null)?.name;
    const at = `nodes[${i}]（${String(label ?? '?')}）`;
    // 节点级问题都指向它自己；name 不是非空字符串时画布上没法按名字找，就不标
    const atNode = (message: string) => issues.push({ message, where: typeof label === 'string' && label !== '' ? { node: label } : {} });
    if (n === null || typeof n !== 'object') {
      atNode(`${at} 须为对象`);
      broken = true;
      return;
    }
    const missing = (['name', 'type', 'typeVersion', 'position', 'parameters'] as const).filter(f => (n as Record<string, unknown>)[f] === undefined);
    if (missing.length) {
      for (const f of missing) atNode(`${at} 缺必填字段 ${f}`);
      broken = true;
      return;
    }
    const nn = n as unknown as WorkflowNode;
    if (typeof nn.name !== 'string' || !nn.name.trim()) {
      atNode(`${at}.name 须为非空字符串`);
      broken = true;
      return;
    }
    if (names.has(nn.name)) {
      atNode(`节点 name 重复：「${nn.name}」——name 是 connections 的键，必须全局唯一`);
      broken = true;
      return;
    }
    names.add(nn.name);
    if (typeof nn.type !== 'string' || !(nn.type in NODE_TYPES)) {
      atNode(`${at}.type 非法：「${String(nn.type)}」——合法类型见 workflows/SCHEMA.md 类型表`);
      broken = true;
      return;
    }
    typeOf.set(nn.name, nn.type);
    if (nn.type === STICKY) sticky.add(nn.name);
    if (typeof nn.typeVersion !== 'number' || !Number.isInteger(nn.typeVersion)) atNode(`${at}.typeVersion 须为整数`);
    const pos = nn.position;
    if (!Array.isArray(pos) || pos.length !== 2 || typeof pos[0] !== 'number' || typeof pos[1] !== 'number') {
      atNode(`${at}.position 须为 [x, y] 两个数字（画布像素，y 向下）`);
    }
    if (nn.parameters === null || typeof nn.parameters !== 'object' || Array.isArray(nn.parameters)) {
      atNode(`${at}.parameters 须为对象（无参数写 {}）`);
      broken = true;
      return;
    }
    nodeByName.set(nn.name, nn);
    issues.push(...outletIssues(nn, i));
  });
  if (broken) return issues;
  issues.push(...pipelineIssues((o.nodes as unknown[]).filter(n => n && typeof n === 'object') as WorkflowNode[], edgeNames(o)));

  if (o.connections === null || typeof o.connections !== 'object' || Array.isArray(o.connections)) {
    issues.push(plain('connections 须为对象（无连接写 {}）'));
    return issues;
  }
  const edges: { src: string; dst: string; oi: number; ci: number; kind: EdgeKind | null }[] = [];
  for (const [src, byType] of Object.entries(o.connections as Record<string, unknown>)) {
    // 源头级问题：标源节点（outletsFrom：从该出口起的出边全部标红）；边级问题：标那一条（消息里点名了目标就带上）
    const atSource = (message: string, outletsFrom?: number) =>
      issues.push({ message, where: { node: src, ...(outletsFrom !== undefined ? { outletsFrom } : {}) } });
    if (!names.has(src)) {
      atSource(`connections 源节点不存在：「${src}」——键必须是 nodes[].name`);
      continue;
    }
    if (sticky.has(src)) {
      atSource(`便签「${src}」不得作为连接源（note 永不参与连接）`);
      continue;
    }
    if (byType === null || typeof byType !== 'object' || Array.isArray(byType)) {
      atSource(`connections["${src}"] 须为对象（如 {"main": [[…]]}）`);
      continue;
    }
    // 多出口下标语义锁：出口 ≥1 的出边必须由 parameters.outputs 显式声明（下标=语义，不声明不认）
    const node = nodeByName.get(src)!;
    const declared = declaredOutlets(node);
    const outputsUsed = (byType as Record<string, unknown>).main;
    const maxIdx = Array.isArray(outputsUsed) ? outputsUsed.length - 1 : -1;
    if (maxIdx >= 1 && !declared) {
      atSource(`connections["${src}"].main 用到出口 ≥1 但节点未声明 parameters.outputs——多出口语义必须显式声明（下标 0..n 逐一命名，如 ["flow:通过","flow:冲突恢复"]）`, 1);
    }
    if (declared && maxIdx >= declared.length) {
      atSource(`connections["${src}"].main[${maxIdx}] 超出 outputs 声明长度（${declared.length}，声明为 ${JSON.stringify(node.parameters.outputs)}）——先在 parameters.outputs 补齐下标语义`, maxIdx);
    }
    // 这条边源头出口的类型：声明了听声明的；没声明时出口 0 恒为传递（进件=触发），出口 ≥1 上面已报错
    const kindAt = (oi: number): EdgeKind | null =>
      declared ? (declared[oi]?.kind ?? null) : oi === 0 ? (node.type === INTAKE ? 'trigger' : 'flow') : null;
    for (const [type, outputs] of Object.entries(byType as Record<string, unknown>)) {
      if (type !== 'main') {
        atSource(`connections["${src}"].${type} 输出类型非法——当前仅支持 "main"`);
        continue;
      }
      if (!Array.isArray(outputs)) {
        atSource(`connections["${src}"].main 须为数组（下标=出口编号，0 起）`);
        continue;
      }
      outputs.forEach((targets, oi) => {
        const at = `connections["${src}"].main[${oi}]`;
        if (targets !== null && !Array.isArray(targets)) {
          atSource(`${at} 须为数组或 null（该出口未接）`, oi);
          return;
        }
        const list = (targets ?? []) as unknown[];
        if (list.length > 1) {
          atSource(`${at} 连了 ${list.length} 根线——引擎目前只走第一根，一个出口只能连一个工位`, oi);
        }
        const kind = kindAt(oi);
        list.forEach((c, ci) => {
          const cc = c as Record<string, unknown>;
          const atEdge = (message: string, target?: string) => issues.push({ message, where: { node: src, edge: { source: src, outlet: oi, target } } });
          const where = `${at}[${ci}]`;
          if (cc === null || typeof cc !== 'object' || typeof cc.node !== 'string') {
            atEdge(`${where} 须为 {node, type, index} 对象`);
            return;
          }
          if (!names.has(cc.node)) {
            atEdge(`${where}.node 引用不存在的节点：「${String(cc.node)}」——目标必须在 nodes[] 里`, cc.node);
            return;
          }
          if (sticky.has(cc.node)) {
            atEdge(`${where}.node 指向便签「${String(cc.node)}」——note 永不参与连接`, cc.node);
            return;
          }
          if (cc.node === src) {
            atEdge(`${where}.node 自环（「${src}」→自己）：工位不得连回自己，冲突恢复走整合工位中转`, src);
            return;
          }
          if (typeOf.get(cc.node) === INTAKE) {
            atEdge(`${where}.node 指向进件「${String(cc.node)}」不合法：进件是唯一入口（entryStation 恰 1 个无入边 intake），任何边不得指回进件`, cc.node);
            return;
          }
          if (typeOf.get(src) === MERGE_GATE && oi === 0 && typeOf.get(cc.node) !== 'hardesk.station.done') {
            atEdge(`${where} 合并闸出口 0 只能指向完成工位：合并成功后任务已结束，不再启动 Agent`);
            return;
          }
          if (typeOf.get(src) === MERGE_GATE && oi >= 1 && typeOf.get(cc.node) !== INTEGRATOR) {
            atEdge(`${where} 合并闸出口 ≥1 是冲突恢复边，必须指向整合工位（hardesk.station.integrator），收到「${String(cc.node)}」——先落 integrator 节点再连线`, cc.node);
            return;
          }
          if (kind === 'approve' && !APPROVE_TARGETS.has(typeOf.get(cc.node) ?? '')) {
            atEdge(`${where} 指向「${String(cc.node)}」，审批边只能指向人审闸（拆解闸）或人审节点`, cc.node);
          }
          if (cc.type !== undefined && cc.type !== 'main') atEdge(`${where}.type 非法——当前仅 "main"`);
          if (cc.index !== undefined && (!Number.isInteger(cc.index) || (cc.index as number) < 0)) atEdge(`${where}.index 须为 ≥0 整数`);
          edges.push({ src, dst: cc.node, oi, ci, kind });
        });
      });
    }
  }
  // 接进流程的手搭节点，出口不许悬空（2026-12-04 浏览器验收踩到：画布报「校验通过」，任务跑到那一步
  // 才停下说「出口没有连到任何节点」）。脚本／人工的两个出口、Agent 的每个出口（没声明的算一个传递出口）都要连出去。
  const wired = new Set(edges.map(e => `${e.src}#${e.oi}`));
  const inFlow = new Set(edges.flatMap(e => [e.src, e.dst]));
  for (const n of (o.nodes as unknown[]).filter(x => x && typeof x === 'object') as WorkflowNode[]) {
    if (!inFlow.has(n.name)) continue;
    const why = n.type === SCRIPT_NODE ? '脚本节点的通过、失败两个出口都要连出去（失败连到要返工的节点）'
      : n.type === HUMAN_NODE ? '人工节点的通过、打回两个出口都要连出去（打回连到要返工的节点）'
        : n.type === AGENT_NODE ? 'Agent 交付时选了它就无处可去——每个出口都要连到下一个节点' : null;
    if (!why) continue;
    const outs = declaredOutlets(n) ?? [{ kind: 'flow' as EdgeKind, label: null }];
    outs.forEach((out, oi) => {
      if (wired.has(`${n.name}#${oi}`)) return;
      const name = out.label ?? (out.kind === 'reject' ? '打回' : '完成');
      issues.push({ message: `nodes[${(o.nodes as unknown[]).indexOf(n)}]（${n.name}）的「${name}」出口没有连线——${why}`, where: { node: n.name } });
    });
  }
  // 驳回边必须真的往回走：沿非驳回的边，目标要能走回源（照 n8n 不禁环，但「驳回」这个名字要求它是回边）
  const adj = new Map<string, { dst: string; reject: boolean }[]>();
  for (const e of edges) {
    if (!adj.has(e.src)) adj.set(e.src, []);
    adj.get(e.src)!.push({ dst: e.dst, reject: e.kind === 'reject' });
  }
  for (const e of edges) {
    if (e.kind === 'reject' && !walksBack(adj, e.dst, e.src)) {
      issues.push({
        message: `connections["${e.src}"].main[${e.oi}][${e.ci}] 是驳回边，但「${e.dst}」沿连线走不回「${e.src}」——驳回边必须真的往回走（目标要是上游）`,
        where: { node: e.src, edge: { source: e.src, outlet: e.oi, target: e.dst } },
      });
    }
  }
  return issues;
}

/** 一次收集全部问题的消息；通过 = []。 */
export function collectWorkflowIssues(raw: unknown): string[] {
  return collectIssues(raw).map(issue => issue.message);
}

/** 校验的结构化入口：通过=类型化文档；不通过=问题清单（每条带消息与画布定位用的位置）。 */
export function validateWorkflowDoc(raw: unknown): { ok: true; doc: WorkflowDoc } | { ok: false; issues: WorkflowIssue[] } {
  const issues = collectIssues(raw);
  if (issues.length) return { ok: false, issues };
  const o = raw as Record<string, unknown>;
  return {
    ok: true,
    doc: {
      name: o.name as string,
      ...(typeof o.description === 'string' ? { description: o.description } : {}),
      nodes: o.nodes as unknown as WorkflowNode[],
      connections: o.connections as WorkflowConnections,
      ...(o.settings && typeof o.settings === 'object' ? { settings: o.settings as Record<string, unknown> } : {}),
    },
  };
}

/** 解析+校验工作流文档。通过返回强类型 doc；不通过 throw Error（第一条人话+路径）——引擎加载与写入口沿用「取第一条」 */
export function parseWorkflowDoc(raw: unknown): WorkflowDoc {
  const result = validateWorkflowDoc(raw);
  if (!result.ok) throw new Error(result.issues[0]!.message);
  return result.doc;
}

/** 派生每个节点的出口类型表（后端算，前端只读——避免前后端各抄一份解析漂移）。要求 doc 已过校验 */
export function edgeKindsOf(doc: WorkflowDoc): EdgeKinds {
  const out: EdgeKinds = {};
  for (const n of doc.nodes) {
    if (n.type === STICKY) continue;
    const declared = declaredOutlets(n);
    out[n.name] = declared
      ? Object.fromEntries(declared.map((x, i) => [String(i), x]))
      : { '0': { kind: n.type === INTAKE ? 'trigger' : 'flow', label: null } };
  }
  return out;
}

/** 画布读取用（2026-12-04）：文件不合法也要能打开来修——否则坏流程从页签里消失，人既看不见也改不了。
 *  「画得出来」才返回：JSON 对象、nodes 非空且每个都是带字符串 name（不重复）和 type 的对象、connections 形状完好；
 *  节点缺坐标/参数的补上缺省，保证画布渲染不炸。合法文档或画不出来的都返回 null。 */
export function repairableWorkflowView(raw: unknown): { doc: WorkflowDoc; issues: string[] } | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (!Array.isArray(o.nodes) || !o.nodes.length) return null;
  if (!o.nodes.every(n => !!n && typeof n === 'object' && !Array.isArray(n) && typeof (n as { name?: unknown }).name === 'string' && typeof (n as { type?: unknown }).type === 'string')) return null;
  const names = new Set((o.nodes as { name: string }[]).map(n => n.name));
  if (names.size !== o.nodes.length) return null;
  const shapeOk = (outs: unknown) => Array.isArray(outs) && outs.every(t => t === null || (Array.isArray(t) && t.every(c => !!c && typeof c === 'object' && typeof (c as { node?: unknown }).node === 'string')));
  if (o.connections !== undefined) {
    if (!o.connections || typeof o.connections !== 'object' || Array.isArray(o.connections)) return null;
    const byName = o.connections as Record<string, Record<string, unknown>>;
    if (!Object.values(byName).every(byType => !!byType && typeof byType === 'object' && !Array.isArray(byType) && Object.values(byType).every(shapeOk))) return null;
    // 悬空引用（线连到了不存在的节点）画不出来：人在画布上看不见这条线，也就删不掉——不算画得出来，照旧报错
    for (const [src, byType] of Object.entries(byName)) {
      if (!names.has(src)) return null;
      for (const outs of Object.values(byType)) for (const targets of outs as unknown[][]) for (const c of targets ?? []) {
        if (!names.has((c as { node: string }).node)) return null;
      }
    }
  }
  const issues = collectWorkflowIssues(raw);
  if (!issues.length) return null;
  const pair = (p: unknown): [number, number] =>
    Array.isArray(p) && p.length === 2 && typeof p[0] === 'number' && typeof p[1] === 'number' ? [p[0], p[1]] : [0, 0];
  const file = typeof o.name === 'string' && o.name ? o.name : '';
  return {
    issues,
    doc: {
      name: file,
      ...(typeof o.description === 'string' ? { description: o.description } : {}),
      nodes: (o.nodes as Record<string, unknown>[]).map(n => {
        const parameters = n.parameters && typeof n.parameters === 'object' && !Array.isArray(n.parameters) ? n.parameters as Record<string, unknown> : {};
        return { ...(n as unknown as WorkflowNode), typeVersion: typeof n.typeVersion === 'number' ? n.typeVersion : 1, position: pair(n.position), parameters };
      }),
      connections: (o.connections ?? {}) as WorkflowConnections,
      ...(o.settings && typeof o.settings === 'object' && !Array.isArray(o.settings) ? { settings: o.settings as Record<string, unknown> } : {}),
    },
  };
}

// —— 批 D 保存守卫（2026-11-25）：在途单还停着的工位，这次保存不许让它消失 ————————————
// 画布保存（REST PUT /api/workflow 与 tRPC putWorkflow 两轨同源）在合同校验之后、落盘之前
// 比对旧档与本次文档：在途任务（非终态）station 指着、旧档有而新档没有的工位 = 这次编辑删了它
// 或改了名，server authoritative 拦下指路。引擎读的是当前文档，边与节点一并改好的重命名/改线
// 本身安全——守卫只认「在途单还引用着的节点名」这一件事；旧档出口接线不在守卫范围。

/** 在途单的工位引用（调用方按管线文件名筛好：tasks.workflow ?? 'dev' === 文件名、status 非终态、station 非空） */
export interface StationRef {
  taskId: string;
  station: string;
}

function idList(ids: string[]): string {
  return ids.length <= 3 ? ids.join('、') : `${ids.slice(0, 3).join('、')} 等 ${ids.length} 张`;
}

/**
 * 保存守卫（纯函数，REST/tRPC 两轨同源）：返回人话列表（空=放行）。
 * 拦的只有一件事：在途单 station 指着、旧档有而新档没有的工位名（删除或改名都算）。
 * 旧档就没有的引用是既有孤儿，与本次编辑无关 → 放行（不替历史买单）；旧档读不了（null）无从比对，同样放行。
 * 消息把涉事工位名放第一个「」（画布按此定位），并点名在途单短号。
 */
export function collectStationBreakIssues(refs: readonly StationRef[], oldRaw: unknown, next: WorkflowDoc): string[] {
  if (refs.length === 0) return [];
  let oldNames = new Set<string>();
  if (oldRaw !== null && typeof oldRaw === 'object' && !Array.isArray(oldRaw)) {
    const nodes = (oldRaw as Record<string, unknown>).nodes;
    if (Array.isArray(nodes)) {
      for (const n of nodes) {
        if (n !== null && typeof n === 'object' && typeof (n as Record<string, unknown>).name === 'string') {
          oldNames.add((n as Record<string, unknown>).name as string);
        }
      }
    }
  }
  const newNames = new Set(next.nodes.map(n => n.name));
  const gone = new Map<string, string[]>(); // 工位名 → 在途单 id 全表
  for (const r of refs) {
    if (oldNames.has(r.station) && !newNames.has(r.station)) {
      gone.set(r.station, [...(gone.get(r.station) ?? []), `#${r.taskId.slice(0, 8)}`]);
    }
  }
  const issues: string[] = [];
  for (const [name, ids] of gone) {
    issues.push(`工位「${name}」在这份保存里不见了（删除或改名），但有 ${ids.length} 张在途单还停在它上面（${idList(ids)}）——先恢复该工位（或改回原名），或让在途单走完/废弃后再保存`);
  }
  return issues;
}

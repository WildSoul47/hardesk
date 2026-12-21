// Agent 定义（前后端共用，不依赖 zod：画布上的流程合同要在浏览器里本地跑）。
// 规格见 docs/agent-definition/02-agent.md、03-model-harness-mode-tools.md：
// Agent 是一份可复用、带版本的配置——十三个字段，把模型、系统提示词、工具、MCP、技能打包在一起。
// 「你是谁」写在 Agent 的 system 里；「这次要做什么」不写在 Agent 里，写在节点上（本步任务 instruction）。
// 约束同 shared/schemas/common.ts：不碰 Node 与浏览器 API。Zod 入口在同目录的 agentDefinition.ts。
import { limitsProblems, readLimits, type RunLimits } from './limits.js';
import type { SkillMode } from './skills.js';

/** 行为档（mode，Hardesk 独有）：这个 Agent 被允许干到哪一步；同时是工具预设的主旋钮 */
export const AGENT_MODES = ['auto', 'plan', 'ask', 'implement'] as const;
export type AgentMode = (typeof AGENT_MODES)[number];

/** 执行器（harness，Hardesk 独有）的取值 */
export const AGENT_HARNESSES = ['pi', 'dsh'] as const;
export type AgentHarness = (typeof AGENT_HARNESSES)[number];

/** 内置工具集里的工具名（Hardesk 自己起，不抄执行器的名字；运行时再映射到执行器的工具） */
export const BUILTIN_TOOLS = ['read', 'search', 'list', 'write', 'edit', 'bash'] as const;
export type BuiltinTool = (typeof BUILTIN_TOOLS)[number];
/** 会改到工作区的三个；行为档 plan／ask 的预设不开它们 */
export const WRITE_TOOLS: readonly string[] = ['write', 'edit', 'bash'];
/** Hardesk 的内置工具名 → 执行器 Pi 的工具名（Pi 公开 CLI 的 --tools 白名单用 Pi 的名字）。
 *  一个 Hardesk 工具可以对应 Pi 的几个：list（列目录／找文件）＝Pi 的 ls 与 find 两个。 */
export const PI_TOOL_NAMES: Record<BuiltinTool, readonly string[]> = { read: ['read'], search: ['grep'], list: ['ls', 'find'], write: ['write'], edit: ['edit'], bash: ['bash'] };

/** 工具的权限策略（同智谱）：自动执行，或每次先问人 */
export const PERMISSION_POLICIES = ['always_allow', 'always_ask'] as const;
export type PermissionPolicy = (typeof PERMISSION_POLICIES)[number];

export interface ToolConfig { name: string; enabled?: boolean; permission_policy?: { type: PermissionPolicy } }
/** 自定义工具（规格 03 §4）：模型发起结构化调用，宿主（人）执行后把结果交回，会话继续——所以它总会停下等人回传 */
export interface CustomToolEntry {
  type: 'custom';
  name: string; // 1–128 字符，不得以 mcp__ 开头，同一 Agent 内不重名
  description: string; // 1–4096 字符
  input_schema: Record<string, unknown>; // 必须是含 properties 的 object
}
/** 工具条目：内置工具集（预设由行为档推出，configs 只在要改缺省时写）、引用项目里登记的一台 MCP、或自定义工具 */
export type ToolEntry =
  | { type: 'builtin'; configs: ToolConfig[] }
  | { type: 'mcp'; server: string; configs: ToolConfig[] }
  | CustomToolEntry;

/** 技能挂载：id 指向项目技能库里的一个技能；version 省略＝跟随最新；mode 省略＝钉住 */
export interface SkillMount { id: string; version?: string; mode?: SkillMode }
/** 记忆库挂载：库本身是项目资源（丙档），Agent 上只写挂载 */
export interface MemoryMount { store: string; access: 'read_only' | 'read_write'; instructions?: string }

export interface AgentModel { id: string; effort?: string; params?: Record<string, unknown> }

/** Agent 定义——十三个字段 */
export interface AgentDefinition {
  id: string;                       // 稳定身份，引用用它；＝文件名 agents/<id>.json
  name: string;                     // 显示名
  description: string;
  metadata: Record<string, unknown>;
  model: AgentModel;                // { id, effort, params }：id 是开放字符串，须绑到项目里唯一的供应商
  harness: AgentHarness;
  mode: AgentMode;
  tools: ToolEntry[];               // 三类条目都在这一个数组里（内置工具集／MCP／自定义工具）
  system: string;                   // 系统提示词：你是谁、怎么做事
  skills: SkillMount[];
  memory: MemoryMount[];
  limits: RunLimits;                // 预算、重试
  version: number;                  // 从 1 起，内容真变了才 +1
}

/** 节点引用 Agent 的三种写法（docs/agent-definition/02-agent.md 第六节） */
/** 内联：本节点自己带一份完整定义，匿名，不进库、没有版本；name 缺省取节点名 */
export type AgentInline = Omit<AgentDefinition, 'id' | 'version' | 'name'> & { type: 'inline'; name?: string };
/** 引用：用库里的一份；不写 version＝跟随最新 */
export interface AgentRef { type: 'agent'; id: string; version?: number }
/** 引用并覆盖：在不改库的前提下给本节点换几个字段——写出来的字段整体替换（不是深合并） */
export type AgentOverride = { type: 'agent_with_overrides'; id: string; version?: number } & Partial<Omit<AgentDefinition, 'id' | 'version'>>;
export type AgentReference = AgentInline | AgentRef | AgentOverride;

/** id 的写法：小写字母、数字、连字符，以字母或数字开头，最长 64 */
export const AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const AGENT_ID_RULE = 'id 只能用小写字母、数字、连字符，以字母或数字开头，最长 64 个字符';

export function isAgentId(value: unknown): value is string {
  return typeof value === 'string' && AGENT_ID_PATTERN.test(value);
}

/** 定义里那条内置工具集条目；没写＝不带工具 */
export function builtinEntryOf(agent: Pick<AgentDefinition, 'tools'>): Extract<ToolEntry, { type: 'builtin' }> | undefined {
  return agent.tools.find((t): t is Extract<ToolEntry, { type: 'builtin' }> => t.type === 'builtin');
}

/** 行为档推出的工具预设：auto／implement＝读写都开；plan／ask＝只读（不开会改工作区的三个） */
export function presetBuiltinTools(mode: AgentMode): BuiltinTool[] {
  return BUILTIN_TOOLS.filter(tool => mode === 'auto' || mode === 'implement' || !WRITE_TOOLS.includes(tool));
}

/** 这个 Agent 能不能改工作区：带了内置工具集，行为档是 auto 或 implement，且逐工具开关没把写工具全关掉。
 *  审批（always_ask）不算关——人批准后就能用。能改的 Agent 完成一步后，引擎替它提交改动，并自动多交一份「本步改动」给下游。 */
export function agentWritesWorkspace(agent: Pick<AgentDefinition, 'tools' | 'mode'>): boolean {
  const entry = builtinEntryOf(agent);
  if (!entry) return false;
  const off = new Set((entry.configs ?? []).filter(c => c.enabled === false).map(c => c.name));
  return presetBuiltinTools(agent.mode).some(tool => WRITE_TOOLS.includes(tool) && !off.has(tool));
}

export interface BuiltinToolConfig { name: string; enabled?: boolean; permission_policy?: { type: PermissionPolicy } }

/** 这个 Agent 这次实际能用的内置工具：行为档先出预设，再按 tools 里内置条目的 configs 逐工具改——
 *  enabled: false 的拿掉；permission_policy 是 always_ask 的这次不放行（列进 withheld，等人批准后
 *  这次放行那一个：grantedTool）。返回的是 Hardesk 的工具名；给执行器时用 PI_TOOL_NAMES 换成 Pi 的名字。 */
export function effectiveBuiltinTools(agent: Pick<AgentDefinition, 'tools' | 'mode'>, grantedTool?: string | null): { allowed: BuiltinTool[]; withheld: BuiltinTool[] } {
  const entry = builtinEntryOf(agent);
  if (!entry) return { allowed: [], withheld: [] };
  const configs = new Map((entry.configs ?? []).map(c => [c.name, c]));
  const allowed: BuiltinTool[] = [];
  const withheld: BuiltinTool[] = [];
  for (const tool of presetBuiltinTools(agent.mode)) {
    const cfg = configs.get(tool);
    if (cfg?.enabled === false) continue;
    if (cfg?.permission_policy?.type === 'always_ask' && grantedTool !== tool) { withheld.push(tool); continue; }
    allowed.push(tool);
  }
  return { allowed, withheld };
}

/** 引用并覆盖：写出来的字段整体替换，没写的跟随库里的；只作用于本节点 */
export function applyAgentOverrides(base: AgentDefinition, overrides: Omit<AgentOverride, 'type' | 'id' | 'version'>): AgentDefinition {
  const out: AgentDefinition = { ...base };
  for (const key of Object.keys(overrides) as (keyof typeof overrides)[]) {
    const value = overrides[key];
    if (value === undefined) continue;
    (out as unknown as Record<string, unknown>)[key] = value;
  }
  return out;
}

/** 定义的内容键（不看 version）：按键名排序后的稳定 JSON——键的书写顺序不算差异。
 *  版本要不要 +1、文件和快照对不对得上，都比它 */
export function agentContentKey(agent: AgentDefinition): string {
  const content: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(agent)) if (key !== 'version') content[key] = value;
  return stableJson(content, new Set());
}

/** 两份定义的内容是否相同（不看 version） */
export function sameAgentContent(a: AgentDefinition, b: AgentDefinition): boolean {
  return agentContentKey(a) === agentContentKey(b);
}

/** Agent 挂的 MCP 登记 id（按 tools 里的条目顺序） */
export function agentMcpServers(agent: Pick<AgentDefinition, 'tools'>): string[] {
  return agent.tools.filter((t): t is Extract<ToolEntry, { type: 'mcp' }> => t.type === 'mcp').map(t => t.server);
}

/** Agent 定义里的自定义工具（按 tools 里的条目顺序） */
export function customToolsOf(agent: Pick<AgentDefinition, 'tools'>): CustomToolEntry[] {
  return agent.tools.filter((t): t is CustomToolEntry => t.type === 'custom');
}

/** 自定义工具条目的内容规则（同智谱原文）：name 1–128 字符且不以 mcp__ 开头、同一 Agent 内不重名；description 1–4096 字符；
 *  input_schema 须为含 properties 的 object。返回人话问题列表（空＝没问题）。 */
export function customToolProblems(tools: unknown, at: string): string[] {
  const problems: string[] = [];
  const names = new Set<string>();
  if (!Array.isArray(tools)) return problems;
  tools.forEach((raw, i) => {
    if (!raw || typeof raw !== 'object' || (raw as { type?: unknown }).type !== 'custom') return;
    const tool = raw as { name?: unknown; description?: unknown; input_schema?: unknown };
    const where = `${at}tools[${i}]（自定义工具）`;
    const name = tool.name;
    if (typeof name !== 'string' || name.length < 1 || name.length > 128) problems.push(`${where}的 name 须为 1–128 个字符`);
    else if (name.startsWith('mcp__')) problems.push(`${where}的 name「${name}」不能以 mcp__ 开头（那是 MCP 工具的前缀）`);
    else if (names.has(name)) problems.push(`${where}的 name「${name}」与同一 Agent 里的另一个自定义工具重名`);
    else names.add(name);
    if (typeof tool.description !== 'string' || tool.description.length < 1 || tool.description.length > 4096) problems.push(`${where}的 description 须为 1–4096 个字符`);
    const schema = tool.input_schema;
    if (!schema || typeof schema !== 'object' || Array.isArray(schema) || !(schema as { properties?: unknown }).properties || typeof (schema as { properties?: unknown }).properties !== 'object') {
      problems.push(`${where}的 input_schema 须为 object 且带 properties`);
    }
  });
  return problems;
}

const AGENT_DEFINITION_KEYS = ['name', 'description', 'metadata', 'model', 'harness', 'mode', 'tools', 'system', 'skills', 'memory', 'limits'] as const;
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** 从节点参数里读出 Agent 的三种写法。只做形状层的读取与明显错处的指路（不带路径，由调用方加）；
 *  嵌进去的那份定义合不合规格（模型、技能、MCP 在项目里有没有）是保存时的项目级检查的事。
 *  读不出＝ref 为 null，problems 里说清哪里不对。 */
export function readAgentRef(raw: unknown): { ref: AgentReference | null; problems: string[] } {
  const problems: string[] = [];
  if (!isRecord(raw)) return { ref: null, problems: ['parameters.agent 须为对象：内联（type: "inline"）、引用（type: "agent"）或引用并覆盖（type: "agent_with_overrides"）三选一'] };
  const type = str(raw.type);
  if (type === 'agent' || type === 'agent_with_overrides') {
    if (!isAgentId(raw.id)) problems.push(`parameters.agent.id ${AGENT_ID_RULE}`);
    const version = raw.version;
    if (version !== undefined && !(typeof version === 'number' && Number.isInteger(version) && version >= 1)) problems.push('parameters.agent.version 须为正整数（不写＝跟随最新）');
    const base = { type, id: str(raw.id) ?? '', ...(version !== undefined ? { version: version as number } : {}) };
    if (type === 'agent') return { ref: problems.length ? null : (base as unknown as AgentRef), problems };
    const overrides: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (key === 'type' || key === 'id' || key === 'version') continue;
      if (!(AGENT_DEFINITION_KEYS as readonly string[]).includes(key)) problems.push(`parameters.agent.${key} 不是 Agent 的字段——引用并覆盖只能改 Agent 定义里的字段`);
      else overrides[key] = value;
    }
    return { ref: problems.length ? null : ({ ...base, ...overrides } as unknown as AgentOverride), problems };
  }
  if (type === 'inline') {
    const model = isRecord(raw.model) ? raw.model : undefined;
    if (!str(model?.id)) problems.push('内联的 Agent 没选模型（parameters.agent.model.id）');
    if (!(AGENT_HARNESSES as readonly string[]).includes(str(raw.harness) ?? '')) problems.push(`内联的 Agent 没选执行器（parameters.agent.harness 只认 ${AGENT_HARNESSES.join('/')}）`);
    if (!(AGENT_MODES as readonly string[]).includes(str(raw.mode) ?? '')) problems.push(`内联的 Agent 没选行为档（parameters.agent.mode 只认 ${AGENT_MODES.join('/')}）`);
    // 运行上限写错了要点名到那一项（读成形只取合法项，不报就等于静默丢弃）
    if (raw.limits !== undefined) for (const problem of limitsProblems(raw.limits)) problems.push(`parameters.agent.limits ${problem}`);
    const ref: AgentInline = {
      type: 'inline',
      ...(str(raw.name) ? { name: str(raw.name) } : {}),
      description: str(raw.description) ?? '',
      metadata: isRecord(raw.metadata) ? raw.metadata : {},
      model: {
        id: str(model?.id) ?? '',
        ...(str(model?.effort) ? { effort: str(model?.effort) } : {}),
        ...(isRecord(model?.params) ? { params: model!.params as Record<string, unknown> } : {}),
      },
      harness: (str(raw.harness) ?? 'pi') as AgentHarness,
      mode: (str(raw.mode) ?? 'auto') as AgentMode,
      tools: list(raw.tools).filter(isRecord) as unknown as ToolEntry[],
      system: str(raw.system) ?? '',
      skills: list(raw.skills).filter(isRecord) as unknown as SkillMount[],
      memory: list(raw.memory).filter(isRecord) as unknown as MemoryMount[],
      limits: readLimits(raw.limits) ?? {},
    };
    return { ref: problems.length ? null : ref, problems };
  }
  return { ref: null, problems: ['parameters.agent.type 只认 inline（内联）、agent（引用）、agent_with_overrides（引用并覆盖）'] };
}

function stableJson(value: unknown, seen: Set<object>): string {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (seen.has(value as object)) throw new TypeError('Agent 定义里不能有循环引用');
  seen.add(value as object);
  try {
    if (Array.isArray(value)) return `[${value.map(v => stableJson(v, seen)).join(',')}]`;
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj).sort().filter(k => obj[k] !== undefined).map(k => `${JSON.stringify(k)}:${stableJson(obj[k], seen)}`).join(',')}}`;
  } finally {
    seen.delete(value as object);
  }
}

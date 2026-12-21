// 工作流画布 v3（React 版）：n8n 同构数据驱动——文件（workflows/*.json）是唯一真相。
// 编辑能力回归（2026-11-16 平台自编辑第一案）：拖位/便签之外补「连线+放工位」——
// 与 AI 编排官共用同一产道（脏标→保存=整文档写入：tRPC putWorkflow，与 REST PUT /api/workflow 同一服务层，
// 校验器把关；前端只先挡硬锴：禁自环、边禁指进件，其余语义交给保存时的 400 人话）。坐标长节点上（n8n 语义）。
// 画布显示双段回退边和工位状态徽章。组织关系=叠加图层（默认关）。
// 批 A（2026-11-23）：全通道删除（键盘/边上 ✕，带撤销；进件不可删）+ 即时校验（文档脏时防抖调
// tRPC validateWorkflow，出错节点红框/边变红 + 人话条定位；校验器只在后端，前端不抄一份）。
// 未保存改动纪律（2026-11-23 修）：服务器文档只在「不脏」时采纳；保存前核对服务器现况、保存后同步缓存；
// 与服务器分叉交人裁决（覆盖 / 载入服务器版本）；离开（切工作流页签 / 站内跳转 / 关页刷新）先问。
// 批 B（2026-11-24）：类型化连线——边的类型 ≡ 源工位出口的类型（后端派生 edgeKinds，前端只读）。照 n8n：
// 多出口工位每个出口一个圆点＋名字、从哪个出口拉线就是哪种类型；连线按类型上色，几何猜回弧退役；
// 一次校验报全部问题（工位挂问题图标＋顶栏问题下拉）；点线看静态信息卡。
// 批 D（2026-11-25）：改——右侧非模态抽屉（覆盖不挤画布；非打开态收命中区）。工位级：改名（连带 connections
// 引用重写）｜挂卡（引擎只读侦察/设计/整合的挂卡，其余只读展示并明示不生效）｜出口声明（改边类型的唯一入口：
// 出口表改为前端从 parameters.outputs 本地投影，改动即时上画布，语义终审仍在后端校验）｜工位技能（引擎当前
// 只读规划/施工/评审）｜删工位。Agent 定义＝嵌军团页同一份编辑表单，走同一条 saveAgentCard 产道（tRPC putConfig）。
// 便签双击就地编辑（contenteditable）；window.prompt 全退役（添加工位改对话框起名）。工位图标 emoji → SVG。
// 手搭管线（2026-12-04）：调色板加 Agent／脚本／人工三类节点——节点就是 Agent（模型、提示词、技能、MCP、本步任务、
// 收发的产物、出口都写在节点上，没有「卡」这一层，随工作流保存）；放上去直接开抽屉（照 n8n）。工具栏加
// 「新建流程」「提单到此流程」：从空白画布搭一条并提单跑通。停在「等人」的任务在节点上亮黄灯。
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react'
import { createFileRoute, useBlocker } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import {
  BadgeCheck, Ban, Bot, Brain, ChevronDown, FileSearch, Flag, GitMerge, Hammer, Inbox, Loader2 as Loader2Icon, Map as MapIcon,
  Palette, Plus, Puzzle, Repeat, SquareTerminal, Trash2 as Trash2Icon, TriangleAlertIcon, Undo2, User, Workflow as WorkflowIcon, XIcon,
  type LucideIcon,
} from 'lucide-react'
import {
  ReactFlow,
  Controls,
  MiniMap,
  Background,
  BackgroundVariant,
  Handle,
  Position,
  MarkerType,
  BaseEdge,
  EdgeLabelRenderer,
  ReactFlowProvider,
  getSmoothStepPath,
  useReactFlow,
  useUpdateNodeInternals,
  useStore,
  useViewport,
  type Edge,
  type EdgeChange,
  type EdgeProps,
  type EdgeTypes,
  type Node,
  type NodeChange,
  type NodeProps,
  type NodeTypes,
  type Connection,
  type Viewport,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { modelThinkingOf } from '@/lib/thinking'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Badge, badgeVariants } from '@/components/ui/badge'
import { Button, buttonVariants } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { Toaster } from '@/components/ui/sonner'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip'
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { AgentFields } from '@/components/agents/agent-fields'
import { AgentRefPicker, AgentRefSummary, AgentVersionPicker } from '@/components/agents/agent-ref-controls'
import { McpRegisterDialog } from '@/components/agents/mcp-register-dialog'
import { defaultModelIdOf, useAgentOptions, type AgentLibraryEntry } from '@/components/agents/use-agent-options'
import { AgentEditorForm } from '@/components/legion/agent-editor'
import { saveAgentCard } from '@/components/legion/save-agent'
import type { AgentEditPayload } from '@/components/legion/types'
import type { RegisteredCommand } from '@/components/settings/types'
import { useVt } from '@/components/task-action-modal'
import { MaterialsEditor, emptyMaterial, filledMaterials, intakeMaterialRowProblems, type IntakeMaterial } from '@/components/intake-materials'
import { ApiError, toApiError } from '@/lib/api'
import { trpc, useTRPC, type Outputs } from '@/lib/trpc'
import {
  AGENT_HARNESSES,
  AGENT_ID_PATTERN,
  AGENT_ID_RULE,
  AGENT_MODES,
  applyAgentOverrides,
  builtinEntryOf,
  readAgentRef,
  type AgentDefinition,
  type AgentHarness,
  type AgentMode,
  type ToolEntry,
} from '@shared/schemas/agentDef'
import { readLimits } from '@shared/schemas/limits'
import type { AgentPatchInput } from '@shared/schemas/agentDefinition'
import { agentSpecOf, deliverablesOf, parseOutletString, stepChangesName, validateWorkflowDoc, type WorkflowIssue } from '@shared/schemas/workflow'
import { ArPanel } from '@/components/ar-panel'
import { ArConfigDialog } from '@/components/ar-config-dialog'
import { useAuth } from '@/lib/auth'
import { actOnArSession, createArSession, type ArAction, type ArCreate, type ArDocument, type ArSession, type ConnTarget, type EdgeKind, type WorkflowDoc, type WorkflowNodeDoc } from '@/lib/ar'
import { cn } from 'cn'

export const Route = createFileRoute('/flow')({
  component: () => <FlowPage />,
})

// —— 数据面（与 serve 的 n8n 同构文档对齐） ——
type BoardTask = Outputs['board'][number]

/** 收官的单不再点亮节点：已合并／已废弃／已完成（不经合并走到终点），归档的也不算 */
const isSettled = (task: BoardTask) =>
  task.status === 'merged' || task.status === 'abandoned' || task.status === 'completed' || !!task.archivedAt

// —— 工位色板/图标（批 D：emoji → SVG，lucide 单色线性图标随主题色） ——
const STATION_KIND: Record<string, { color: string; icon: LucideIcon }> = {
  intake: { color: '#8a6d3b', icon: Inbox },
  pm: { color: '#2080f0', icon: Brain },
  planner: { color: '#7c29cd', icon: MapIcon },
  implementer: { color: '#18a058', icon: Hammer },
  reviewer: { color: '#d03050', icon: FileSearch },
  designer: { color: '#e0519a', icon: Palette },
  integrator: { color: '#d97706', icon: Puzzle },
  done: { color: '#333', icon: Flag },
  escalated: { color: '#999', icon: Undo2 },
  human: { color: '#999', icon: User },
  // 手搭管线：一个节点一个独立的 Agent（类型色取青绿，与老开发线的角色色区分）
  agent: { color: '#0e9f6e', icon: Bot },
}
const GATE_KIND: Record<string, LucideIcon> = {
  decompose: Ban,
  selfcheck: BadgeCheck,
  rerun: Repeat,
  merge: GitMerge,
  script: SquareTerminal,
}
/** 工位类型 → 图标（StationNode 与抽屉共用；未知类型兜底 Workflow）。
 *  人工节点是两段式的 hardesk.human（没有 sub），按 kind 取 */
function stationIconOf(kind: string, sub: string): LucideIcon {
  if (kind === 'gate') return GATE_KIND[sub] ?? WorkflowIcon
  if (kind === 'human') return STATION_KIND.human.icon
  return STATION_KIND[sub]?.icon ?? WorkflowIcon
}
/** 工位类型 → 类型色（闸门统一中性色） */
function stationColorOf(kind: string, sub: string): string {
  if (kind === 'gate') return 'var(--muted-foreground)'
  if (kind === 'human') return STATION_KIND.human.color
  return STATION_KIND[sub]?.color ?? 'var(--muted-foreground)'
}
const ORG_COLOR: Record<string, string> = {
  reports_to: '#2080f0',
  delegates: '#7c29cd',
  hands_off: '#18a058',
  adversarial: '#d03050',
  vetoes: '#f0a020',
  escalates_to: '#f0a020',
  watches: '#8a6d3b',
  consults: '#999999',
}

type StationData = {
  kind: string
  sub: string
  active: number
  /** 停在本节点等人的任务数（人工签收、交付不齐、连续退回达上限……）——亮黄灯，不转圈 */
  waiting: number
  tasksHere: BoardTask[]
  resolvedCard?: { slug: string; model_ref: string } | null
  /** Agent 节点的显示名（内联 name／引用库里的名字）——盖过节点名画在卡片下面 */
  agentName?: string
  bad?: boolean // 即时校验点名：红框
  outlets?: Outlet[] // 出口表（后端派生）：多个出口/非传递出口画成「名字＋圆点」
  issues?: string[] // 即时校验点名到本工位的问题（照 n8n：挂问题图标，悬停列出）
}
type StickyData = {
  parameters: Record<string, unknown>
  bad?: boolean
  issues?: string[]
}

// —— 类型化连线（批 B）：边的类型 ≡ 源工位出口的类型。类型表由后端派生（GET 附带 edgeKinds），前端只读 ——
type Outlet = { oi: number; kind: EdgeKind; label: string | null }
const INTAKE = 'hardesk.station.intake'
const OVERVIEW_FIT = { maxZoom: 1, padding: 0.16 }
/** 类型 → 色/线型（已批的连线类型表。n8n 的连线没有语义色，这是连线类型学自己需要的） */
const EDGE_STYLE: Record<EdgeKind, { stroke: string; dash?: string }> = {
  flow: { stroke: '#8a93a0' },
  reject: { stroke: '#ae5366' },
  approve: { stroke: '#47846b' },
  trigger: { stroke: '#5b7ea8', dash: '2 5' },
}
const KIND_NAME_KEY: Record<EdgeKind, string> = {
  flow: 'kindFlow',
  reject: 'kindReject',
  approve: 'kindApprove',
  trigger: 'kindTrigger',
}
const kindText = (t: (k: string) => string, kind: EdgeKind) => t(`page.flow.${KIND_NAME_KEY[kind] ?? 'kindFlow'}`)

/** 出口声明文法 "<kind>[:<中文名字>]" 的读法在 shared（parseOutletString，与引擎的 declaredOutlets 是同一份）。
 *  批 D 的出口表读法：GET 附带的派生表优先（批 B 单一真相），本地解析只作编辑覆盖层——见 outletsOf。 */
function declaredStrings(node: WorkflowNodeDoc): string[] | null {
  const out = node.parameters?.outputs
  if (!Array.isArray(out) || !out.every((x) => typeof x === 'string')) return null
  return out as string[]
}
/** Agent 在交付时看到的出口名（与引擎 pipeline.ts outletsOf 的缺省一致：没起名=完成／打回／触发） */
const nameOfOutlet = (entry: string) => {
  const q = parseOutletString(entry)
  return q.label ?? (q.kind === 'reject' ? '打回' : q.kind === 'trigger' ? '触发' : '完成')
}
function outletsOf(doc: WorkflowDoc, nodeName: string, nodeType: string, overlay?: Set<string>): Outlet[] {
  const node = doc.nodes.find((n) => n.name === nodeName)
  const declared = node ? declaredStrings(node) : null
  // 读优先走 GET 附带的派生表（批 B 单一真相，前端不解析磁盘文件）；本地声明解析只作**编辑覆盖层**——
  // 节点进覆盖层（刚改过出口声明/改过名/本地新增）或派生表没有它时才用。同一份声明两种解析文法一致，
  // 结果相同；覆盖层保证抽屉一改，画布即时变，不必等保存后重新 GET。
  if (!overlay?.has(nodeName)) {
    const table = doc.edgeKinds?.[nodeName]
    if (table) {
      return Object.keys(table)
        .map(Number)
        .sort((a, b) => a - b)
        .map((oi) => ({ oi, kind: table[oi].kind as EdgeKind, label: table[oi].label }))
    }
  }
  if (declared) {
    return declared.map((entry, oi) => {
      const q = parseOutletString(entry)
      return { oi, kind: q.kind, label: q.label }
    })
  }
  return [{ oi: 0, kind: nodeType === INTAKE ? 'trigger' : 'flow', label: null }]
}

// —— 出口合同（批 D，抽屉用）：哪些出口存在、kind 可选什么、能不能删。引擎现状为准，不造引擎不会走的出口 ——
const REVIEWER_TYPES = new Set(['hardesk.station.reviewer', 'hardesk.station.designer'])
const MERGE_GATE = 'hardesk.gate.merge'
// 手搭管线三类节点（类型串与后端 workflow.ts 的 NODE_TYPES 同步）
const AGENT_NODE = 'hardesk.station.agent'
const SCRIPT_NODE = 'hardesk.gate.script'
const HUMAN_NODE = 'hardesk.human'
/** 引擎读取 node.parameters.card 的工位（其余类型的挂卡只是旧示例声明，抽屉只读展示） */
const CARD_BINDABLE = new Set(['hardesk.station.scout', 'hardesk.station.designer', 'hardesk.station.integrator'])
/** 引擎读取 node.parameters.skills 的工位（规划/施工/评审） */
const SKILL_STATION_TYPES = new Set(['hardesk.station.planner', 'hardesk.station.implementer', 'hardesk.station.reviewer'])
/** 该类型最多几个出口（评审/设计评审、合并闸、脚本、人工=2；Agent 不设上限——多个出口由 Agent 交付时选；
 *  其余=1——没有假装能执行的多余出口） */
function maxOutletsOf(type: string): number {
  if (type === AGENT_NODE) return Number.POSITIVE_INFINITY
  return REVIEWER_TYPES.has(type) || type === MERGE_GATE || type === SCRIPT_NODE || type === HUMAN_NODE ? 2 : 1
}
/** 新增出口时的缺省声明（评审/设计评审、Agent 第 2 口=驳回；合并闸第 2 口=冲突恢复；脚本第 2 口=失败；
 *  人工第 2 口=打回）。缺省中文名由调用方按当前语言传入（声明字符串会存进工作流文件） */
function defaultOutletString(
  type: string,
  oi: number,
  labels: { reject: string; conflict: string; fail: string; sendBack: string },
): string {
  if (oi === 0) return 'flow'
  if (type === MERGE_GATE) return `flow:${labels.conflict}`
  if (type === SCRIPT_NODE) return `reject:${labels.fail}`
  if (type === HUMAN_NODE) return `reject:${labels.sendBack}`
  return `reject:${labels.reject}`
}
/** 出口 oi 的类型可选集（固定 kind 的出口只给一个——进件恒触发不进这里；合并闸两口都是 flow 固定；
 *  脚本/人工按下标固定：第 1 口传递、第 2 口驳回） */
function outletKindChoices(type: string, oi: number): EdgeKind[] {
  if (type === SCRIPT_NODE || type === HUMAN_NODE) return [oi === 0 ? 'flow' : 'reject']
  if (REVIEWER_TYPES.has(type) && oi === 1) return ['reject']
  if (type === MERGE_GATE) return ['flow']
  if (type === AGENT_NODE) return ['flow', 'reject']
  return ['flow', 'approve']
}

// —— 手搭管线的参数读写：Agent 的三种写法（内联/引用/引用并覆盖）与交付物规则全走 shared
//    （readAgentRef／deliverablesOf／stepChangesName，与引擎、保存检查同一份），画布不再自抄一套 ——
type Deliverable = { name: string; kind: string; from: string; noRead?: boolean }
const DELIVER_KINDS = ['doc', 'file', 'log'] as const
const strList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
const scriptLogName = (node: WorkflowNodeDoc) =>
  (typeof node.parameters.logName === 'string' && node.parameters.logName.trim()) || `${node.name} 日志`

/** 这个 Agent 节点会不会改工作区：内联看它自己的定义，引用库里的按「会」算（shared deliverablesOf 同款），
 *  完成后引擎自动多交一份「本步改动」给下游 */
function nodeWritesWorkspace(node: WorkflowNodeDoc): boolean {
  return deliverablesOf(node, true).some((d) => d.kind === 'diff')
}

/** 内联且不带内置工具集的 Agent 节点＝读不了文件类产物（引用库里的先按读得了算，shared agentReadsFiles 同款） */
function agentNodeNoFileRead(node: WorkflowNodeDoc): boolean {
  const ref = readAgentRef(node.parameters?.agent).ref
  return ref?.type === 'inline' ? builtinEntryOf(ref) === undefined : false
}

/** 流程里各个节点声明交付的产物（「接收的产物」「验收时查看」的候选）。规则就是 shared 的 deliverablesOf——
 *  引擎与保存检查同一份：Agent＝手填的 delivers（会改工作区时另加「本步改动」）；脚本＝运行日志；人工＝打回意见。
 *  文件类产物标出「源 Agent 读不了文件」（内联且不带内置工具集）——选择器据此置灰。 */
function deliverablesInDoc(doc: WorkflowDoc): Deliverable[] {
  const connected = new Set<string>()
  for (const [src, byType] of Object.entries(doc.connections)) {
    connected.add(src)
    for (const outs of Object.values(byType ?? {})) {
      for (const targets of outs ?? []) for (const tg of targets ?? []) connected.add(tg.node)
    }
  }
  const out: Deliverable[] = []
  for (const n of doc.nodes) {
    for (const d of deliverablesOf(n, connected.has(n.name))) {
      out.push({ ...d, from: n.name, ...(d.kind === 'file' && n.type === AGENT_NODE && agentNodeNoFileRead(n) ? { noRead: true } : {}) })
    }
  }
  return out
}

/** Agent 节点画布卡片上的显示名：内联取它的 name（留空＝节点名）；引用取库里的名字（清单缓存里没有就显示 id） */
function agentDisplayNameOf(node: WorkflowNodeDoc, lib: AgentLibraryEntry[] | undefined): string | undefined {
  const ref = readAgentRef(node.parameters?.agent).ref
  if (!ref) return undefined
  if (ref.type === 'inline') return ref.name?.trim() ? ref.name : undefined
  if (ref.type === 'agent_with_overrides' && typeof ref.name === 'string' && ref.name.trim()) return ref.name.trim()
  return lib?.find((a) => a.id === ref.id)?.name ?? ref.id
}

/** Agent 节点的起始参数（调色板与 AR 建线共用）：内联一份缺省定义——模型取 Pi 第一个供应商登记的第一个模型
 *  （没配＝空串，抽屉里再选）；AR 草稿只出方案不动工作区：mode=ask、不带工具。 */
function agentNodeParams(modelId: string, ar: boolean): Record<string, unknown> {
  return {
    agent: {
      type: 'inline',
      model: { id: modelId },
      harness: 'pi',
      mode: ar ? 'ask' : 'auto',
      tools: ar ? [] : [{ type: 'builtin', configs: [] }],
    },
    instruction: '',
    delivers: [],
  }
}

// —— 生效卡槽：非挂卡工位（PM/规划/施工/评审）的卡由全局配置槽决定（engine autoAssign/各工位按槽解析），
//    不读 parameters.card。抽屉里「挂卡」对这些角色只读，但 Agent 定义面仍可编辑那张生效的共享卡 ——
/** 有生效卡槽的工位类型（含可挂卡三种）：抽屉要拉 agents/config 数据面的范围 */
const SLOT_STATION_TYPES = new Set([
  ...CARD_BINDABLE,
  'hardesk.station.pm',
  'hardesk.station.planner',
  'hardesk.station.implementer',
  'hardesk.station.reviewer',
])
/** 任务落档时各自记录卡的槽（在途单可能沿用旧卡——编辑面要提醒） */
const TASK_OVERRIDE_SLOTS = new Set(['hardesk.station.planner', 'hardesk.station.implementer', 'hardesk.station.reviewer'])
type WfSlots = Partial<Record<'planner' | 'implementer' | 'reviewer' | 'designer' | 'scout', string>>
/** 工位实际会用到哪张卡（引擎视角）。返回 { slug, slot }——slot 是配置键名（如 workflow.reviewer），null=该类型无卡槽 */
function effectiveCardOf(
  type: string,
  declaredCard: string | null,
  config: Record<string, unknown> | undefined,
): { slug: string; slot: string } | null {
  const wfRaw = config?.workflow
  const wf = (wfRaw && typeof wfRaw === 'object' ? wfRaw : {}) as WfSlots
  if (CARD_BINDABLE.has(type)) {
    if (declaredCard) return { slug: declaredCard, slot: 'parameters.card' }
    if (type === 'hardesk.station.designer') return wf.designer ? { slug: wf.designer, slot: 'workflow.designer' } : null
    if (type === 'hardesk.station.scout') return wf.scout ? { slug: wf.scout, slot: 'workflow.scout' } : null
    if (type === 'hardesk.station.integrator') return { slug: 'integrator', slot: 'integrator' }
    return null
  }
  if (type === 'hardesk.station.pm') {
    const pm = config?.pm
    return typeof pm === 'string' ? { slug: pm, slot: 'pm' } : null
  }
  if (type === 'hardesk.station.planner') return { slug: wf.planner ?? 'planner', slot: 'workflow.planner' }
  if (type === 'hardesk.station.implementer') return { slug: wf.implementer ?? 'implementer', slot: 'workflow.implementer' }
  if (type === 'hardesk.station.reviewer') return { slug: wf.reviewer ?? 'reviewer', slot: 'workflow.reviewer' }
  return null
}
/** 出口下标 → handle id（每个出口一个圆点；连线带 sourceHandle 指回它） */
const outletHandle = (oi: number) => `out-${oi}`

const gateMark = (g: 'pass' | 'fail' | 'pending' | undefined) =>
  g === 'pass' ? '✓' : g === 'fail' ? '✗' : '·'

// 中文名全局唯一（connections 以名为键）：重名顺延计数（整合工位、整合工位2…）
function uniqueName(doc: WorkflowDoc | null, base: string): string {
  if (!doc?.nodes.some((n) => n.name === base)) return base
  let i = 2
  while (doc.nodes.some((n) => n.name === `${base}${i}`)) i++
  return `${base}${i}`
}

// —— 删除（批 A）：画布节点/边由 doc 派生（useMemo），删除一律改 doc——
type FlowEdgeData = {
  src: string
  dst: string
  oi: number
  kind: EdgeKind // 源出口的类型（边的类型 ≡ 源出口的类型）
  srcLabel: string | null // 源出口的名字（信息卡里用；没有名字就显示类型名）
  bad?: boolean
  inspect?: boolean // 正在看这条线的信息卡
}
const edgeId = (src: string, dst: string, oi: number) => `e-${src}-${dst}-${oi}`

/** 删工位：节点出列 + 它作为源的连接键整删 + 所有目标引用剔除。出口下标是语义（oi↔parameters.outputs），
 *  中间空位保留不前移；尾部空槽收掉——校验器按 main 数组长度判「用到出口 ≥1」，留空尾槽会让错误在删除后阴魂不散。 */
function removeNodeFromDoc(doc: WorkflowDoc, name: string): WorkflowDoc {
  const connections: WorkflowDoc['connections'] = {}
  for (const [src, byType] of Object.entries(doc.connections)) {
    if (src === name) continue
    connections[src] = Object.fromEntries(
      Object.entries(byType).map(([type, outlets]) => [
        type,
        trimTrailingEmpty(outlets.map((targets) => (targets ? targets.filter((t) => t.node !== name) : null))),
      ]),
    )
  }
  return { ...doc, nodes: doc.nodes.filter((n) => n.name !== name), connections }
}

/** 剔除出口数组尾部的空槽（至少保留 1 个下标）。中间空位不动——下标=语义。 */
function trimTrailingEmpty(outlets: (ConnTarget[] | null)[]): (ConnTarget[] | null)[] {
  const out = [...outlets]
  while (out.length > 1 && (out[out.length - 1] ?? []).length === 0) out.pop()
  return out
}

/** 改工位名（批 D）：name 是 connections 的键——节点改名要连带重写全部引用（源键 + 目标引用），不留悬空。
 *  手搭管线里随名字走的交付物同理：「本步改动（名字）」和脚本日志的缺省名「名字 日志」，
 *  下游在「接收的产物／验收时查看」里点名了它们的，一并改成新名。 */
function renameInDoc(doc: WorkflowDoc, from: string, to: string): WorkflowDoc {
  const connections: WorkflowDoc['connections'] = {}
  for (const [src, byType] of Object.entries(doc.connections)) {
    const key = src === from ? to : src
    connections[key] = Object.fromEntries(
      Object.entries(byType).map(([type, outlets]) => [
        type,
        outlets.map((targets) => (targets ? targets.map((c) => (c.node === from ? { ...c, node: to } : c)) : null)),
      ]),
    )
  }
  const renamed = doc.nodes.find((n) => n.name === from)
  const delivers = new Map<string, string>()
  if (renamed?.type === AGENT_NODE && nodeWritesWorkspace(renamed)) {
    delivers.set(stepChangesName(from), stepChangesName(to))
  }
  if (renamed?.type === SCRIPT_NODE && scriptLogName(renamed) === `${from} 日志`) {
    delivers.set(`${from} 日志`, `${to} 日志`)
  }
  return {
    ...doc,
    nodes: doc.nodes.map((n) => {
      if (n.name === from) return { ...n, name: to }
      const keys = (['receives', 'views'] as const).filter((k) => strList(n.parameters[k]).some((x) => delivers.has(x)))
      if (!keys.length) return n
      const parameters = { ...n.parameters }
      for (const k of keys) parameters[k] = strList(parameters[k]).map((x) => delivers.get(x) ?? x)
      return { ...n, parameters }
    }),
    connections,
  }
}

/** 删连线：按（源, 目标, 出口）三元组精确剔除 + 尾部空槽收掉 */
function removeEdgeFromDoc(doc: WorkflowDoc, { src, dst, oi }: FlowEdgeData): WorkflowDoc {
  const cur = doc.connections[src]?.main?.[oi]
  if (!cur) return doc
  const main = trimTrailingEmpty(
    [...(doc.connections[src]?.main ?? [])].map((targets, i) => (i === oi ? (targets ?? []).filter((t) => t.node !== dst) : targets)),
  )
  return { ...doc, connections: { ...doc.connections, [src]: { ...doc.connections[src], main } } }
}

// —— 即时校验（批 A）——
type Issue = { message: string; nodeIds: string[]; edgeIds: string[]; flyTo: string[] }

/** 把一条校验问题映射到画布元素。位置取校验器给的结构化字段（shared/schemas/workflow.ts 的 WorkflowIssue.where），
 *  不解析消息文字。 */
function locateIssue(issue: WorkflowIssue, doc: WorkflowDoc | null): Issue {
  const nodeIds = new Set<string>()
  const edgeIds = new Set<string>()
  const flyTo = new Set<string>()
  const { node, edge, outletsFrom } = issue.where
  if (edge) {
    // 出事的那条连线：源和它的另一端一起框进来——只飞到源节点的话，长连线中点的 ✕ 会落在视口外
    nodeIds.add(edge.source)
    flyTo.add(edge.source)
    if (edge.target) {
      edgeIds.add(edgeId(edge.source, edge.target, edge.outlet))
      flyTo.add(edge.target)
    }
  } else if (node && outletsFrom !== undefined) {
    // 源头级（整条出边表出事）：从这个出口起（含）的连线全部标红
    nodeIds.add(node)
    flyTo.add(node)
    ;(doc?.connections[node]?.main ?? []).forEach((targets, oi) => {
      if (oi < outletsFrom) return
      for (const tg of targets ?? []) {
        edgeIds.add(edgeId(node, tg.node, oi))
        flyTo.add(tg.node)
      }
    })
  } else if (node) {
    nodeIds.add(node)
  }
  const nodes = [...nodeIds]
  return {
    message: issue.message,
    nodeIds: nodes,
    edgeIds: [...edgeIds],
    // 「定位」：点名了边就飞向它的两端，否则飞向点名的节点（fitView 只认节点 id）
    flyTo: flyTo.size ? [...flyTo] : nodes,
  }
}

/** AR 会话里服务端只给消息文本（大模型的设计意见没有结构），仍按消息约定定位：以 nodes[k]（名字）或
 *  connections["源"].main[i][j] 开头，点名目标时目标名在第一个「」里（约定见 shared/schemas/workflow.ts）。 */
function locateIssueByMessage(message: string, doc: WorkflowDoc | null): Issue {
  const nodeIds = new Set<string>()
  const edgeIds = new Set<string>()
  const flyTo = new Set<string>()
  const node = /^nodes\[\d+\]（([^）]*)）/.exec(message)
  if (node) nodeIds.add(node[1])
  const dup = /节点 name 重复：「([^」]+)」/.exec(message)
  if (dup) nodeIds.add(dup[1])
  const target = /^connections\["([^"]+)"\]\.main\[(\d+)\]\[(\d+)\]/.exec(message)
  // 源头级（整条出边表出事）：「main[k] 超出声明长度」= k 及之后的出口；「用到出口 ≥1 但未声明」= 1 及之后（出口 0 永远合法）
  const outlet = /^connections\["([^"]+)"\]\.main\[(\d+)\]/.exec(message)
  const undeclared = /^connections\["([^"]+)"\]\.main 用到出口/.exec(message)
  const source = /^connections\["([^"]+)"\]/.exec(message)
  if (target) {
    const src = target[1]
    nodeIds.add(src)
    flyTo.add(src)
    const dst = /「([^」]+)」/.exec(message)?.[1] // 「目标」——指向进件/便签/自环/合并闸错连的边上
    if (dst) {
      edgeIds.add(edgeId(src, dst, Number(target[2])))
      flyTo.add(dst)
    }
  } else if (outlet || undeclared) {
    // 出事的连线全部标红，「定位」把源和它们的另一端一起框进来——只飞到源节点的话，长连线中点的 ✕ 会落在视口外
    const src = outlet?.[1] ?? undeclared?.[1]
    const minOi = outlet ? Number(outlet[2]) : 1
    if (src) {
      nodeIds.add(src)
      flyTo.add(src)
      ;(doc?.connections[src]?.main ?? []).forEach((targets, oi) => {
        if (oi < minOi) return
        for (const tg of targets ?? []) {
          edgeIds.add(edgeId(src, tg.node, oi))
          flyTo.add(tg.node)
        }
      })
    }
  } else if (source) {
    nodeIds.add(source[1])
  } else {
    const named = /^(?:connections 源节点不存在|便签)：「([^」]+)」/.exec(message)
    if (named) nodeIds.add(named[1])
  }
  const nodes = [...nodeIds]
  return {
    message,
    nodeIds: nodes,
    edgeIds: [...edgeIds],
    // 「定位」：点名了边就飞向它的两端，否则飞向点名的节点（fitView 只认节点 id）
    flyTo: flyTo.size ? [...flyTo] : nodes,
  }
}

/** PUT 与即时校验共用同一份请求体（剥掉 GET 联表附带的 resolvedCard）。
 *  连线目标补齐 type / index——本地草稿允许缺（引擎与校验器按 main / 0 认）；补完的形状正好是 AR「保存草稿」动作
 *  要的文档（ArDocument，经 tRPC 入参推导），所以两处共用这一个转换。 */
function toBody(doc: WorkflowDoc): ArDocument {
  const outlet = ({ node, type, index }: ConnTarget) => ({ node, type: type ?? 'main', index: index ?? 0 })
  const connections: ArDocument['connections'] = {}
  for (const [from, byType] of Object.entries(doc.connections)) {
    connections[from] = {}
    for (const [type, groups] of Object.entries(byType)) {
      connections[from]![type] = groups.map((targets) => (targets ? targets.map(outlet) : null))
    }
  }
  return {
    name: doc.name,
    ...(doc.description ? { description: doc.description } : {}),
    nodes: doc.nodes.map((n) => ({
      name: n.name,
      type: n.type,
      typeVersion: n.typeVersion,
      position: n.position,
      parameters: n.parameters,
    })),
    connections,
    ...(doc.settings ? { settings: doc.settings } : {}),
  }
}

/** 两份文档的可保存内容是否相同（GET 联表附带的 resolvedCard 不算） */
const sameDoc = (a: WorkflowDoc, b: WorkflowDoc) => JSON.stringify(toBody(a)) === JSON.stringify(toBody(b))

/** 把 xyflow 的 select 变更并入本地选中集——受控模式（节点/边由 props 传入）下 xyflow 只回调不应用，
 *  而画布的节点/边由 doc 派生，选中必须单独存一份再回写进派生结果（否则键盘删除永远选不中）。 */
function applySelect(
  changes: { type: string; id?: string; selected?: boolean }[],
  set: Dispatch<SetStateAction<Set<string>>>,
) {
  const selects = changes.filter((c) => c.type === 'select' && c.id !== undefined)
  if (!selects.length) return
  set((prev) => {
    const next = new Set(prev)
    for (const c of selects) {
      if (c.selected) next.add(c.id as string)
      else next.delete(c.id as string)
    }
    return next
  })
}

// 可放置工位类型（与后端 NODE_TYPES 同步的子集；缺省挂同名卡——integrator 即冲突恢复边的第一案）。
// 手搭管线三类排在最前（最常放）：params=放上去时的起始参数（缺省出口名按当前界面语言起，随文件保存）；
// 它们的名字走 labelKey（新文案中英双写），老条目的中文名保持原样。
const ADDABLE_STATIONS: {
  type: string
  label: string
  card?: string
  labelKey?: string
  params?: (t: (k: string) => string, name: string) => Record<string, unknown>
}[] = [
  {
    // Agent 节点的起始参数在 confirmAddStation 里拼（agentNodeParams：模型取 Pi 第一个供应商的，
    // 需要现取执行器清单）——这里不写 params
    type: AGENT_NODE,
    label: 'Agent',
    labelKey: 'page.flow.kindAgent',
  },
  {
    type: SCRIPT_NODE,
    label: '脚本',
    labelKey: 'page.flow.kindScript',
    params: (t, name) => ({
      command: '',
      logName: `${name} ${t('page.flow.scriptLogSuffix')}`,
      outputs: [`flow:${t('page.flow.scriptPassLabel')}`, `reject:${t('page.flow.scriptFailLabel')}`],
    }),
  },
  {
    type: HUMAN_NODE,
    label: '人工',
    labelKey: 'page.flow.kindHuman',
    params: (t) => ({
      views: [],
      noteName: t('page.flow.humanNoteDefault'),
      outputs: [`flow:${t('page.flow.humanPassLabel')}`, `reject:${t('page.flow.humanRejectLabel')}`],
    }),
  },
  // 手搭流程改了代码要合回主干就用它（出口 1=冲突恢复，须指向整合工位）——以前画布里放不出来
  { type: MERGE_GATE, label: '合并闸' },
  { type: 'hardesk.station.integrator', label: '整合工位', card: 'integrator' },
  { type: 'hardesk.station.scout', label: '侦察', card: 'scout' },
  { type: 'hardesk.station.pm', label: 'PM', card: 'pm' },
  { type: 'hardesk.station.planner', label: '规划', card: 'planner' },
  { type: 'hardesk.station.implementer', label: '施工', card: 'implementer' },
  { type: 'hardesk.station.reviewer', label: '评审', card: 'reviewer' },
  { type: 'hardesk.station.designer', label: '设计', card: 'designer' },
  { type: 'hardesk.station.done', label: '完成' },
  { type: 'hardesk.station.escalated', label: '毙单退回' },
]
const AR_INTAKE_PRESET: (typeof ADDABLE_STATIONS)[number] = { type: INTAKE, label: '进件', labelKey: 'page.flow.ar.intake' }
const addableLabel = (s: (typeof ADDABLE_STATIONS)[number], t: (k: string) => string) => (s.labelKey ? t(s.labelKey) : s.label)

// 节点上的问题图标（照 n8n）：校验点名到本节点就挂一个，悬停列出本节点的全部问题
function IssueMark({ issues }: { issues: string[] }) {
  const vt = useVt()
  if (!issues.length) return null
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span className="node-issue" role="img" aria-label={vt('page.flow.nodeIssues', { n: issues.length })}>
            <TriangleAlertIcon className="size-3" />
          </span>
        }
      />
      <TooltipContent side="top" className="max-w-80">
        <div className="space-y-1">
          <div className="font-semibold">{vt('page.flow.nodeIssues', { n: issues.length })}</div>
          {issues.map((m, i) => (
            <div key={i} className="leading-5">{m}</div>
          ))}
        </div>
      </TooltipContent>
    </Tooltip>
  )
}

// —— 自定义节点：画布只展示工位名称、端口与运行状态 ——
function StationNode({ id, data }: NodeProps) {
  const { t } = useTranslation()
  const vt = useVt()
  const d = data as StationData
  const tasksHere = d.tasksHere ?? []
  const waiting = d.waiting ?? 0
  const outlets = d.outlets ?? [{ oi: 0, kind: 'flow' as EdgeKind, label: null }]
  // 出口行会挪动圆点位置：出口表一变就让画布重新量一遍端口（否则连线还从老位置出）
  const updateNodeInternals = useUpdateNodeInternals()
  const outletKey = outlets.map((o) => `${o.oi}:${o.kind}:${o.label ?? ''}`).join('|')
  useEffect(() => {
    updateNodeInternals(id)
  }, [id, outletKey, updateNodeInternals])
  // 照 n8n：多个出口、或出口类型不是传递（进件的「触发」）才画「名字＋圆点」；普通单出口保持一个圆点
  const showOutlets = outlets.length > 1 || outlets.some((o) => o.kind !== 'flow')
  const gateStatus = d.kind === 'gate' && tasksHere.length > 0
    ? tasksHere.some((tk) => Object.values(tk.gates ?? {}).includes('fail'))
      ? 'fail'
      : tasksHere.some((tk) => Object.values(tk.gates ?? {}).every((g) => g === 'pass')) ? 'pass' : 'pending'
    : undefined
  const Icon = stationIconOf(d.kind, d.sub)
  // 工位徽章：在途=绿；停在「等人」=黄——等人不是在跑，一眼要分得出来
  const liveText =
    waiting > 0
      ? d.active > 0
        ? `${vt('page.flow.active', { n: d.active })} · ${vt('page.flow.waiting', { n: waiting })}`
        : vt('page.flow.waiting', { n: waiting })
      : vt('page.flow.active', { n: d.active })
  return (
    <div
      className={`station-card${d.active > 0 ? ' is-active' : ''}${waiting > 0 ? ' is-waiting' : ''}${d.bad ? ' is-bad' : ''}${d.issues?.length ? ' has-issue' : ''}`}
      data-station={d.sub}
      data-gate-status={gateStatus}
    >
      <div className="station-face">
        <Icon className="station-icon-svg" strokeWidth={1.7} aria-hidden="true" />
      </div>
      <span className="station-title" title={d.agentName ?? id}>{d.agentName ?? id}</span>
      <IssueMark issues={d.issues ?? []} />
      {(d.active > 0 || waiting > 0) &&
        (tasksHere.length > 0 ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <span className={`station-active-badge${waiting > 0 ? ' is-waiting' : ''}`}>
                  {liveText}
                </span>
              }
            />
            <TooltipContent side="top" className="max-w-72">
              <div className="space-y-1">
                {tasksHere.map((tk) => (
                  <div key={tk.id} className="text-xs">
                    {tk.id.slice(0, 8)} {tk.title.slice(0, 24)}
                    {tk.status === 'awaiting_human' && (
                      <span className="ml-1 text-[11px] text-[#c48226]">{t('page.flow.waitingOne')}</span>
                    )}
                    {tk.gates && (
                      <span className="ml-1 text-[11px] text-muted-foreground">
                        {`${t('page.flow.gSelf')}${gateMark(tk.gates.self_check)} ${t('page.flow.gReview')}${gateMark(tk.gates.review)} ${t('page.flow.gRerun')}${gateMark(tk.gates.rerun)}`}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            </TooltipContent>
          </Tooltip>
        ) : (
          <span className="station-active-badge">{vt('page.flow.active', { n: d.active })}</span>
        ))}
      <Handle type="target" position={Position.Left} />
      {showOutlets ? (
        <div className="station-outlets">
          {outlets.map((o) => (
            <div key={o.oi} className="station-outlet" data-kind={o.kind}>
              <span className="station-outlet-name">{o.label ?? kindText(t, o.kind)}</span>
              <Handle type="source" position={Position.Right} id={outletHandle(o.oi)} />
            </div>
          ))}
        </div>
      ) : (
        <Handle type="source" position={Position.Right} id={outletHandle(0)} />
      )}
    </div>
  )
}

// —— 自定义节点：便签（批 D：双击就地编辑——contenteditable，失焦提交、Esc 取消；window.prompt 退役） ——
const StickySaveCtx = createContext<((name: string, content: string) => void) | null>(null)

function StickyNode({ id, data }: NodeProps) {
  const { t } = useTranslation()
  const d = data as StickyData
  const params = d.parameters ?? {}
  const save = useContext(StickySaveCtx)
  const [editing, setEditing] = useState(false)
  const ref = useRef<HTMLDivElement | null>(null)
  const beforeRef = useRef('')
  const start = () => {
    beforeRef.current = String(params.content ?? '')
    setEditing(true)
  }
  // 进入编辑态那一刻把文本放进 contenteditable（编辑期间 children 由人手接管，React 不再回写避免光标跳动）
  useEffect(() => {
    if (!editing) return
    const el = ref.current
    if (!el) return
    el.textContent = beforeRef.current
    el.focus()
    const sel = window.getSelection()
    if (sel) {
      const range = document.createRange()
      range.selectNodeContents(el)
      range.collapse(false)
      sel.removeAllRanges()
      sel.addRange(range)
    }
  }, [editing])
  const commit = (cancel = false) => {
    if (!editing) return
    const value = cancel ? beforeRef.current : (ref.current?.innerText ?? '')
    // 编辑期间文本是我们手动塞的（React 子节点悬空）：先清掉再交还 React 渲染，否则文本会叠加一份
    if (ref.current) ref.current.textContent = ''
    setEditing(false)
    if (!cancel && value !== beforeRef.current) save?.(id, value)
  }
  return (
    <div
      className={`sticky-note${d.bad ? ' is-bad' : ''}`}
      style={{
        width: `${typeof params.width === 'number' ? params.width : 240}px`,
        minHeight: `${typeof params.height === 'number' ? params.height : 120}px`,
      }}
      onDoubleClick={(e) => {
        e.stopPropagation() // 画布层的双击（开抽屉）不吃便签的就地编辑
        if (save && !editing) start()
      }}
    >
      <IssueMark issues={d.issues ?? []} />
      <div
        ref={ref}
        className={`sticky-content${editing ? ' is-editing nodrag nopan nowheel' : ''}`}
        role="textbox"
        aria-multiline="true"
        aria-readonly={!editing}
        aria-label={t('page.flow.stickyAria')}
        tabIndex={editing ? -1 : 0}
        contentEditable={editing}
        suppressContentEditableWarning
        onBlur={() => commit()}
        onKeyDown={(e) => {
          if (!editing) return
          e.stopPropagation() // 编辑中的键击不进画布（Delete 等）
          if (e.key === 'Escape') {
            e.preventDefault()
            commit(true)
          }
        }}
      >
        {editing ? undefined : String(params.content ?? '')}
      </div>
    </div>
  )
}

const nodeTypes: NodeTypes = { station: StationNode, sticky: StickyNode }

// —— 自定义边：smoothstep，按类型上色；连线中点一个 ✕ 删除，点线看信息卡。组织关系叠加边不走此类型。——
const EdgeDeleteCtx = createContext<((edge: FlowEdgeData) => void) | null>(null)
const EdgeInspectCtx = createContext<(edgeId: string | null) => void>(() => {})
/** 批 D：边信息卡的「改类型」出口——打开源工位抽屉并定位到那个出口（改边类型的唯一入口=出口声明编辑） */
const DrawerOpenCtx = createContext<((node: string, outletIndex?: number) => void) | null>(null)

// 连线信息卡的外壳：挂在连线中点，屏幕上保持原尺寸（反向缩放抵消画布缩放），并自动避开画布边界——
// 线下方放不下就翻到线上方；两边都放不下（画布矮、线在正中）就选空间大的一边再把卡片整个收进画布；
// 左右超出就往里收。卡片被画布边缘裁掉半截等于没有。
function EdgeInfoCard({ x, y, vp, label, children }: { x: number; y: number; vp: Viewport; label: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  // dy/shift：卡片「顶边中点」相对连线中点的屏幕偏移（像素）
  const [avoid, setAvoid] = useState({ dy: 16, shift: 0 })
  useLayoutEffect(() => {
    const el = ref.current
    const canvas = el?.closest(".flow-canvas")
    if (!el || !canvas) return
    const c = canvas.getBoundingClientRect()
    const { width: w, height: h } = el.getBoundingClientRect()
    // 连线中点在屏幕上的位置：画布左上角 + 视口平移 + 流坐标 × 缩放
    const ax = c.left + vp.x + x * vp.zoom
    const ay = c.top + vp.y + y * vp.zoom
    const pad = 8
    const belowTop = ay + 16
    const aboveTop = ay - 16 - h
    let top = c.bottom - pad - belowTop >= h ? belowTop : aboveTop - c.top - pad >= h ? aboveTop : c.bottom - pad - belowTop >= aboveTop - c.top - pad ? belowTop : aboveTop
    top = Math.min(Math.max(top, c.top + pad), c.bottom - pad - h)
    let left = Math.min(Math.max(ax - w / 2, c.left + pad), c.right - pad - w)
    // 小地图在画布层叠顺序里压在卡片上面：重叠时先往左让，让不开再往上让
    const mm = canvas.querySelector(".react-flow__minimap")?.getBoundingClientRect()
    if (mm && left < mm.right && left + w > mm.left && top < mm.bottom && top + h > mm.top) {
      if (mm.left - pad - w >= c.left + pad) left = mm.left - pad - w
      else if (mm.top - pad - h >= c.top + pad) top = mm.top - pad - h
    }
    setAvoid({ dy: top - ay, shift: left + w / 2 - ax })
  }, [x, y, vp.x, vp.y, vp.zoom])
  const inv = 1 / vp.zoom
  return (
    <div
      ref={ref}
      role="dialog"
      aria-label={label}
      className="edge-info nodrag nopan"
      style={{
        transform: `translate(-50%, 0) translate(${x + avoid.shift * inv}px, ${y + avoid.dy * inv}px) scale(${inv})`,
        transformOrigin: "top center",
      }}
    >
      {children}
    </div>
  )
}

function FlowEdge(props: EdgeProps<Edge<FlowEdgeData>>) {
  const { id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, markerEnd, style, selected, data } = props
  const { t } = useTranslation()
  const vt = useVt()
  const onDelete = useContext(EdgeDeleteCtx)
  const setInspect = useContext(EdgeInspectCtx)
  const openDrawerAt = useContext(DrawerOpenCtx)
  // 标签层在画布的缩放层里，会跟着镜头一起缩放。信息卡做反向缩放（照 n8n 的缩放补偿）：
  // 屏幕上始终是原尺寸——不然全图视图下卡片只有 85 像素宽、字小到读不了。✕ 不补偿（见下）
  const vp = useViewport()
  const [hover, setHover] = useState(false)
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [path, labelX, labelY] = getSmoothStepPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition })
  // ✕ 与线之间有一段空隙：离开线后延迟收起，鼠标落到 ✕ 上即取消——不然够不着
  const cancelHide = () => {
    if (leaveTimer.current) clearTimeout(leaveTimer.current)
    leaveTimer.current = null
  }
  const scheduleHide = () => {
    cancelHide()
    leaveTimer.current = setTimeout(() => setHover(false), 180)
  }
  useEffect(() => cancelHide, [])
  const showDel = hover || selected || data?.inspect
  return (
    <>
      <g onMouseEnter={() => { cancelHide(); setHover(true) }} onMouseLeave={scheduleHide}>
        <BaseEdge
          id={id}
          path={path}
          markerEnd={markerEnd}
          style={style}
          interactionWidth={24}
          label={props.label}
          labelX={labelX}
          labelY={labelY}
          labelStyle={props.labelStyle}
          labelShowBg={props.labelShowBg}
          labelBgStyle={props.labelBgStyle}
          labelBgPadding={props.labelBgPadding}
          labelBgBorderRadius={props.labelBgBorderRadius}
        />
      </g>
      {data && (
        <EdgeLabelRenderer>
          <button
            type="button"
            className={`edge-del nodrag nopan${showDel ? ' is-visible' : ''}`}
            hidden={!onDelete}
            data-edge-id={edgeId(data.src, data.dst, data.oi)}
            title={t('page.flow.deleteEdge')}
            aria-label={t('page.flow.deleteEdge')}
            style={{
              // ✕ 跟着画布缩放、不做补偿：全图视图下主线连线在屏幕上只有二三十像素，✕ 若保持 18 像素会把整段线盖住，点线就成了删线（2026-11-24 实测踩到）
              transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
              // 被校验点名的线、鼠标正悬浮的线：✕ 抬到最上层——两根线中点重合时按钮互相遮挡，不出手就点不到该删的那根
              zIndex: data.inspect ? 3 : data.bad || showDel ? 2 : 1,
            }}
            onMouseEnter={cancelHide}
            onMouseLeave={scheduleHide}
            onClick={() => onDelete?.(data)}
          >
            ×
          </button>
          {data.inspect && (
            // 信息卡（连线类型学自带——n8n 的线没有配置面）：静态说明，类型由源工位的出口决定
            <EdgeInfoCard x={labelX} y={labelY} vp={vp} label={t('page.flow.edgeInfoTitle')}>
              <div className="edge-info-head">
                <span className="edge-info-dot" style={{ background: EDGE_STYLE[data.kind]?.stroke }} />
                <span className="edge-info-title">{kindText(t, data.kind)}</span>
                <button
                  type="button"
                  className="edge-info-close nodrag nopan"
                  aria-label={t('page.flow.edgeInfoClose')}
                  onClick={(event) => {
                    event.stopPropagation()
                    setInspect(null)
                  }}
                >
                  <XIcon className="size-3.5" />
                </button>
              </div>
              <div className="edge-info-route">
                {vt('page.flow.edgeInfoFrom', { node: data.src, outlet: data.srcLabel ?? kindText(t, data.kind) })}
                {vt('page.flow.edgeInfoTo', { node: data.dst })}
              </div>
              <dl className="edge-info-facts">
                <dt>{t('page.flow.edgeInfoDesc')}</dt>
                <dd>{t(`page.flow.${KIND_NAME_KEY[data.kind] ?? 'kindFlow'}Desc`)}</dd>
                <dt>{t('page.flow.edgeInfoRule')}</dt>
                <dd>{t(`page.flow.${KIND_NAME_KEY[data.kind] ?? 'kindFlow'}Rule`)}</dd>
                <dt>{t('page.flow.edgeInfoPayload')}</dt>
                <dd>{t(`page.flow.${KIND_NAME_KEY[data.kind] ?? 'kindFlow'}Payload`)}</dd>
              </dl>
              {/* 批 D 起出口声明可编辑：连线类型由源出口决定，这里直接跳到源工位抽屉的对应出口行 */}
              {openDrawerAt && (
                <Button
                  size="sm"
                  variant="outline"
                  className="h-6 w-full text-xs"
                  onClick={(event) => {
                    event.stopPropagation()
                    setInspect(null)
                    openDrawerAt(data.src, data.oi)
                  }}
                >
                  {t('page.flow.editSourceOutlet')}
                </Button>
              )}
            </EdgeInfoCard>
          )}
        </EdgeLabelRenderer>
      )}
    </>
  )
}
const edgeTypes: EdgeTypes = { flow: FlowEdge }

// —— 手搭管线：三类节点的专用配置（2026-12-04）。参数平铺在节点上、随工作流保存，没有「卡」这一层 ——
interface NodeSectionProps {
  node: WorkflowNodeDoc
  /** 本流程里其他节点声明交付的产物（「接收」「查看」的候选） */
  deliverables: Deliverable[]
  onChange: (patch: Record<string, unknown>) => void
}

/** 产物候选的勾选清单（接收的产物／验收时查看共用）。文件类产物带 noRead（源 Agent 读不了文件）的置灰并说明 */
function DeliverablePicker({
  picked,
  options,
  onToggle,
}: {
  picked: Set<string>
  options: Deliverable[]
  onToggle: (name: string, on: boolean) => void
}) {
  const { t } = useTranslation()
  const vt = useVt()
  if (!options.length) {
    return <p className="text-xs leading-5 text-muted-foreground">{t('page.flow.noDeliverables')}</p>
  }
  return (
    <div className="flex flex-col gap-1">
      {options.map((d) => {
        const off = d.kind === 'file' && !!d.noRead
        return (
          <label
            key={`${d.from}:${d.name}`}
            className={`flex min-h-7 cursor-pointer items-start gap-2 text-[13px]${off ? ' cursor-not-allowed opacity-60' : ''}`}
            title={off ? t('page.flow.fileNeedsAgentTools') : undefined}
          >
            <input
              type="checkbox"
              className="mt-1 size-4 accent-[var(--ring)]"
              checked={picked.has(d.name)}
              disabled={off}
              onChange={(e) => onToggle(d.name, e.target.checked)}
            />
            <span className="min-w-0">
              <span className="block truncate">{d.name}</span>
              <span className="block truncate text-xs text-muted-foreground">
                {vt('page.flow.deliverableMeta', { kind: t(`page.flow.deliverKind.${d.kind}`), node: d.from })}
              </span>
            </span>
          </label>
        )
      })}
    </div>
  )
}

const deliverKindLabel = (t: (k: string) => string, kind: string) => t(`page.flow.deliverKind.${kind}`)
const paramText = (node: WorkflowNodeDoc, key: string) => (typeof node.parameters[key] === 'string' ? (node.parameters[key] as string) : '')
const paramList = (node: WorkflowNodeDoc, key: string) => strList(node.parameters[key])

// —— Agent 节点的三态编辑（批 2，2026-12-21）：内联（本节点自带一份定义）／引用库／引用并覆盖。
//    字段编辑复用库页的 AgentFields；「存为 Agent」把内联存进库并改为引用。 ——
type AgentRefMode = 'inline' | 'ref' | 'override'

/** 可被覆盖的 Agent 字段（除库管的 id/version 外的全部）：引用并覆盖按整字段替换，覆盖对象只写真改动的 */
const AGENT_EDITABLE_FIELDS = [
  'name',
  'description',
  'metadata',
  'model',
  'harness',
  'mode',
  'tools',
  'system',
  'skills',
  'memory',
  'limits',
] as const

/** 稳定序列化（键序无关）：model／limits／metadata 这类对象比内容，不比键的书写顺序 */
function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`).join(',')}}`
  }
  return String(JSON.stringify(v))
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/** 内联草稿（宽容版）：readAgentRef 读不出（缺模型等——问题清单里已点名）也把参数里认得出的字段捡回来，
 *  不让人改到一半的定义整份作废；形状照 AgentDefinition 摆，写回后即时校验器继续把关。 */
function inlineDraftOf(node: WorkflowNodeDoc): AgentDefinition {
  const o = isRecord(node.parameters.agent) ? node.parameters.agent : {}
  const defs = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter((x) => isRecord(x)) : [])
  const model = isRecord(o.model) ? o.model : {}
  const oneOf = (v: unknown, list: readonly string[], fb: string) => (list.includes(v as string) ? (v as string) : fb)
  return {
    id: '',
    version: 1,
    name: typeof o.name === 'string' ? o.name : '',
    description: typeof o.description === 'string' ? o.description : '',
    metadata: isRecord(o.metadata) ? o.metadata : {},
    model: {
      id: typeof model.id === 'string' ? model.id : '',
      ...(typeof model.effort === 'string' && model.effort ? { effort: model.effort } : {}),
      params: isRecord(model.params) ? model.params : {},
    },
    harness: oneOf(o.harness, AGENT_HARNESSES, 'pi') as AgentHarness,
    mode: oneOf(o.mode, AGENT_MODES, 'auto') as AgentMode,
    tools: defs(o.tools) as unknown as ToolEntry[],
    system: typeof o.system === 'string' ? o.system : '',
    skills: defs(o.skills) as unknown as AgentDefinition['skills'],
    memory: defs(o.memory) as unknown as AgentDefinition['memory'],
    limits: readLimits(o.limits) ?? {},
  }
}

/** Agent 节点：一块「Agent」三态编辑（内联／引用／引用并覆盖——模型、提示词、技能、MCP、运行上限都归
 *  Agent 定义），加上这一步的任务和收发的产物。字段表单与 Agent 库页同一份（AgentFields）；引用用的
 *  选择器/版本/摘要三件套在 components/agents/agent-ref-controls.tsx；旧的平铺字段（modelRef／access…）
 *  在任何一次 agent 写回时一并剥掉——校验器对它们一票否决。 */
function AgentNodeSection(p: NodeSectionProps) {
  const { t } = useTranslation()
  const vt = useVt()
  const api = useTRPC()
  const qc = useQueryClient()
  const { node, deliverables, onChange } = p
  // 选项清单（执行器/技能/MCP）与 Agent 库清单：与 Agent 库页同一份数据面（useAgentOptions）
  const { harnessOptions, skillOptions, mcpOptions, loading: optionsLoading } = useAgentOptions()
  const agentsRes = useQuery(api.agentsList.queryOptions())
  const agents = agentsRes.data?.agents ?? []

  // —— 三态：从 parameters.agent 的 type 现场读（引用还缺 id 时 readAgentRef 读不出 ref，态也得保住） ——
  const rawAgent = isRecord(node.parameters.agent) ? node.parameters.agent : null
  const rawType = typeof rawAgent?.type === 'string' ? rawAgent.type : ''
  const mode: AgentRefMode = rawType === 'agent' ? 'ref' : rawType === 'agent_with_overrides' ? 'override' : 'inline'
  const refId =
    (rawType === 'agent' || rawType === 'agent_with_overrides') && typeof rawAgent?.id === 'string' ? rawAgent.id : ''
  const refVersion =
    (rawType === 'agent' || rawType === 'agent_with_overrides') && typeof rawAgent?.version === 'number' ? rawAgent.version : undefined
  // 覆盖对象：readAgentRef 认得出才用（不认识的键它已报给校验器，这里不带病编辑）
  const parsedRef = useMemo(() => readAgentRef(rawAgent).ref, [rawAgent])
  const overrides = useMemo<Partial<Omit<AgentDefinition, 'id' | 'version'>> | null>(() => {
    if (parsedRef?.type !== 'agent_with_overrides') return null
    const { type: _type, id: _id, version: _version, ...rest } = parsedRef
    return rest
  }, [parsedRef])
  // 内联草稿：宽容版读取（缺模型等坏形状也保住用户改到一半的字段）
  const inlineDraft = useMemo(() => inlineDraftOf(node), [node])

  /** 写回 parameters.agent；顺带剥掉旧的平铺字段（模型/提示词/技能/MCP/上限已归 Agent 定义，留着存不了盘） */
  const writeAgent = (agent: Record<string, unknown>) => {
    onChange({ agent, modelRef: null, thinking: null, systemPrompt: null, access: null, mcps: null, skills: null, limits: null, harness: null })
  }
  /** 内联写回：AgentFields 的定义形状去掉库管的 id/version；name 留空＝省略（画布上用节点名） */
  const writeInline = (next: AgentDefinition) => {
    const { id: _id, version: _version, name, ...rest } = next
    writeAgent({ type: 'inline', ...(name.trim() ? { name } : {}), ...rest })
  }
  /** 覆盖写回：只写 diff 出来的字段（整字段替换）；改回原样的自动出列 */
  const writeOverrideFromFields = (next: AgentDefinition) => {
    if (!baseDef) return
    const diff: Record<string, unknown> = {}
    for (const k of AGENT_EDITABLE_FIELDS) {
      if (stableJson(baseDef[k]) !== stableJson(next[k])) diff[k] = next[k]
    }
    writeAgent({ type: 'agent_with_overrides', id: refId, ...(refVersion !== undefined ? { version: refVersion } : {}), ...diff })
  }
  const clearOverride = () => {
    writeAgent({ type: 'agent', id: refId, ...(refVersion !== undefined ? { version: refVersion } : {}) })
  }
  /** 换态：引用↔覆盖带上当前引用（id/version，覆盖只多一个 type）；换到内联从一份新内联起步（模型按 Pi 缺省） */
  const switchMode = (next: AgentRefMode) => {
    if (next === mode) return
    if (next === 'inline') {
      writeAgent({ type: 'inline', model: { id: defaultModelIdOf(harnessOptions) }, harness: 'pi', mode: 'auto', tools: [] })
      return
    }
    writeAgent(next === 'ref'
      ? { type: 'agent', ...(refId ? { id: refId } : {}), ...(refVersion !== undefined ? { version: refVersion } : {}) }
      : { type: 'agent_with_overrides', ...(refId ? { id: refId } : {}), ...(refVersion !== undefined ? { version: refVersion } : {}) })
  }

  // 覆盖态的库定义：agentsGet 拉回来跟覆盖合并喂给 AgentFields（加载中给骨架）
  const getRes = useQuery(api.agentsGet.queryOptions({ id: refId }, { enabled: mode === 'override' && refId !== '', staleTime: Infinity, retry: 0 }))
  const baseDef = getRes.data?.agent ?? null
  const mergedDef = useMemo(
    () => (baseDef && overrides ? applyAgentOverrides(baseDef, overrides) : baseDef),
    [baseDef, overrides],
  )

  // —— 存为 Agent：内联定义入库（agentsSave），成功后本节点改为引用 ——
  const [saveAsOpen, setSaveAsOpen] = useState(false)
  const [saveAsId, setSaveAsId] = useState('')
  const [saveAsName, setSaveAsName] = useState('')
  const [saveAsErrors, setSaveAsErrors] = useState<string[]>([])
  const saveAsIdOk = AGENT_ID_PATTERN.test(saveAsId.trim())
  const openSaveAs = () => {
    setSaveAsId('')
    setSaveAsName((inlineDraft.name.trim() || node.name).trim())
    setSaveAsErrors([])
    setSaveAsOpen(true)
  }
  const saveAs = useMutation({
    mutationFn: (agent: AgentPatchInput) => trpc.agentsSave.mutate({ agent }),
    onSuccess: (res) => {
      toast.success(vt('page.flow.agentSaveAsSaved', { id: res.agent.id, n: res.agent.version }))
      setSaveAsOpen(false)
      writeAgent({ type: 'agent', id: res.agent.id })
      void qc.invalidateQueries(api.agentsList.pathFilter())
    },
    onError: (e) => {
      const err = toApiError(e)
      setSaveAsErrors(err.errors.length ? err.errors : [err.message])
      toast.error(err.message)
    },
  })
  const confirmSaveAs = () => {
    if (!saveAsIdOk || !saveAsName.trim()) return
    const { id: _id, version: _version, name: _name, ...fields } = inlineDraft
    saveAs.mutate({
      id: saveAsId.trim(),
      name: saveAsName.trim(),
      ...fields,
      metadata: fields.metadata as AgentPatchInput['metadata'],
      model: {
        id: fields.model.id,
        ...(fields.model.effort !== undefined ? { effort: fields.model.effort } : {}),
        params: fields.model.params as NonNullable<AgentPatchInput['model']>['params'],
      },
    })
  }

  // —— 「添加 MCP」当场登记（与库页同一张小表单），登记成功即挂到正在编辑的那份定义上 ——
  const [mcpOpen, setMcpOpen] = useState(false)
  const addMcpServer = (serverId: string) => {
    const cur = mode === 'override' ? mergedDef : inlineDraft
    if (!cur || cur.tools.some((e) => e.type === 'mcp' && e.server === serverId)) return
    const next: AgentDefinition = { ...cur, tools: [...cur.tools, { type: 'mcp', server: serverId, configs: [] }] }
    if (mode === 'override') writeOverrideFromFields(next)
    else writeInline(next)
  }

  const toggle = (name: string, on: boolean) => {
    const next = new Set(paramList(node, 'receives'))
    if (on) next.add(name)
    else next.delete(name)
    onChange({ receives: [...next] })
  }
  // 编辑按原始数组下标走（名称还空着的新行也算一行）
  const rawDelivers: Record<string, unknown>[] = Array.isArray(node.parameters.delivers)
    ? node.parameters.delivers.filter((d) => !!d && typeof d === 'object')
    : []
  const deliverKindItems = DELIVER_KINDS.map((k) => ({ value: k, label: deliverKindLabel(t, k) }))
  const spec = agentSpecOf(node)
  // 会改工作区的 Agent：引擎在它做完后自动多交一份「本步改动」（deliverablesOf 与引擎同一份规则）
  const hasStepChanges = deliverablesOf(node, true).some((d) => d.kind === 'diff')
  return (
    <section className="station-drawer-group">
      <h3 className="station-drawer-title">{t('page.flow.drawerAgentNode')}</h3>
      <div className="flex flex-col gap-3">
        {/* Agent：站谁——内联／引用库／引用并覆盖（模型、提示词、技能、MCP、运行上限都归 Agent 定义） */}
        <div className="flex flex-col gap-2" data-testid="agent-node-agent">
          <div className="flex items-center justify-between gap-2">
            <Label>{t('page.flow.agentBlockLabel')}</Label>
            {mode === 'inline' && (
              <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={openSaveAs}>
                <Plus />
                {t('page.flow.agentSaveAs')}
              </Button>
            )}
            {mode === 'override' && (
              <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={clearOverride}>
                {t('page.flow.agentOverrideClear')}
              </Button>
            )}
          </div>
          <Tabs value={mode} onValueChange={(v) => switchMode(String(v) as AgentRefMode)}>
            <TabsList className="w-full">
              <TabsTrigger value="inline" className="flex-1">{t('page.flow.agentModeInline')}</TabsTrigger>
              <TabsTrigger value="ref" className="flex-1">{t('page.flow.agentModeRef')}</TabsTrigger>
              <TabsTrigger value="override" className="flex-1">{t('page.flow.agentModeOverride')}</TabsTrigger>
            </TabsList>
          </Tabs>

          {mode === 'inline' && (
            <div className="flex flex-col gap-2">
              {optionsLoading ? (
                <div className="space-y-2">
                  <Skeleton className="h-8 w-2/3" />
                  <Skeleton className="h-8 w-full" />
                  <Skeleton className="h-8 w-1/2" />
                </div>
              ) : (
                <AgentFields
                  value={inlineDraft}
                  onChange={writeInline}
                  idLocked={false}
                  harnesses={harnessOptions}
                  skills={skillOptions}
                  mcps={mcpOptions}
                  onAddMcp={() => setMcpOpen(true)}
                  nameOptional
                />
              )}
              <p className="text-xs leading-5 text-muted-foreground">{t('page.flow.agentInlineHint')}</p>
            </div>
          )}

          {(mode === 'ref' || mode === 'override') && (
            <div className="flex flex-col gap-3">
              <AgentRefPicker
                agents={agents}
                loading={agentsRes.isPending}
                value={refId}
                onChange={(id) =>
                  writeAgent(id
                    ? { type: mode === 'ref' ? 'agent' : 'agent_with_overrides', id }
                    : { type: mode === 'ref' ? 'agent' : 'agent_with_overrides' })
                }
              />
              {refId !== '' && (
                <>
                  <AgentVersionPicker
                    agentId={refId}
                    version={refVersion}
                    onChange={(v) =>
                      writeAgent({
                        type: mode === 'ref' ? 'agent' : 'agent_with_overrides',
                        id: refId,
                        ...(v !== undefined ? { version: v } : {}),
                        ...(mode === 'override' && overrides ? overrides : {}),
                      })
                    }
                  />
                  <AgentRefSummary agentId={refId} pinned={refVersion} agents={agents} harnesses={harnessOptions} />
                </>
              )}
              {mode === 'override' && (
                <div className="flex flex-col gap-2">
                  <p className="text-xs leading-5 text-muted-foreground">{t('page.flow.agentOverrideHint')}</p>
                  {refId === '' ? (
                    <p className="text-xs leading-5 text-muted-foreground">{t('page.flow.agentOverridePickFirst')}</p>
                  ) : getRes.isPending ? (
                    <div className="space-y-2">
                      <Skeleton className="h-8 w-2/3" />
                      <Skeleton className="h-8 w-full" />
                      <Skeleton className="h-8 w-1/2" />
                    </div>
                  ) : getRes.isError ? (
                    <p role="alert" className="text-xs text-destructive">
                      {vt('page.flow.agentRefLoadFailed', { msg: toApiError(getRes.error).message })}
                    </p>
                  ) : mergedDef ? (
                    <AgentFields
                      value={mergedDef}
                      onChange={writeOverrideFromFields}
                      idLocked
                      harnesses={harnessOptions}
                      skills={skillOptions}
                      mcps={mcpOptions}
                      onAddMcp={() => setMcpOpen(true)}
                    />
                  ) : null}
                </div>
              )}
            </div>
          )}
        </div>

        {/* 本步任务：整单的标题和验收标准会一并带给它；这里只写这一步自己的事 */}
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="agent-node-instruction">{t('page.flow.instructionLabel')}</Label>
          <Textarea
            id="agent-node-instruction"
            className="min-h-24 text-sm"
            value={spec.instruction}
            placeholder={t('page.flow.instructionPh')}
            onChange={(e) => onChange({ instruction: e.target.value })}
          />
          <p className="text-xs leading-5 text-muted-foreground">{t('page.flow.instructionHint')}</p>
        </div>

        <div className="flex flex-col gap-1.5">
          <span className="text-sm font-medium">{t('page.flow.receivesLabel')}</span>
          <DeliverablePicker
            picked={new Set(spec.receives)}
            options={deliverables}
            onToggle={toggle}
          />
          <p className="text-xs leading-5 text-muted-foreground">{t('page.flow.receivesHint')}</p>
        </div>

        {/* 需要的进件材料：提单时附带的命名材料，名字由提单人定，所以这里自由填写（后端只查重名） */}
        <div className="flex flex-col gap-1.5" data-testid="agent-materials">
          <span className="text-sm font-medium">{t('page.flow.materialsLabel')}</span>
          <div className="flex flex-col gap-2">
            {paramList(node, 'materials').map((name, i) => (
              <div key={i} className="flex items-center gap-2">
                <Input
                  value={name}
                  aria-label={t('page.components.intake.nameLabel')}
                  placeholder={t('page.flow.materialsPh')}
                  onChange={(e) => { const next = [...paramList(node, 'materials')]; next[i] = e.target.value; onChange({ materials: next }) }}
                />
                <Button
                  size="icon-sm"
                  variant="ghost"
                  className="size-7 shrink-0 text-muted-foreground hover:text-destructive"
                  aria-label={t('page.components.intake.remove')}
                  data-testid="agent-material-remove"
                  onClick={() => onChange({ materials: paramList(node, 'materials').filter((_, k) => k !== i) })}
                >
                  <Trash2Icon />
                </Button>
              </div>
            ))}
            <div>
              <Button size="sm" variant="ghost" data-testid="agent-material-add" onClick={() => onChange({ materials: [...paramList(node, 'materials'), ''] })}>
                {t('page.flow.materialsAdd')}
              </Button>
            </div>
          </div>
          <p className="text-xs leading-5 text-muted-foreground">{t('page.flow.materialsHint')}</p>
        </div>

        <div className="flex flex-col gap-1.5">
          <span className="text-sm font-medium">{t('page.flow.deliversLabel')}</span>
          <div className="flex flex-col gap-2">
            {rawDelivers.map((d, i) => (
              <div key={i} className="grid grid-cols-[1fr_96px_28px] items-center gap-1.5">
                <Input
                  className="h-8 py-1 text-sm"
                  aria-label={t('page.flow.deliverNameLabel')}
                  placeholder={t('page.flow.deliverNameLabel')}
                  value={typeof d.name === 'string' ? d.name : ''}
                  onChange={(e) => onChange({ delivers: rawDelivers.map((x, k) => (k === i ? { ...x, name: e.target.value } : x)) })}
                />
                <Select
                  items={deliverKindItems}
                  value={typeof d.kind === 'string' ? d.kind : 'doc'}
                  onValueChange={(v) => onChange({ delivers: rawDelivers.map((x, k) => (k === i ? { ...x, kind: String(v) } : x)) })}
                >
                  <SelectTrigger size="sm" className="w-full" aria-label={t('page.flow.deliverKindLabel')}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {deliverKindItems.map((k) => (
                      <SelectItem key={k.value} value={k.value}>
                        {k.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  className="size-7 text-destructive hover:text-destructive"
                  aria-label={t('page.flow.deliverRemove')}
                  onClick={() => onChange({ delivers: rawDelivers.filter((_, k) => k !== i) })}
                >
                  <Trash2Icon className="size-3.5" />
                </Button>
              </div>
            ))}
            {/* 会改工作区的 Agent：引擎在它做完后自动多交一份这一步的代码改动（名称带节点名，天然唯一） */}
            {hasStepChanges && (
              <div className="rounded-md border border-dashed border-border px-2.5 py-1.5 text-[13px]">
                <span className="block truncate">{stepChangesName(node.name)}</span>
                <span className="block text-xs text-muted-foreground">
                  {vt('page.flow.deliverableMeta', { kind: deliverKindLabel(t, 'diff'), node: node.name })}
                  {' · '}
                  {t('page.flow.deliverAuto')}
                </span>
              </div>
            )}
          </div>
          <Button size="sm" variant="ghost" className="h-7 self-start px-2 text-xs" onClick={() => onChange({ delivers: [...rawDelivers, { name: '', kind: 'doc' }] })}>
            {t('page.flow.deliverAdd')}
          </Button>
          <p className="text-xs leading-5 text-muted-foreground">{t('page.flow.deliversHint')}</p>
        </div>
      </div>

      {/* 存为 Agent（内联态）：入库（agentsSave）并改为引用 */}
      <Dialog open={saveAsOpen} onOpenChange={setSaveAsOpen}>
        <DialogContent className="sm:max-w-[460px]">
          <DialogHeader>
            <DialogTitle>{t('page.flow.agentSaveAsTitle')}</DialogTitle>
            <DialogDescription>{t('page.flow.agentSaveAsDesc')}</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="agent-saveas-id">{t('page.flow.agentSaveAsIdLabel')}</Label>
              <Input
                id="agent-saveas-id"
                value={saveAsId}
                placeholder={t('page.flow.agentSaveAsIdPlaceholder')}
                aria-invalid={saveAsId.trim() !== '' && !saveAsIdOk}
                className={cn('font-mono', saveAsId.trim() !== '' && !saveAsIdOk && 'border-destructive focus-visible:ring-destructive/30')}
                onChange={(e) => {
                  setSaveAsId(e.target.value)
                  setSaveAsErrors([])
                }}
              />
              <p className={cn('text-xs leading-5', saveAsIdOk ? 'text-muted-foreground' : 'text-amber-700 dark:text-amber-400')}>
                {AGENT_ID_RULE}
              </p>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="agent-saveas-name">{t('page.flow.agentSaveAsNameLabel')}</Label>
              <Input id="agent-saveas-name" value={saveAsName} onChange={(e) => setSaveAsName(e.target.value)} />
            </div>
            {saveAsErrors.length > 0 && (
              <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/5 p-2.5">
                <p className="text-xs font-medium text-destructive">{t('page.flow.agentSaveAsErrors')}</p>
                <ul className="mt-1 list-disc space-y-0.5 pl-4">
                  {saveAsErrors.map((m, i) => (
                    <li key={i} className="text-xs leading-5 text-destructive">{m}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
          <DialogFooter>
            <Button size="sm" variant="ghost" onClick={() => setSaveAsOpen(false)}>
              {t('common.cancel')}
            </Button>
            <Button size="sm" disabled={!saveAsIdOk || !saveAsName.trim() || saveAs.isPending} onClick={confirmSaveAs}>
              {saveAs.isPending ? <Loader2Icon className="animate-spin" /> : null}
              {t('page.flow.agentSaveAsConfirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {/* 「添加 MCP」当场登记：登记成功即挂到正在编辑的那份定义（内联或覆盖） */}
      <McpRegisterDialog open={mcpOpen} onOpenChange={setMcpOpen} onCreated={addMcpServer} />
    </section>
  )
}

/** 脚本节点：跑一条项目登记的命令，交出运行日志，走通过／失败出口 */
function ScriptNodeSection(
  p: NodeSectionProps & { commands: RegisteredCommand[] | undefined; loading: boolean },
) {
  const { t } = useTranslation()
  const { node, onChange } = p
  const command = paramText(node, 'command')
  const registered = p.commands ?? []
  const items = registered.map((c) => ({ value: c.name, label: `${c.name} · ${c.command}` }))
  if (command && !registered.some((c) => c.name === command)) items.push({ value: command, label: command })
  return (
    <section className="station-drawer-group">
      <h3 className="station-drawer-title">{t('page.flow.drawerScriptNode')}</h3>
      <div className="flex flex-col gap-3">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="script-node-command">{t('page.flow.commandLabel')}</Label>
          <Select items={items} value={command || null} onValueChange={(v) => onChange({ command: String(v ?? '') })}>
            <SelectTrigger id="script-node-command" size="sm" className="w-full">
              <SelectValue placeholder={t('page.flow.commandUnset')} />
            </SelectTrigger>
            <SelectContent>
              {items.map((it) => (
                <SelectItem key={it.value} value={it.value}>
                  {it.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {p.loading ? (
            <p className="text-xs text-muted-foreground">{t('page.flow.commandsLoading')}</p>
          ) : registered.length ? (
            command && <p className="text-xs leading-5 text-muted-foreground">{registered.find((c) => c.name === command)?.command}</p>
          ) : (
            <p className="text-xs leading-5 text-destructive">{t('page.flow.noCommands')}</p>
          )}
          <p className="text-xs leading-5 text-muted-foreground">{t('page.flow.commandHint')}</p>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="script-node-log">{t('page.flow.logNameLabel')}</Label>
          <Input
            id="script-node-log"
            className="h-8 py-1 text-sm"
            value={paramText(node, 'logName')}
            placeholder={`${node.name} ${t('page.flow.scriptLogSuffix')}`}
            onChange={(e) => onChange({ logName: e.target.value })}
          />
        </div>
      </div>
    </section>
  )
}

/** 人工节点：真正停住等人签字——审批人看完指定的产物点通过或打回 */
function HumanNodeSection(p: NodeSectionProps) {
  const { t } = useTranslation()
  const { node, onChange } = p
  const toggle = (name: string, on: boolean) => {
    const next = new Set(paramList(node, 'views'))
    if (on) next.add(name)
    else next.delete(name)
    onChange({ views: [...next] })
  }
  return (
    <section className="station-drawer-group">
      <h3 className="station-drawer-title">{t('page.flow.drawerHumanNode')}</h3>
      <div className="flex flex-col gap-3">
        <div className="flex flex-col gap-1.5">
          <span className="text-sm font-medium">{t('page.flow.viewsLabel')}</span>
          <DeliverablePicker picked={new Set(paramList(node, 'views'))} options={p.deliverables} onToggle={toggle} />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="human-node-note">{t('page.flow.noteNameLabel')}</Label>
          <Input
            id="human-node-note"
            className="h-8 py-1 text-sm"
            value={paramText(node, 'noteName')}
            placeholder={t('page.flow.humanNoteDefault')}
            onChange={(e) => onChange({ noteName: e.target.value })}
          />
          <p className="text-xs leading-5 text-muted-foreground">{t('page.flow.humanNodeHint')}</p>
        </div>
      </div>
    </section>
  )
}

// —— 工位编辑抽屉（批 D）：右侧非模态覆盖层，不挤画布；非打开态 visibility+pointer-events 全收 ——
interface StationDrawerProps {
  doc: WorkflowDoc
  /** 打开时=工位名；null=关（组件常驻以做滑入/滑出过渡） */
  name: string | null
  /** 从边信息卡跳入时要定位高亮的出口下标 */
  flashOi: number | null
  /** 出口本地编辑覆盖层（页面层维护）：这些节点画布/抽屉读本地投影，其余读 GET 派生表 */
  outletOverlay: Set<string>
  dirty: boolean
  arDraft: boolean
  onClose: () => void
  onRename: (from: string, to: string) => void
  onBindCard: (node: string, card: string | null) => void
  onOutletChange: (node: string, oi: number, patch: { kind?: EdgeKind; label?: string }) => void
  onOutletAdd: (node: string) => void
  onOutletRemove: (node: string, oi: number) => void
  onSkillsChange: (node: string, skills: string[]) => void
  /** 手搭管线三类节点的参数（Agent／脚本／人工）：浅合并进节点 parameters，空串=删键 */
  onParamsChange: (node: string, patch: Record<string, unknown>) => void
  onDelete: (node: string) => void
  /** 内嵌 Agent 编辑表单脏态上报（页面层用来拦截关抽屉/换工位/删除） */
  onAgentDirty: (dirty: boolean) => void
}

function StationDrawer(p: StationDrawerProps) {
  const { t } = useTranslation()
  const vt = useVt()
  const qc = useQueryClient()
  const api = useTRPC()
  const node = p.name ? p.doc.nodes.find((n) => n.name === p.name) ?? null : null
  const open = !!node
  const parts = node ? node.type.split('.') : []
  const kind = parts[1] ?? ''
  const sub = parts[2] ?? ''
  const Icon = stationIconOf(kind, sub)
  const iconColor = stationColorOf(kind, sub)
  const pipelineNode = node ? node.type === AGENT_NODE || node.type === SCRIPT_NODE || node.type === HUMAN_NODE : false
  // 「接收的产物／验收时查看」的候选：本流程里**其他**节点声明交付的东西（自己交的不在此列）
  const deliverableOptions = useMemo(
    () => (node ? deliverablesInDoc(p.doc).filter((d) => d.from !== node.name) : []),
    [p.doc, node],
  )

  // —— 名称：提交式编辑（失焦/回车才改）——name 是 connections 的键，重写引用不是逐键的事 ——
  const [nameDraft, setNameDraft] = useState('')
  const [nameError, setNameError] = useState('')
  const nameRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (!node) return
    setNameDraft(node.name)
    setNameError('')
  }, [node?.name])
  const nameErrorOf = (v: string) => {
    const next = v.trim()
    if (!next) return t('page.flow.nameEmpty')
    if (p.doc.nodes.some((n) => n.name !== p.name && n.name === next)) return t('page.flow.nameDup')
    return ''
  }
  const commitName = () => {
    if (!node) return
    const err = nameErrorOf(nameDraft)
    const next = nameDraft.trim()
    if (err || next === node.name) {
      setNameDraft(node.name)
      setNameError(err)
      return
    }
    p.onRename(node.name, next)
  }
  // 打开/换工位时聚焦名称框（不带动滚动）；从边信息卡跳入则定位到出口行——
  // 只在抽屉自己的滚动容器里滚（scrollIntoView 会把画布一起卷走），再 preventScroll 聚焦行本体
  const bodyRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (node && p.flashOi == null) nameRef.current?.focus({ preventScroll: true })
  }, [node?.name, p.flashOi])
  useEffect(() => {
    if (!node || p.flashOi == null) return
    const scroller = bodyRef.current
    const row = scroller?.querySelector<HTMLElement>(`[data-outlet-row="${p.flashOi}"]`)
    if (!row || !scroller) return
    const r = row.getBoundingClientRect()
    const s = scroller.getBoundingClientRect()
    if (r.top < s.top || r.bottom > s.bottom) scroller.scrollTop += r.top - s.top - 12
    row.focus({ preventScroll: true })
    row.classList.add('out-flash')
    const timer = setTimeout(() => row.classList.remove('out-flash'), 1600)
    return () => {
      clearTimeout(timer)
      row.classList.remove('out-flash')
    }
  }, [node, p.flashOi])

  // —— 本地确认框（删已连线出口 / 删工位 / 放弃卡片改动 / 存共享卡） ——
  const [confirmAsk, setConfirmAsk] = useState<{ title: string; description: string; confirmLabel: string; action: () => void } | null>(null)

  // —— 挂卡：引擎只读侦察/设计/整合（card 参数对其余类型不生效——只读展示并明示） ——
  const bindable = node ? CARD_BINDABLE.has(node.type) : false
  const cardSlug = node && typeof node.parameters.card === 'string' ? node.parameters.card : null
  /** 有生效卡槽的工位（含可挂卡三种与 PM/规划/施工/评审）：Agent 定义面按生效卡开放 */
  const slotStation = !p.arDraft && !!node && SLOT_STATION_TYPES.has(node.type)
  const [agentDirty, setAgentDirty] = useState(false)
  const reportAgentDirty = useCallback(
    (d: boolean) => {
      setAgentDirty(d)
      p.onAgentDirty(d)
    },
    [p.onAgentDirty],
  )
  const agentsRes = useQuery(api.agents.queryOptions(undefined, { enabled: open && !!node && SLOT_STATION_TYPES.has(node.type) }))
  const agents = agentsRes.data ?? []
  const bindCard = (next: string | null) => {
    if (!node) return
    const doBind = () => {
      setAgentDirty(false)
      p.onAgentDirty(false)
      p.onBindCard(node.name, next)
    }
    if (agentDirty) {
      setConfirmAsk({
        title: t('page.flow.agentDirtyTitle'),
        description: t('page.flow.agentDirtyCopy'),
        confirmLabel: t('page.flow.agentDirtyConfirm'),
        action: doBind,
      })
      return
    }
    doBind()
  }

  // —— 出口声明（改边类型的唯一入口）——
  const outlets = node ? outletsOf(p.doc, node.name, node.type, p.outletOverlay) : []
  const declared = node ? declaredStrings(node) : null
  const declLen = declared?.length ?? 1
  const maxOutlets = node ? maxOutletsOf(node.type) : 1
  const targetAt = (oi: number) => p.doc.connections[p.name ?? '']?.main?.[oi]?.[0]?.node
  const removeOutlet = (oi: number) => {
    if (!node) return
    const target = targetAt(oi)
    const doRemove = () => p.onOutletRemove(node.name, oi)
    if (target) {
      setConfirmAsk({
        title: t('page.flow.outletRemoveTitle'),
        description: vt('page.flow.outletRemoveCopy', { name: target }),
        confirmLabel: t('page.flow.outletRemoveConfirm'),
        action: doRemove,
      })
      return
    }
    doRemove()
  }

  // —— 工位技能：引擎当前只读规划/施工/评审，其余角色只读说明；Agent 节点的技能写在它的 Agent 定义里（见专用配置） ——
  const skillsStation = node ? SKILL_STATION_TYPES.has(node.type) : false
  const skillsRes = useQuery(api.skills.queryOptions(undefined, { enabled: open && (skillsStation || slotStation) }))
  const boundSkills = new Set(
    Array.isArray(node?.parameters.skills) ? node!.parameters.skills.filter((s): s is string => typeof s === 'string') : [],
  )
  const toggleSkill = (identifier: string, on: boolean) => {
    if (!node) return
    const next = new Set(boundSkills)
    if (on) next.add(identifier)
    else next.delete(identifier)
    p.onSkillsChange(node.name, [...next])
  }

  // —— Agent 定义：嵌军团页同一份编辑表单，同一条 saveAgentCard 产道（tRPC config + putConfig）。
  //    非挂卡角色（PM/规划/施工/评审）的挂卡选择只读，但生效卡（全局配置槽解析出的那张）仍可在此编辑；
  //    手搭管线的 Agent 节点不走这里——它的 Agent 定义在 AgentNodeSection 里编辑（选项清单走 useAgentOptions） ——
  const configRes = useQuery(api.config.queryOptions(undefined, { enabled: open && (slotStation || node?.type === SCRIPT_NODE) }))
  const effective = node ? effectiveCardOf(node.type, cardSlug, configRes.data?.config) : null
  const card = effective ? agents.find((a) => a.slug === effective.slug) ?? null : null
  const sharing =
    node && effective
      ? p.doc.nodes
          .filter((n) => {
            if (n.name === node.name || n.type === 'hardesk.note.sticky') return false
            const other = effectiveCardOf(
              n.type,
              typeof n.parameters.card === 'string' ? n.parameters.card : null,
              configRes.data?.config,
            )
            return other?.slug === effective.slug
          })
          .map((n) => n.name)
      : []
  const harnessRes = useQuery(api.harnessList.queryOptions(undefined, { enabled: open && !!card }))
  const modelOptions = useMemo(() => {
    const models = new Set<string>()
    const harnesses = configRes.data?.config?.harnesses
    if (harnesses) {
      for (const h of Object.values(harnesses)) {
        for (const prov of Object.values(h?.providers ?? {})) {
          for (const m of prov?.models ?? []) models.add(m)
        }
      }
    }
    for (const c of agents) models.add(c.model_ref)
    return [...models].sort()
  }, [configRes.data, agents])
  const agentSkillOptions = useMemo(
    () => (skillsRes.data?.skills ?? []).map((s) => ({ label: `${s.name}（${s.identifier}）`, value: s.identifier })),
    [skillsRes.data],
  )
  const harnessOptions = useMemo(() => {
    const list = harnessRes.data?.harnesses?.map((h) => ({ label: h.displayName, value: h.name })) ?? []
    return list.length ? list : [{ label: 'Pi Coding Agent', value: 'pi' }, { label: 'DeepSeek Harness', value: 'dsh' }]
  }, [harnessRes.data])
  // 思考档位声明（生效卡编辑面用）：已合并默认的清单优先，另并上项目文件里直接写的
  const modelThinking = useMemo(() => modelThinkingOf([
    ...(harnessRes.data?.harnesses ?? []),
    { name: 'pi', providers: Object.values(configRes.data?.config?.harnesses?.pi?.providers ?? {}) },
  ]), [harnessRes.data, configRes.data])
  const registeredCommands = configRes.data?.config?.commands
  const saveCard = useMutation({
    mutationFn: (payload: AgentEditPayload) => saveAgentCard(payload, vt('page.legion.toast.notFound', { slug: payload.slug })),
    onSuccess: (res) => {
      if (Array.isArray(res.warnings) && res.warnings.length) toast.warning(res.warnings.join('；'))
      if (res.restartRequired) toast.warning(t('page.legion.toast.savedRestart', { slug: cardSlug ?? '' }))
      else toast.success(t('page.legion.toast.savedNoRestart', { slug: cardSlug ?? '' }))
      void qc.invalidateQueries(api.agents.pathFilter())
      void qc.invalidateQueries(api.config.pathFilter())
      void qc.invalidateQueries(api.skills.pathFilter())
    },
    onError: (e) => toast.error(toApiError(e).message),
  })
  const saveAgent = (payload: AgentEditPayload) => {
    setConfirmAsk({
      title: t('page.flow.agentSharedSaveTitle'),
      description: [
        vt('page.flow.agentSharedSaveCopy', { slug: payload.slug }),
        sharing.length ? vt('page.flow.agentSharedUse', { stations: sharing.join(t('page.flow.listSep')) }) : '',
      ].filter(Boolean).join(' '),
      confirmLabel: t('page.flow.agentSaveBtn'),
      action: () => saveCard.mutate(payload),
    })
  }

  // —— 删工位（复用画布删除产道：快照+toast 撤销；进件不可删） ——
  const askDelete = () => {
    if (!node || node.type === INTAKE) return
    if (agentDirty) {
      toast.error(t('page.flow.deleteStationCardDirty'))
      return
    }
    setConfirmAsk({
      title: t('page.flow.deleteStationTitle'),
      description: vt('page.flow.deleteStationCopy', { name: node.name }),
      confirmLabel: t('page.flow.deleteStationConfirm'),
      action: () => p.onDelete(node.name),
    })
  }

  return (
    <>
      <aside className={`station-drawer${open ? ' open' : ''}`} aria-label={t('page.flow.drawerAria')} inert={!open}>
        {node && (
          <>
            <header className="station-drawer-head">
              <span className="station-icon" style={{ color: iconColor }}>
                <Icon className="station-icon-svg" strokeWidth={2} />
              </span>
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-semibold">{node.name}</div>
                <div className="truncate text-xs text-muted-foreground">{node.type}</div>
              </div>
              <Button size="icon-sm" variant="ghost" aria-label={t('page.flow.drawerClose')} onClick={p.onClose}>
                <XIcon />
              </Button>
            </header>
            <div ref={bodyRef} className="station-drawer-body">
              {/* 工位设置：名称 + 挂卡 */}
              <section className="station-drawer-group">
                <h3 className="station-drawer-title">{t('page.flow.drawerStation')}</h3>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="drawer-station-name">{t('page.flow.nameLabel')}</Label>
                  <Input
                    id="drawer-station-name"
                    ref={nameRef}
                    value={nameDraft}
                    aria-invalid={!!nameError}
                    onChange={(e) => {
                      setNameDraft(e.target.value)
                      setNameError(nameErrorOf(e.target.value))
                    }}
                    onBlur={commitName}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        commitName()
                      }
                    }}
                  />
                  {nameError && (
                    <p role="alert" className="text-xs text-destructive">
                      {nameError}
                    </p>
                  )}
                </div>
                {/* 手搭管线的三类节点没有「卡」这一层——Agent 就在节点上，不显示挂卡 */}
                {!pipelineNode && (
                <div className="mt-3 flex flex-col gap-1.5">
                  <Label htmlFor="drawer-bind-card">{t('page.flow.cardLabel')}</Label>
                  {bindable ? (
                    <Select value={cardSlug ?? '__none__'} onValueChange={(v) => bindCard(String(v) === '__none__' ? null : String(v))}>
                      <SelectTrigger id="drawer-bind-card" size="sm" className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="__none__">{t('page.flow.cardNone')}</SelectItem>
                        {agents.map((a) => (
                          <SelectItem key={a.slug} value={a.slug}>
                            {a.name}（{a.slug}）
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  ) : (
                    <div className="rounded-md border border-input px-2.5 py-1.5 text-sm text-muted-foreground">
                      {cardSlug || node.resolvedCard ? (
                        <span className="flex flex-wrap items-center gap-1.5">
                          <span className="rounded bg-secondary px-1.5 py-0.5 text-[10px] text-secondary-foreground">
                            {node.resolvedCard?.slug ?? cardSlug}
                          </span>
                          {node.resolvedCard?.model_ref && (
                            <span className="rounded bg-emerald-500/10 px-1.5 py-0.5 text-[10px] text-emerald-700 dark:text-emerald-400">
                              {node.resolvedCard.model_ref}
                            </span>
                          )}
                        </span>
                      ) : (
                        t('page.flow.cardNoneBound')
                      )}
                      <span className="mt-1 block text-xs leading-4">{t('page.flow.cardReadonlyHint')}</span>
                    </div>
                  )}
                </div>
                )}
              </section>

              {/* 手搭管线：三类节点的专用配置（参数写在节点上，随工作流保存） */}
              {node.type === AGENT_NODE && (
                <AgentNodeSection
                  node={node}
                  deliverables={deliverableOptions}
                  onChange={(patch) => p.onParamsChange(node.name, patch)}
                />
              )}
              {node.type === SCRIPT_NODE && (
                <ScriptNodeSection
                  node={node}
                  deliverables={deliverableOptions}
                  onChange={(patch) => p.onParamsChange(node.name, patch)}
                  commands={registeredCommands}
                  loading={configRes.isPending}
                />
              )}
              {node.type === HUMAN_NODE && (
                <HumanNodeSection
                  node={node}
                  deliverables={deliverableOptions}
                  onChange={(patch) => p.onParamsChange(node.name, patch)}
                />
              )}

              {/* 出口声明：改边类型的唯一入口；出口表本地投影，改动即时上画布 */}
              <section className="station-drawer-group">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="station-drawer-title">{t('page.flow.drawerOutlets')}</h3>
                  {node.type !== INTAKE && declLen < maxOutlets && (
                    <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => p.onOutletAdd(node.name)}>
                      {t('page.flow.outletAdd')}
                    </Button>
                  )}
                </div>
                {node.type === INTAKE ? (
                  <p className="text-xs leading-5 text-muted-foreground">{t('page.flow.intakeOutletsHint')}</p>
                ) : (
                  <div className="flex flex-col gap-2">
                    {outlets.map((o) => {
                      const choices = outletKindChoices(node.type, o.oi)
                      const target = targetAt(o.oi)
                      const removable = o.oi >= 1 && o.oi === declLen - 1
                      return (
                        <div key={o.oi} data-outlet-row={o.oi} tabIndex={-1} className="rounded-md border border-border p-2 outline-none focus-visible:border-ring">
                          <div className="mb-1.5 flex items-center justify-between gap-2 text-xs text-muted-foreground">
                            <span>
                              {vt('page.flow.outletN', { n: o.oi + 1 })} ·{' '}
                              {target ? vt('page.flow.outletTarget', { name: target }) : t('page.flow.outletUnconnected')}
                            </span>
                              {removable && (
                                <Button
                                  size="icon-sm"
                                  variant="ghost"
                                  className="size-6 text-destructive hover:text-destructive"
                                  aria-label={vt('page.flow.outletRemoveLabel', { n: o.oi + 1 })}
                                  onClick={() => removeOutlet(o.oi)}
                                >
                                  <Trash2Icon className="size-3.5" />
                                </Button>
                              )}
                            </div>
                          <div className="grid grid-cols-[104px_1fr] gap-1.5">
                            <Select
                              items={choices.map((k) => ({ value: k, label: kindText(t, k) }))}
                              value={o.kind}
                              onValueChange={(v) => p.onOutletChange(node.name, o.oi, { kind: String(v) as EdgeKind })}
                              disabled={choices.length === 1}
                            >
                              <SelectTrigger size="sm" className="w-full">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                {choices.map((k) => (
                                  <SelectItem key={k} value={k}>
                                    {kindText(t, k)}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                            <Input
                              className="h-8 py-1 text-sm"
                              aria-label={vt('page.flow.outletNameOf', { n: o.oi + 1 })}
                              placeholder={t('page.flow.outletNameLabel')}
                              value={o.label ?? ''}
                              onChange={(e) => p.onOutletChange(node.name, o.oi, { label: e.target.value })}
                            />
                          </div>
                          {/* Agent 按出口名选路：没起名的出口引擎给缺省名——明示出来，提示词里看到的就是它 */}
                          {node.type === AGENT_NODE && !o.label && (
                            <p className="mt-1 text-xs leading-4 text-muted-foreground">
                              {vt('page.flow.outletUnnamed', { name: o.kind === 'reject' ? '打回' : '完成' })}
                            </p>
                          )}
                        </div>
                      )
                    })}
                    <p className="text-xs leading-5 text-muted-foreground">{t('page.flow.outletsHint')}</p>
                    {REVIEWER_TYPES.has(node.type) && (
                      <p className="text-xs leading-5 text-muted-foreground">{t('page.flow.reviewOutletsHint')}</p>
                    )}
                    {node.type === MERGE_GATE && (
                      <p className="text-xs leading-5 text-muted-foreground">{t('page.flow.mergeOutletsHint')}</p>
                    )}
                    {sub === 'implementer' && <p className="text-xs leading-5 text-muted-foreground">{t('page.flow.implementerHandoff')}</p>}
                    {sub === 'planner' && <p className="text-xs leading-5 text-muted-foreground">{t('page.flow.plannerHandoff')}</p>}
                    {sub === 'scout' && <p className="text-xs leading-5 text-muted-foreground">{t('page.flow.scoutHandoff')}</p>}
                    {(sub === 'selfcheck' || sub === 'rerun') && <p className="text-xs leading-5 text-muted-foreground">{t('page.flow.checkHandoff')}</p>}
                    {node.type === AGENT_NODE && <p className="text-xs leading-5 text-muted-foreground">{t('page.flow.agentOutletsHint')}</p>}
                    {node.type === SCRIPT_NODE && <p className="text-xs leading-5 text-muted-foreground">{t('page.flow.scriptOutletsHint')}</p>}
                    {node.type === HUMAN_NODE && <p className="text-xs leading-5 text-muted-foreground">{t('page.flow.humanOutletsHint')}</p>}
                  </div>
                )}
              </section>

              {/* 工位技能：引擎当前读取规划/施工/评审；其余角色只读说明（Agent 节点的技能在它自己的专用配置里） */}
              {kind === 'station' && node.type !== AGENT_NODE && (
                <section className="station-drawer-group">
                  <h3 className="station-drawer-title">{t('page.flow.drawerSkills')}</h3>
                  {skillsStation ? (
                    <div className="flex flex-col gap-1">
                      {(skillsRes.data?.skills ?? []).map((s) => (
                        <label key={s.identifier} className="flex min-h-7 cursor-pointer items-center gap-2 text-[13px]">
                          <input
                            type="checkbox"
                            className="size-4 accent-[var(--ring)]"
                            checked={boundSkills.has(s.identifier)}
                            onChange={(e) => toggleSkill(s.identifier, e.target.checked)}
                          />
                          <span className="min-w-0 truncate">{s.name}</span>
                          <span className="truncate text-xs text-muted-foreground">{s.identifier}</span>
                        </label>
                      ))}
                      {!skillsRes.data && <p className="text-xs text-muted-foreground">{t('page.flow.skillsLoading')}</p>}
                      <p className="mt-1 text-xs leading-5 text-muted-foreground">{t('page.flow.skillsHint')}</p>
                    </div>
                  ) : (
                    <p className="text-xs leading-5 text-muted-foreground">{t('page.flow.skillsReadonlyHint')}</p>
                  )}
                </section>
              )}

              {/* Agent 定义：共享表单（军团弹窗同款），同一条配置保存产道（tRPC putConfig）。
                  非挂卡角色按「生效卡槽」开放编辑（不把节点上的旧示例声明当作生效配置） */}
              {slotStation && (
                <section className="station-drawer-group station-drawer-agent">
                  <h3 className="station-drawer-title">{t('page.flow.drawerAgent')}</h3>
                  {!effective ? (
                    <p className="text-xs leading-5 text-muted-foreground">
                      {bindable ? t('page.flow.agentNoneBound') : t('page.flow.agentNoSlot')}
                    </p>
                  ) : !card ? (
                    <p className="text-xs leading-5 text-destructive">{vt('page.flow.agentMissing', { slug: effective.slug })}</p>
                  ) : (
                    <div className="flex flex-col gap-2">
                      <p className="text-xs leading-5 text-muted-foreground">
                        {sharing.length
                          ? vt('page.flow.agentSharedUse', { stations: sharing.join(t('page.flow.listSep')) })
                          : t('page.flow.agentSoloUse')}
                      </p>
                      {!bindable && (
                        <p className="text-xs leading-5 text-muted-foreground">
                          {cardSlug && cardSlug !== effective.slug
                            ? vt('page.flow.agentEffectiveDiffers', { declared: cardSlug, effective: effective.slug })
                            : vt('page.flow.agentEffectiveSlot', { slot: effective.slot })}
                        </p>
                      )}
                      {TASK_OVERRIDE_SLOTS.has(node.type) && (
                        <p className="text-xs leading-5 text-muted-foreground">{t('page.flow.agentTaskOverrideHint')}</p>
                      )}
                      <AgentEditorForm
                        key={card.slug}
                        card={card}
                        modelOptions={modelOptions}
                        skillOptions={agentSkillOptions}
                        harnessOptions={harnessOptions}
                        modelThinking={modelThinking}
                        saving={saveCard.isPending}
                        onSave={saveAgent}
                        onDirtyChange={reportAgentDirty}
                        actions={
                          <Button type="submit" size="sm" disabled={saveCard.isPending} className="self-start">
                            {saveCard.isPending ? <Loader2Icon className="animate-spin" /> : null}
                            {t('page.flow.agentSaveBtn')}
                          </Button>
                        }
                      />
                    </div>
                  )}
                </section>
              )}

              {/* 删除工位（复用画布删除产道；Agent 卡不受影响） */}
              {node.type !== INTAKE && (
                <section className="station-drawer-group">
                  <Button variant="ghost" className="text-destructive hover:text-destructive" onClick={askDelete}>
                    <Trash2Icon />
                    {t('page.flow.deleteStationBtn')}
                  </Button>
                </section>
              )}
            </div>
            <footer className="station-drawer-foot">
              <small className="text-xs text-muted-foreground">
                {p.dirty ? t('page.flow.drawerStatusDirty') : t('page.flow.drawerStatusClean')}
              </small>
              <Button size="sm" variant="outline" onClick={p.onClose}>
                {t('page.flow.drawerDone')}
              </Button>
            </footer>
          </>
        )}
      </aside>

      <ConfirmDialog
        open={!!confirmAsk}
        title={confirmAsk?.title ?? ''}
        description={confirmAsk?.description ?? ''}
        confirmLabel={confirmAsk?.confirmLabel ?? ''}
        cancelLabel={t('page.flow.stay')}
        onConfirm={() => {
          const action = confirmAsk?.action
          setConfirmAsk(null)
          action?.()
        }}
        onCancel={() => setConfirmAsk(null)}
      />
    </>
  )
}

/** 画布内桥（useReactFlow 只能在 ReactFlowProvider 内取）：把两件事交给页面层——
 *  「定位」（fitView 只认节点 id，边用两端节点定位）和「新节点落在哪」（可视区中心的流程坐标） */
interface FlowBridgeApi {
  fly: (nodeIds: string[]) => void
  /** 画布可视区的中心（流程坐标）；右侧抽屉开着时扣掉它占的那一截——放下去的节点要人看得见 */
  center: () => { x: number; y: number } | null
}
function FlowBridge({ onReady }: { onReady: (api: FlowBridgeApi) => void }) {
  const { fitView, screenToFlowPosition } = useReactFlow()
  // 兜底适配全图：React Flow 自带的初始 fitView 在容器、节点还没量好尺寸时会落空（2026-12-04 验收：打开 ps5
  // 只看得见最左三个节点，其余在视口外）。等全部节点量出尺寸后再适配一次——每次挂载（含切流程）只做这一次，
  // 之后人拖过的镜头不抢
  // 兜底适配全图：React Flow 自带的初始 fitView 在节点还没全部量好尺寸时就跑了（2026-12-04 验收：打开 ps5
  // 只看得见最左三个节点，其余在视口外）；它自带的 useNodesInitialized 在全部量好后也不翻 true，不指望它。
  // 这里自己判「所有节点都有了宽高」再适配一次——每次挂载（含切流程）只做这一次，之后人拖过的镜头不抢
  const allMeasured = useStore((s) => {
    if (s.nodeLookup.size === 0) return false
    for (const node of s.nodeLookup.values()) if (!node.measured.width || !node.measured.height) return false
    return true
  })
  const fitted = useRef(false)
  useEffect(() => {
    if (!allMeasured || fitted.current) return
    // 没适配到节点就不记，等下次再试
    void fitView(OVERVIEW_FIT).then((ok) => { if (ok) fitted.current = true })
  }, [allMeasured, fitView])
  useEffect(() => {
    onReady({
      fly: (nodeIds) => {
        void fitView({ nodes: nodeIds.map((id) => ({ id })), duration: 400, padding: 0.6, maxZoom: 1.2 })
      },
      center: () => {
        const canvas = document.querySelector('.flow-canvas')?.getBoundingClientRect()
        if (!canvas || canvas.width === 0) return null
        const drawer = document.querySelector('.station-drawer.open')?.getBoundingClientRect()
        const right = drawer && drawer.width > 0 ? drawer.left : canvas.right
        return screenToFlowPosition({ x: canvas.left + (right - canvas.left) / 2, y: canvas.top + canvas.height / 2 })
      },
    })
  }, [fitView, screenToFlowPosition, onReady])
  return null
}

function FlowPage() {
  const { t } = useTranslation()
  const vt = useVt()
  const { current: project, isAdmin: canManageAr } = useAuth()
  const api = useTRPC()
  const [activeWf, setActiveWf] = useState('dev')
  const [arMode, setArMode] = useState(false)
  const [arId, setArId] = useState<string | null>(null)
  const [arCanvasEpoch, setArCanvasEpoch] = useState(0)
  const [openedArWorkflow, setOpenedArWorkflow] = useState<string | null>(null)
  const [arBusy, setArBusy] = useState<'create' | ArAction['action'] | null>(null)
  const [arError, setArError] = useState<string | null>(null)
  // 三支柱（每个项目一套）：没就绪时「新建流程」先弹配置，启用后接回用户刚才选的方式
  const [arConfigOpen, setArConfigOpen] = useState(false)
  const [pendingCreate, setPendingCreate] = useState<'ar' | 'manual' | null>(null)
  const arRequest = useRef<symbol | null>(null)
  const [doc, setDoc] = useState<WorkflowDoc | null>(null)
  const [dirty, setDirty] = useState(false)
  // 打开时服务器上的文件就不合法（GET 带 issues 回来）：问题立刻标在节点上，一保存就摘掉
  const [openedBroken, setOpenedBroken] = useState(false)
  // 本地改动的起点=最后一次采纳/保存的那份（不变量：不脏 ⇒ doc===baseDoc）；分叉判定与保存前核对都拿它当基准
  const [baseDoc, setBaseDoc] = useState<WorkflowDoc | null>(null)
  // 暂存删除快照之后「保存过 / 丢弃过」的计数：撤销时据此判断自己还算不算数（见 stageDeletion / loadServerVersion）
  const saveRev = useRef(0)
  const discardRev = useRef(0)
  const [saving, setSaving] = useState(false)
  const [showOrgLayer, setShowOrgLayer] = useState(false)
  // 选中态（批 A）：xyflow 受控模式（节点由 props 传入）不替我们应用 select 变更——源码里
  // triggerNodeChanges 仅在非受控时更新内部状态，受控只回调 onNodesChange 等应用自己处理。
  // 节点/边又由 doc 派生，所以选中必须单独存一份并回写进派生结果，否则键盘删除永远选不中。
  const [selNodes, setSelNodes] = useState<Set<string>>(() => new Set())
  const [selEdges, setSelEdges] = useState<Set<string>>(() => new Set())
  // 正在看信息卡的那条线（批 B）：点空白、点工位、换选别的线、Esc、任何删除都会关
  const [inspectEdge, setInspectEdge] = useState<string | null>(null)
  // —— 工位编辑抽屉（批 D）：非模态右侧覆盖层。抽屉开着画布仍可交互（照 n8n NDV）；Esc 关 ——
  const [drawer, setDrawer] = useState<{ node: string } | null>(null)
  const [flashOi, setFlashOi] = useState<number | null>(null)
  // 出口本地编辑覆盖层：改过出口声明/改过名的节点集合——这些节点画布读本地投影（即时变），其余读 GET 派生表
  const [outletOverlay, setOutletOverlay] = useState<Set<string>>(() => new Set())
  // 抽屉里内嵌的 Agent 编辑表单有未保存改动时：关抽屉/换工位先问（不静默丢）
  const [agentCardDirty, setAgentCardDirty] = useState(false)
  const [discardAsk, setDiscardAsk] = useState<{ next: () => void } | null>(null)
  const doCloseDrawer = useCallback(() => {
    setDrawer(null)
    setFlashOi(null)
    setAgentCardDirty(false)
  }, [])
  const closeDrawer = useCallback(() => {
    if (agentCardDirty) {
      setDiscardAsk({ next: doCloseDrawer })
      return
    }
    doCloseDrawer()
  }, [agentCardDirty, doCloseDrawer])
  const openDrawerAt = useCallback(
    (nodeName: string, oi?: number) => {
      const go = () => {
        if (drawer?.node !== nodeName) setAgentCardDirty(false)
        setDrawer({ node: nodeName })
        setFlashOi(oi ?? null)
        setInspectEdge(null) // 信息卡与抽屉不同时挂
      }
      if (agentCardDirty && drawer?.node !== nodeName) {
        setDiscardAsk({ next: go })
        return
      }
      go()
    },
    [agentCardDirty, drawer],
  )
  // 双击是抽屉唯一入口；被删的工位（画布键盘删除）让抽屉自己收起
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      // 模态确认框/下拉弹层开着：Esc 归它们（不连带关掉底下的抽屉/信息卡）
      if (document.querySelector('[data-slot="dialog-content"], [data-slot="select-content"]')) return
      if (inspectEdge) {
        setInspectEdge(null)
        return
      }
      if (drawer) closeDrawer()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [inspectEdge, drawer, closeDrawer])
  useEffect(() => {
    if (drawer && doc && !doc.nodes.some((n) => n.name === drawer.node)) doCloseDrawer()
  }, [doc, drawer, doCloseDrawer])
  const [addStationType, setAddStationType] = useState(ADDABLE_STATIONS[0].type)
  // Ordinary workflows always start with Intake; an AR draft can be completely empty.
  const addableStations = arMode && !doc?.nodes.some((node) => node.type === INTAKE)
    ? [...ADDABLE_STATIONS, AR_INTAKE_PRESET] : ADDABLE_STATIONS
  const addPreset = () => addableStations.find((s) => s.type === addStationType) ?? ADDABLE_STATIONS[0]

  // —— 新建流程（手搭管线）：起好名字就是一份只有「进件→完成」的本地草稿（未保存=还没有文件）；
  //    保存走同一条 PUT 产道落成 workflows/<名字>.json。期间不向服务器取这份文档——文件还不存在，取了只会报错 ——
  const [newWf, setNewWf] = useState<string | null>(null)
  const [newAsk, setNewAsk] = useState(false)
  const [newName, setNewName] = useState('')
  const [newErr, setNewErr] = useState('')
  // —— 提单到此流程：画布上搭好就能直接提一张单进去（与进件页同一条 POST /tasks）——
  const [fileAsk, setFileAsk] = useState(false)
  const [fileTitle, setFileTitle] = useState('')
  const [fileAccept, setFileAccept] = useState('')
  const [filing, setFiling] = useState(false)
  // 提单到此流程时附带的材料（可选）：每份「名称＋正文」各成一份产物；一行都没填=没附
  const [fileMaterials, setFileMaterials] = useState<IntakeMaterial[]>([emptyMaterial()])
  const fileMaterialProblems = intakeMaterialRowProblems(filledMaterials(fileMaterials), {
    unnamed: t('page.components.intake.rowUnnamed'),
    sheetName: t('page.components.intake.rowSheetName'),
    dup: (n) => t('page.components.intake.rowDup', { n }),
    empty: t('page.components.intake.rowEmpty'),
  })

  const wfList = useQuery(api.workflows.queryOptions())
  // Agent 库清单（画布上的 Agent 节点要显示引用的那份叫什么名——清单缓存与抽屉/Agent 页共用）
  const agentsLib = useQuery(api.agentsList.queryOptions())
  const queryClient = useQueryClient()
  const arListKey = api.arList.queryKey(undefined)
  const arList = useQuery(api.arList.queryOptions(undefined, { enabled: arMode, retry: false }))
  const arSessions = arList.data?.sessions ?? []
  const arSession = arSessions.find((session) => session.id === arId)
  // 就绪与否每次按服务器现状现算：删了供应商或 Key，这边下一次重拉就会跟上
  const arConfig = useQuery(api.arConfig.queryOptions(undefined, { enabled: canManageAr, retry: false }))
  const arReady = arConfig.data?.readiness.ready === true
  const arNotReady = arConfig.data && !arConfig.data.readiness.ready ? arConfig.data.readiness.problems.map((problem) => problem.text) : []
  const arOutOfDate = !!(arSession && baseDoc && !sameDoc(baseDoc, arSession.doc))
  const wfQuery = useQuery(api.workflow.queryOptions({ name: activeWf }, { enabled: !newWf && !arMode }))
  // 服务器文档只在「没有未保存改动」时采纳（初载、切换工作流、空闲时的重拉）。脏时重拉回来的数据不动本地——
  // 否则断网重连一次，手上的改动就静默没了。与服务器是否分叉另算（serverChanged），交人裁决。
  useEffect(() => {
    if (!arMode && wfQuery.data && !dirty) {
      // 文件不合法时 GET 带 issues：文档对象本身不带它（编辑、保存后会残留，校验徽章收不掉），只留「打开时是坏的」标记
      const { issues: loadedIssues, ...clean } = wfQuery.data
      setDoc(clean)
      setBaseDoc(wfQuery.data)
      setOpenedBroken(!!loadedIssues?.length)
      // 注意：这里不清出口覆盖层。保存后的缓存同步（setQueryData(本地这份)）也会走这条路——
      // 那时 doc.edgeKinds 还是旧 GET 的，清了覆盖层画布会闪回旧出口；而覆盖层只决定用哪套解析
      // （本地声明解析读的也是当前 doc 的 parameters.outputs），残留条目永远无害。
    }
  }, [arMode, wfQuery.data, dirty])
  // 与服务器分叉：本地有未保存改动，且服务器现况已不是我们动手时那份
  const serverChanged = !!(!arMode && dirty && doc && baseDoc && wfQuery.data && !sameDoc(wfQuery.data, baseDoc))
  // 缺省页签：有 dev 看 dev（老行为不变）；没有 dev（新仓库、只用手搭流程的仓）就看清单里的第一条，
  // 不让人对着一条「dev.json 不存在」的报错起步。手上没改动、也不在没保存的新流程上时才自动切。
  useEffect(() => {
    const list = wfList.data?.workflows ?? []
    if (arMode || openedArWorkflow === activeWf || newWf || dirty || !list.length || list.some((w) => w.file === activeWf)) return
    setActiveWf(list[0]!.file)
    // 与 switchWorkflow 同一套收尾：节点名跨流程会撞，抽屉/选中态/信息卡不带着走
    doCloseDrawer()
    setInspectEdge(null)
    setSelNodes(new Set())
    setSelEdges(new Set())
  }, [wfList.data, activeWf, arMode, openedArWorkflow, dirty, newWf, doCloseDrawer])

  // —— 离开保护：有未保存改动时，离开（切工作流页签 / 站内跳转 / 关页刷新）先问——
  const [leaveAsk, setLeaveAsk] = useState<{ next?: string } | null>(null)
  const leaveResolve = useRef<((ok: boolean) => void) | null>(null)
  const askLeave = useCallback(
    (next?: string) =>
      new Promise<boolean>((resolve) => {
        leaveResolve.current?.(false) // 前一个未决的问题按「留下」收尾，免得挂死一次导航
        leaveResolve.current = resolve
        setLeaveAsk({ next })
      }),
    [],
  )
  const answerLeave = useCallback((ok: boolean) => {
    leaveResolve.current?.(ok)
    leaveResolve.current = null
    setLeaveAsk(null)
  }, [])
  useBlocker({
    // 返回 true=拦下，可 await——等人在确认框里选完。关页/刷新由 enableBeforeUnload 管；同路径跳转直接放行。
    shouldBlockFn: useCallback(
      async ({ current, next }) => {
        if (!dirty && !agentCardDirty) return false
        if (current.pathname === next.pathname) return false
        return !(await askLeave())
      },
      [dirty, agentCardDirty, askLeave],
    ),
    enableBeforeUnload: dirty || agentCardDirty,
  })

  // A canvas replacement retires the old selection, drawer and undo snapshots. Keeping this
  // boundary separate from session cache updates prevents a GET or an old reply from changing edits.
  const replaceCanvas = (next: WorkflowDoc | null) => {
    discardRev.current++
    setArCanvasEpoch((epoch) => epoch + 1) // refit only when a different draft document is explicitly adopted
    setDoc(next)
    setBaseDoc(next)
    setDirty(false)
    setOpenedBroken(false)
    setOutletOverlay(new Set())
    setInspectEdge(null)
    setSelNodes(new Set())
    setSelEdges(new Set())
    doCloseDrawer()
  }
  const switchArMode = async (next: boolean) => {
    if (saving || arRequest.current || next === arMode) return
    if ((dirty || agentCardDirty) && !(await askLeave(next ? t('page.flow.ar.title') : activeWf))) return
    setNewWf(null)
    setArMode(next)
    setArError(null)
    replaceCanvas(next ? arSession?.doc ?? null : null)
  }
  const selectArSession = async (id: string) => {
    if (!arMode || arRequest.current) return false
    const session = queryClient.getQueryData(arListKey)?.sessions.find((item) => item.id === id)
    if (!session) return false
    if ((dirty || agentCardDirty) && !(await askLeave(session.name))) return false
    setArId(id)
    setArError(null)
    replaceCanvas(session.doc)
    return true
  }
  const adoptOpenedWorkflow = (name: string) => {
    setArMode(false)
    setOpenedArWorkflow(name)
    setActiveWf(name)
    replaceCanvas(null)
    void queryClient.invalidateQueries({ queryKey: api.workflow.queryKey({ name }) })
    void queryClient.invalidateQueries(api.workflows.pathFilter())
  }
  const goToOpenedWorkflow = async (name: string) => {
    if (arRequest.current) return
    if ((dirty || agentCardDirty) && !(await askLeave(name))) return
    adoptOpenedWorkflow(name)
  }

  // The async result must still belong to the mounted editor and the exact canvas that started it.
  // Save can finish after a further local edit; advance its baseline, but never replace those edits.
  const canvasNow = useRef({ doc, dirty, arMode, arId, project })
  useLayoutEffect(() => {
    canvasNow.current = { doc, dirty, arMode, arId, project }
  }, [doc, dirty, arMode, arId, project])
  useLayoutEffect(() => () => { arRequest.current = null }, [])
  const cacheArSession = (session: ArSession) => {
    queryClient.setQueryData(arListKey, (previous) => {
      const sessions = previous?.sessions ?? []
      if (sessions.some((item) => item.id === session.id && item.revision > session.revision)) return previous
      return { sessions: [session, ...sessions.filter((item) => item.id !== session.id)] }
    })
  }
  const runArRequest = async (
    action: NonNullable<typeof arBusy>,
    request: () => Promise<{ session: ArSession }>,
    apply: (session: ArSession) => void,
  ) => {
    if (!arMode || arRequest.current) return false
    const token = Symbol()
    const context = canvasNow.current
    const stillCurrent = () => arRequest.current === token && canvasNow.current.arMode && canvasNow.current.arId === context.arId && canvasNow.current.project === context.project
    arRequest.current = token
    setArBusy(action)
    setArError(null)
    try {
      // Cancel older GETs started before this write; an explicit refresh after a conflict is safe.
      await queryClient.cancelQueries({ queryKey: arListKey, exact: true })
      if (!stillCurrent()) return false
      const { session } = await request()
      if (!stillCurrent()) return false
      await queryClient.cancelQueries({ queryKey: arListKey, exact: true })
      if (!stillCurrent()) return false
      cacheArSession(session)
      const latest = queryClient.getQueryData(arListKey)?.sessions.find((item) => item.id === session.id)
      if (latest?.revision !== session.revision) return false
      apply(session)
      return true
    } catch (error) {
      if (stillCurrent()) {
        setArError(error instanceof Error ? error.message : String(error))
        void arList.refetch()
        // 三支柱在讨论途中失去了运行条件：重拉就绪状态，面板会给出提示和去处
        if (error instanceof ApiError && error.code === 'ar_not_ready') void queryClient.invalidateQueries(api.arConfig.pathFilter())
      }
      return false
    } finally {
      if (arRequest.current === token) {
        arRequest.current = null
        setArBusy(null)
      }
    }
  }
  const startArSession = async (input: ArCreate) => {
    if (!arMode || arRequest.current) return false
    if ((dirty || agentCardDirty) && !(await askLeave(input.name))) return false
    const before = canvasNow.current.doc
    return runArRequest('create', () => createArSession(input), (session) => {
      if (canvasNow.current.doc !== before) return
      setArId(session.id)
      replaceCanvas(session.doc)
    })
  }
  const updateArSession = async (input: ArAction) => {
    const session = arSession
    const before = canvasNow.current.doc
    const savingDraft = input.action === 'save'
    if (!session || arOutOfDate || session.status === 'opened' || (!savingDraft && dirty)) return false
    return runArRequest(input.action, () => actOnArSession(session, input), (next) => {
      const unchanged = canvasNow.current.doc === before
      if (savingDraft) {
        saveRev.current++
        setBaseDoc(next.doc)
        if (unchanged) {
          setDoc(next.doc)
          setDirty(false)
        }
        toast.success(t('page.flow.ar.draftSaved'))
      } else if (unchanged && !canvasNow.current.dirty) {
        if (input.action === 'open' && next.opened) adoptOpenedWorkflow(next.opened)
        else if (!before || !sameDoc(next.doc, before)) replaceCanvas(next.doc)
      }
    })
  }

  const switchWorkflow = async (name: string) => {
    if (name === activeWf) return
    if (dirty && !(await askLeave(name))) return // 页签是受控的：不调 setActiveWf 就不切
    setActiveWf(name)
    setDirty(false)
    setDoc(null)
    setBaseDoc(null)
    setInspectEdge(null) // 线的编号按「源-目标-出口」拼，跨工作流会撞：信息卡不跨页签带
    setSelNodes(new Set()) // 节点名跨工作流会撞：选中态不跨页签带
    setSelEdges(new Set())
    doCloseDrawer() // 工位名跨工作流会撞：抽屉不跨页签带
    setNewWf(null) // 没保存的新流程就此丢弃（上面问过了）
  }

  /** 新建流程的起名检查：文件名=流程名（后端只留字母数字、下划线、连字符和中文），不能和已有的重名 */
  const wfNameError = (v: string) => {
    if (!v) return t('page.flow.wfNameEmpty')
    if (!/^[-\w\u4e00-\u9fa5]+$/.test(v)) return t('page.flow.wfNameChars')
    if ((wfList.data?.workflows ?? []).some((w) => w.file === v)) return vt('page.flow.wfNameDup', { name: v })
    return ''
  }
  /** 「新建流程」的两种方式（n8n 只有一个按钮直接进空白画布；这里默认走 AR，手搭留作次入口）：
   *  本项目三支柱没就绪时两种都先弹配置，启用后接回用户刚才选的方式。 */
  const beginCreate = (mode: 'ar' | 'manual') => {
    if (mode === 'manual') {
      setNewName('')
      setNewErr('')
      setNewAsk(true)
    } else {
      void switchArMode(true)
    }
  }
  const startCreate = (mode: 'ar' | 'manual') => {
    if (arReady) {
      beginCreate(mode)
      return
    }
    setPendingCreate(mode)
    setArConfigOpen(true)
  }
  const openArConfig = () => {
    setPendingCreate(null)
    setArConfigOpen(true)
  }
  const startNewWorkflow = async () => {
    const name = newName.trim()
    const err = wfNameError(name)
    if (err) {
      setNewErr(err)
      return
    }
    setNewAsk(false)
    if (dirty && !(await askLeave(name))) return // 手上有改动：对话框先关，离开确认框接手
    setNewWf(name)
    setActiveWf(name)
    setDoc({
      name,
      nodes: [
        { name: '进件', type: INTAKE, typeVersion: 1, position: [80, 160], parameters: {} },
        { name: '完成', type: 'hardesk.station.done', typeVersion: 1, position: [480, 160], parameters: {} },
      ],
      connections: { 进件: { main: [[{ node: '完成', type: 'main', index: 0 }]] } },
    })
    setBaseDoc(null)
    setDirty(true)
    setInspectEdge(null)
    setSelNodes(new Set())
    setSelEdges(new Set())
    doCloseDrawer()
  }
  const fileToWorkflow = async () => {
    setFiling(true)
    try {
      const materials = filledMaterials(fileMaterials)
      const r = await trpc.fileTask.mutate({ title: fileTitle.trim(), acceptanceCriteria: fileAccept.trim(), workflow: activeWf, ...(materials.length ? { materials } : {}) })
      toast.success(vt('page.flow.filedToast', { id: r.filed.slice(0, 8), title: r.title, name: activeWf }))
      setFileAsk(false)
      setFileTitle('')
      setFileAccept('')
      setFileMaterials([emptyMaterial()])
      void queryClient.invalidateQueries(api.board.pathFilter())
    } catch (e) {
      toast.error(toApiError(e).message)
    } finally {
      setFiling(false)
    }
  }

  // —— 即时校验（批 A；批 8 改本地）：文档脏 → 直接在前端跑 shared 的同一份校验器，不再防抖打服务器。
  //    规则只有一份（shared/schemas/workflow.ts）。保存时服务端仍全量校验，另查三支柱就绪与在途单停着的工位。
  //    结论是按文档对象缓存的派生值，不进 state（不级联渲染）。
  const workflowVerdict = useMemo<{ forDoc: WorkflowDoc; status: 'ok' | 'bad'; issues: Issue[] } | null>(() => {
    if (arMode || !doc || !(dirty || openedBroken)) return null
    const result = validateWorkflowDoc(toBody(doc))
    return { forDoc: doc, status: result.ok ? 'ok' : 'bad', issues: result.ok ? [] : result.issues.map((issue) => locateIssue(issue, doc)) }
  }, [arMode, doc, dirty, openedBroken])
  const flyRef = useRef<((nodeIds: string[]) => void) | null>(null)
  const centerRef = useRef<FlowBridgeApi['center'] | null>(null)
  const onFlowReady = useCallback((api: FlowBridgeApi) => {
    flyRef.current = api.fly
    centerRef.current = api.center
  }, [])
  // 什么时候要校验：手上有未保存改动；或者打开时文件就不合法——那不算「未保存改动」（离开不拦人），
  // 但问题要立刻标在节点上，修好才存得下去
  const arVerdict = useMemo(() => {
    if (!arMode || !doc || !arSession || dirty || arOutOfDate) return null
    const messages = [...(arSession.designIssues ?? []), ...arSession.issues]
    return messages.length ? { forDoc: doc, status: 'bad' as const, issues: messages.map((message) => locateIssueByMessage(message, doc)) } : null
  }, [arMode, doc, arSession, dirty, arOutOfDate])
  const verdict = arMode ? arVerdict : workflowVerdict
  const needsCheck = arMode ? !!arVerdict : dirty || openedBroken
  const fresh = !!doc && needsCheck && verdict?.forDoc === doc // 结论是否对得上手上这份文档
  const issues = fresh && verdict?.status === 'bad' ? verdict.issues : []
  const check: 'idle' | 'checking' | 'ok' | 'bad' = !doc || !needsCheck ? 'idle' : issues.length ? 'bad' : fresh ? 'ok' : 'checking'
  // 点名元素从结论（稳定的状态对象）派生；issues 是逐次渲染重算的派生值，不进依赖——否则红标集合每次都是新对象，连带让节点/边的 memo 失效
  const badNodes = useMemo(
    () => new Set(fresh && verdict?.status === 'bad' ? verdict.issues.flatMap((i) => i.nodeIds) : []),
    [verdict, fresh],
  )
  const badEdges = useMemo(
    () => new Set(fresh && verdict?.status === 'bad' ? verdict.issues.flatMap((i) => i.edgeIds) : []),
    [verdict, fresh],
  )
  // 每个工位各自的问题清单（工位上的问题图标悬停列出）——同上，从结论对象派生
  const issuesByNode = useMemo(() => {
    const map = new Map<string, string[]>()
    for (const issue of fresh && verdict?.status === 'bad' ? verdict.issues : []) {
      for (const nodeId of issue.nodeIds) {
        if (!map.has(nodeId)) map.set(nodeId, [])
        map.get(nodeId)!.push(issue.message)
      }
    }
    return map
  }, [verdict, fresh])

  // 工位活体计数（Slice 6 精确版）：按任务 station 字段（DAG 节点名）计数，5s 轮询
  const board = useQuery(api.board.queryOptions(undefined, { refetchInterval: 5_000 }))

  // 组织关系图层（叠加，默认关；端点 404/异常则整功能隐去）
  const legion = useQuery(api.legion.queryOptions(undefined, { retry: false, refetchOnWindowFocus: false, refetchInterval: 60_000 }))

  // 每个节点上的在途单拆两份：正在跑的（绿灯转圈）和停在「等人」的（黄灯静止）
  const stationTasks = useMemo(() => {
    const map: Record<string, { running: BoardTask[]; waiting: BoardTask[] }> = {}
    if (arMode) return map // a design draft has no live tasks
    for (const task of board.data ?? []) {
      if (isSettled(task) || !task.station) continue
      const slot = (map[task.station] ??= { running: [], waiting: [] })
      ;(task.status === 'awaiting_human' ? slot.waiting : slot.running).push(task)
    }
    return map
  }, [arMode, board.data])

  // 管线活数（tab 徽章用）：按 workflow 字段分组
  const wfLiveCount = useMemo(() => {
    const counts: Record<string, number> = {}
    for (const task of board.data ?? []) {
      if (isSettled(task)) continue
      const wf = task.workflow ?? 'dev'
      counts[wf] = (counts[wf] ?? 0) + 1
    }
    return counts
  }, [board.data])

  const nodes = useMemo<Node[]>(() => {
    if (!doc) return []
    const libAgents = agentsLib.data?.agents
    return doc.nodes.map((n) => {
      const parts = n.type.split('.') // hardesk.<kind>.<sub>
      const kind = parts[1] ?? ''
      return {
        id: n.name,
        type: kind === 'note' ? 'sticky' : 'station',
        position: { x: n.position[0], y: n.position[1] },
        selected: selNodes.has(n.name),
        data:
          kind === 'note'
            ? ({ parameters: n.parameters, bad: badNodes.has(n.name), issues: issuesByNode.get(n.name) } satisfies StickyData)
            : ({
                kind,
                sub: parts[2] ?? '',
                active: stationTasks[n.name]?.running.length ?? 0,
                waiting: stationTasks[n.name]?.waiting.length ?? 0,
                tasksHere: [...(stationTasks[n.name]?.running ?? []), ...(stationTasks[n.name]?.waiting ?? [])],
                resolvedCard: n.resolvedCard ?? null,
                // Agent 节点显示 Agent 的名字（内联 name／库里的名字），不是节点名
                agentName: n.type === AGENT_NODE ? agentDisplayNameOf(n, libAgents) : undefined,
                bad: badNodes.has(n.name),
                outlets: outletsOf(doc, n.name, n.type, outletOverlay), // 出口表（GET 派生＋本地编辑覆盖层）：决定画几个出口圆点、各叫什么
                issues: issuesByNode.get(n.name),
              } satisfies StationData),
      }
    })
  }, [doc, stationTasks, badNodes, selNodes, issuesByNode, outletOverlay, agentsLib.data])

  const edges = useMemo<Edge[]>(() => {
    if (!doc) return []
    const out: Edge[] = []
    const typeOf = (name: string) => doc.nodes.find((n) => n.name === name)?.type ?? ''
    for (const [src, byType] of Object.entries(doc.connections)) {
      for (const outputs of Object.values(byType)) {
        outputs?.forEach((targets, oi) => {
          targets?.forEach((target) => {
            const id = edgeId(src, target.node, oi)
            const bad = badEdges.has(id) // 即时校验点名的边：红虚线
            // 边的类型 ≡ 源出口的类型（出口表 GET 派生＋本地编辑覆盖层）；校验点名的边一律红虚线，压过类型色
            const outlet = outletsOf(doc, src, typeOf(src), outletOverlay).find((o) => o.oi === oi)
            const kind: EdgeKind = outlet?.kind ?? 'flow'
            const stroke = bad ? '#d03050' : (EDGE_STYLE[kind]?.stroke ?? EDGE_STYLE.flow.stroke)
            out.push({
              id,
              source: src,
              sourceHandle: outletHandle(oi), // 从源工位的哪个出口圆点出
              target: target.node,
              selected: selEdges.has(id),
              type: 'flow', // 自定义边：按类型上色 + 中点 ✕ + 信息卡
              data: {
                src,
                dst: target.node,
                oi,
                kind,
                srcLabel: outlet?.label ?? null,
                bad,
                inspect: inspectEdge === id,
              } satisfies FlowEdgeData,
              style: {
                stroke,
                strokeWidth: bad ? 2.5 : 1.5,
                ...(bad
                  ? { strokeDasharray: '6 4' }
                  : EDGE_STYLE[kind]?.dash
                    ? { strokeDasharray: EDGE_STYLE[kind].dash as string }
                    : {}),
              },
              markerEnd: { type: MarkerType.ArrowClosed, color: stroke },
            })
          })
        })
      }
    }
    if (!arMode && showOrgLayer && legion.data && doc) {
      const names = new Set(doc.nodes.map((n) => n.name))
      legion.data.relations.forEach((r, i) => {
        if (!names.has(r.from) || !names.has(r.to)) return
        out.push({
          id: `org-${i}`,
          source: r.from,
          target: r.to,
          deletable: false, // 叠加层不是工作流连线：不可删（保持默认边类型，不走 FlowEdge）
          style: { stroke: ORG_COLOR[r.type] ?? '#999', strokeWidth: 1, opacity: 0.3 },
          markerEnd: { type: MarkerType.ArrowClosed, color: ORG_COLOR[r.type] ?? '#999' },
        })
      })
    }
    return out
  }, [doc, arMode, showOrgLayer, legion.data, badEdges, selEdges, inspectEdge, outletOverlay])

  // —— 拖位→脏标→保存=整文档回写（坐标长节点上，PUT 走 Agent 同一入口） ——
  //    select 变更另入本地选中集（见 applySelect）——
  const onNodesChange = useCallback((changes: NodeChange[]) => {
    applySelect(changes, setSelNodes)
    setDoc((prev) => {
      if (!prev) return prev
      const posById = new Map<string, { x: number; y: number }>()
      for (const ch of changes) {
        if (ch.type === 'position' && ch.position) posById.set(ch.id, ch.position)
      }
      if (posById.size === 0) return prev
      let mutated = false
      const nextNodes = prev.nodes.map((n) => {
        const p = posById.get(n.name)
        if (!p) return n
        mutated = true
        return { ...n, position: [p.x, p.y] as [number, number] }
      })
      return mutated ? { ...prev, nodes: nextNodes } : prev
    })
  }, [])
  const onEdgesChange = useCallback((changes: EdgeChange[]) => {
    applySelect(changes, setSelEdges)
  }, [])

  const onNodeDragStop = useCallback((_e: unknown, node: Node) => {
    setDoc((prev) => {
      if (!prev) return prev
      const rounded = [Math.round(node.position.x), Math.round(node.position.y)] as [number, number]
      if (prev.nodes.every((n) => n.name !== node.id)) return prev
      return {
        ...prev,
        nodes: prev.nodes.map((n) =>
          n.name === node.id ? { ...n, position: rounded } : n,
        ),
      }
    })
    setDirty(true)
  }, [])

  const saveWorkflow = async ({ overwrite = false }: { overwrite?: boolean } = {}) => {
    // bad=即时校验已点名，保存必被同一规则拒；serverChanged=与服务器分叉，走提示条上的二选一
    if (arMode || !doc || !dirty || saving || check === 'bad' || (serverChanged && !overwrite)) return
    const born = newWf // 这次保存是不是新流程的首次落盘
    setSaving(true)
    try {
      // 保存前核对服务器现况：工作流文件没有版本号、后写者赢——有人在我们改动期间写过就不硬覆盖，
      // 把现况写进缓存让 serverChanged 成立，提示条交人裁决。核不到（网络）就照常走 PUT，由 PUT 报错。
      if (!overwrite && baseDoc) {
        const latest = await trpc.workflow.query({ name: activeWf }).catch(() => null)
        if (latest && !sameDoc(latest, baseDoc)) {
          queryClient.setQueryData(api.workflow.queryKey({ name: activeWf }), latest)
          return
        }
      }
      await trpc.putWorkflow.mutate({ doc: toBody(doc) })
      // 顺序不能反：缓存先同步成本地这份，再摘脏标——不脏时采纳到的才是刚保存的这份，不是陈旧缓存
      queryClient.setQueryData(api.workflow.queryKey({ name: activeWf }), doc as Outputs['workflow'])
      setBaseDoc(doc)
      saveRev.current++
      toast.success(born ? vt('page.flow.workflowCreated', { name: born }) : t('page.flow.savedToast'))
      setDirty(false)
      setOpenedBroken(false)
      if (born) {
        // 新流程的第一下保存：先把这一条补进清单缓存，再摘「未保存」页签。清单要等下面的重拉才带上新文件，
        // 中间那一帧里当前流程「不在清单、也不脏」，「缺省页签」会把人切到清单第一条去。
        queryClient.setQueryData(
          api.workflows.queryKey(undefined),
          (old) => (old && !old.workflows.some((w) => w.file === born)
            ? { ...old, workflows: [...old.workflows, { file: born, name: doc.name, description: doc.description ?? '' }] }
            : old),
        )
        setNewWf(null)
      }
      // 清单重拉：新流程进页签；修好的坏流程摘掉「有问题」、提单恢复
      void queryClient.invalidateQueries(api.workflows.pathFilter())
    } catch (e) {
      const err = toApiError(e)
      // 三支柱在编辑期间失去了运行条件：新流程这一下存不进去，给出配置的去处（已有流程不受影响）
      if (err.code === 'ar_not_ready') {
        toast.error(err.message)
        void queryClient.invalidateQueries(api.arConfig.pathFilter())
        setPendingCreate(null)
        setArConfigOpen(true)
        return
      }
      // 校验不过时后端一次回全部问题：逐条列出（只有一句就照旧）
      const list = err.errors.length > 1 ? err.errors : []
      toast.error(
        list.length ? (
          <span className="whitespace-pre-line">{list.map((m) => `• ${m}`).join('\n')}</span>
        ) : (
          err.message
        ),
      )
    } finally {
      setSaving(false)
    }
  }
  // 与服务器分叉时的出口之一：放弃本地改动，采纳服务器那份（toast 里的删除撤销随之作废）
  const loadServerVersion = () => {
    if (!wfQuery.data) return
    setDoc(wfQuery.data)
    setBaseDoc(wfQuery.data)
    setDirty(false)
    setInspectEdge(null) // 被看的那根线可能已经不在服务器版本里
    setSelNodes(new Set())
    setSelEdges(new Set())
    setOutletOverlay(new Set())
    doCloseDrawer() // 打开着的工位可能已不在服务器版本里
    discardRev.current++ // 还活着的删除 toast 上的撤销随之作废（见 stageDeletion 里的判断）
    toast(t('page.flow.loadedServer'))
  }

  // —— 删除（批 A）：进件是管线唯一入口且画布暂无再加入口——不可删。onBeforeDelete 在所有删除回调之前
  //    触发：把进件连同它的边从待删集合里摘掉（硬锴先挡，同禁自环）——
  const onBeforeDelete = useCallback(
    async ({ nodes, edges }: { nodes: Node[]; edges: Edge[] }) => {
      const blocked = nodes.filter((n) => doc?.nodes.find((m) => m.name === n.id)?.type === 'hardesk.station.intake')
      if (!blocked.length) return true
      toast.error(t('page.flow.deleteIntake'))
      const names = new Set(blocked.map((n) => n.id))
      return {
        nodes: nodes.filter((n) => !names.has(n.id)),
        edges: edges.filter((e) => !names.has(e.source) && !names.has(e.target)),
      }
    },
    [doc, t],
  )

  // 同一次删除动作里 xyflow 先后回调边、节点（同一拍）：合并成一条 toast + 一份撤销快照
  const pendingDel = useRef<{ snapshot: WorkflowDoc; wasDirty: boolean; nodeNames: string[]; edgeCount: number; saveRev: number; discardRev: number; timer?: ReturnType<typeof setTimeout> } | null>(null)
  const stageDeletion = useCallback(
    (mutate: (d: WorkflowDoc) => WorkflowDoc, what: { nodeNames?: string[]; edges?: number }) => {
      if (!doc) return
      setInspectEdge(null) // 被看的线可能就在这次删除里：信息卡一并收起
      const p = (pendingDel.current ??= {
        snapshot: doc,
        wasDirty: dirty,
        nodeNames: [],
        edgeCount: 0,
        saveRev: saveRev.current, // 暂存时的计数：之后保存过，撤销=把旧文档当作新的未保存改动；丢弃过，撤销作废
        discardRev: discardRev.current,
      })
      if (what.nodeNames) p.nodeNames.push(...what.nodeNames)
      if (what.edges) p.edgeCount += what.edges
      setDoc((prev) => (prev ? mutate(prev) : prev))
      setDirty(true)
      if (p.timer) clearTimeout(p.timer)
      p.timer = setTimeout(() => {
        pendingDel.current = null
      const { snapshot, wasDirty, nodeNames, saveRev: stagedSave, discardRev: stagedDiscard } = p
      // 工位被删时连线是连带删的：有工位只报工位（一个报名字，多个报个数），不把「已删除连线」重复念一遍
      const text =
        nodeNames.length === 1
          ? vt('page.flow.deletedNode', { name: nodeNames[0] })
          : nodeNames.length > 1
            ? vt('page.flow.deletedNodes', { n: nodeNames.length })
            : t('page.flow.deletedEdge')
      const id = toast(text, {
        action: {
          label: t('page.flow.undo'),
          onClick: () => {
            if (discardRev.current !== stagedDiscard) return toast.dismiss(id) // 期间已载入服务器版本：人已明确丢弃，这份撤销作废
            setDoc(snapshot)
            setDirty(wasDirty || saveRev.current !== stagedSave) // 保存之后再撤销=把旧文档当作一条新的未保存改动
          },
        },
      })
      }, 0)
    },
    [doc, dirty, t, vt],
  )
  const onNodesDelete = useCallback(
    (deleted: Node[]) => {
      if (!deleted.length) return
      setSelNodes((prev) => {
        const next = new Set(prev)
        for (const n of deleted) next.delete(n.id)
        return next
      })
      stageDeletion(
        (d) => deleted.reduce((acc, n) => removeNodeFromDoc(acc, n.id), d),
        { nodeNames: deleted.map((n) => n.id) },
      )
    },
    [stageDeletion],
  )
  const onEdgesDelete = useCallback(
    (deleted: Edge[]) => {
      const flowEdges = deleted.flatMap((e) => (e.data ? [e.data as FlowEdgeData] : []))
      if (!flowEdges.length) return
      setSelEdges((prev) => {
        const next = new Set(prev)
        for (const e of deleted) next.delete(e.id)
        return next
      })
      stageDeletion((d) => flowEdges.reduce((acc, e) => removeEdgeFromDoc(acc, e), d), { edges: flowEdges.length })
    },
    [stageDeletion],
  )
  const deleteEdge = useCallback(
    (e: FlowEdgeData) => {
      setSelEdges((prev) => {
        const next = new Set(prev)
        next.delete(edgeId(e.src, e.dst, e.oi))
        return next
      })
      stageDeletion((d) => removeEdgeFromDoc(d, e), { edges: 1 })
    },
    [stageDeletion],
  )

  // —— 批 D：抽屉的工位级编辑产道（一律改 doc→脏标→保存=整文档 PUT；语义终审在后端校验） ——
  /** 改名：name 是 connections 的键——连带重写全部引用；抽屉与选中态跟着新名字走 */
  const renameStation = useCallback(
    (from: string, to: string) => {
      setDoc((prev) => (prev ? renameInDoc(prev, from, to) : prev))
      setDrawer((prev) => (prev && prev.node === from ? { ...prev, node: to } : prev))
      setSelNodes((prev) => {
        if (!prev.has(from)) return prev
        const next = new Set(prev)
        next.delete(from)
        next.add(to)
        return next
      })
      setOutletOverlay((prev) => {
        // 派生表按名键：改过名的节点本地投影接管（键已对不上）
        if (!prev.has(from)) return prev
        const next = new Set(prev)
        next.delete(from)
        next.add(to)
        return next
      })
      setDirty(true)
    },
    [],
  )
  /** 挂卡：引擎只读侦察/设计/整合的 parameters.card；解绑=删键（不留空字符串） */
  const bindCard = useCallback((nodeName: string, card: string | null) => {
    setDoc((prev) => {
      if (!prev) return prev
      return {
        ...prev,
        nodes: prev.nodes.map((n) => {
          if (n.name !== nodeName) return n
          const parameters = { ...n.parameters }
          if (card) parameters.card = card
          else delete parameters.card
          return { ...n, parameters }
        }),
      }
    })
    setDirty(true)
  }, [])
  /** 改出口声明（改边类型的唯一入口）："<kind>[:<中文名字>]"。没声明的工位第一次编辑=落一份声明 */
  const setOutletDecl = useCallback((nodeName: string, oi: number, patch: { kind?: EdgeKind; label?: string }) => {
    setOutletOverlay((prev) => (prev.has(nodeName) ? prev : new Set(prev).add(nodeName)))
    setDoc((prev) => {
      if (!prev) return prev
      const node = prev.nodes.find((n) => n.name === nodeName)
      if (!node || node.type === INTAKE) return prev
      const decl = declaredStrings(node)
      const current = decl?.[oi] ? parseOutletString(decl[oi]) : parseOutletString(defaultOutletString(node.type, oi, { reject: '', conflict: '', fail: '', sendBack: '' }))
      const kind = patch.kind ?? current.kind
      const label = patch.label !== undefined ? patch.label : (current.label ?? '')
      const next = [...(decl ?? ['flow'])]
      while (next.length <= oi) next.push('flow')
      next[oi] = label.trim() ? `${kind}:${label}` : kind
      return {
        ...prev,
        nodes: prev.nodes.map((n) => (n.name === nodeName ? { ...n, parameters: { ...n.parameters, outputs: next } } : n)),
      }
    })
    setDirty(true)
  }, [])
  /** 加出口：只加到类型允许的末尾（评审/设计第 2 口=驳回、合并闸第 2 口=冲突恢复），不动既有下标 */
  const addOutlet = useCallback(
    (nodeName: string) => {
      setOutletOverlay((prev) => (prev.has(nodeName) ? prev : new Set(prev).add(nodeName)))
      setDoc((prev) => {
        if (!prev) return prev
        const node = prev.nodes.find((n) => n.name === nodeName)
        if (!node || node.type === INTAKE) return prev
        const decl = [...(declaredStrings(node) ?? ['flow'])]
        if (decl.length >= maxOutletsOf(node.type)) return prev
        let entry = defaultOutletString(node.type, decl.length, {
          reject: t('page.flow.outletDefaultRejectLabel'),
          conflict: t('page.flow.outletDefaultConflictLabel'),
          fail: t('page.flow.scriptFailLabel'),
          sendBack: t('page.flow.humanRejectLabel'),
        })
        // Agent 按出口名选路（没起名的按「完成／打回」算）：缺省名撞了就顺延编号——不然后加的那个永远选不到
        if (node.type === AGENT_NODE) {
          const base = parseOutletString(entry)
          const taken = new Set(decl.map((s) => nameOfOutlet(s)))
          let label = base.label ?? ''
          for (let k = 2; taken.has(label); k++) label = `${base.label}${k}`
          if (label !== base.label) entry = `${base.kind}:${label}`
        }
        decl.push(entry)
        return {
          ...prev,
          nodes: prev.nodes.map((n) => (n.name === nodeName ? { ...n, parameters: { ...n.parameters, outputs: decl } } : n)),
        }
      })
      setDirty(true)
    },
    [t],
  )
  /** 删出口（仅末尾已声明的出口）：声明去掉一格，其后的连线随数组前移——始终挂在同一份声明上（下标=语义）。
   *  已连线的出口由抽屉先确认；这里连带清掉 main[oi] 的线。 */
  const removeOutlet = useCallback((nodeName: string, oi: number) => {
    setOutletOverlay((prev) => (prev.has(nodeName) ? prev : new Set(prev).add(nodeName)))
    setDoc((prev) => {
      if (!prev) return prev
      const node = prev.nodes.find((n) => n.name === nodeName)
      const decl = node ? declaredStrings(node) : null
      if (!node || !decl || oi < 1 || oi !== decl.length - 1) return prev
      const connections = { ...prev.connections }
      if (connections[nodeName]) {
        const main = [...(connections[nodeName].main ?? [])]
        connections[nodeName] = { ...connections[nodeName], main: trimTrailingEmpty(main.filter((_, i) => i !== oi)) }
      }
      return {
        ...prev,
        nodes: prev.nodes.map((n) =>
          n.name === nodeName ? { ...n, parameters: { ...n.parameters, outputs: decl.filter((_, i) => i !== oi) } } : n,
        ),
        connections,
      }
    })
    setDirty(true)
  }, [])
  /** 工位技能（引擎当前读取规划/施工/评审）：空集=删键 */
  const setStationSkills = useCallback((nodeName: string, skills: string[]) => {
    setDoc((prev) => {
      if (!prev) return prev
      return {
        ...prev,
        nodes: prev.nodes.map((n) => {
          if (n.name !== nodeName) return n
          const parameters = { ...n.parameters }
          if (skills.length) parameters.skills = skills
          else delete parameters.skills
          return { ...n, parameters }
        }),
      }
    })
    setDirty(true)
  }, [])
  /** 抽屉删工位：走画布删除同一条产道（快照+toast 撤销），抽屉一并收起 */
  const deleteStationFromDrawer = useCallback(
    (nodeName: string) => {
      setDrawer(null)
      setFlashOi(null)
      setAgentCardDirty(false)
      stageDeletion((d) => removeNodeFromDoc(d, nodeName), { nodeNames: [nodeName] })
    },
    [stageDeletion],
  )
  /** 手搭管线节点的参数（Agent／脚本／人工）：浅合并进 parameters；空串/null=没填（或要删的旧键），删键不留空壳 */
  const setNodeParams = useCallback((nodeName: string, patch: Record<string, unknown>) => {
    setDoc((prev) => {
      if (!prev) return prev
      return {
        ...prev,
        nodes: prev.nodes.map((n) => {
          if (n.name !== nodeName) return n
          const parameters = { ...n.parameters }
          for (const [key, value] of Object.entries(patch)) {
            if (value === '' || value === null) delete parameters[key]
            else parameters[key] = value
          }
          return { ...n, parameters }
        }),
      }
    })
    setDirty(true)
  }, [])
  /** 便签就地编辑提交（StickyNode 失焦时回调） */
  const saveSticky = useCallback((nodeName: string, content: string) => {
    setDoc((prev) =>
      prev
        ? {
            ...prev,
            nodes: prev.nodes.map((n) => (n.name === nodeName ? { ...n, parameters: { ...n.parameters, content } } : n)),
          }
        : prev,
    )
    setDirty(true)
  }, [])

  // —— 连线：照 n8n，从哪个出口圆点拉出就落到哪个出口（出口的类型就是这根线的类型）。硬锴前端先挡
  //    （禁自环、禁指进件、禁重复边、一个出口只许一根线），其余语义交即时校验的人话 ——
  const onConnect = useCallback(
    (conn: Connection) => {
      const src = conn.source
      const dst = conn.target
      if (!src || !dst || !doc) return
      if (src === dst) {
        toast.error(t('page.flow.connectSelf'))
        return // 禁自环：冲突恢复走整合工位中转，不绕自环
      }
      const dstNode = doc.nodes.find((n) => n.name === dst)
      if (dstNode?.type === INTAKE) {
        toast.error(t('page.flow.connectIntake'))
        return // 边禁指向进件：进件是唯一入口（entryStation 恰 1 个无入边 intake）
      }
      const existing = doc.connections[src]?.main ?? []
      if (existing.some((out) => (out ?? []).some((c) => c.node === dst))) {
        toast.error(t('page.flow.connectDup'))
        return
      }
      const oi = Number(String(conn.sourceHandle ?? outletHandle(0)).replace(/^out-/, '')) || 0
      const srcNode = doc.nodes.find((n) => n.name === src)
      if ((existing[oi] ?? []).length > 0) {
        // 引擎只走一个出口的第一根线：画得出来的线都得能跑（照 n8n），所以第二根直接不让连
        const outlet = outletsOf(doc, src, srcNode?.type ?? '', outletOverlay).find((o) => o.oi === oi)
        toast.error(vt('page.flow.connectOutletBusy', { outlet: outlet?.label ?? kindText(t, outlet?.kind ?? 'flow') }))
        return
      }
      setDoc((prev) => {
        if (!prev) return prev
        const main = [...(prev.connections[src]?.main ?? [])]
        main[oi] = [{ node: dst, type: 'main', index: 0 }]
        return { ...prev, connections: { ...prev.connections, [src]: { main } } }
      })
      setDirty(true)
    },
    [doc, t, vt, outletOverlay],
  )

  // —— 放工位（批 D：起名改对话框，window.prompt 退役）：类型下拉+名字全局唯一（connections 以名为键），
  // 沿主线右端落位（进件同一 y、最右 x+240），拖到语义位后再连线 ——
  const [addAsk, setAddAsk] = useState(false)
  const [addName, setAddName] = useState('')
  const [addErr, setAddErr] = useState('')
  const openAddDialog = () => {
    if (!doc) return
    const preset = addPreset()
    setAddName(uniqueName(doc, addableLabel(preset, t)))
    setAddErr('')
    setAddAsk(true)
  }
  const confirmAddStation = async () => {
    const name = addName.trim()
    if (!name) {
      setAddErr(t('page.flow.nameEmpty'))
      return
    }
    if (doc?.nodes.some((n) => n.name === name)) {
      setAddErr(t('page.flow.nameDup'))
      return
    }
    if (!doc) return
    const preset = addPreset()
    // 落位照 n8n：新节点落在画布可视区的中心（抽屉开着时扣掉它占的宽度）。以前落在最右一列的右边、
    // 视口不跟着动，放下去的节点常在视野外，得自己点「适配视图」才找得到（2026-12-04 验收踩到）。
    // 中心已有节点就往右下错开，别叠在一起。
    const center = centerRef.current?.()
    let position: [number, number] = center
      ? [Math.round(center.x) - 48, Math.round(center.y) - 48]
      : [Math.max(0, ...doc.nodes.map((n) => n.position[0])) + 240, doc.nodes.find((n) => n.type === INTAKE)?.position[1] ?? 0]
    for (let k = 0; k < 8 && doc.nodes.some((n) => Math.abs(n.position[0] - position[0]) < 120 && Math.abs(n.position[1] - position[1]) < 120); k++) {
      position = [position[0] + 48, position[1] + 72]
    }
    let params: Record<string, unknown> = preset.params ? preset.params(t, name) : preset.card ? { card: preset.card } : {}
    if (preset.type === AGENT_NODE) {
      // Agent 节点的起始模型：Pi 第一个供应商登记的第一个模型（清单不在缓存里就取一次，没有＝空串、抽屉里再选）；
      // AR 建线的草稿只出方案不动工作区：mode=ask、不带工具
      const harnesses = await queryClient.fetchQuery(api.harnessList.queryOptions()).catch(() => null)
      const firstModel = harnesses?.harnesses.find((h) => h.name === 'pi')?.providers[0]?.models?.[0] ?? ''
      params = agentNodeParams(firstModel, arMode)
    }
    setAddAsk(false)
    setDoc((prev) => {
      if (!prev || prev.nodes.some((n) => n.name === name)) return prev
      return {
        ...prev,
        nodes: [
          ...prev.nodes,
          {
            name,
            type: preset.type,
            typeVersion: 1,
            position,
            parameters: params,
          },
        ],
      }
    })
    setDirty(true)
    openDrawerAt(name) // 照 n8n：放上去直接开配置抽屉——新节点都是空的，得马上填
  }

  // —— 便签（注释类节点：本地新增随保存落盘，不算结构编辑） ——
  const addSticky = () => {
    setDoc((prev) => {
      if (!prev) return prev
      let i = 1
      while (prev.nodes.some((n) => n.name === `便签${i}`)) i++
      return {
        ...prev,
        nodes: [
          ...prev.nodes,
          {
            name: `便签${i}`,
            type: 'hardesk.note.sticky',
            typeVersion: 1,
            position: [Math.round(Math.random() * 400), 400],
            parameters: {
              content: t('page.flow.stickyDefault'),
              width: 240,
              height: 120,
              color: 1,
            },
          },
        ],
      }
    })
    setDirty(true)
  }

  // 双击工位=开编辑抽屉（批 D）；便签的就地编辑在 StickyNode 内部处理（stopPropagation，不进这里）
  const onNodeDoubleClick = useCallback(
    (_e: React.MouseEvent, node: Node) => {
      if (node.type === 'sticky') return
      openDrawerAt(node.id)
    },
    [openDrawerAt],
  )
  // 页签=服务器上的流程清单（不合法的也列着、标 broken——看得见才修得了）＋手上还没保存的新流程
  const wfTabs: { file: string; name: string; description: string; broken?: boolean }[] = [
    ...(wfList.data?.workflows ?? []),
    ...(newWf ? [{ file: newWf, name: newWf, description: '', broken: false }] : []),
  ]
  // 当前页签的文件不合法：能看能修，但不能提单（引擎不认坏流程）
  const activeBroken = !!wfList.data?.workflows.find((w) => w.file === activeWf)?.broken
  const arReadOnly = arMode && (arSession?.status === 'opened' || !!arBusy)
  const canvasEditable = !!doc && !arReadOnly

  return (
    <div className="space-y-4">
      <Toaster />
      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('page.flow.title')}</CardTitle>
          <div className="col-start-2 flex flex-wrap items-center justify-end gap-2">
            {canManageAr && (
              // 三支柱入口常驻：圆点=就绪状态；点开就是首次「新建流程」弹出的那个配置
              <Button size="sm" variant="outline" data-testid="ar-config-open" onClick={openArConfig}
                title={arConfig.isPending ? undefined : arReady ? t('page.flow.arConfig.enabled', { version: arConfig.data?.state.enabled?.version }) : t('page.flow.createNeedReady')}>
                <span aria-hidden className={`inline-block size-2 rounded-full ${arConfig.isPending ? 'bg-border' : arReady ? 'bg-emerald-500' : 'bg-amber-500'}`} />
                {t('page.flow.arConfig.title')}
              </Button>
            )}
            {canManageAr && (
              <Button size="sm" variant="outline" aria-pressed={arMode} disabled={saving || !!arBusy} onClick={() => void switchArMode(!arMode)}>
                {arMode ? t('page.flow.ar.backToWorkflows') : t('page.flow.ar.title')}
              </Button>
            )}
            {!arMode && legion.isSuccess && (
              <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                {t('page.flow.orgLayer')}
                <Switch
                  size="sm"
                  checked={showOrgLayer}
                  onCheckedChange={(v) => setShowOrgLayer(v)}
                />
              </span>
            )}
            <Button size="sm" variant="outline" onClick={addSticky} disabled={!canvasEditable}>
              {t('page.flow.addSticky')}
            </Button>
            <Select
              value={addPreset().type}
              onValueChange={(v) => v && setAddStationType(String(v))}
              items={addableStations.map((s) => ({ value: s.type, label: addableLabel(s, t) }))}
            >
              <SelectTrigger className="h-8 w-[130px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {addableStations.map((s) => (
                  <SelectItem key={s.type} value={s.type}>
                    {addableLabel(s, t)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button size="sm" variant="outline" onClick={openAddDialog} disabled={!canvasEditable}>
              {t('page.flow.addStation')}
            </Button>
            {needsCheck && check === 'checking' && <Badge variant="outline">{t('page.flow.checking')}</Badge>}
            {needsCheck && check === 'ok' && (
              <Badge variant="outline" className="border-emerald-600/40 text-emerald-700">{t('page.flow.checkOk')}</Badge>
            )}
            {needsCheck && check === 'bad' && (
              // 问题下拉（照《画布编辑器》原型）：逐条列全图的问题，点一条镜头飞过去；工位上另有问题图标
              // 触发器直接用徽章样式（按钮本身可点、可聚焦，不套别的组件）
              <DropdownMenu>
                <DropdownMenuTrigger
                  className={`${badgeVariants({ variant: 'destructive' })} cursor-pointer`}
                  aria-label={t('page.flow.issuesList')}
                >
                  {vt('page.flow.checkBad', { n: issues.length })}
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-96 max-w-[min(384px,85vw)]">
                  {/* 标签必须包在分组里（它是 Base UI 的「分组标签」）：单独放在菜单里会一点开就崩（2026-11-24 实测） */}
                  <DropdownMenuGroup>
                    <DropdownMenuLabel>{t('page.flow.issuesList')} · {issues.length}</DropdownMenuLabel>
                    {issues.map((issue, idx) => (
                      <DropdownMenuItem
                        key={idx}
                        variant="destructive"
                        className="items-start gap-2 whitespace-normal leading-5"
                        onClick={() => flyRef.current?.(issue.flyTo)}
                      >
                        <span className="mt-[7px] size-1.5 shrink-0 rounded-full bg-destructive" />
                        <span>{issue.message}</span>
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuGroup>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            {arMode ? (
              <Button
                size="sm"
                disabled={!doc || !dirty || arReadOnly || arOutOfDate}
                onClick={() => { if (doc) void updateArSession({ action: 'save', doc: toBody(doc) }) }}
              >
                {t('page.flow.ar.saveDraft')}
              </Button>
            ) : <Button
              size="sm"
              disabled={!dirty || saving || check === 'bad' || serverChanged}
              onClick={() => void saveWorkflow()}
              title={
                check === 'bad'
                  ? issues.map((i) => i.message).join('\n')
                  : serverChanged
                    ? t('page.flow.serverChanged')
                    : undefined
              }
            >
              {dirty ? t('page.flow.saveWorkflow') : t('page.flow.saved')}
            </Button>}
          </div>
        </CardHeader>
        <CardContent className="space-y-2">
          {!arMode && wfQuery.isError && !newWf && (wfList.data?.workflows.length ? (
            <Badge variant="destructive">
              {wfQuery.error instanceof Error ? wfQuery.error.message : String(wfQuery.error)}
            </Badge>
          ) : (
            // 空仓库不是错误：明说该怎么起步
            <Badge variant="outline">{t('page.flow.emptyProject')}</Badge>
          ))}
          {!arMode && <div className="flex flex-wrap items-center justify-between gap-2">
            {/* 没保存的新流程也占一个页签（标「未保存」）：存下来才进清单；一个页签都没有就不画空的页签条 */}
            {wfTabs.length > 0 && (
            <Tabs value={activeWf} onValueChange={(v) => void switchWorkflow(String(v))}>
              <TabsList>
                {wfTabs.map((w) => (
                  <TabsTrigger key={w.file} value={w.file} className="gap-1">
                    {w.file}
                    {w.file === newWf && <span className="text-[11px] opacity-70">{t('page.flow.unsavedMark')}</span>}
                    {w.broken && <span className="text-[11px] text-destructive">{t('page.flow.brokenMark')}</span>}
                    {wfLiveCount[w.file] ? (
                      <Badge variant="secondary">{wfLiveCount[w.file]}</Badge>
                    ) : null}
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
            )}
            {/* 流程级动作挨着页签：搭好直接提一张单进去；或从头新建一条 */}
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={!doc || !!newWf || dirty || activeBroken}
                title={activeBroken ? t('page.flow.fileBroken') : doc && (newWf || dirty) ? t('page.flow.fileNeedSave') : undefined}
                onClick={() => setFileAsk(true)}
              >
                {t('page.flow.fileToWorkflow')}
              </Button>
              {/* 不依赖当前文档：空仓库（连 dev 都没有）也得能从这里起步。主按钮默认 AR 建线，下拉里留手动搭建 */}
              <div className="flex items-center">
                <Button
                  size="sm"
                  variant="outline"
                  className="rounded-r-none"
                  data-testid="new-workflow"
                  disabled={wfList.isPending}
                  onClick={() => startCreate('ar')}
                >
                  {t('page.flow.newWorkflow')}
                </Button>
                <DropdownMenu>
                  <DropdownMenuTrigger
                    className={`${buttonVariants({ variant: 'outline', size: 'sm' })} rounded-l-none border-l-0 px-2`}
                    aria-label={t('page.flow.newWorkflowMenu')}
                    data-testid="new-workflow-menu"
                  >
                    <ChevronDown />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-72">
                    <DropdownMenuItem onClick={() => startCreate('ar')} className="items-start gap-2 whitespace-normal">
                      <span>
                        {t('page.flow.ar.title')}
                        <span className="block text-xs text-muted-foreground">{t('page.flow.createArDesc')}</span>
                      </span>
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => startCreate('manual')} className="items-start gap-2 whitespace-normal">
                      <span>
                        {t('page.flow.createManually')}
                        <span className="block text-xs text-muted-foreground">{t('page.flow.createManuallyDesc')}</span>
                      </span>
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            </div>
          </div>}
          {serverChanged && (
            <div
              role="status"
              className="flex flex-wrap items-center gap-2 rounded-md border border-amber-500/40 bg-amber-500/5 px-3 py-2 text-xs text-amber-700 dark:text-amber-400"
            >
              <span className="min-w-0 flex-1 leading-5">{t('page.flow.serverChanged')}</span>
              <Button size="sm" variant="outline" className="h-6 shrink-0" disabled={saving} onClick={loadServerVersion}>
                {t('page.flow.loadServer')}
              </Button>
              <Button
                size="sm"
                variant="outline"
                className="h-6 shrink-0 border-amber-500/50 text-amber-700 dark:text-amber-400"
                disabled={saving}
                onClick={() => void saveWorkflow({ overwrite: true })}
              >
                {t('page.flow.saveOverwrite')}
              </Button>
            </div>
          )}
          <div className={arMode ? 'grid gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(17rem,32%)]' : undefined}>
          <div className="flow-canvas">
            {arMode && (!doc || !doc.nodes.length) && (
              <p className="pointer-events-none absolute inset-x-4 top-4 z-10 rounded-md border bg-card/90 p-3 text-sm text-muted-foreground">
                {t(!doc ? 'page.flow.ar.noDraft' : 'page.flow.ar.emptyDraft')}
              </p>
            )}
            {arMode && !doc ? null : (!arMode && !newWf && wfQuery.isPending) || !doc ? (
              <div className="flex h-full items-center justify-center">
                <Skeleton className="h-full w-full rounded-lg" />
              </div>
            ) : (
              <ReactFlowProvider key={arMode ? `ar:${arId}:${arCanvasEpoch}` : `workflow:${activeWf}`}>
                <EdgeDeleteCtx.Provider value={arReadOnly ? null : deleteEdge}>
                  <EdgeInspectCtx.Provider value={setInspectEdge}>
                    <StickySaveCtx.Provider value={arReadOnly ? null : saveSticky}>
                      <DrawerOpenCtx.Provider value={arReadOnly ? null : openDrawerAt}>
                        <ReactFlow
                      nodes={nodes}
                      edges={edges}
                      nodeTypes={nodeTypes}
                      edgeTypes={edgeTypes}
                      onNodesChange={onNodesChange}
                      onEdgesChange={onEdgesChange}
                      onNodeDragStop={onNodeDragStop}
                      onNodeDoubleClick={arReadOnly ? undefined : onNodeDoubleClick}
                      onConnect={arReadOnly ? undefined : onConnect}
                      nodesDraggable={!arReadOnly}
                      nodesConnectable={!arReadOnly}
                      // 点线开信息卡；点空白、点工位即关（换选别的线时 onEdgeClick 自然换过去）
                      onEdgeClick={(_e, edge) => setInspectEdge(edge.id)}
                      onPaneClick={() => setInspectEdge(null)}
                      onNodeClick={() => setInspectEdge(null)}
                      onBeforeDelete={onBeforeDelete}
                      onNodesDelete={onNodesDelete}
                      onEdgesDelete={onEdgesDelete}
                      minZoom={0.2}
                      maxZoom={2}
                      fitView
                      fitViewOptions={OVERVIEW_FIT}
                      zoomOnDoubleClick={false}
                      deleteKeyCode={arReadOnly ? null : ['Backspace', 'Delete']}
                      proOptions={{ hideAttribution: true }}
                    >
                      <FlowBridge onReady={onFlowReady} />
                      <Background
                        variant={BackgroundVariant.Dots}
                        gap={22}
                        size={1}
                        color="var(--border)"
                      />
                      <Controls position="bottom-left" fitViewOptions={OVERVIEW_FIT} />
                      <MiniMap pannable zoomable position="bottom-right" />
                        </ReactFlow>
                      </DrawerOpenCtx.Provider>
                    </StickySaveCtx.Provider>
                  </EdgeInspectCtx.Provider>
                </EdgeDeleteCtx.Provider>
              </ReactFlowProvider>
            )}
            {/* 批 D：工位编辑抽屉——非模态右侧覆盖层（不挤画布；非打开态收命中区） */}
            {doc && !arReadOnly && (
              <StationDrawer
                doc={doc}
                name={drawer?.node ?? null}
                flashOi={flashOi}
                outletOverlay={outletOverlay}
                dirty={dirty}
                arDraft={arMode}
                onClose={closeDrawer}
                onRename={renameStation}
                onBindCard={bindCard}
                onOutletChange={setOutletDecl}
                onOutletAdd={addOutlet}
                onOutletRemove={removeOutlet}
                onSkillsChange={setStationSkills}
                onParamsChange={setNodeParams}
                onDelete={deleteStationFromDrawer}
                onAgentDirty={setAgentCardDirty}
              />
            )}
          </div>
          {arMode && (
            <ArPanel
              sessions={arSessions}
              active={arSession}
              loading={arList.isFetching && !arList.data}
              listError={arList.error?.message}
              actionError={arError}
              busy={arBusy}
              switchingBlocked={!!arBusy}
              dirty={dirty}
              outOfDate={arOutOfDate}
              nameError={wfNameError}
              ready={arReady}
              notReady={arNotReady}
              onOpenConfig={openArConfig}
              onRefresh={() => void arList.refetch()}
              onSelect={selectArSession}
              onCreate={startArSession}
              onAction={updateArSession}
              onOpenWorkflow={(name) => void goToOpenedWorkflow(name)}
            />
          )}
          </div>
        </CardContent>
      </Card>
      <ConfirmDialog
        open={!!leaveAsk}
        title={t('page.flow.unsavedTitle')}
        description={leaveAsk?.next ? vt('page.flow.unsavedSwitch', { name: leaveAsk.next }) : t('page.flow.unsavedLeave')}
        confirmLabel={leaveAsk?.next ? t('page.flow.discardSwitch') : t('page.flow.discardLeave')}
        cancelLabel={t('page.flow.stay')}
        onConfirm={() => answerLeave(true)}
        onCancel={() => answerLeave(false)}
      />
      {/* 抽屉里 Agent 卡片有未保存改动时：关抽屉/换工位先问（不静默丢） */}
      <ConfirmDialog
        open={!!discardAsk}
        title={t('page.flow.agentDirtyTitle')}
        description={t('page.flow.agentDirtyCopy')}
        confirmLabel={t('page.flow.agentDirtyConfirm')}
        cancelLabel={t('page.flow.stay')}
        onConfirm={() => {
          const next = discardAsk?.next
          setDiscardAsk(null)
          next?.()
        }}
        onCancel={() => setDiscardAsk(null)}
      />
      {/* 添加工位：对话框起名（window.prompt 退役）；默认名=类型中文名+序号（全局唯一） */}
      <Dialog open={addAsk} onOpenChange={setAddAsk}>
        <DialogContent className="sm:max-w-[400px]">
          <DialogHeader>
            <DialogTitle>{t('page.flow.addStationTitle')}</DialogTitle>
            <DialogDescription>
              {addableLabel(addPreset(), t)} ·{' '}
              {t('page.flow.addStationNameLabel')}
            </DialogDescription>
          </DialogHeader>
          <Input
            value={addName}
            aria-invalid={!!addErr}
            onChange={(e) => {
              setAddName(e.target.value)
              setAddErr('')
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                void confirmAddStation()
              }
            }}
            autoFocus
          />
          {addErr && (
            <p role="alert" className="text-xs text-destructive">
              {addErr}
            </p>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setAddAsk(false)}>
              {t('page.flow.addStationCancel')}
            </Button>
            <Button onClick={() => void confirmAddStation()}>{t('page.flow.addStationConfirm')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {/* 三支柱配置（本项目一套）：首次「新建流程」若未就绪就弹这个；工具栏也常驻入口。
          弹窗关掉时若已就绪（验证启用，或把缺的供应商加回来都算），接回用户刚才要做的事 */}
      {canManageAr && (
        <ArConfigDialog
          open={arConfigOpen}
          onOpenChange={(next) => {
            setArConfigOpen(next)
            if (next) return
            const mode = pendingCreate
            setPendingCreate(null)
            const ready = queryClient.getQueryData(api.arConfig.queryKey(undefined))?.readiness.ready
            if (mode && ready) beginCreate(mode)
          }}
          onEnabled={() => void queryClient.invalidateQueries(api.arConfig.pathFilter())}
        />
      )}
      {/* 新建流程：起个名字就是一份「进件→完成」的草稿，保存才落成文件 */}
      <Dialog open={newAsk} onOpenChange={setNewAsk}>
        <DialogContent className="sm:max-w-[400px]">
          <DialogHeader>
            <DialogTitle>{t('page.flow.newWorkflow')}</DialogTitle>
            <DialogDescription>{t('page.flow.newWorkflowDesc')}</DialogDescription>
          </DialogHeader>
          <Input
            value={newName}
            aria-invalid={!!newErr}
            placeholder={t('page.flow.newWorkflowPh')}
            onChange={(e) => {
              setNewName(e.target.value)
              setNewErr('')
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                void startNewWorkflow()
              }
            }}
            autoFocus
          />
          {newErr && (
            <p role="alert" className="text-xs text-destructive">
              {newErr}
            </p>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setNewAsk(false)}>
              {t('page.flow.addStationCancel')}
            </Button>
            <Button onClick={() => void startNewWorkflow()}>{t('page.flow.newWorkflowConfirm')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {/* 提单到此流程：标题＋硬验收标准（与进件页同一张表单），任务点名走当前页签的流程 */}
      <Dialog open={fileAsk} onOpenChange={setFileAsk}>
        <DialogContent className="sm:max-w-[460px]">
          <DialogHeader>
            <DialogTitle>{vt('page.flow.fileTitle', { name: activeWf })}</DialogTitle>
            <DialogDescription>{t('page.flow.fileDesc')}</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="flow-file-title">{t('page.ask.fileTitleLabel')}</Label>
              <Input
                id="flow-file-title"
                value={fileTitle}
                placeholder={t('page.ask.fileTitlePh')}
                onChange={(e) => setFileTitle(e.target.value)}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="flow-file-accept">{t('page.ask.fileAcceptLabel')}</Label>
              <Textarea
                id="flow-file-accept"
                className="min-h-24 text-sm"
                value={fileAccept}
                placeholder={t('page.ask.fileAcceptPh')}
                onChange={(e) => setFileAccept(e.target.value)}
              />
            </div>
            <MaterialsEditor materials={fileMaterials} onChange={setFileMaterials} testId="flow-file-materials" />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setFileAsk(false)}>
              {t('page.ask.cancel')}
            </Button>
            <Button disabled={filing || !fileTitle.trim() || !fileAccept.trim() || fileMaterialProblems.some(Boolean)} onClick={() => void fileToWorkflow()}>
              {filing ? <Loader2Icon className="animate-spin" /> : null}
              {t('page.flow.fileConfirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <style>{FLOW_CANVAS_CSS}</style>
    </div>
  )
}

// 工位卡/便签样式（Vue 版全局样式直译；底色走 shadcn 令牌适配暗色）
const FLOW_CANVAS_CSS = `
.flow-canvas {
  position: relative;
  height: calc(100vh - 240px);
  min-height: 460px;
  border: 1px solid var(--border);
  border-radius: 8px;
  overflow: hidden;
}
.flow-canvas .react-flow { background: var(--muted); }
.flow-canvas .react-flow__controls-button {
  background: var(--popover);
  color: var(--foreground);
  border-bottom: 1px solid var(--border);
}
.flow-canvas .react-flow__controls-button svg { fill: currentColor; }
.flow-canvas .react-flow__minimap { background: var(--popover); }
/* 工位图标（批 D：emoji → SVG 单色线性图标，颜色随顶边类型色） */
.station-icon { display: inline-flex; align-items: center; justify-content: center; width: 18px; height: 18px; flex: none; }
.station-icon-svg { width: 15px; height: 15px; }
/* 工位编辑抽屉（批 D）：右侧非模态覆盖层——不挤画布；非打开态 visibility+pointer-events 全收
   （原型实测：光收 transform 不收命中区的话，平移到画布外的抽屉仍会挡住画布右侧的点击） */
.station-drawer {
  position: absolute; top: 0; right: 0; bottom: 0; z-index: 20;
  width: min(392px, 100%);
  display: flex; flex-direction: column;
  background: var(--popover); color: var(--popover-foreground);
  border-left: 1px solid var(--border);
  box-shadow: -10px 0 26px rgba(0,0,0,.14);
  transform: translateX(100%); visibility: hidden; pointer-events: none;
  transition: transform 160ms ease-out, visibility 160ms;
}
.station-drawer.open { transform: translateX(0); visibility: visible; pointer-events: auto; transition-property: transform; }
.station-drawer-head {
  display: flex; align-items: center; gap: 10px; padding: 12px 14px;
  border-bottom: 1px solid var(--border);
}
.station-drawer-head .station-icon {
  width: 32px; height: 32px; border: 1px solid var(--border); border-radius: 8px; background: var(--background);
}
.station-drawer-head .station-icon-svg { width: 17px; height: 17px; }
.station-drawer-body { flex: 1; overflow-y: auto; overscroll-behavior: contain; }
.station-drawer-group { padding: 12px 14px; border-bottom: 1px solid var(--border); }
.station-drawer-group.station-drawer-agent { background: var(--muted); }
.station-drawer-title { font-size: 13px; font-weight: 600; margin-bottom: 8px; }
.station-drawer-foot {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 8px 14px; border-top: 1px solid var(--border); background: var(--popover);
}
/* 从边信息卡跳进抽屉时，出口行的定位闪烁 */
.out-flash { border-color: var(--ring) !important; box-shadow: 0 0 0 2px color-mix(in oklab, var(--ring) 30%, transparent); }
/* 便签就地编辑（批 D）：contenteditable 态给可见焦点与文本光标 */
.sticky-content.is-editing { cursor: text; outline: 2px solid var(--ring); outline-offset: 2px; border-radius: 2px; }
@media (prefers-reduced-motion: reduce) { .station-drawer { transition: none; } }
/* 画布保留图标与名称；卡片配置在工位抽屉内。 */
.station-card {
  width: 96px; height: 96px; position: relative; isolation: isolate; cursor: grab;
  display: grid; place-items: center;
}
.station-face {
  position: absolute; inset: 0; display: grid; place-items: center;
  color: var(--foreground); background: var(--card); border: 1px solid var(--border); border-radius: 14px;
  box-shadow: 0 1px 2px rgba(0,0,0,.06);
}
.station-card:hover .station-face { border-color: var(--muted-foreground); }
.react-flow__node.selected .station-face { outline: 2px solid var(--ring); outline-offset: 3px; }
.station-face .station-icon-svg { width: 37px; height: 37px; }
.station-card[data-station="intake"] .station-face { border-radius: 28px 14px 14px 28px; }
.station-title {
  position: absolute; inset: calc(100% + 5px) -20px auto; text-align: center;
  font-size: 13px; font-weight: 600; line-height: 17px; color: var(--foreground);
  display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2;
  overflow: hidden; overflow-wrap: anywhere;
}
.station-active-badge {
  position: absolute; top: -8px; right: -8px;
  font-size: 10px; padding: 2px 6px; border-radius: 10px;
  background: #18a058; color: #fff; font-weight: 700;
}
.station-card.is-active .station-face { border-color: #18a058; }
/* 停在「等人」的任务：黄灯静止——不是在跑，一眼要分得出来 */
.station-active-badge.is-waiting { background: #c48226; }
.station-card.is-waiting .station-face { border-color: #c48226; }
.station-card[data-gate-status="pass"] .station-face { border-color: #18a058; }
.station-card[data-gate-status="pending"] .station-face { border-color: #c48226; }
.station-card[data-gate-status="fail"] .station-face { border-color: #d03050; }
.station-card.is-bad .station-face, .sticky-note.is-bad { outline: 2px solid #d03050; outline-offset: 2px; }
/* 删除按钮随视口缩放；隐藏时不抢连线的命中区，键盘焦点仍可唤出。 */
.flow-canvas .edge-del {
  position: absolute; opacity: 0; transition: opacity .12s; pointer-events: none;
  width: 18px; height: 18px; border-radius: 50%;
  display: flex; align-items: center; justify-content: center;
  background: var(--popover); color: var(--muted-foreground);
  border: 1px solid var(--border); font-size: 13px; line-height: 1; cursor: pointer;
}
.flow-canvas .edge-del.is-visible, .flow-canvas .edge-del:focus-visible { opacity: 1; pointer-events: all; }
.flow-canvas .edge-del:hover { color: #d03050; border-color: #d03050; }
.station-card .react-flow__handle { width: 10px; height: 10px; background: var(--muted-foreground); border: 2px solid var(--background); }
/* 保留 out-N 的索引，多个出口沿右边均分；名字在框外，不影响节点尺寸。 */
.station-outlets { position: absolute; inset: 8px 0 8px auto; display: flex; flex-direction: column; }
.station-outlet { position: relative; flex: 1; display: flex; align-items: center; }
.station-outlet .react-flow__handle { right: -5px; }
.station-outlet-name {
  position: absolute; left: 9px; bottom: calc(50% + 5px); max-width: 96px; overflow: hidden;
  text-overflow: ellipsis; font-size: 11px; line-height: 14px; color: var(--muted-foreground);
  white-space: nowrap; pointer-events: none;
}
.station-outlet[data-kind="reject"] .station-outlet-name { color: #ae5366; }
.station-outlet[data-kind="approve"] .station-outlet-name { color: #47846b; }
.station-outlet[data-kind="trigger"] .station-outlet-name { color: #5b7ea8; }
/* 节点上的问题图标（批 B，照 n8n） */
.node-issue {
  position: absolute; top: -7px; right: -7px; z-index: 2;
  width: 17px; height: 17px; border-radius: 50%;
  display: flex; align-items: center; justify-content: center;
  background: #d03050; color: #fff;
}
.station-card.has-issue .station-active-badge { right: 15px; }
/* 连线信息卡（批 B）：挂在连线中点下方，✕ 在它上面一排 */
.edge-info {
  position: absolute; z-index: 3; width: 272px; pointer-events: all; cursor: default;
  background: var(--popover); color: var(--popover-foreground);
  border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px 12px;
  box-shadow: 0 6px 20px rgba(0,0,0,.14); font-size: 12px;
}
.edge-info-head { display: flex; align-items: center; gap: 6px; font-weight: 700; font-size: 13px; }
.edge-info-dot { width: 8px; height: 8px; border-radius: 50%; }
.edge-info-title { flex: 1; }
.edge-info-close {
  display: flex; align-items: center; justify-content: center; width: 20px; height: 20px;
  border-radius: 4px; color: var(--muted-foreground); cursor: pointer;
}
.edge-info-close:hover { background: var(--accent); color: var(--foreground); }
.edge-info-route { margin-top: 4px; color: var(--muted-foreground); line-height: 18px; }
.edge-info-facts { display: grid; grid-template-columns: auto 1fr; gap: 4px 8px; margin: 8px 0 10px; }
.edge-info-facts dt { color: var(--muted-foreground); }
.edge-info-facts dd { line-height: 18px; }
/* 便签 */
.sticky-note {
  position: relative;
  background: #fff3bf; border: 1px solid #e6d47e; border-radius: 4px;
  padding: 10px 12px; font-size: 12px; color: #4a4118;
  box-shadow: 2px 3px 8px rgba(0,0,0,.1); cursor: grab;
}
.sticky-content { white-space: pre-wrap; line-height: 1.5; }
`

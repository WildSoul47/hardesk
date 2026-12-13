// 设置页数据契约（平移自 Vue 版 settings/index.vue + ProviderCard.vue 的接口定义）。
import type { ModelThinking } from '@/lib/thinking'

/** GET /api/harness/list → harness.providers[] */
export interface HarnessProvider {
  name: string
  baseURL: string
  apiKeyEnv: string
  keyConfigured: boolean
  keySource: string
  keyMasked: string | null
  models: string[]
  /** 各模型声明的思考档位（没声明任何档位的供应商不带这个字段） */
  thinking?: ModelThinking
}

/** GET /api/harness/list → harnesses[] */
export interface HarnessInfo {
  name: string
  displayName: string
  installCmd: string
  installed: boolean
  providers: HarnessProvider[]
}

export interface HarnessListResponse {
  harnesses: HarnessInfo[]
}

/** POST /api/harness/probe 响应（也用于探测结果缓存） */
export interface ProbeResult {
  status: string
  detail?: string
  models?: string[]
}

/** 模型设置的 provider 行（rail + 编辑器共用） */
export interface ProviderRow {
  key: string
  harnessName: string
  harnessDisplay: string
  name: string
  displayLabel: string
  protocol: string
  baseURL: string
  apiKeyEnv: string
  keyConfigured: boolean
  keySource: string
  keyMasked: string | null
  models: string[]
  thinking?: ModelThinking
}

/** provider 编辑草稿（表单态） */
export interface ProviderDraft {
  apiKeyInput: string
  baseURL: string
  models: string[]
  modelInput: string
  showFound: boolean
  /** 每个模型勾选的思考档位（模型不在 models 里或一个都没勾＝保存时不写） */
  thinking: ModelThinking
}

/** GET /api/skills */
export interface SkillInfo {
  identifier: string
  name: string
  description: string
  resources: string[]
}
export interface SkillBinding {
  card: string
  identifier: string
  mode: string
}
export interface SkillsResponse {
  skills: SkillInfo[]
  bindings: SkillBinding[]
  pool: string[]
}

/** GET /api/stats（平台参数 + 使用统计用到的字段子集） */
export interface StatsInfo {
  projectName?: string
  agentCards?: number
  workflow?: string
  heartbeat?: string | null
  /** 循环是否在跑（服务端综合 stop/心跳过期判定；旧 serve 无此字段→前端按 heartbeat 计龄兜底） */
  loopRunning?: boolean
  lastOpAt?: string | null
  openUrgent?: number
  autoOff?: boolean
  ops24h?: number
  credits24h?: number
  tokens24h?: { input: number; output: number }
}

/** GET /api/ops/insights → rows[]（使用统计表取前 10） */
export interface InsightRow {
  stage: string
  model: string
  harness: string
  n: number
  credits: number
  inTokens: number
  outTokens: number
}
export interface InsightsResponse {
  rows: InsightRow[]
  byWorkflow: { workflow: string; c: number }[]
  creditsTotal: number
}

/** 平台设置登记的命令（config.commands；脚本节点从这里按名称选） */
export interface RegisteredCommand {
  name: string
  command: string
  cwd?: string
}

/** GET/PUT /api/config */
export interface ConfigResponse {
  /** hardesk.json 全量；commands = 已登记命令（脚本节点选择器用，后端全链校验） */
  config: Record<string, unknown> & { commands?: RegisteredCommand[] }
  warnings: string[]
}

/** 军团卡（GET /api/agents；Harness 分区「使用者」统计用） */
export interface AgentHarnessRef {
  slug: string
  harness?: string
}

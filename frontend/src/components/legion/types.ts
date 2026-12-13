// 军团页数据契约（平移自 Vue 版 legion/index.vue + service/api/hardesk.ts 相关类型）。

/** 技能绑定三态：pinned=全文注入 / auto=按需取用 / disabled=保留绑定不注入 */
export type SkillMode = 'pinned' | 'auto' | 'disabled'
export interface AgentSkillRef {
  identifier: string
  mode?: SkillMode
}

export interface AgentProps {
  systemPrompt?: string
  /** 思考档位（如 'low'）：这张卡自己选的；没有＝执行器缺省 */
  thinking?: string
  params?: Record<string, unknown>
  maxCredits?: number
  maxRetries?: number
}

/** GET /api/agents → AgentCard[]（snake_case 是引擎吐的形态） */
export interface AgentCard {
  slug: string
  name: string
  role: string
  description?: string | null
  model_ref: string
  harness: string
  source: string
  status: string
  props?: AgentProps | null
  skills?: (string | AgentSkillRef)[] | null
  mcps?: string[] | null
  mode?: 'auto' | 'plan' | 'ask' | 'implement' | null
}

/** hardesk.json 的 agents[] 声明形态（camelCase） */
export interface AgentCardDecl {
  slug: string
  name: string
  role: string
  modelRef: string
  harness?: string
  description?: string
  props?: AgentProps | null
  skills?: (string | AgentSkillRef)[]
  mcps?: string[]
  mode?: 'auto' | 'plan' | 'ask' | 'implement'
}

/** GET/PUT /api/config 的 config 体 */
export interface HardeskConfig extends Record<string, unknown> {
  agents?: AgentCardDecl[]
  harnesses?: Record<string, { providers?: Record<string, { models?: string[] }> }>
}

export interface ConfigResponse {
  config: HardeskConfig
  warnings: string[]
}

/** GET /api/skills（军团只取清单做选项） */
/** PUT /api/config 响应（军团卡编辑产道）：saved+warnings 原样；
 *  restartRequired=false=卡级字段已免重启生效（resolveSlot 每拍现读 DB）；
 *  true=触及启动快照段（workflow/PM 指向/顶层 harness 等），需重启引擎才全生效。 */
export interface SaveConfigResponse {
  saved: boolean
  warnings: string[]
  restartRequired: boolean
}

export interface SkillsResponse {
  skills: { identifier: string; name: string; description: string; resources: string[] }[]
  bindings: { card: string; identifier: string; mode: string }[]
  pool: string[]
}

/** HR 元层：GET /api/hr/proposals → entries[] */
export interface HrProposalItem {
  action: string
  card: Record<string, unknown>
  reason: string
}
export interface HrProposal {
  eventId: number
  analysis: string
  proposals: HrProposalItem[]
  createdAt: string
}
export interface HrProposalsResponse {
  entries: HrProposal[]
}

/** POST /api/hr/analyze */
export interface HrAnalyzeResponse {
  eventId: number | null
  analysis: string
  proposalCount: number
  raw?: boolean
}

/** 编辑弹窗提交的表单体（route 层转成 config.agents[] 写入） */
export interface AgentEditPayload {
  slug: string
  name: string
  role: string
  modelRef: string
  harness: string
  mode: string
  description: string
  systemPrompt: string
  /** ''＝没选档位（沿用执行器缺省） */
  thinking: string
  skills: { identifier: string; mode: SkillMode }[]
  mcps: string[]
  params: string
  maxCredits: number | null
  maxRetries: number | null
}

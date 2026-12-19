// 军团页数据契约。凡是描述「服务端回包」的类型一律从 tRPC 输出推导（lib/trpc 的 Outputs）：接口变了编译器当场指出，
// 不再手抄一份等着漂移。这里留下的只有 hardesk.json 的声明形态（AgentCardDecl 等——批 8 入口校验 Zod 化后改由
// schema 推导）和编辑弹窗提交的表单体。
import type { Outputs } from '@/lib/trpc'
import type { z } from 'zod'
import type { agentPropsSchema } from '@shared/schemas/agent'
import type { SkillBinding, SkillMode } from '@shared/schemas/skills'

export type { SkillMode }

/** 技能绑定里「对象」的写法（绑定的读法在 shared/schemas/skills：裸字符串=pinned） */
export type AgentSkillRef = Extract<SkillBinding, object>

/** hardesk.json 里一张卡的 props。已知键取自 shared 的 schema；maxCredits / maxRetries 是卡编辑器自己写进
 *  配置的两项——引擎目前并不按它们限制（待定事项） */
export type AgentProps = z.infer<typeof agentPropsSchema> & { maxCredits?: number; maxRetries?: number }

/** tRPC agents → AgentCard[]（snake_case 是引擎吐的形态） */
export type AgentCard = Outputs['agents'][number]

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

/** hardesk.json 的 config 体 */
export interface HardeskConfig extends Record<string, unknown> {
  agents?: AgentCardDecl[]
  harnesses?: Record<string, { providers?: Record<string, { models?: string[] }> }>
}

/** tRPC config 的回包。config 服务端只保证是个 JSON 对象，这里按前端用到的字段收窄（同 settings/types.ts） */
export type ConfigResponse = Omit<Outputs['config'], 'config'> & { config: HardeskConfig }

/** tRPC putConfig 响应（军团卡编辑产道）：saved+warnings 原样；
 *  restartRequired=false=卡级字段已免重启生效（resolveSlot 每拍现读 DB）；
 *  true=触及启动快照段（workflow/PM 指向/顶层 harness 等），需重启引擎才全生效。 */
export type SaveConfigResponse = Outputs['putConfig']

/** HR 元层：tRPC hrProposals → entries[]（尚未处理的提案，最新在前） */
export type HrProposal = Outputs['hrProposals']['entries'][number]

/** tRPC hrAnalyze */
export type HrAnalyzeResponse = Outputs['hrAnalyze']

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

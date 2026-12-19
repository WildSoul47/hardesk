// 设置页数据契约。凡是描述「服务端回包」的类型一律从 tRPC 输出推导（lib/trpc 的 Outputs）：接口变了编译器当场指出，
// 不再手抄一份等着漂移（批 6 页面类型对齐时，手抄的 InsightRow.stage 就和库对不上）。
// 这里留下的只有视图/表单态（provider 行、编辑草稿）和 hardesk.json 里的形状（登记命令、config 体）。
import type { ModelThinking } from '@/lib/thinking'
import type { Outputs } from '@/lib/trpc'
import type { z } from 'zod'
import type { projectCommandSchema } from '@shared/schemas/commands'

/** tRPC harnessList → harnesses[]（各执行器的安装状态与已配的供应商） */
export type HarnessInfo = Outputs['harnessList']['harnesses'][number]

/** tRPC harnessProbe 响应（也用于探测结果缓存） */
export type ProbeResult = Outputs['harnessProbe']

/** 模型设置的 provider 行（rail + 编辑器共用）——把「执行器 × 供应商」摊平后的视图形态，不是回包 */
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

/** tRPC skills → skills[]（技能清单）与 bindings[]（哪张卡绑了哪个技能、怎么用） */
export type SkillInfo = Outputs['skills']['skills'][number]
export type SkillBinding = Outputs['skills']['bindings'][number]

/** tRPC stats（平台参数 + 使用统计用到的字段子集） */
export type StatsInfo = Pick<Outputs['stats'],
  'projectName' | 'agentCards' | 'workflow' | 'heartbeat' | 'loopRunning' | 'lastOpAt' | 'openUrgent' | 'autoOff' | 'ops24h' | 'credits24h' | 'tokens24h'>

/** tRPC opsInsights → rows[]（使用统计表取前 10）。工位（stage）在库里是可空列——没记工位的台账行界面显示「—」。 */
export type InsightRow = Outputs['opsInsights']['rows'][number]
export type InsightsResponse = Outputs['opsInsights']

/** hardesk.json 里登记的命令（config.commands；脚本节点从这里按名称选）。形状取自 shared 的 schema（后端校验用同一份） */
export type RegisteredCommand = z.infer<typeof projectCommandSchema>

/** tRPC config 的回包。config 是 hardesk.json 全量——服务端读文件只保证是个 JSON 对象，这里按前端用到的字段收窄
 *  （commands = 已登记命令，脚本节点选择器用）。批 8 入口校验 Zod 化后改由 schema 推导。 */
export interface ConfigResponse {
  config: Record<string, unknown> & { commands?: RegisteredCommand[] }
  warnings: Outputs['config']['warnings']
}

/** 军团卡（tRPC agents；Harness 分区「使用者」统计只用到这两项） */
export type AgentHarnessRef = Pick<Outputs['agents'][number], 'slug' | 'harness'>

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

/** tRPC skills → skills[]（技能清单；卡绑定已随老开发线退役，bindings 恒为空。版本=SKILL.md frontmatter 的
 *  version 键（缺省 1）；versions=库里已记录的快照版本（首见录快照，版本不可变）） */
export type SkillInfo = Outputs['skills']['skills'][number]

/** tRPC stats（平台参数 + 使用统计用到的字段子集） */
export type StatsInfo = Pick<Outputs['stats'],
  'projectName' | 'heartbeat' | 'loopRunning' | 'lastOpAt' | 'openUrgent' | 'autoOff' | 'ops24h' | 'credits24h' | 'tokens24h'>

/** tRPC opsInsights → rows[]（使用统计表取前 10）。执行者（stage=Agent 库 id/seat）在库里是可空列——没记的台账行界面显示「—」。 */
export type InsightRow = Outputs['opsInsights']['rows'][number]
export type InsightsResponse = Outputs['opsInsights']

/** hardesk.json 里登记的命令（config.commands；脚本节点从这里按名称选）。形状取自 shared 的 schema（后端校验用同一份） */
export type RegisteredCommand = z.infer<typeof projectCommandSchema>

/** Agent 库清单条目（tRPC agentsList；Harness 分区「使用者」统计只用到这两项） */
export type AgentHarnessRef = Pick<Outputs['agentsList']['agents'][number], 'id' | 'harness'>

/** tRPC memoryStores → stores[]（记忆库清单：库名 + 文件数 + 文件相对路径） */
export type MemoryStoreInfo = Outputs['memoryStores']['stores'][number]

/** tRPC memoryVersions → versions[]（一条写回版本：脱敏过=redacted 且 content=null） */
export type MemoryVersionInfo = Outputs['memoryVersions']['versions'][number]

// —— MCP 凭据（2026-12-21 丙档）：凭据组掩码形状与 auth 选择器的共享类型/辅助 ——

/** tRPC vaultGroupsList → groups[]（掩码形状：keyName/header/scheme、OAuth 的 serverUrl/到期/connected） */
export type VaultGroupMasked = Outputs['vaultGroupsList']['groups'][number]

/** MCP 登记的凭据选择值（登记表 auth 列的形状；null 缺省在服务端已折成 { type: 'none' }） */
export type McpAuthValue = { type: 'none' } | { type: 'group'; group: string }

/** 组里第一条 OAuth 条目（一组最多挂一条 OAuth 授权——同一条授权可以被多个组引用） */
export function oauthEntryOf(group: VaultGroupMasked): Extract<VaultGroupMasked['entries'][number], { kind: 'oauth' }> | undefined {
  return group.entries.find((e): e is Extract<VaultGroupMasked['entries'][number], { kind: 'oauth' }> => e.kind === 'oauth')
}

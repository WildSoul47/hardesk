// hardesk.json 的 config 体（tRPC config 的回包）与其中一张卡的声明形状。
// 形状取自仓库根 shared/schemas/config.ts（hardeskConfigSchema），经 tRPC 推导过来——配置页、军团、画布共用，不再各抄一份。
import type { Outputs } from '@/lib/trpc'

export type HardeskConfig = Outputs['config']['config']
export type AgentCardDecl = NonNullable<HardeskConfig['agents']>[number]

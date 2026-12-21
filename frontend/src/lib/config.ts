// hardesk.json 的 config 体（tRPC config 的回包）。形状取自仓库根 shared/schemas/config.ts（hardeskConfigSchema），
// 经 tRPC 推导过来——配置页、画布共用，不再各抄一份。老开发线的 agents/ workflow/ pm 等键已随后端退役。
import type { Outputs } from '@/lib/trpc'

export type HardeskConfig = Outputs['config']['config']

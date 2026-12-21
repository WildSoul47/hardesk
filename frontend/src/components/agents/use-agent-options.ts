// Agent 选项数据面（批 1 在库页里写，批 2 抽成钩子给画布节点浮层共用）：执行器（含各模型与思考档位）、
// 技能、MCP 三张选项清单的取数与拼装只此一份——AgentFields 的 props 全从这里出。
// MCP 登记服务端闸=manage；界面沿用 isAdmin（非管理员不开查询，选择器只见已登记的空态提示）。
import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { AGENT_HARNESSES } from '@shared/schemas/agentDef'
import { useAuth } from '@/lib/auth'
import { useTRPC, type Outputs } from '@/lib/trpc'
import type { AgentHarnessOption, AgentMcpOption, AgentMemoryStoreOption, AgentSkillOption } from '@/components/agents/agent-fields'

/** Agent 库清单条目（tRPC agentsList 回包，形状由后端推导） */
export type AgentLibraryEntry = Outputs['agentsList']['agents'][number]

/** harnessList 拉不到时的显示名兜底（与旧军团页同款） */
const HARNESS_FALLBACK: Record<AgentHarnessOption['name'], string> = {
  pi: 'Pi Coding Agent',
  dsh: 'DeepSeek Harness',
}

/** 新建 Agent／内联缺省的模型 id：Pi 第一个供应商登记的第一个模型；Pi 没配就看别的执行器，都没有＝空串 */
export function defaultModelIdOf(harnessOptions: AgentHarnessOption[]): string {
  for (const name of AGENT_HARNESSES) {
    const first = harnessOptions.find((h) => h.name === name)?.models[0]?.id
    if (first) return first
  }
  return ''
}

/** Agent 编辑面共用的选项清单：执行器（模型已按 provider 摊平去重、efforts＝该模型声明的思考档位）、技能、MCP、记忆库 */
export function useAgentOptions() {
  const api = useTRPC()
  const { isAdmin } = useAuth()
  const skillsRes = useQuery(api.skills.queryOptions())
  const harnessRes = useQuery(api.harnessList.queryOptions())
  const mcpRes = useQuery(api.mcp.queryOptions(undefined, { enabled: isAdmin }))
  const memoryRes = useQuery(api.memoryStores.queryOptions())

  const harnessOptions = useMemo<AgentHarnessOption[]>(() => {
    const list = harnessRes.data?.harnesses ?? []
    return AGENT_HARNESSES.map((name) => {
      const h = list.find((x) => x.name === name)
      const models = new Map<string, string[]>()
      for (const p of h?.providers ?? []) {
        for (const m of p.models ?? []) {
          const declared = p.thinking?.[m] ?? []
          models.set(m, declared)
        }
      }
      return {
        name,
        displayName: h?.displayName ?? HARNESS_FALLBACK[name],
        models: [...models.entries()].map(([id, efforts]) => ({ id, efforts })),
      }
    })
  }, [harnessRes.data])

  const skillOptions = useMemo<AgentSkillOption[]>(
    () => (skillsRes.data?.skills ?? []).map((s) => ({ id: s.identifier, label: `${s.name}（${s.identifier}）` })),
    [skillsRes.data],
  )
  const mcpOptions = useMemo<AgentMcpOption[]>(
    () => (mcpRes.data?.servers ?? []).filter((s) => s.enabled).map((s) => ({ id: s.id, name: s.name })),
    [mcpRes.data],
  )
  /** 项目里已建的记忆库（挂载只认已建的库；所有成员都读得到清单） */
  const memoryStores = useMemo<AgentMemoryStoreOption[]>(
    () => (memoryRes.data?.stores ?? []).map((s) => ({ id: s.store })),
    [memoryRes.data],
  )
  /** 项目里有没有至少一个「配了模型的供应商」——没有的话新建/内联 Agent 存不了（模型须绑到唯一供应商） */
  const hasProviderModel = (harnessRes.data?.harnesses ?? []).some((h) =>
    (h.providers ?? []).some((p) => (p.models ?? []).length > 0),
  )

  return {
    harnessOptions,
    skillOptions,
    mcpOptions,
    memoryStores,
    /** 选项清单是否还在首载（AgentFields 的选项不全时先不催人） */
    loading: skillsRes.isPending || harnessRes.isPending,
    /** harnessList 已就绪（空态文案「先去设置加模型」只在就绪后出现） */
    harnessReady: harnessRes.isSuccess,
    hasProviderModel,
  }
}

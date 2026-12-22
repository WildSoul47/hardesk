// 评测面板（丁档，2026-12-22）：Agent 页选中一份 Agent 后打开——五个页签：
// 评测集（管理）/ 运行（起跑与逐条结果）/ 对比（同集两次运行）/ 自迭代（基线→提案→应用）/ 草稿（自然语言改）。
// 写操作（建集/起跑/应用）=实例管理员（canManage），读=成员；数据在这里取一次（评测集、本 Agent 的运行清单），
// 排队/运行中每 2 秒轮询，往下传。
import { useTranslation } from 'react-i18next'
import { useQuery } from '@tanstack/react-query'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { useTRPC, type Outputs } from '@/lib/trpc'
import type { AgentLibraryEntry } from '@/components/agents/use-agent-options'
import { EvalSetsSection } from './eval-sets-section'
import { EvalRunsSection } from './eval-runs-section'
import { EvalCompareSection } from './eval-compare-section'
import { EvalIterateSection } from './eval-iterate-section'
import { EvalDraftSection } from './eval-draft-section'

export interface EvalTarget {
  id: string
  name: string
  version: number
}

type EvalSetRow = Outputs['evalSets']['sets'][number]
type EvalRunRow = Outputs['evalRunList']['runs'][number]

export function EvalPanel({ agent, agents, canManage }: {
  agent: EvalTarget
  agents: AgentLibraryEntry[]
  canManage: boolean
}) {
  const { t } = useTranslation()
  const api = useTRPC()
  const setsRes = useQuery(api.evalSets.queryOptions())
  const runsRes = useQuery(api.evalRunList.queryOptions({ agentId: agent.id }, {
    // 排队/运行中每 2 秒轮询（起跑回包即回，界面靠轮询看进度）；全静了就停
    refetchInterval: q => (q.state.data?.runs ?? []).some(r => r.status === 'queued' || r.status === 'running') ? 2000 : false,
  }))
  const sets: Array<{ id: string; name: string; cases: unknown[] }> = (setsRes.data?.sets ?? []).map((s: EvalSetRow) => ({ id: s.id, name: s.name, cases: s.cases as unknown[] }))
  const runs: EvalRunRow[] = runsRes.data?.runs ?? []

  return (
    <div className="flex flex-col gap-3">
      <p className="text-xs text-muted-foreground">{t('page.evals.agentHint', { name: agent.name, n: agent.version })}</p>
      {!canManage && <p className="text-xs text-muted-foreground">{t('page.evals.needManageHint')}</p>}
      <Tabs defaultValue="sets" className="gap-3">
        <TabsList className="w-full justify-start overflow-x-auto">
          <TabsTrigger value="sets">{t('page.evals.tabs.sets')}</TabsTrigger>
          <TabsTrigger value="runs">{t('page.evals.tabs.runs')}</TabsTrigger>
          <TabsTrigger value="compare">{t('page.evals.tabs.compare')}</TabsTrigger>
          <TabsTrigger value="iterate">{t('page.evals.tabs.iterate')}</TabsTrigger>
          <TabsTrigger value="draft">{t('page.evals.tabs.draft')}</TabsTrigger>
        </TabsList>
        <TabsContent value="sets"><EvalSetsSection canManage={canManage} /></TabsContent>
        <TabsContent value="runs">
          <EvalRunsSection agentId={agent.id} agentName={agent.name} agents={agents} sets={sets} runs={runs} canManage={canManage} />
        </TabsContent>
        <TabsContent value="compare"><EvalCompareSection runs={runs} /></TabsContent>
        <TabsContent value="iterate"><EvalIterateSection agentId={agent.id} agents={agents} sets={sets} canManage={canManage} /></TabsContent>
        <TabsContent value="draft"><EvalDraftSection agentId={agent.id} sets={sets} canManage={canManage} /></TabsContent>
      </Tabs>
    </div>
  )
}

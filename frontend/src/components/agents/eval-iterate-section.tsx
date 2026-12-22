// 自迭代面板（丁档，2026-12-22）：开始（选评测集、可选评分者与分析师）→ 进度（基线 → 分析 → 回测，每 2 秒轮询）
// → 基线 vs 回测（退化/修复）→ 提案（改写说明、新旧系统提示词 diff）→「应用为新版本」（二次确认，调 agentsSave）。
// 人只确认应用：候选不进库，除非点了应用。形状全部从 tRPC 推导（Outputs['iterateGet']）。
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Loader2, RefreshCcwDot } from 'lucide-react'
import { toast } from 'sonner'
import type { AgentDefinition } from '@shared/schemas/agentDef'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from '@/components/ui/select'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { toApiError } from '@/lib/api'
import { trpc, useTRPC, type Outputs } from '@/lib/trpc'
import type { AgentLibraryEntry } from '@/components/agents/use-agent-options'
import { RunStatusBadge, SystemDiff } from './eval-view'
import { fmtScore, patchOfAgent, resultsOf } from './eval-shared'

type IterateState = Outputs['iterateGet']

/** 回测行的 summary.iteration（对比结论）；基线全过时基线 summary.iteration.skipped 有说明 */
function iterationOf(state: IterateState): { compare?: { regressions: string[]; fixes: string[] }; skipped?: string } | null {
  const it = (state.candidate?.summary as { iteration?: { compare?: { regressions: string[]; fixes: string[] } } } | null)?.iteration
  const skipped = (state.baseline.summary as { iteration?: { skipped?: string } } | null)?.iteration?.skipped
  if (!it && !skipped) return null
  return { compare: it?.compare, skipped }
}

function iterationActive(state: IterateState | undefined): boolean {
  if (!state) return false
  if (state.baseline.status === 'queued' || state.baseline.status === 'running') return true
  if (state.baseline.status !== 'done') return false
  const c = state.candidate
  return !!c && (c.status === 'queued' || c.status === 'running')
}

function phaseOf(t: ReturnType<typeof useTranslation>['t'], state: IterateState | undefined): string | null {
  if (!state) return null
  if (state.baseline.status === 'queued' || state.baseline.status === 'running') return t('page.evals.iterate.phaseBaseline')
  if (state.baseline.status === 'failed') return t('page.evals.iterate.phaseFailed')
  const c = state.candidate
  if (!c) return iterationOf(state)?.skipped ? t('page.evals.iterate.phaseSkipped') : t('page.evals.iterate.phaseAnalyzing')
  if (c.status === 'queued' || c.status === 'running') return t('page.evals.iterate.phaseBacktest')
  if (c.status === 'failed') return t('page.evals.iterate.phaseFailed')
  return iterationOf(state)?.compare ? t('page.evals.iterate.phaseDone') : t('page.evals.iterate.phaseBacktest')
}

export function EvalIterateSection({ agentId, agents, sets, canManage }: {
  agentId: string
  agents: AgentLibraryEntry[]
  sets: { id: string; name: string; cases: unknown[] }[]
  canManage: boolean
}) {
  const { t } = useTranslation()
  const api = useTRPC()
  const qc = useQueryClient()
  const [setId, setSetId] = useState(sets[0]?.id ?? '')
  const [judgeId, setJudgeId] = useState('')
  const [analystId, setAnalystId] = useState('')
  const [baselineRunId, setBaselineRunId] = useState<string | null>(null)
  const [confirmApply, setConfirmApply] = useState(false)

  const stateRes = useQuery(api.iterateGet.queryOptions({ baselineRunId: baselineRunId ?? '' }, {
    enabled: baselineRunId !== null,
    retry: 0,
    refetchInterval: q => iterationActive(q.state.data as IterateState | undefined) ? 2000 : false,
  }))
  const state = stateRes.data as IterateState | undefined
  const phase = phaseOf(t, state)

  const start = useMutation({
    mutationFn: () => trpc.iterateStart.mutate({
      agentId,
      setId,
      ...(judgeId ? { judge: { id: judgeId } } : {}),
      ...(analystId ? { analyst: { id: analystId } } : {}),
    }),
    onSuccess: res => {
      setBaselineRunId(res.baselineRunId)
      toast.info(t('page.evals.iterate.startedToast', { id: res.baselineRunId.slice(0, 8) }))
    },
    onError: e => toast.error(toApiError(e).message),
  })

  // 应用候选：agentsSave（expectedVersion=候选基于的那一版；期间被别人改过=409 人话）
  const apply = useMutation({
    mutationFn: () => {
      const def = state!.candidate!.candidate as unknown as AgentDefinition
      return trpc.agentsSave.mutate({ agent: patchOfAgent(def), expectedVersion: def.version })
    },
    onSuccess: res => {
      setConfirmApply(false)
      toast.success(t('page.evals.iterate.appliedToast', { id: res.agent.id, n: res.agent.version }))
      void qc.invalidateQueries(api.agentsList.pathFilter())
      void qc.invalidateQueries(api.agentsGet.pathFilter())
      void qc.invalidateQueries(api.agentsVersions.pathFilter())
    },
    onError: e => {
      setConfirmApply(false)
      toast.error(t('page.evals.iterate.applyFailed', { msg: toApiError(e).message }))
    },
  })

  const iteration = state ? iterationOf(state) : null
  const compare = iteration?.compare
  const proposal = state?.proposal
  const baseSystem = state ? ((state.baseline.candidate as { system?: string } | null)?.system ?? '') : ''
  const baseVersion = state?.baseline.agent_version ?? 0
  const proposalReady = state?.candidate?.status === 'done' && !!proposal

  return (
    <div className="flex flex-col gap-3">
      <p className="text-xs text-muted-foreground">{t('page.evals.iterate.desc')}</p>

      <div className="grid gap-2 md:grid-cols-3">
        <div className="flex flex-col gap-1.5">
          <Label>{t('page.evals.iterate.setLabel')}</Label>
          <Select value={setId} onValueChange={v => { if (v !== null) setSetId(v) }}>
            <SelectTrigger><SelectValue placeholder={t('page.evals.compare.pickPlaceholder')} /></SelectTrigger>
            <SelectContent>
              {sets.map(s => <SelectItem key={s.id} value={s.id}>{s.name}（{(s.cases as unknown[]).length}）</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label>{t('page.evals.iterate.judgeLabel')}</Label>
          <Select value={judgeId} onValueChange={v => { if (v !== null) setJudgeId(v) }}>
            <SelectTrigger><SelectValue placeholder={t('page.evals.iterate.judgeNone')} /></SelectTrigger>
            <SelectContent>
              {agents.filter(a => !a.archived).map(a => <SelectItem key={a.id} value={a.id}>{a.name}（{a.id}）</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label>{t('page.evals.iterate.analystLabel')}</Label>
          <Select value={analystId} onValueChange={v => { if (v !== null) setAnalystId(v) }}>
            <SelectTrigger><SelectValue placeholder={t('page.evals.iterate.analystNone')} /></SelectTrigger>
            <SelectContent>
              {agents.filter(a => !a.archived).map(a => <SelectItem key={a.id} value={a.id}>{a.name}（{a.id}）</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {canManage && (
          <Button size="sm" disabled={!setId || start.isPending || iterationActive(state)} onClick={() => start.mutate()}>
            {start.isPending && <Loader2 className="animate-spin" />}
            <RefreshCcwDot />
            {t('page.evals.iterate.start')}
          </Button>
        )}
        {baselineRunId !== null && phase && (
          <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
            {iterationActive(state) && <Loader2 className="size-3.5 animate-spin" />}
            {phase}
          </span>
        )}
        {baselineRunId !== null && iterationActive(state) && (
          <span className="text-[11px] text-muted-foreground">{t('page.evals.iterate.pollingHint')}</span>
        )}
      </div>

      {state && (
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <RunStatusBadge status={state.baseline.status} />
            <span className="text-muted-foreground">
              {t('page.evals.runs.kindBaseline')} · v{state.baseline.agent_version} · {resultsOf(state.baseline).length}/{(state.baseline.cases as unknown[]).length}
            </span>
            {state.baseline.error && <span className="text-destructive">{state.baseline.error}</span>}
          </div>
          {state.baseline.status === 'done' && !iteration?.skipped && (
            <p className="text-xs text-muted-foreground">
              {t('page.evals.runs.colScore')} {fmtScore(((state.baseline.summary ?? {}) as { meanScore?: number }).meanScore ?? 0)} · {t('page.evals.runs.colPassRate')} {Math.round((((state.baseline.summary ?? {}) as { passRate?: number }).passRate ?? 0) * 100)}%
            </p>
          )}

          {iteration?.skipped && <p className="text-xs text-amber-700 dark:text-amber-400">{t('page.evals.iterate.phaseSkipped')}</p>}

          {state.candidate && (
            <div className="flex flex-col gap-2 rounded-lg border p-3">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <RunStatusBadge status={state.candidate.status} />
                <span className="text-muted-foreground">{t('page.evals.runs.kindCandidate')}</span>
                {state.candidate.error && <span className="text-destructive">{state.candidate.error}</span>}
              </div>

              {compare && (
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="font-medium">{t('page.evals.iterate.compareTitle')}</span>
                  <span className="rounded-md border border-destructive/40 bg-destructive/5 px-2 py-0.5 text-destructive">
                    {t('page.evals.compare.regressions')}：{compare.regressions.length === 0 ? t('page.evals.compare.none') : compare.regressions.join('、')}
                  </span>
                  <span className="rounded-md border border-emerald-500/40 bg-emerald-500/10 px-2 py-0.5 text-emerald-700 dark:text-emerald-400">
                    {t('page.evals.compare.fixes')}：{compare.fixes.length === 0 ? t('page.evals.compare.none') : compare.fixes.join('、')}
                  </span>
                </div>
              )}

              {proposalReady && (
                <div className="flex flex-col gap-2">
                  <p className="text-sm font-medium">{t('page.evals.iterate.proposalTitle')}</p>
                  <div className="flex flex-col gap-1">
                    <Label className="text-xs">{t('page.evals.iterate.rationaleLabel')}</Label>
                    <p className="whitespace-pre-wrap break-words text-xs leading-5">{proposal!.rationale || '—'}</p>
                  </div>
                  <div className="flex flex-col gap-1">
                    <Label className="text-xs">{t('page.evals.iterate.diffTitle')}</Label>
                    <SystemDiff oldText={baseSystem} newText={proposal!.system} />
                  </div>
                  {canManage && (
                    <Button size="sm" onClick={() => setConfirmApply(true)}>{t('page.evals.iterate.apply')}</Button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      <ConfirmDialog
        open={confirmApply}
        title={t('page.evals.iterate.applyConfirmTitle', { id: agentId })}
        description={t('page.evals.iterate.applyConfirmDesc', { n: baseVersion })}
        confirmLabel={t('page.evals.iterate.apply')}
        cancelLabel={t('common.cancel')}
        onConfirm={() => apply.mutate()}
        onCancel={() => setConfirmApply(false)}
      />
    </div>
  )
}

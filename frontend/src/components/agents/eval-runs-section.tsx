// 运行清单（丁档，2026-12-22）：起评测运行（选评测集、可选评分者与草稿来源，回包即回不等跑完）、
// 清单（状态/得分/通过率/时间，排队与运行中每 2 秒轮询）、逐条结果详情（确定性核对 + 评分者逐规则）、协作取消。
// 起跑/取消=实例管理员（canManage）；运行是项目运行期数据，成员都看得见。
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Loader2, Play, X } from 'lucide-react'
import { toast } from 'sonner'
import type { EvalCase } from '@shared/schemas/evals'
import { Button } from '@/components/ui/button'
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from '@/components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { toApiError } from '@/lib/api'
import { trpc, useTRPC } from '@/lib/trpc'
import type { AgentLibraryEntry } from '@/components/agents/use-agent-options'
import { ChecksBlock, JudgeBlock, PassedBadge, RunKindBadge, RunStatusBadge, SummaryLine } from './eval-view'
import { fmtPct, fmtScore, resultsOf, summaryOf, type EvalRunListRow } from './eval-shared'

export function EvalRunsSection({ agentId, agentName, agents, sets, runs, canManage }: {
  agentId: string
  agentName: string
  agents: AgentLibraryEntry[]
  sets: { id: string; name: string; cases: unknown[] }[]
  /** 运行清单（面板取好传下来：排队/运行中每 2 秒轮询在那边） */
  runs: EvalRunListRow[]
  canManage: boolean
}) {
  const { t } = useTranslation()
  const api = useTRPC()
  const qc = useQueryClient()
  const [startOpen, setStartOpen] = useState(false)
  const [startSetId, setStartSetId] = useState<string>('')
  const [judgeId, setJudgeId] = useState<string>('')
  const [candidateRunId, setCandidateRunId] = useState<string>('')
  const [detailId, setDetailId] = useState<string | null>(null)
  const [confirmAbort, setConfirmAbort] = useState<EvalRunListRow | null>(null)

  const activeRes = useQuery(api.evalRunGet.queryOptions({ id: detailId ?? '' }, {
    enabled: detailId !== null, retry: 0,
    // 详情里的运行还在跑就跟着轮询（逐条结果一条条出）
    refetchInterval: q => (q.state.data?.run.status === 'queued' || q.state.data?.run.status === 'running') ? 2000 : false,
  }))
  const detailRun = activeRes.data?.run

  const invalidate = () => void qc.invalidateQueries(api.evalRunList.pathFilter())

  const start = useMutation({
    mutationFn: () => trpc.evalRunStart.mutate({
      agentId,
      setId: startSetId,
      ...(judgeId ? { judge: { id: judgeId } } : {}),
      ...(candidateRunId ? { candidateRunId } : {}),
    }),
    onSuccess: res => {
      setStartOpen(false)
      toast.success(t('page.evals.runs.startedToast', { set: sets.find(s => s.id === startSetId)?.name ?? startSetId, n: (res.run.cases as EvalCase[]).length }))
      invalidate()
    },
    onError: e => toast.error(t('page.evals.runs.startFailed', { msg: toApiError(e).message })),
  })
  const abort = useMutation({
    mutationFn: (id: string) => trpc.evalRunAbort.mutate({ id }),
    onSuccess: (_r, id) => {
      setConfirmAbort(null)
      toast.info(t('page.evals.runs.abortedToast', { id }))
      invalidate()
    },
    onError: e => { setConfirmAbort(null); toast.error(toApiError(e).message) },
  })


  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-end gap-2">
        {canManage && (
          <Button size="sm" variant="outline" disabled={sets.length === 0} onClick={() => { setStartSetId(sets[0]?.id ?? ''); setJudgeId(''); setCandidateRunId(''); setStartOpen(true) }}>
            <Play />
            {t('page.evals.runs.start')}
          </Button>
        )}
      </div>

      {runs.length === 0 ? (
        <p className="rounded-lg border border-dashed px-4 py-8 text-center text-sm text-muted-foreground">
          {sets.length === 0 ? t('page.evals.runs.setEmpty') : t('page.evals.runs.empty')}
        </p>
      ) : (
        <ul className="divide-y rounded-lg border">
          {runs.map(r => {
            const summary = summaryOf(r)
            return (
              <li key={r.id} className="flex flex-wrap items-center gap-2 px-3 py-2">
                <RunStatusBadge status={r.status} />
                <RunKindBadge kind={r.kind} />
                <button type="button" className="min-w-0 flex-1 text-left hover:underline" onClick={() => setDetailId(r.id)}>
                  <span className="block truncate text-sm font-medium">
                    {r.set_id ? sets.find(s => s.id === r.set_id)?.name ?? r.set_id : t('page.evals.runs.kindDraft')}
                    <span className="ml-1.5 text-xs text-muted-foreground">
                      {agentName} · v{r.agent_version} · {new Date(r.created_at).toLocaleString()}
                    </span>
                  </span>
                  {r.error && <span className="block truncate text-xs text-destructive">{r.error}</span>}
                </button>
                {/* 汇总形状随 kind 变：草稿轮的 summary 是 {proposal}，没有评分字段——有数字才渲染（2026-12-22 验收修复） */}
                {typeof summary?.meanScore === 'number' && <span className="text-xs text-muted-foreground">{t('page.evals.runs.colScore')} {fmtScore(summary.meanScore)}</span>}
                {typeof summary?.passRate === 'number' && <span className="text-xs text-muted-foreground">{t('page.evals.runs.colPassRate')} {fmtPct(summary.passRate)}</span>}
                {canManage && (r.status === 'queued' || r.status === 'running') && (
                  <Button size="xs" variant="ghost" className="text-destructive hover:text-destructive" onClick={() => setConfirmAbort(r)}>
                    <X />
                    {t('page.evals.runs.abort')}
                  </Button>
                )}
              </li>
            )
          })}
        </ul>
      )}

      {/* 起跑 */}
      <Dialog open={startOpen} onOpenChange={setStartOpen}>
        <DialogContent className="sm:max-w-[560px]">
          <DialogHeader>
            <DialogTitle>{t('page.evals.runs.startTitle')}</DialogTitle>
            <DialogDescription className="sr-only">{t('page.evals.runs.startTitle')}</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <Label>{t('page.evals.runs.setLabel')}</Label>
              <Select value={startSetId} onValueChange={v => { if (v !== null) setStartSetId(v) }}>
                <SelectTrigger><SelectValue placeholder={t('page.evals.compare.pickPlaceholder')} /></SelectTrigger>
                <SelectContent>
                  {sets.map(s => <SelectItem key={s.id} value={s.id}>{s.name}（{(s.cases as unknown[]).length}）</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label>{t('page.evals.runs.judgeLabel')}</Label>
              <Select value={judgeId} onValueChange={v => { if (v !== null) setJudgeId(v) }}>
                <SelectTrigger><SelectValue placeholder={t('page.evals.runs.judgeNone')} /></SelectTrigger>
                <SelectContent>
                  {agents.filter(a => !a.archived).map(a => (
                    <SelectItem key={a.id} value={a.id}>{a.name}（{a.id} · v{a.version}）</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">{t('page.evals.runs.judgeHint')}</p>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label>{t('page.evals.runs.candidateLabel')}</Label>
              <CandidatePick runs={runs} value={candidateRunId} onChange={setCandidateRunId} />
              <p className="text-xs text-muted-foreground">{t('page.evals.runs.candidateHint')}</p>
            </div>
          </div>
          <DialogFooter className="border-t pt-3">
            <Button size="sm" variant="ghost" onClick={() => setStartOpen(false)}>{t('common.cancel')}</Button>
            <Button size="sm" disabled={!startSetId || start.isPending} onClick={() => start.mutate()}>
              {start.isPending && <Loader2 className="animate-spin" />}
              {t('page.evals.runs.startButton')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 逐条结果详情 */}
      <Dialog open={detailId !== null} onOpenChange={v => { if (!v) setDetailId(null) }}>
        <DialogContent className="max-h-[88vh] overflow-y-auto sm:max-w-[920px]">
          <DialogHeader>
            <DialogTitle className="flex flex-wrap items-center gap-2">
              {detailRun && <RunStatusBadge status={detailRun.status} />}
              {detailRun && <RunKindBadge kind={detailRun.kind} />}
              <span>{detailRun ? t('page.evals.runs.detailTitle', { set: detailRun.set_id ? sets.find(s => s.id === detailRun.set_id)?.name ?? detailRun.set_id : t('page.evals.runs.kindDraft') }) : '…'}</span>
            </DialogTitle>
            <DialogDescription className="sr-only">{t('page.evals.runs.detail')}</DialogDescription>
          </DialogHeader>
          {detailRun && (
            <div className="flex flex-col gap-3">
              {summaryOf(detailRun) && <SummaryLine summary={summaryOf(detailRun)!} />}
              {detailRun.error && <p role="alert" className="text-xs text-destructive">{detailRun.error}</p>}
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-[22%]">{t('page.evals.runs.caseColQuery')}</TableHead>
                    <TableHead className="w-[34%]">{t('page.evals.runs.caseColResponse')}</TableHead>
                    <TableHead className="w-[16%]">{t('page.evals.runs.caseColChecks')}</TableHead>
                    <TableHead className="w-[20%]">{t('page.evals.runs.caseColJudge')}</TableHead>
                    <TableHead className="w-[8%]">{t('page.evals.runs.caseColResult')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {resultsOf(detailRun).map(row => {
                    const c = (detailRun.cases as EvalCase[]).find(x => x.id === row.caseId)
                    return (
                      <TableRow key={row.caseId} className="align-top">
                        <TableCell className="text-xs leading-5">
                          <p className="whitespace-pre-wrap break-words">{row.query}</p>
                          {c?.expectedAnswer && <p className="mt-1 text-muted-foreground">{t('page.evals.runs.expectedAnswerLabel')}：{c.expectedAnswer}</p>}
                          {c?.expectedToolTrace && <p className="font-mono text-[11px] text-muted-foreground">{t('page.evals.runs.expectedTraceLabel')}：{c.expectedToolTrace.join(' → ')}</p>}
                          {row.toolTrace.length > 0 && <p className="font-mono text-[11px] text-muted-foreground">{t('page.evals.runs.actualTraceLabel')}：{row.toolTrace.join(' → ')}</p>}
                          {row.error && <p className="mt-1 text-destructive">{t('page.evals.runs.caseError', { err: row.error })}</p>}
                          <p className="mt-1 text-[11px] text-muted-foreground">{t('page.evals.runs.usageLabel')} {row.usage.input}/{row.usage.output}</p>
                        </TableCell>
                        <TableCell className="text-xs leading-5">
                          <p className="max-h-40 overflow-auto whitespace-pre-wrap break-words">{row.response || '—'}</p>
                        </TableCell>
                        <TableCell><ChecksBlock result={row} /></TableCell>
                        <TableCell className="text-xs">{row.judge ? <JudgeBlock judge={row.judge} /> : <span className="text-muted-foreground">—</span>}</TableCell>
                        <TableCell><PassedBadge passed={row.passed} /></TableCell>
                      </TableRow>
                    )
                  })}
                </TableBody>
              </Table>
              {detailRun.status === 'running' && (
                <p className="text-xs text-muted-foreground">
                  {t('page.evals.runs.progress', { done: resultsOf(detailRun).length, n: (detailRun.cases as EvalCase[]).length })}
                </p>
              )}
            </div>
          )}
          <DialogFooter className="border-t pt-3">
            <Button size="sm" variant="ghost" onClick={() => setDetailId(null)}>{t('common.close')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 取消确认 */}
      <ConfirmDialog
        open={confirmAbort !== null}
        title={t('page.evals.runs.abortConfirmTitle')}
        description={t('page.evals.runs.abortConfirmDesc')}
        confirmLabel={t('page.evals.runs.abort')}
        cancelLabel={t('common.cancel')}
        onConfirm={() => confirmAbort && abort.mutate(confirmAbort.id)}
        onCancel={() => setConfirmAbort(null)}
      />
    </div>
  )
}

/** 草稿/候选来源：从本 Agent 的 draft/candidate 运行里挑一次（评它存下来的候选定义） */
function CandidatePick({ runs, value, onChange }: {
  runs: EvalRunListRow[]
  value: string
  onChange: (v: string) => void
}) {
  const { t } = useTranslation()
  const sources = runs.filter(r => (r.kind === 'draft' || r.kind === 'candidate') && r.status === 'done')
  return (
    <Select value={value} onValueChange={v => { if (v !== null) onChange(v) }}>
      <SelectTrigger><SelectValue placeholder={t('page.evals.runs.candidateNone')} /></SelectTrigger>
      <SelectContent>
        {sources.map(r => (
          <SelectItem key={r.id} value={r.id}>
            {r.kind === 'draft' ? t('page.evals.runs.kindDraft') : t('page.evals.runs.kindCandidate')} · {new Date(r.created_at).toLocaleString()}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

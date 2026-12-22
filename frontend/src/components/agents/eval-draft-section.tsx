// 草稿（丁档，2026-12-22）：一句自然语言 → 编辑者 Agent（只读）改出草稿定义（不进库）→ 新旧系统提示词 diff
// →「用这个草稿评测」（evalRunStart 带 candidateRunId）或「应用为新版本」（二次确认，调 agentsSave）。
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { FlaskConical, Loader2, Sparkles } from 'lucide-react'
import { toast } from 'sonner'
import type { AgentDefinition } from '@shared/schemas/agentDef'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { toApiError } from '@/lib/api'
import { trpc, useTRPC } from '@/lib/trpc'
import { SystemDiff } from './eval-view'
import { patchOfAgent } from './eval-shared'

export function EvalDraftSection({ agentId, sets, canManage }: {
  agentId: string
  sets: { id: string; name: string; cases: unknown[] }[]
  canManage: boolean
}) {
  const { t } = useTranslation()
  const api = useTRPC()
  const qc = useQueryClient()
  const [instruction, setInstruction] = useState('')
  const [draftRunId, setDraftRunId] = useState<string | null>(null)
  const [evalSetId, setEvalSetId] = useState(sets[0]?.id ?? '')
  const [confirmApply, setConfirmApply] = useState(false)

  // 当前定义（diff 的「旧」边；草稿行的 agent_version 就是它基于的那一版）
  const agentRes = useQuery(api.agentsGet.queryOptions({ id: agentId }, { retry: 0 }))
  const currentSystem = agentRes.data?.agent.system ?? ''

  // 草稿生成是异步的：轮询到收口（与运行清单同一套轮询口径）
  const draftRes = useQuery(api.evalRunGet.queryOptions({ id: draftRunId ?? '' }, {
    enabled: draftRunId !== null,
    retry: 0,
    refetchInterval: q => {
      const s = q.state.data?.run.status
      return s === 'queued' || s === 'running' ? 1500 : false
    },
  }))
  const draftRun = draftRes.data?.run
  const draftDef = draftRun?.status === 'done' ? (draftRun.candidate as unknown as AgentDefinition | null) : null
  const proposal = draftRun?.status === 'done' ? ((draftRun.summary ?? null) as { proposal?: { rationale: string; system: string } } | null)?.proposal : null

  const generate = useMutation({
    mutationFn: () => trpc.evalDraft.mutate({ agentId, instruction: instruction.trim() }),
    onSuccess: res => {
      setDraftRunId(res.run.id)
    },
    onError: e => toast.error(t('page.evals.draft.failed', { msg: toApiError(e).message })),
  })

  const evalWithDraft = useMutation({
    mutationFn: () => trpc.evalRunStart.mutate({ agentId, setId: evalSetId, candidateRunId: draftRun!.id }),
    onSuccess: () => {
      toast.info(t('page.evals.draft.evalStartedToast'))
      void qc.invalidateQueries(api.evalRunList.pathFilter())
    },
    onError: e => toast.error(toApiError(e).message),
  })

  const apply = useMutation({
    mutationFn: () => {
      const def = draftDef!
      return trpc.agentsSave.mutate({ agent: patchOfAgent(def), expectedVersion: def.version })
    },
    onSuccess: res => {
      setConfirmApply(false)
      toast.success(t('page.evals.draft.appliedToast', { id: res.agent.id, n: res.agent.version }))
      void qc.invalidateQueries(api.agentsList.pathFilter())
      void qc.invalidateQueries(api.agentsGet.pathFilter())
      void qc.invalidateQueries(api.agentsVersions.pathFilter())
    },
    onError: e => {
      setConfirmApply(false)
      toast.error(t('page.evals.draft.applyFailed', { msg: toApiError(e).message }))
    },
  })

  const busy = draftRun?.status === 'queued' || draftRun?.status === 'running'

  return (
    <div className="flex flex-col gap-3">
      <p className="text-xs text-muted-foreground">{t('page.evals.draft.desc')}</p>

      <div className="flex flex-col gap-1.5">
        <Label htmlFor="eval-draft-instruction">{t('page.evals.draft.instructionLabel')}</Label>
        <Textarea
          id="eval-draft-instruction" rows={3} value={instruction}
          placeholder={t('page.evals.draft.instructionPlaceholder')}
          onChange={e => setInstruction(e.target.value)}
        />
      </div>
      {canManage && (
        <Button
          size="sm" className="self-start" disabled={!instruction.trim() || generate.isPending || busy}
          onClick={() => generate.mutate()}
        >
          {generate.isPending || busy ? <Loader2 className="animate-spin" /> : <Sparkles />}
          {busy ? t('page.evals.draft.generating') : t('page.evals.draft.generate')}
        </Button>
      )}

      {draftRun?.status === 'failed' && (
        <p role="alert" className="text-xs text-destructive">{t('page.evals.draft.failed', { msg: draftRun.error ?? '' })}</p>
      )}

      {draftDef && (
        <div className="flex flex-col gap-2 rounded-lg border p-3">
          <p className="text-sm font-medium">{t('page.evals.draft.diffTitle', { n: draftRun!.agent_version })}</p>
          <div className="flex flex-col gap-1">
            <Label className="text-xs">{t('page.evals.draft.rationaleLabel')}</Label>
            <p className="whitespace-pre-wrap break-words text-xs leading-5">{proposal?.rationale || '—'}</p>
          </div>
          <SystemDiff oldText={currentSystem} newText={draftDef.system} />
          {canManage && (
            <div className="flex flex-wrap items-end gap-2">
              <div className="flex w-56 flex-col gap-1">
                <Label className="text-xs">{t('page.evals.runs.setLabel')}</Label>
                <Select value={evalSetId} onValueChange={v => { if (v !== null) setEvalSetId(v) }}>
                  <SelectTrigger><SelectValue placeholder={t('page.evals.compare.pickPlaceholder')} /></SelectTrigger>
                  <SelectContent>
                    {sets.map(s => <SelectItem key={s.id} value={s.id}>{s.name}（{(s.cases as unknown[]).length}）</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
              <Button size="sm" variant="outline" disabled={!evalSetId || evalWithDraft.isPending} onClick={() => evalWithDraft.mutate()}>
                <FlaskConical />
                {t('page.evals.draft.evalWithDraft')}
              </Button>
              <Button size="sm" onClick={() => setConfirmApply(true)}>{t('page.evals.draft.apply')}</Button>
            </div>
          )}
        </div>
      )}

      <ConfirmDialog
        open={confirmApply}
        title={t('page.evals.draft.applyConfirmTitle', { id: agentId })}
        description={t('page.evals.draft.applyConfirmDesc', { n: draftDef?.version ?? 0 })}
        confirmLabel={t('page.evals.draft.apply')}
        cancelLabel={t('common.cancel')}
        onConfirm={() => apply.mutate()}
        onCancel={() => setConfirmApply(false)}
      />
    </div>
  )
}

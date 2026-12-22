// 评测集管理（丁档，2026-12-22）：清单 + 新建/编辑对话框（名字、描述、评分规则、用例表——每条 query／期望回答／
// 期望工具轨迹，可增删排序）+ 删除（二次确认，连带运行记录）。
// 规则保存时后端会检查空话（「准确」「质量高」），提醒不拦——警告走 toast。写操作=实例管理员（canManage）。
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowDown, ArrowUp, Loader2, Pencil, Plus, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import type { EvalCase } from '@shared/schemas/evals'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { toApiError } from '@/lib/api'
import { trpc, useTRPC } from '@/lib/trpc'
import type { EvalSetView } from './eval-shared'

/** 期望工具轨迹的输入/显示：逗号或 → 分隔 */
function traceText(trace: string[] | undefined): string {
  return trace?.join(' → ') ?? ''
}
function parseTrace(text: string): string[] | undefined {
  if (!text.trim()) return undefined
  return text.split(/[,，→]/).map(s => s.trim()).filter(s => s.length > 0)
}

interface SetDraft {
  id?: string
  name: string
  description: string
  rubric: string
  cases: EvalCase[]
}

const blankDraft = (): SetDraft => ({ name: '', description: '', rubric: '', cases: [{ id: '', query: '' }] })

export function EvalSetsSection({ canManage }: { canManage: boolean }) {
  const { t } = useTranslation()
  const api = useTRPC()
  const qc = useQueryClient()
  const listRes = useQuery(api.evalSets.queryOptions())
  const sets = listRes.data?.sets ?? []

  const [draft, setDraft] = useState<SetDraft | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<EvalSetView | null>(null)

  const invalidate = () => {
    void qc.invalidateQueries(api.evalSets.pathFilter())
    void qc.invalidateQueries(api.evalSetGet.pathFilter())
  }

  const save = useMutation({
    mutationFn: (d: SetDraft) => trpc.evalSetSave.mutate({
      ...(d.id ? { id: d.id } : {}),
      name: d.name.trim(),
      description: d.description.trim(),
      rubric: d.rubric.trim(),
      cases: d.cases,
    }),
    onSuccess: res => {
      setDraft(null)
      if (res.warnings.length > 0) toast.info(t('page.evals.sets.rubricWarningToast', { warn: res.warnings[0] }))
      else toast.success(t('page.evals.sets.savedToast', { name: res.set.name, n: res.set.version }))
      invalidate()
    },
    onError: e => toast.error(toApiError(e).message),
  })
  const remove = useMutation({
    mutationFn: (id: string) => trpc.evalSetDelete.mutate({ id }),
    onSuccess: (_r, id) => {
      setConfirmDelete(null)
      toast.success(t('page.evals.sets.deletedToast', { name: sets.find(s => s.id === id)?.name ?? id }))
      invalidate()
    },
    onError: e => { setConfirmDelete(null); toast.error(toApiError(e).message) },
  })

  const patchCase = (i: number, patch: Partial<EvalCase>) => {
    setDraft(d => d && { ...d, cases: d.cases.map((c, k) => (k === i ? { ...c, ...patch } : c)) })
  }
  const moveCase = (i: number, delta: number) => {
    setDraft(d => {
      if (!d) return d
      const j = i + delta
      if (j < 0 || j >= d.cases.length) return d
      const cases = [...d.cases]
      ;[cases[i], cases[j]] = [cases[j]!, cases[i]!]
      return { ...d, cases }
    })
  }
  const canSave = !!draft && draft.name.trim() !== '' && draft.rubric.trim() !== '' && draft.cases.length > 0

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-end gap-2">
        {canManage && (
          <Button size="sm" variant="outline" onClick={() => setDraft(blankDraft())}>
            <Plus />
            {t('page.evals.sets.new')}
          </Button>
        )}
      </div>

      {listRes.isPending ? (
        <p className="text-xs text-muted-foreground">…</p>
      ) : sets.length === 0 ? (
        <p className="rounded-lg border border-dashed px-4 py-8 text-center text-sm text-muted-foreground">{t('page.evals.sets.empty')}</p>
      ) : (
        <ul className="divide-y rounded-lg border">
          {sets.map(s => (
            <li key={s.id} className="flex flex-wrap items-center gap-2 px-3 py-2">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium">{s.name}</p>
                <p className="truncate text-xs text-muted-foreground">{s.description || t('page.evals.sets.descPlaceholder')}</p>
              </div>
              <Badge variant="secondary" className="text-[10px]">{t('page.evals.sets.count', { n: (s.cases as unknown[]).length, v: s.version })}</Badge>
              {canManage && (
                <span className="flex items-center gap-1">
                  <Button
                    size="xs" variant="ghost"
                    onClick={() => setDraft({
                      id: s.id, name: s.name, description: s.description, rubric: s.rubric,
                      cases: (s.cases as EvalCase[]).map(c => ({ ...c })),
                    })}
                  >
                    <Pencil />
                    {t('page.evals.sets.edit')}
                  </Button>
                  <Button size="xs" variant="ghost" className="text-destructive hover:text-destructive" onClick={() => setConfirmDelete(s)}>
                    <Trash2 />
                    {t('page.evals.sets.delete')}
                  </Button>
                </span>
              )}
            </li>
          ))}
        </ul>
      )}

      {/* 新建/编辑 */}
      <Dialog open={draft !== null} onOpenChange={v => { if (!v) setDraft(null) }}>
        <DialogContent className="max-h-[88vh] overflow-y-auto sm:max-w-[820px]">
          <DialogHeader>
            <DialogTitle>{draft?.id ? t('page.evals.sets.edit') : t('page.evals.sets.new')}</DialogTitle>
            <DialogDescription className="sr-only">{t('page.evals.sets.new')}</DialogDescription>
          </DialogHeader>
          {draft && (
            <div className="flex flex-col gap-3">
              <div className="grid gap-3 md:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="eval-set-name">{t('page.evals.sets.nameLabel')}</Label>
                  <Input id="eval-set-name" value={draft.name} placeholder={t('page.evals.sets.namePlaceholder')} onChange={e => setDraft({ ...draft, name: e.target.value })} />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="eval-set-desc">{t('page.evals.sets.descLabel')}</Label>
                  <Input id="eval-set-desc" value={draft.description} placeholder={t('page.evals.sets.descPlaceholder')} onChange={e => setDraft({ ...draft, description: e.target.value })} />
                </div>
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="eval-set-rubric">{t('page.evals.sets.rubricLabel')}</Label>
                <Textarea id="eval-set-rubric" rows={4} value={draft.rubric} placeholder={t('page.evals.sets.rubricPlaceholder')} onChange={e => setDraft({ ...draft, rubric: e.target.value })} />
                <p className="text-xs text-muted-foreground">{t('page.evals.sets.rubricHint')}</p>
              </div>

              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between">
                  <Label>{t('page.evals.sets.casesLabel', { n: draft.cases.length })}</Label>
                  <Button size="xs" variant="outline" onClick={() => setDraft({ ...draft, cases: [...draft.cases, { id: '', query: '' }] })}>
                    <Plus />
                    {t('page.evals.sets.addCase')}
                  </Button>
                </div>
                {draft.cases.length === 0 && <p className="text-xs text-amber-700 dark:text-amber-400">{t('page.evals.sets.noCases')}</p>}
                <ul className="flex flex-col gap-2">
                  {draft.cases.map((c, i) => (
                    <li key={i} className="flex flex-col gap-2 rounded-lg border p-2.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge variant="outline" className="text-[10px] text-muted-foreground">#{i + 1}</Badge>
                        <div className="w-28">
                          <Input className="h-7 font-mono text-xs" value={c.id} placeholder={t('page.evals.sets.caseIdLabel')} onChange={e => patchCase(i, { id: e.target.value })} />
                        </div>
                        <span className="flex-1" />
                        <Button size="xs" variant="ghost" disabled={i === 0} aria-label={t('page.evals.sets.moveUp')} onClick={() => moveCase(i, -1)}><ArrowUp /></Button>
                        <Button size="xs" variant="ghost" disabled={i === draft.cases.length - 1} aria-label={t('page.evals.sets.moveDown')} onClick={() => moveCase(i, 1)}><ArrowDown /></Button>
                        <Button
                          size="xs" variant="ghost" className="text-destructive hover:text-destructive" aria-label={t('page.evals.sets.removeCase')}
                          onClick={() => setDraft({ ...draft, cases: draft.cases.filter((_, k) => k !== i) })}
                        >
                          <Trash2 />
                        </Button>
                      </div>
                      <div className="flex flex-col gap-1.5">
                        <Label className="text-xs">{t('page.evals.sets.caseQueryLabel')}</Label>
                        <Textarea rows={2} value={c.query} placeholder={t('page.evals.sets.caseQueryPlaceholder')} onChange={e => patchCase(i, { query: e.target.value })} />
                      </div>
                      <div className="grid gap-2 md:grid-cols-2">
                        <div className="flex flex-col gap-1.5">
                          <Label className="text-xs">{t('page.evals.sets.caseAnswerLabel')}</Label>
                          <Input className="h-8 text-xs" value={c.expectedAnswer ?? ''} placeholder={t('page.evals.sets.caseAnswerPlaceholder')} onChange={e => patchCase(i, { expectedAnswer: e.target.value.trim() ? e.target.value : undefined })} />
                        </div>
                        <div className="flex flex-col gap-1.5">
                          <Label className="text-xs">{t('page.evals.sets.caseTraceLabel')}</Label>
                          <Input className="h-8 font-mono text-xs" value={traceText(c.expectedToolTrace)} placeholder={t('page.evals.sets.caseTracePlaceholder')} onChange={e => patchCase(i, { expectedToolTrace: parseTrace(e.target.value) })} />
                        </div>
                      </div>
                      <p className="text-[11px] text-muted-foreground">{t('page.evals.sets.caseTraceHint')}</p>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          )}
          <DialogFooter className="border-t pt-3">
            <Button size="sm" variant="ghost" onClick={() => setDraft(null)}>{t('common.cancel')}</Button>
            <Button
              size="sm" disabled={!canSave || save.isPending}
              onClick={() => draft && save.mutate({ ...draft, cases: draft.cases.filter(c => c.id.trim() && c.query.trim()) })}
            >
              {save.isPending && <Loader2 className="animate-spin" />}
              {t('page.evals.sets.save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 删除确认 */}
      <ConfirmDialog
        open={confirmDelete !== null}
        title={t('page.evals.sets.deleteConfirmTitle')}
        description={t('page.evals.sets.deleteConfirmDesc')}
        confirmLabel={t('page.evals.sets.delete')}
        cancelLabel={t('common.cancel')}
        onConfirm={() => confirmDelete && remove.mutate(confirmDelete.id)}
        onCancel={() => setConfirmDelete(null)}
      />
    </div>
  )
}

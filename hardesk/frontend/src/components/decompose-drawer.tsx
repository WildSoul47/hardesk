// 拆解草案抽屉（Slice 1 两段化，React 版）：PM 的拆单草案在此人审——
// 子单标题/验收可编辑后放行（人工改稿优先于原草案），或毙回 PM 重拆。
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Lock } from 'lucide-react'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet'
import { Badge } from '@/components/ui/badge'
import { useVt } from '@/components/task-action-modal'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { j } from '@/lib/api'
import { useAuth } from '@/lib/auth'

interface SubtaskDraft {
  title: string
  acceptanceCriteria: string
}

interface DecomposeResponse {
  task: { id: string; title: string; status: string }
  draft: { reason: string; subtasks: SubtaskDraft[] } | null
}

interface DecomposeDrawerProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  taskId: string | null
  /** 放行/毙单成功后回调（刷新看板） */
  onDone: () => void
}

export function DecomposeDrawer({ open, onOpenChange, taskId, onDone }: DecomposeDrawerProps) {
  const { t } = useTranslation()
  const vt = useVt()
  const auth = useAuth()
  const [taskTitle, setTaskTitle] = useState('')
  const [reason, setReason] = useState('')
  const [subtasks, setSubtasks] = useState<SubtaskDraft[]>([])
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    if (!open || !taskId) return
    setErr('')
    setReason('')
    setSubtasks([])
    setTaskTitle('')
    let alive = true
    setLoading(true)
    j<DecomposeResponse>(`/api/decompose/${taskId}`)
      .then((r) => {
        if (!alive) return
        setTaskTitle(r.task.title)
        setReason(r.draft?.reason ?? '')
        setSubtasks((r.draft?.subtasks ?? []).map((s) => ({ ...s })))
        if ((r.draft?.subtasks ?? []).length === 0) setErr(t('page.components.decompose.noDraft'))
      })
      .catch((e: unknown) => {
        if (alive) setErr(e instanceof Error ? e.message : String(e))
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [open, taskId, t])

  const patchSubtask = (i: number, patch: Partial<SubtaskDraft>) => {
    setSubtasks((prev) => prev.map((s, j) => (j === i ? { ...s, ...patch } : s)))
  }
  const removeSubtask = (i: number) => {
    setSubtasks((prev) => prev.filter((_, j) => j !== i))
  }

  const resolve = async (action: 'approve' | 'reject') => {
    if (!taskId || busy || !auth.canApprove) return
    if (action === 'approve') {
      const valid = subtasks.filter((s) => s.title.trim() && s.acceptanceCriteria.trim())
      if (valid.length === 0) {
        setErr(t('page.components.decompose.noValid'))
        return
      }
      if (
        valid.length !== subtasks.length &&
        !window.confirm(vt('page.components.decompose.dropConfirm', { n: subtasks.length - valid.length }))
      ) {
        return
      }
      setBusy(true)
      setErr('')
      try {
        await j(`/api/decompose/${taskId}`, {
          method: 'POST',
          body: JSON.stringify({
            action,
            subtasks: valid.map((s) => ({
              title: s.title.trim(),
              acceptanceCriteria: s.acceptanceCriteria.trim(),
            })),
          }),
        })
        onOpenChange(false)
        onDone()
      } catch (e) {
        setErr(e instanceof Error ? e.message : String(e))
      } finally {
        setBusy(false)
      }
      return
    }
    if (!window.confirm(t('page.components.decompose.rejectConfirm'))) return
    setBusy(true)
    setErr('')
    try {
      await j(`/api/decompose/${taskId}`, { method: 'POST', body: JSON.stringify({ action }) })
      onOpenChange(false)
      onDone()
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  if (!taskId) return null
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        className="w-[520px] gap-0 p-0 sm:max-w-[520px]"
      >
        <SheetHeader className="border-b">
          <SheetTitle>{t('page.components.decompose.title')}</SheetTitle>
          <SheetDescription className="sr-only">
            {t('page.components.decompose.title')}
          </SheetDescription>
        </SheetHeader>
        <div className="flex-1 space-y-3 overflow-y-auto p-4">
          <div className="flex items-center gap-2 text-sm">
            <Badge variant="outline">{t('page.components.decompose.waiting')}</Badge>
            {loading ? <span className="text-muted-foreground">…</span> : taskTitle}
          </div>
          {reason && (
            <div className="rounded-md bg-muted p-2 text-xs text-muted-foreground">
              {t('page.components.decompose.pmOpinion', { reason })}
            </div>
          )}
          {err && <Badge variant="destructive">{err}</Badge>}
          {subtasks.map((s, i) => (
            <div key={i} className="rounded-md border p-2.5">
              <div className="space-y-1.5">
                <div className="flex items-center gap-1.5">
                  <Badge variant="secondary">{i + 1}</Badge>
                  <Input
                    value={s.title}
                    readOnly={!auth.canApprove}
                    onChange={(e) => patchSubtask(i, { title: e.target.value })}
                    placeholder={t('page.components.decompose.subPh')}
                    className="h-8"
                  />
                  {auth.canApprove && (
                    <Button size="xs" variant="ghost" className="shrink-0 text-destructive" onClick={() => removeSubtask(i)}>
                      {t('page.components.decompose.remove')}
                    </Button>
                  )}
                </div>
                <Textarea
                  value={s.acceptanceCriteria}
                  readOnly={!auth.canApprove}
                  onChange={(e) => patchSubtask(i, { acceptanceCriteria: e.target.value })}
                  rows={3}
                  placeholder={t('page.components.decompose.acceptPh')}
                  className="min-h-0 text-sm"
                />
              </div>
            </div>
          ))}
        </div>
        <SheetFooter className="flex-row items-center gap-2 border-t">
          {/* 能力闸（原生认证批）：拆解放行/毙回是签字级操作——无 approve 能力只读，footer 换指路文案 */}
          {!auth.canApprove ? (
            <p className="flex items-start gap-2 text-xs leading-relaxed text-muted-foreground">
              <Lock className="mt-0.5 size-3.5 shrink-0" />
              {t('page.auth.lock.approve')}
            </p>
          ) : (
            <>
              <Button variant="destructive" disabled={busy} onClick={() => resolve('reject')}>
                {t('page.components.decompose.rejectBtn')}
              </Button>
              <Button disabled={busy} onClick={() => resolve('approve')}>
                {t('page.components.decompose.approveBtn')}
              </Button>
            </>
          )}
        </SheetFooter>
      </SheetContent>
    </Sheet>
  )
}

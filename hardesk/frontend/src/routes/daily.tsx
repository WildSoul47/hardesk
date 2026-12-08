// 日报页（React 版）：战报收件箱（urgent 红框/技能徽章/知悉-处理）+ 24h 日报摘要。
import { useState } from 'react'
import { createFileRoute } from '@tanstack/react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Toaster } from '@/components/ui/sonner'
import { useVt } from '@/components/task-action-modal'
import { j } from '@/lib/api'

export const Route = createFileRoute('/daily')({
  component: () => <DailyPage />,
})

interface Brief {
  id: number
  task_id: string | null
  type: 'decision' | 'result' | 'insight' | 'error'
  priority: 'urgent' | 'normal' | 'info'
  title: string
  summary: string
  actions: string | null
  created_at: string
}

interface Digest {
  merged24h: { auto: number; signed: number }
  autoTitles: { id: string; title: string }[]
  awaiting: { id: string; title: string }[]
  report: { header: string; alerts: string[] }
}

interface Stats {
  reverted: number
  rejects: number
  ops24h?: number
  tokens24h?: { input: number; output: number }
}

interface BoardTask {
  id: string
  skills?: string[]
}

// naive-ui tag type → shadcn badge 近似映射
const TYPE_VARIANT: Record<Brief['type'], 'outline' | 'default' | 'secondary' | 'destructive'> = {
  decision: 'outline',
  result: 'default',
  insight: 'secondary',
  error: 'destructive',
}

// 建议动作列（JSON 数组字符串；坏数据时退回原文）
const parseActions = (raw: string | null): string => {
  if (!raw) return ''
  try {
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed)) return parsed.join('；')
  } catch {
    /* 原文透传 */
  }
  return raw
}

function DailyPage() {
  const { t } = useTranslation()
  const vt = useVt()
  const queryClient = useQueryClient()
  const [resolving, setResolving] = useState<number | null>(null)

  const briefs = useQuery({
    queryKey: ['briefs', 'open'],
    queryFn: () => j<{ entries: Brief[]; openUrgent: number }>('/api/briefs?status=open'),
  })
  const digest = useQuery({
    queryKey: ['digest'],
    queryFn: () => j<Digest>('/api/digest'),
  })
  const stats = useQuery({
    queryKey: ['stats'],
    queryFn: () => j<Stats>('/api/stats'),
  })
  // Slice 3.5：技能徽章数据源（任务→最近工位技能）
  const board = useQuery({
    queryKey: ['board'],
    queryFn: () => j<BoardTask[]>('/api/board'),
  })

  const skillsByTask: Record<string, string[]> = {}
  for (const task of board.data ?? []) {
    if ((task.skills?.length ?? 0) > 0) skillsByTask[task.id] = task.skills as string[]
  }

  const resolve = async (id: number, action: 'ack' | 'done') => {
    setResolving(id)
    try {
      await j<{ openUrgent: number }>(`/api/briefs/${id}/resolve`, {
        method: 'POST',
        body: JSON.stringify({ action }),
      })
      await queryClient.invalidateQueries({ queryKey: ['briefs'] })
      toast.success(action === 'ack' ? t('page.daily.ackToast') : t('page.daily.doneToast'))
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e))
    }
    setResolving(null)
  }

  const typeLabel = (type: Brief['type']) =>
    ({
      decision: t('page.daily.tDecision'),
      result: t('page.daily.tResult'),
      insight: t('page.daily.tInsight'),
      error: t('page.daily.tError'),
    })[type]

  const entries = briefs.data?.entries ?? []
  const openUrgent = briefs.data?.openUrgent ?? 0

  return (
    <div className="space-y-4">
      <Toaster />
      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('page.daily.inboxTitle')}</CardTitle>
          <Badge variant={openUrgent > 0 ? 'destructive' : 'default'}>
            {openUrgent > 0
              ? vt('page.daily.urgentOpen', { n: openUrgent })
              : t('page.daily.noUrgent')}
          </Badge>
        </CardHeader>
        <CardContent className="space-y-2.5">
          {briefs.isPending && <Skeleton className="h-24 w-full" />}
          {briefs.isError && (
            <Badge variant="destructive">
              {briefs.error instanceof Error ? briefs.error.message : String(briefs.error)}
            </Badge>
          )}
          {entries.length === 0 && briefs.isSuccess && (
            <p className="py-6 text-center text-sm text-muted-foreground">
              {t('page.daily.inboxEmpty')}
            </p>
          )}
          {entries.map((b) => (
            <div
              key={b.id}
              className={`rounded-md border px-3 py-2 ${
                b.priority === 'urgent'
                  ? 'border-destructive/50 bg-destructive/5'
                  : 'bg-muted/40'
              }`}
            >
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant={TYPE_VARIANT[b.type]}>{typeLabel(b.type)}</Badge>
                {b.priority === 'urgent' && (
                  <Badge variant="destructive">{t('page.daily.urgent')}</Badge>
                )}
                <b className="text-sm">{b.title}</b>
                {(b.task_id ? (skillsByTask[b.task_id] ?? []) : []).map((s) => (
                  <Badge key={s} variant="secondary">
                    {s}
                  </Badge>
                ))}
                <span className="ml-auto text-xs text-muted-foreground">
                  {b.created_at.slice(5, 16).replace('T', ' ')}
                </span>
              </div>
              <div className="my-1.5 text-[13px] leading-relaxed whitespace-pre-wrap">
                {b.summary}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {b.actions && (
                  <span className="text-xs text-muted-foreground">
                    {vt('page.daily.suggest', { list: parseActions(b.actions) })}
                  </span>
                )}
                <Button
                  size="xs"
                  variant="outline"
                  disabled={resolving === b.id}
                  onClick={() => resolve(b.id, 'ack')}
                >
                  {t('page.daily.ack')}
                </Button>
                <Button
                  size="xs"
                  disabled={resolving === b.id}
                  onClick={() => resolve(b.id, 'done')}
                >
                  {t('page.daily.done')}
                </Button>
              </div>
            </div>
          ))}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('page.daily.digestTitle')}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2">
          {digest.isPending && <Skeleton className="h-32 w-full" />}
          {digest.data && (
            <>
              <p className="text-sm">
                {vt('page.daily.line24h', {
                  total: digest.data.merged24h.auto + digest.data.merged24h.signed,
                  auto: digest.data.merged24h.auto,
                  signed: digest.data.merged24h.signed,
                  reverted: stats.data?.reverted ?? 0,
                  rejects: stats.data?.rejects ?? 0,
                  ops: stats.data?.ops24h ?? 0,
                  tokens:
                    (stats.data?.tokens24h?.input ?? 0) + (stats.data?.tokens24h?.output ?? 0),
                })}
              </p>
              {digest.data.autoTitles.map((task) => (
                <div key={task.id} className="flex items-center gap-2 text-[13px]">
                  <Badge>{t('page.daily.autoTag')}</Badge>
                  <span className="font-mono text-xs text-muted-foreground">
                    {task.id.slice(0, 8)}
                  </span>
                  {task.title}
                </div>
              ))}
              {digest.data.awaiting.map((task) => (
                <div key={task.id} className="flex items-center gap-2 text-[13px]">
                  <Badge variant="outline">{t('page.daily.awaitSignTag')}</Badge>
                  <span className="font-mono text-xs text-muted-foreground">
                    {task.id.slice(0, 8)}
                  </span>
                  {task.title}
                </div>
              ))}
              {digest.data.report.alerts.length > 0 ? (
                <div className="border-t border-dashed pt-2">
                  <b className="text-sm">{digest.data.report.header}</b>
                  {digest.data.report.alerts.map((a, i) => (
                    <div key={i} className="py-0.5 text-[13px] text-destructive">
                      {a}
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-sm text-muted-foreground">
                  {vt('page.daily.noAlert', { header: digest.data.report.header })}
                </p>
              )}
            </>
          )}
        </CardContent>
      </Card>
    </div>
  )
}

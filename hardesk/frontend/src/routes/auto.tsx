// 自主循环页（React 版）：提案器状态（熔断横幅/统计）+ 提案记录表；循环心跳龄与整树停。
import { createFileRoute } from '@tanstack/react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Toaster } from '@/components/ui/sonner'
import { ConfirmButton, useVt } from '@/components/task-action-modal'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { j } from '@/lib/api'

export const Route = createFileRoute('/auto')({
  component: () => <AutoPage />,
})

interface ProposerStatus {
  paused: boolean
  reason: string | null
  dryRounds: number
  failedTasks: number
  todayCount: number
}

interface Proposal {
  id: string
  round: number
  title: string
  verdict: 'pass' | 'reject' | 'pending'
  reason: string | null
  task_id: string | null
  created_at: string
}

function AutoPage() {
  const { t } = useTranslation()
  const vt = useVt()
  const queryClient = useQueryClient()

  const invalidate = (key: string) => {
    void queryClient.invalidateQueries({ queryKey: [key] })
  }

  const status = useQuery({
    queryKey: ['proposer'],
    queryFn: () => j<ProposerStatus>('/api/proposer'),
    refetchInterval: 10_000,
  })
  const proposals = useQuery({
    queryKey: ['proposals'],
    queryFn: () => j<{ entries: Proposal[] }>('/api/proposals'),
    refetchInterval: 10_000,
  })
  // 循环心跳与整树停（首跑事故修刀）：心跳龄显示循环活性
  const stats = useQuery({
    queryKey: ['stats'],
    queryFn: () => j<{ heartbeat: string | null }>('/api/stats'),
    refetchInterval: 10_000,
  })

  const pause = async () => {
    try {
      await j<ProposerStatus>('/api/proposer/pause', { method: 'POST' })
      toast.success(t('page.auto.pausedToast'))
      invalidate('proposer')
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e))
    }
  }
  const resume = async () => {
    try {
      await j<ProposerStatus>('/api/proposer/resume', { method: 'POST' })
      toast.success(t('page.auto.resumedToast'))
      invalidate('proposer')
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e))
    }
  }
  // 停=杀穿进程树（含在途施工）
  const stopLoop = async () => {
    try {
      const r = await j<{ stopped: boolean; detail: string }>('/api/loop/stop', {
        method: 'POST',
      })
      toast.success(r.detail)
      invalidate('stats')
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e))
    }
  }

  const heartbeat = (() => {
    if (stats.isPending) return undefined
    const ts = stats.data?.heartbeat
    if (!ts) return null
    return { ts, ageMs: Date.now() - Date.parse(ts) }
  })()
  const heartbeatLabel =
    heartbeat === undefined
      ? t('page.auto.hbUnknown')
      : heartbeat === null
        ? t('page.auto.hbStopped')
        : heartbeat.ageMs < 60_000
          ? t('page.auto.hbNow')
          : vt('page.auto.hbAgo', { min: Math.floor(heartbeat.ageMs / 60_000) })

  const entries = proposals.data?.entries ?? []

  return (
    <div className="space-y-4">
      <Toaster />
      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('page.auto.title')}</CardTitle>
          <div className="col-start-2 flex flex-wrap items-center justify-end gap-2">
            {status.data && (
              <Badge variant={status.data.paused ? 'destructive' : 'default'}>
                {status.data.paused
                  ? vt('page.auto.paused', {
                      reason: status.data.reason ?? t('page.auto.pausedManual'),
                    })
                  : t('page.auto.running')}
              </Badge>
            )}
            {status.data && !status.data.paused && (
              <Button size="sm" variant="outline" onClick={pause}>
                {t('page.auto.pauseBtn')}
              </Button>
            )}
            {status.data && status.data.paused && (
              <ConfirmButton
                label={t('page.auto.resumeBtn')}
                hint={t('page.auto.resumeHint')}
                onConfirm={resume}
              />
            )}
            <Badge variant={heartbeat && heartbeat.ageMs < 300_000 ? 'default' : 'outline'}>
              {vt('page.auto.heartbeat', { label: heartbeatLabel })}
            </Badge>
            <ConfirmButton
              label={t('page.auto.stopBtn')}
              hint={t('page.auto.stopHint')}
              onConfirm={stopLoop}
              variant="ghost"
              destructive
            />
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          {status.data?.paused && (
            <Badge variant="destructive">
              {vt('page.auto.fuseBanner', {
                reason: status.data.reason ?? t('page.auto.pausedManual'),
              })}
            </Badge>
          )}
          {status.isError && (
            <Badge variant="destructive">
              {status.error instanceof Error ? status.error.message : String(status.error)}
            </Badge>
          )}
          {status.isPending && <Skeleton className="h-16 w-full" />}
          {status.data && (
            <div className="grid grid-cols-3 gap-4">
              <div>
                <div className="text-xs text-muted-foreground">{t('page.auto.statDry')}</div>
                <div className="text-2xl font-semibold tabular-nums">
                  {status.data.dryRounds}
                </div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">{t('page.auto.statFailed')}</div>
                <div className="text-2xl font-semibold tabular-nums">
                  {status.data.failedTasks}
                </div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">{t('page.auto.statToday')}</div>
                <div className="text-2xl font-semibold tabular-nums">
                  {status.data.todayCount}
                </div>
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('page.auto.logTitle')}</CardTitle>
        </CardHeader>
        <CardContent>
          {proposals.isPending && <Skeleton className="h-48 w-full" />}
          {proposals.isError && (
            <Badge variant="destructive">
              {proposals.error instanceof Error ? proposals.error.message : String(proposals.error)}
            </Badge>
          )}
          {entries.length === 0 && proposals.isSuccess && (
            <p className="py-6 text-center text-sm text-muted-foreground">{t('common.noData')}</p>
          )}
          {entries.length > 0 && (
            <div className="max-h-[420px] overflow-y-auto rounded-md border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('page.auto.colRound')}</TableHead>
                    <TableHead>{t('page.auto.colVerdict')}</TableHead>
                    <TableHead>{t('page.auto.colProposal')}</TableHead>
                    <TableHead>{t('page.auto.colReason')}</TableHead>
                    <TableHead>{t('page.auto.colTask')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {entries.map((r) => (
                    <TableRow key={r.id}>
                      <TableCell className="tabular-nums">R{r.round}</TableCell>
                      <TableCell>
                        <Badge variant={r.verdict === 'pass' ? 'default' : 'destructive'}>
                          {r.verdict === 'pass'
                            ? t('page.auto.verdictPass')
                            : t('page.auto.verdictKill')}
                        </Badge>
                      </TableCell>
                      <TableCell className="max-w-[280px] truncate" title={r.title}>
                        {r.title}
                      </TableCell>
                      <TableCell
                        className="max-w-[320px] truncate text-muted-foreground"
                        title={r.reason ?? ''}
                      >
                        {r.reason ?? ''}
                      </TableCell>
                      <TableCell className="font-mono text-xs">
                        {r.task_id ? r.task_id.slice(0, 8) : '—'}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  )
}

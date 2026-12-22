// 成本对比页（React 版）：台账聚合的仪表盘——credit 口径（1 token = 1 credit），
// 行按执行者（stage=Agent 库 id / seat）×模型聚合，「看表拍板 harness/模型分档」的地基。
// 数据面小：三统计卡 + 表格，不上图表库。
// 2026-12 增补（丙档 3C，规格 05「成本口径」）：按任务 / 流程块——sessionsUsage 的会话→任务→流程
// 逐级汇总（totals 表 + 可展开的逐会话明细），与既有 per-Agent 视图并列（同一口径的两个切面）。
import { useState } from 'react'
import { createFileRoute } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { useVt } from '@/components/task-action-modal'
import { useTRPC } from '@/lib/trpc'

export const Route = createFileRoute('/insights')({
  component: () => <InsightsPage />,
})

function fmt(n: number): string {
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`
  return String(Math.round(n))
}

function InsightsPage() {
  const { t } = useTranslation()
  const vt = useVt()
  const trpc = useTRPC()
  const [showSessions, setShowSessions] = useState(false)

  const insights = useQuery(trpc.opsInsights.queryOptions())
  const stats = useQuery(trpc.stats.queryOptions())
  // 按任务 / 流程（规格 05「成本口径」）：会话 → 任务 → 流程的用量汇总；都不过滤＝整个项目
  const usage = useQuery(trpc.sessionsUsage.queryOptions({}, { staleTime: 30_000, retry: 0 }))
  // 逐会话明细里的节点名：会话清单（latest 100）够了——汇总行本身按任务聚合，不需要更多
  const sessions = useQuery(trpc.sessionsList.queryOptions({}, { staleTime: 30_000, retry: 0 }))
  // 任务标题：看板数据有就用人话标题，没有（老单/归档单）退短 id
  const board = useQuery(trpc.board.queryOptions(undefined, { staleTime: 30_000, retry: 0 }))

  const rows = insights.data?.rows ?? []
  const totals = usage.data?.totals ?? []
  const bySession = usage.data?.bySession ?? []
  const sessionById = new Map((sessions.data?.sessions ?? []).map(s => [s.id, s]))
  const taskTitle = (taskId: string | null): string => {
    if (!taskId) return t('page.insights.byTask.noTask')
    const title = board.data?.find(x => x.id === taskId)?.title
    return title || taskId.slice(0, 8)
  }

  return (
    <div className="space-y-4">
      <div className="grid gap-4 md:grid-cols-3">
        <Card>
          <CardHeader>
            <CardTitle className="text-xs font-normal text-muted-foreground">
              {t('page.insights.statCredits24h')}
            </CardTitle>
          </CardHeader>
          <CardContent className="text-2xl font-semibold tabular-nums">
            {stats.isPending ? <Skeleton className="h-8 w-20" /> : fmt(stats.data?.credits24h ?? 0)}
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="text-xs font-normal text-muted-foreground">
              {t('page.insights.statOps24h')}
            </CardTitle>
          </CardHeader>
          <CardContent className="text-2xl font-semibold tabular-nums">
            {stats.isPending ? <Skeleton className="h-8 w-20" /> : stats.data?.ops24h ?? 0}
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="text-xs font-normal text-muted-foreground">
              {t('page.insights.statCreditsTotal')}
            </CardTitle>
          </CardHeader>
          <CardContent className="text-2xl font-semibold tabular-nums">
            {insights.isPending ? (
              <Skeleton className="h-8 w-20" />
            ) : (
              fmt(insights.data?.creditsTotal ?? 0)
            )}
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('page.insights.title')}</CardTitle>
          <div className="col-start-2 flex flex-wrap justify-end gap-1.5">
            {(insights.data?.byWorkflow ?? []).map((w) => (
              <Badge key={w.workflow} variant="secondary">
                {vt('page.insights.workflowTag', { wf: w.workflow, n: w.c })}
              </Badge>
            ))}
          </div>
        </CardHeader>
        <CardContent className="space-y-2.5">
          {insights.isPending && <Skeleton className="h-48 w-full" />}
          {insights.isError && (
            <Badge variant="destructive">
              {insights.error instanceof Error ? insights.error.message : String(insights.error)}
            </Badge>
          )}
          {rows.length === 0 && insights.isSuccess && (
            <p className="py-6 text-center text-sm text-muted-foreground">
              {t('common.noData')}
            </p>
          )}
          {rows.length > 0 && (
            <div className="rounded-md border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('page.insights.colStage')}</TableHead>
                    <TableHead>{t('page.insights.colModel')}</TableHead>
                    <TableHead className="text-right">{t('page.insights.colN')}</TableHead>
                    <TableHead className="text-right">{t('page.insights.colIn')}</TableHead>
                    <TableHead className="text-right">{t('page.insights.colOut')}</TableHead>
                    <TableHead className="text-right">{t('page.insights.colCredits')}</TableHead>
                    <TableHead className="text-right">{t('page.insights.colMs')}</TableHead>
                    <TableHead className="text-right">{t('page.insights.colOk')}</TableHead>
                    <TableHead className="text-right">{t('page.insights.colScore')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((r) => (
                    <TableRow key={`${r.stage}|${r.model}`}>
                      <TableCell className="font-medium">{r.stage}</TableCell>
                      <TableCell>{r.model}</TableCell>
                      <TableCell className="text-right tabular-nums">{r.n}</TableCell>
                      <TableCell className="text-right tabular-nums">{fmt(r.inTokens)}</TableCell>
                      <TableCell className="text-right tabular-nums">{fmt(r.outTokens)}</TableCell>
                      <TableCell className="text-right tabular-nums">⭐ {fmt(r.credits)}</TableCell>
                      <TableCell className="text-right tabular-nums">
                        {r.avgMs === null ? '—' : `${Math.round(r.avgMs / 1000)}s`}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {r.okRate === null ? '—' : `${Math.round(r.okRate * 100)}%`}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {r.avgScore === null ? '—' : r.avgScore.toFixed(1)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
          <p className="text-xs text-muted-foreground">{t('page.insights.note')}</p>
        </CardContent>
      </Card>

      {/* 按任务 / 流程（规格 05「成本口径」：开销从会话记起，逐级汇总；per-Agent 视图之外的第二切面） */}
      <Card data-testid="usage-by-task">
        <CardHeader>
          <CardTitle className="text-base">{t('page.insights.byTask.title')}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2.5">
          {usage.isPending && <Skeleton className="h-24 w-full" />}
          {usage.isError && (
            <Badge variant="destructive">
              {usage.error instanceof Error ? usage.error.message : String(usage.error)}
            </Badge>
          )}
          {totals.length === 0 && usage.isSuccess && (
            <p className="py-6 text-center text-sm text-muted-foreground" data-testid="usage-by-task-empty">
              {t('page.insights.byTask.empty')}
            </p>
          )}
          {totals.length > 0 && (
            <div className="rounded-md border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('page.insights.byTask.colTask')}</TableHead>
                    <TableHead>{t('page.insights.byTask.colWorkflow')}</TableHead>
                    <TableHead className="text-right">{t('page.insights.colIn')}</TableHead>
                    <TableHead className="text-right">{t('page.insights.colOut')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {totals.map((r) => (
                    <TableRow key={`${r.taskId ?? ''}|${r.workflow ?? ''}`}>
                      <TableCell className="max-w-[280px] truncate font-medium" title={taskTitle(r.taskId)}>
                        {taskTitle(r.taskId)}
                      </TableCell>
                      <TableCell>{r.workflow ?? '—'}</TableCell>
                      <TableCell className="text-right tabular-nums">{fmt(r.usage.input)}</TableCell>
                      <TableCell className="text-right tabular-nums">{fmt(r.usage.output)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
          {totals.length > 0 && (
            <Button
              size="sm"
              variant="outline"
              data-testid="usage-sessions-toggle"
              onClick={() => setShowSessions(v => !v)}
            >
              {showSessions
                ? t('page.insights.byTask.hideSessions')
                : t('page.insights.byTask.showSessions')}
            </Button>
          )}
          {totals.length > 0 && showSessions && (
            <div className="rounded-md border" data-testid="usage-sessions">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('page.insights.byTask.colSession')}</TableHead>
                    <TableHead>{t('page.insights.byTask.colWorkflow')}</TableHead>
                    <TableHead className="text-right">{t('page.insights.colIn')}</TableHead>
                    <TableHead className="text-right">{t('page.insights.colOut')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {bySession.map((s) => {
                    const session = sessionById.get(s.sessionId)
                    const label =
                      session?.node_name || session?.title || s.sessionId.slice(0, 8)
                    return (
                      <TableRow key={s.sessionId}>
                        <TableCell className="max-w-[280px] truncate" title={s.sessionId}>
                          {label}
                        </TableCell>
                        <TableCell>{s.workflow ?? '—'}</TableCell>
                        <TableCell className="text-right tabular-nums">{fmt(s.usage.input)}</TableCell>
                        <TableCell className="text-right tabular-nums">{fmt(s.usage.output)}</TableCell>
                      </TableRow>
                    )
                  })}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  )
}

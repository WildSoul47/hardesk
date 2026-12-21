// 成本对比页（React 版）：台账聚合的仪表盘——credit 口径（1 token = 1 credit），
// 行按执行者（stage=Agent 库 id / seat）×模型聚合，「看表拍板 harness/模型分档」的地基。
// 数据面小：三统计卡 + 表格，不上图表库。
import { createFileRoute } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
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
  const insights = useQuery(trpc.opsInsights.queryOptions())
  const stats = useQuery(trpc.stats.queryOptions())

  const rows = insights.data?.rows ?? []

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
    </div>
  )
}

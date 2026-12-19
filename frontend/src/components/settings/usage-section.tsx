// 使用统计分区：24h 口径四格 + 工位×模型×harness 台账表（前 10 行）+ 完整报告入口。
import { useTranslation } from 'react-i18next'
import { Link } from '@tanstack/react-router'
import { ArrowRight } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { SectionHeader } from './setting-row'
import type { InsightRow, StatsInfo } from './types'

function fmtTokens(n: number | undefined): string {
  const v = Number(n ?? 0)
  return v >= 1000 ? `${(v / 1000).toFixed(1)}k` : String(v)
}

function StatCell({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="flex-1 min-w-[130px] rounded-xl border px-4 py-3.5 text-center">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="mt-1 text-xl font-semibold tabular-nums">{value}</div>
    </div>
  )
}

export function UsageSection({ stats, insightRows }: { stats: StatsInfo | undefined; insightRows: InsightRow[] }) {
  const { t } = useTranslation()
  const rows = insightRows.slice(0, 10)
  return (
    <section className="flex max-w-[860px] flex-col">
      <SectionHeader title={t('page.settings.usage.title')} desc={t('page.settings.usage.desc')} />
      <div className="mt-2.5 flex flex-wrap gap-3">
        <StatCell label={t('page.settings.usage.ops24h')} value={stats?.ops24h ?? 0} />
        <StatCell label={t('page.settings.usage.inTokens')} value={fmtTokens(stats?.tokens24h?.input)} />
        <StatCell label={t('page.settings.usage.outTokens')} value={fmtTokens(stats?.tokens24h?.output)} />
        <StatCell label={t('page.settings.usage.credits')} value={stats?.credits24h ?? 0} />
      </div>
      {rows.length > 0 && (
        <div className="mt-3.5 overflow-hidden rounded-xl border">
          <Table>
            <TableHeader>
              <TableRow className="bg-muted/50 hover:bg-muted/50">
                <TableHead>{t('page.settings.usage.colStage')}</TableHead>
                <TableHead>{t('page.settings.usage.colModel')}</TableHead>
                <TableHead>{t('page.settings.usage.colHarness')}</TableHead>
                <TableHead className="text-right">{t('page.settings.usage.colCount')}</TableHead>
                <TableHead className="text-right">{t('page.settings.usage.colCredits')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r, i) => (
                <TableRow key={i}>
                  <TableCell>{r.stage ?? '—'}</TableCell>
                  <TableCell className="font-mono text-xs">{r.model}</TableCell>
                  <TableCell>{r.harness}</TableCell>
                  <TableCell className="text-right tabular-nums">{r.n}</TableCell>
                  <TableCell className="text-right tabular-nums">{r.credits}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      <div className="pt-3.5">
        <Button size="sm" variant="outline" nativeButton={false} render={<Link to="/insights" />}>
          {t('page.settings.usage.fullReport')}
          <ArrowRight />
        </Button>
      </div>
    </section>
  )
}

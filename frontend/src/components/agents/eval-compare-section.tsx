// 对比评测（丁档，2026-12-22）：选同一份评测集的两次运行 → 逐条并排 + 退化/修复高亮 + 得分差。
// 服务端会拦「不同评测集/冻结用例不一致/没跑完」的对比（400 人话），这里照实展示错误。
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useQuery } from '@tanstack/react-query'
import { Label } from '@/components/ui/label'
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from '@/components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { useTRPC } from '@/lib/trpc'
import { PassedBadge } from './eval-view'
import { fmtPct, fmtScore, type EvalRunListRow } from './eval-shared'

export function EvalCompareSection({ runs }: { runs: EvalRunListRow[] }) {
  const { t } = useTranslation()
  const api = useTRPC()
  const [runA, setRunA] = useState('')
  const [runB, setRunB] = useState('')

  // 只列已完成、带汇总的运行当候选（排队/运行中的比不了）
  const eligible = useMemo(() => runs.filter(r => r.status === 'done'), [runs])
  const ready = runA !== '' && runB !== '' && runA !== runB

  const cmpRes = useQuery(api.evalCompare.queryOptions({ runA, runB }, { enabled: ready, retry: 0 }))
  const cmp = cmpRes.data
  const cmpError = cmpRes.error

  const nameOf = (id: string) => {
    const r = eligible.find(x => x.id === id)
    return r ? `${r.set_id} · ${new Date(r.created_at).toLocaleString()}` : id
  }
  // 选中项在触发器里显示的名字（2026-12-22 验收修正）：下拉没打开时选项还没渲染，SelectValue 认不出 label，
  // 会把运行 id 原样显示成一串 UUID——照 agent-ref-controls 的做法把「id → 名字」交给 Select
  const labels: Record<string, string> = Object.fromEntries(eligible.map(r => [r.id, nameOf(r.id)] as const))

  return (
    <div className="flex flex-col gap-3">
      <p className="text-xs text-muted-foreground">{t('page.evals.compare.hint')}</p>
      <div className="grid gap-2 md:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <Label>{t('page.evals.compare.runALabel')}</Label>
          <Select items={labels} value={runA || null} onValueChange={v => { if (v !== null) setRunA(String(v)) }}>
            <SelectTrigger><SelectValue placeholder={t('page.evals.compare.pickPlaceholder')} /></SelectTrigger>
            <SelectContent>
              {eligible.map(r => <SelectItem key={r.id} value={r.id}>{nameOf(r.id)}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label>{t('page.evals.compare.runBLabel')}</Label>
          <Select items={labels} value={runB || null} onValueChange={v => { if (v !== null) setRunB(String(v)) }}>
            <SelectTrigger><SelectValue placeholder={t('page.evals.compare.pickPlaceholder')} /></SelectTrigger>
            <SelectContent>
              {eligible.map(r => <SelectItem key={r.id} value={r.id}>{nameOf(r.id)}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
      </div>

      {!ready && <p className="text-xs text-muted-foreground">{t('page.evals.compare.needBoth')}</p>}
      {ready && cmpError && (
        <p role="alert" className="text-xs text-destructive">{t('page.evals.compare.loadFailed', { msg: cmpError.message })}</p>
      )}
      {ready && cmp && (
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="rounded-md border px-2 py-1">{t('page.evals.compare.deltaPassRate', { delta: (cmp.delta.passRate >= 0 ? '+' : '') + fmtPct(cmp.delta.passRate) })}</span>
            <span className="rounded-md border px-2 py-1">{t('page.evals.compare.deltaScore', { delta: (cmp.delta.meanScore >= 0 ? '+' : '') + fmtScore(cmp.delta.meanScore) })}</span>
            <span className="rounded-md border border-destructive/40 bg-destructive/5 px-2 py-1 text-destructive">
              {t('page.evals.compare.regressions')}：{cmp.regressions.length === 0 ? t('page.evals.compare.none') : cmp.regressions.join('、')}
            </span>
            <span className="rounded-md border border-emerald-500/40 bg-emerald-500/10 px-2 py-1 text-emerald-700 dark:text-emerald-400">
              {t('page.evals.compare.fixes')}：{cmp.fixes.length === 0 ? t('page.evals.compare.none') : cmp.fixes.join('、')}
            </span>
          </div>

          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('page.evals.compare.colCase')}</TableHead>
                <TableHead>{t('page.evals.compare.colA')}</TableHead>
                <TableHead>{t('page.evals.compare.colB')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {cmp.byCase.map(row => {
                const reg = row.a.passed === true && row.b.passed === false
                const fix = row.a.passed === false && row.b.passed === true
                return (
                  <TableRow key={row.caseId} className={reg ? 'bg-destructive/5' : fix ? 'bg-emerald-500/5' : undefined}>
                    <TableCell className="text-xs">
                      <span className="font-medium">{row.caseId}</span>
                      <p className="line-clamp-1 text-muted-foreground">{row.query}</p>
                    </TableCell>
                    <TableCell className="text-xs">
                      <PassedBadge passed={row.a.passed} />
                      {row.a.score !== null && <span className="ml-1.5 text-muted-foreground">{fmtScore(row.a.score)}</span>}
                    </TableCell>
                    <TableCell className="text-xs">
                      <PassedBadge passed={row.b.passed} />
                      {row.b.score !== null && <span className="ml-1.5 text-muted-foreground">{fmtScore(row.b.score)}</span>}
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  )
}

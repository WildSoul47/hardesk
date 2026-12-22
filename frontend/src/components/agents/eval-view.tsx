// 评测面板的展示组件（丁档，2026-12-22）：状态徽标、逐条结果的确定性核对与评分者块、汇总行、系统提示词 diff。
// 类型与纯助手在同目录 eval-shared.ts（本文件只导出组件，过 react/only-export-components）。
import { useTranslation } from 'react-i18next'
import type { ReactNode } from 'react'
import { Badge } from '@/components/ui/badge'
import { fmtScore, type EvalCaseResultView, type EvalSummaryView } from './eval-shared'

/** 运行状态徽标：排队灰、运行中蓝（带进度 i/n）、完成绿、失败红 */
export function RunStatusBadge({ status, done, n }: { status: string; done?: number; n?: number }) {
  const { t } = useTranslation()
  const label = status === 'queued' ? t('page.evals.runs.statusQueued')
    : status === 'running' ? t('page.evals.runs.statusRunning')
      : status === 'done' ? t('page.evals.runs.statusDone')
        : t('page.evals.runs.statusFailed')
  const variant = status === 'done' ? 'secondary' : status === 'failed' ? 'destructive' : 'outline'
  const tone = status === 'running' ? 'border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-400' : undefined
  const progress = status === 'running' && n ? ` · ${t('page.evals.runs.progress', { done: done ?? 0, n })}` : undefined
  return (
    <Badge variant={variant} className={`text-[10px] ${tone ?? ''}`}>
      {label}
      {progress}
    </Badge>
  )
}

/** 运行来路的中文徽标 */
export function RunKindBadge({ kind }: { kind: string }) {
  const { t } = useTranslation()
  const label = kind === 'baseline' ? t('page.evals.runs.kindBaseline')
    : kind === 'candidate' ? t('page.evals.runs.kindCandidate')
      : kind === 'draft' ? t('page.evals.runs.kindDraft')
        : t('page.evals.runs.kindEval')
  return <Badge variant="outline" className="text-[10px] text-muted-foreground">{label}</Badge>
}

/** 通过/不过/无法判定的结论色块 */
export function PassedBadge({ passed }: { passed: boolean | null }) {
  const { t } = useTranslation()
  if (passed === null) return <Badge variant="outline" className="text-[10px] text-muted-foreground">{t('page.evals.runs.unjudged')}</Badge>
  return passed
    ? <Badge variant="secondary" className="border-emerald-500/40 bg-emerald-500/10 text-[10px] text-emerald-700 dark:text-emerald-400">{t('page.evals.runs.checkPass')}</Badge>
    : <Badge variant="destructive" className="text-[10px]">{t('page.evals.runs.checkFail')}</Badge>
}

/** 确定性核对的小块：期望回答包含判定 + 期望工具轨迹序列判定 */
export function ChecksBlock({ result }: { result: EvalCaseResultView }) {
  const { t } = useTranslation()
  const items: ReactNode[] = []
  if (result.checks.answer !== undefined) {
    items.push(
      <span key="answer" className="inline-flex items-center gap-1">
        <PassedBadge passed={result.checks.answer} />
        <span className="text-muted-foreground">{t('page.evals.runs.expectedAnswerLabel')}</span>
      </span>,
    )
  }
  if (result.checks.trace !== undefined) {
    items.push(
      <span key="trace" className="inline-flex items-center gap-1">
        <PassedBadge passed={result.checks.trace} />
        <span className="text-muted-foreground">{t('page.evals.runs.expectedTraceLabel')}</span>
      </span>,
    )
  }
  if (items.length === 0) return <span className="text-xs text-muted-foreground">—</span>
  return <span className="flex flex-wrap items-center gap-1.5">{items}</span>
}

/** 评分者结论块：逐条规则 + 得分 + 维度（坏档只给 error） */
export function JudgeBlock({ judge }: { judge: NonNullable<EvalCaseResultView['judge']> }) {
  const { t } = useTranslation()
  if (judge.error) {
    return <span className="text-xs text-amber-700 dark:text-amber-400">{t('page.evals.runs.judgeError', { err: judge.error })}</span>
  }
  return (
    <div className="flex flex-col gap-1">
      <ul className="flex flex-col gap-0.5">
        {judge.rules.map((r, i) => (
          <li key={i} className="flex items-start gap-1.5 text-xs leading-5">
            <PassedBadge passed={r.passed} />
            <span className="min-w-0 flex-1">
              {r.rule}
              {r.note && <span className="text-muted-foreground"> — {r.note}</span>}
            </span>
          </li>
        ))}
      </ul>
      <p className="text-xs text-muted-foreground">
        {t('page.evals.runs.judgeScore', { score: fmtScore(judge.score) })}
        {Object.keys(judge.dimensions).length > 0 && ` · ${Object.entries(judge.dimensions).map(([k, v]) => `${k} ${fmtScore(v)}`).join(' · ')}`}
        {judge.note ? ` · ${t('page.evals.runs.judgeNote', { note: judge.note })}` : ''}
      </p>
    </div>
  )
}

/** 一轮运行的汇总行（人话一句）：草稿轮的 summary 是 {proposal}、没有评分统计——没数字就不渲染（2026-12-22 验收修复） */
export function SummaryLine({ summary }: { summary: EvalSummaryView }) {
  const { t } = useTranslation()
  if (typeof summary.n !== 'number') return null
  const dims = Object.entries(summary.dimensions ?? {}).map(([k, v]) => `${k} ${fmtScore(v)}`).join(' · ')
  return (
    <p className="text-xs leading-5 text-muted-foreground">
      {t('page.evals.runs.summaryLine', { n: summary.n, passed: summary.passed, failed: summary.failed, unjudged: summary.unjudged, input: summary.usage.input, output: summary.usage.output })}
      {` · ${t('page.evals.runs.colScore')} ${fmtScore(summary.meanScore)}`}
      {dims && ` · ${t('page.evals.runs.dimsLine', { dims })}`}
    </p>
  )
}

// —— 系统提示词 diff（逐行 LCS；不引依赖） ——————————————————————————————

type DiffLine = { kind: 'old' | 'new' | 'same'; text: string }

function diffLines(a: string, b: string): DiffLine[] {
  const as = a.split('\n')
  const bs = b.split('\n')
  const n = as.length
  const m = bs.length
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i]![j] = as[i] === bs[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!)
    }
  }
  const out: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (as[i] === bs[j]) { out.push({ kind: 'same', text: as[i]! }); i++; j++ }
    else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) { out.push({ kind: 'old', text: as[i]! }); i++ }
    else { out.push({ kind: 'new', text: bs[j]! }); j++ }
  }
  while (i < n) { out.push({ kind: 'old', text: as[i]! }); i++ }
  while (j < m) { out.push({ kind: 'new', text: bs[j]! }); j++ }
  return out
}

/** 新旧系统提示词的逐行 diff：删的行红底、加的行绿底、共同行淡色；行数太多就不算 LCS，退回两栏（旧左新右） */
export function SystemDiff({ oldText, newText }: { oldText: string; newText: string }) {
  const { t } = useTranslation()
  if (oldText === newText) {
    return <p className="text-xs text-muted-foreground">{t('page.evals.diff.same')}</p>
  }
  if (oldText.length + newText.length > 120_000) {
    return (
      <div className="grid gap-2 md:grid-cols-2">
        <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted/50 p-2 font-mono text-[11px] leading-4">{oldText || '（空）'}</pre>
        <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted/50 p-2 font-mono text-[11px] leading-4">{newText || '（空）'}</pre>
      </div>
    )
  }
  const lines = diffLines(oldText, newText)
  return (
    <div className="max-h-72 overflow-auto rounded-md border">
      {lines.map((line, i) => (
        <div
          key={i}
          className={
            line.kind === 'old'
              ? 'whitespace-pre-wrap break-words border-l-2 border-destructive/60 bg-destructive/10 px-2 py-0.5 font-mono text-[11px] leading-4 text-destructive'
              : line.kind === 'new'
                ? 'whitespace-pre-wrap break-words border-l-2 border-emerald-500/60 bg-emerald-500/10 px-2 py-0.5 font-mono text-[11px] leading-4 text-emerald-700 dark:text-emerald-400'
                : 'whitespace-pre-wrap break-words px-2 py-0.5 font-mono text-[11px] leading-4 text-muted-foreground/70'
          }
        >
          {line.text === '' ? ' ' : line.text}
        </div>
      ))}
    </div>
  )
}

// 任务操作台（M12b React 版）：详情 + 按状态出操作的单弹窗——看板行内按钮与合线图点 commit 共用。
// 打回重做的定向意见是反馈线生效的关键：意见必填；签字/回滚/废弃走二次确认（文案与 Vue 版逐字对齐）。
// 2026-12 增补（看板与弹窗共用，都在本文件）：引擎运行/空闲（stats）、状态人话、任务事件摘要
// （tRPC events 按需取——不轮询，看板只给带故障标记的行拉）。
// 2026-12 再增补（手搓流水线）：等人单（awaiting_human + hold 事件）出「在等什么」，签字（signoff）
// 与继续（resume）；产物列表（artifacts）无产物整段不渲染，展开才懒拉内容。
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronRight, Loader2, Lock } from 'lucide-react'
import { toast } from 'sonner'
import { cn } from 'cn'
import { LOOP_GRACE_MS } from '@shared/constants'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { toApiError } from '@/lib/api'
import { trpc, useTRPC, type Outputs } from '@/lib/trpc'
import { useAuth } from '@/lib/auth'
import { SubmitMaterials, type IntakeMaterial } from '@/components/intake-materials'
import { ArtifactDownloadButton } from '@/components/artifact-download'
import { SessionLivePanel } from '@/components/session-live-panel'
import { IssueLink } from '@/components/issue-link'

export interface TaskActionTarget {
  id: string
  title: string
  status: string
  /** 看板行带（板面 updatedAt）：事件流缓存 key 的一部分——行有变化即换 key 重拉 */
  updatedAt?: string
  /** 来源指针（github:<owner>/<repo>#<n>）：从 Issue 进来的单才有，任务台上显示链接 */
  externalRef?: string | null
}

// vue-i18n 风格插值桥：词条文件平移自 Vue 仓（单花括号 {n} 占位），而 i18next 默认 {{n}}——
// 按调用覆写 interpolation 前后缀（i18next 官方支持的 per-call 覆写），词条与全局 i18n 配置零改动。
export function useVt() {
  const { t } = useTranslation()
  return (key: string, vars?: Record<string, string | number>): string =>
    vars
      ? (t as unknown as (k: string, o?: Record<string, unknown>) => string)(key, {
          ...vars,
          interpolation: { prefix: '{', suffix: '}' },
        })
      : t(key)
}

// —— 引擎运行/空闲（看板顶条 + 任务台共用）——
/** tRPC stats 里判定引擎在不在跑的字段。loopRunning 由服务端综合 stop/心跳过期给出；
 *  旧 serve 没有该字段 → 缺省时按 heartbeat（ISO）计龄兜底，两种形状都认。 */
export type EngineStats = Pick<Outputs['stats'], 'heartbeat' | 'loopRunning'>
/** 心跳宽限与后端 watchdog 是同一个常量（shared/constants.ts）：心跳距今超过它 = 循环已停/冻结 */
export type EngineState = 'running' | 'idle' | 'unknown'

/** 引擎在不在跑：优先服务端 loopRunning；旧 serve 没有该字段 → 按 heartbeat 计龄（宽限内=在跑）兜底 */
function engineState(stats: EngineStats | undefined, now: number): { state: EngineState; heartbeatAgeMs: number | null } {
  if (!stats) return { state: 'unknown', heartbeatAgeMs: null }
  const ts = stats.heartbeat ? Date.parse(stats.heartbeat) : NaN
  const heartbeatAgeMs = Number.isNaN(ts) ? null : Math.max(0, now - ts)
  const state: EngineState =
    typeof stats.loopRunning === 'boolean'
      ? stats.loopRunning ? 'running' : 'idle'
      : heartbeatAgeMs !== null && heartbeatAgeMs < LOOP_GRACE_MS ? 'running' : 'idle'
  return { state, heartbeatAgeMs }
}

/** 每 intervalMs 自走的 now（心跳计龄显示用；卸载即清） */
function useNow(intervalMs: number): number {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs)
    return () => clearInterval(id)
  }, [intervalMs])
  return now
}

function fmtTime(v: string, locale: string): string {
  const d = new Date(v)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(locale, { hour12: false })
}

/** ● 运行中 / ○ 空闲 / 未知（含 serve 不可达），附心跳计龄；idleHint 只在空闲时显示（看板顶条传「拉起前不推进」提示） */
export function EngineBadge({ stats, offline = false, idleHint }: { stats?: EngineStats; offline?: boolean; idleHint?: ReactNode }) {
  const { t, i18n } = useTranslation()
  const now = useNow(10_000)
  const { state, heartbeatAgeMs } = engineState(stats, now)
  const known = state !== 'unknown' && !offline
  const label = !known
    ? t(offline ? 'page.components.engine.unreachable' : 'page.components.engine.unknown')
    : t(state === 'running' ? 'page.components.engine.running' : 'page.components.engine.idle')
  const beatText = stats?.heartbeat && !Number.isNaN(Date.parse(stats.heartbeat))
    ? t('page.components.engine.heartbeatLast', { t: fmtTime(stats.heartbeat, i18n.language) })
    : t('page.components.engine.heartbeatNever')
  const beat = !known
    ? ''
    : state === 'running' && heartbeatAgeMs !== null
      ? t('page.components.engine.heartbeatAgo', { n: Math.round(heartbeatAgeMs / 1000) })
      : beatText
  const dot = !known
    ? 'bg-amber-500'
    : state === 'running'
      ? 'bg-emerald-500'
      : 'bg-transparent ring-2 ring-muted-foreground/60'
  return (
    <span data-testid="engine-badge" data-state={!known ? 'unknown' : state} className="inline-flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px]">
      <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
        <span className={cn('size-2 shrink-0 rounded-full', dot)} />
        <span className="font-medium">{label}</span>
        {beat ? <span className="text-muted-foreground">{beat}</span> : null}
      </span>
      {idleHint && known && state === 'idle' ? <span className="text-muted-foreground">{idleHint}</span> : null}
    </span>
  )
}

// —— 任务状态人话（看板行徽章 + 任务台「状态」行共用）——
/** 有词条的状态给人话，未知状态原样回退 */
export function useTaskStatusLabel(): (status: string) => string {
  const { t, i18n } = useTranslation()
  return (status: string) => {
    const key = `page.components.taskStatus.${status}`
    return i18n.exists(key) ? t(key) : status
  }
}

// —— 任务事件摘要（tRPC events）——
/** 事件行（后端 EventRow 形状，payload 已解析）。kind 放宽为 string：库里另有 human_decision 等字面量写入的种类 */
type EventApiRow = Outputs['events'][number]
export type TaskEvent = Omit<EventApiRow, 'kind'> & { kind: string }

/** 「故障类」事件：升级 / 闸未过 / 评审无结论 / 合并失败或冲突 / 拍超时 / 转阻塞·升级的备注 */
export type TaskIssue =
  | { kind: 'escalation'; severity: string; text: string }
  | { kind: 'gateFail'; gate: string; text: string }
  | { kind: 'reviewFailed'; gate: string; text: string }
  | { kind: 'mergeFailed'; stage: string; text: string }
  | { kind: 'mergeConflict'; text: string }
  | { kind: 'tickTimeout'; phase: string; elapsedS: number | null; limitS: number | null; text: string }
  | { kind: 'toState'; status: string; text: string }

export interface TaskEventSummary {
  /** 最近一条故障类事件（历史最近一次——带时间，是否仍在看状态徽章） */
  issue?: TaskIssue & { at: string }
  /** 最近的合并提交号（state_change / merge_finished 的 mergeCommit） */
  mergeCommit?: string
  /** 最近一条带文字的状态备注（打回意见/合并预检/回滚…）；与 issue 是同一条时不重复给 */
  note?: { text: string; at: string }
}

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
const secs = (v: unknown) => {
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? Math.round(n / 1000) : null
}
const NOTE_KINDS = new Set(['transition_note', 'state_change'])

function issueOf(e: TaskEvent): TaskIssue | undefined {
  const p = e.payload ?? {}
  switch (e.kind) {
    case 'escalation': {
      const reason = str(p.reason)
      return reason ? { kind: 'escalation', severity: str(p.severity), text: reason } : undefined
    }
    case 'gate_result':
      return p.passed === false ? { kind: 'gateFail', gate: str(p.gate), text: str(p.detail) } : undefined
    case 'review_execution_failed':
      return { kind: 'reviewFailed', gate: str(p.gate), text: str(p.detail) }
    case 'merge_finished':
      return p.ok === false ? { kind: 'mergeFailed', stage: str(p.stage), text: str(p.detail) } : undefined
    case 'merge_conflict':
      return { kind: 'mergeConflict', text: str(p.detail) }
    case 'engine_tick_timeout':
      return { kind: 'tickTimeout', phase: str(p.phase), elapsedS: secs(p.elapsedMs), limitS: secs(p.timeoutMs), text: '' }
    case 'transition_note':
      // 转入升级的备注 = 原因（拍超时等路径把人话写在这里）
      return p.to === 'escalated' && str(p.note)
        ? { kind: 'toState', status: str(p.to), text: str(p.note) }
        : undefined
    default:
      return undefined
  }
}

/** 事件流 → 摘要（纯函数）。后端 listEvents 按 id 升序，循环取后者即「最近」 */
function summarizeTaskEvents(events: TaskEvent[] | undefined): TaskEventSummary {
  const out: TaskEventSummary = {}
  if (!events?.length) return out
  let issueEventId: number | undefined
  let note: { text: string; at: string; eventId: number } | undefined
  for (const e of events) {
    const p = e.payload ?? {}
    if (typeof p.mergeCommit === 'string' && p.mergeCommit) out.mergeCommit = p.mergeCommit
    const issue = issueOf(e)
    if (issue) {
      out.issue = { ...issue, at: e.created_at }
      issueEventId = e.id
    }
    const text = str(p.note)
    if (text && NOTE_KINDS.has(e.kind)) note = { text, at: e.created_at, eventId: e.id }
  }
  if (note && note.eventId !== issueEventId) out.note = { text: note.text, at: note.at }
  return out
}

/** tRPC events——按需取、绝不轮询：同 key 复用缓存；看板行把 updatedAt 并进 key（行有变化才换 key 重拉），
 *  staleTime 传 Infinity 即纯变化驱动；任务台开一次取一次（30s 内复用，动作成功后主动失效）。 */
export function useTaskEvents(task: { id: string; updatedAt?: string } | null, staleTime = 30_000) {
  const id = task?.id
  const updatedAt = task?.updatedAt ?? ''
  const api = useTRPC()
  const queryClient = useQueryClient()
  const res = useQuery(api.events.queryOptions({ id: id ?? '' }, { enabled: Boolean(id), staleTime, retry: 0 }))
  // 行有变化（updatedAt 变）→ 失效重拉：等价旧实现把 updatedAt 并进缓存 key 的「换 key 才重拉」语义
  const prev = useRef({ id, updatedAt })
  useEffect(() => {
    const p = prev.current
    if (id && p.id === id && p.updatedAt !== updatedAt) void queryClient.invalidateQueries({ queryKey: api.events.queryKey({ id }) })
    prev.current = { id, updatedAt }
  }, [id, updatedAt, api, queryClient])
  return res
}

/** 只要「最近问题」的看板行用：包一层摘要（取数策略同 useTaskEvents） */
export function useTaskIssue(task: { id: string; updatedAt?: string } | null, staleTime = 30_000) {
  const res = useTaskEvents(task, staleTime)
  return useMemo(() => summarizeTaskEvents(res.data).issue, [res.data])
}

/** 故障类事件的短标签（「升级 P1」「review 闸未过」…） */
export function useIssueLabel(): (issue: TaskIssue) => string {
  const { t } = useTranslation()
  const statusLabel = useTaskStatusLabel()
  return (issue: TaskIssue) => {
    const k = 'page.components.taskEvents.kind.'
    switch (issue.kind) {
      case 'escalation': return t(`${k}escalation`, { severity: issue.severity })
      case 'gateFail': return t(`${k}gateFail`, { gate: issue.gate })
      case 'reviewFailed': return t(`${k}reviewFailed`, { gate: issue.gate })
      case 'mergeFailed': return t(`${k}mergeFailed`, { stage: issue.stage })
      case 'mergeConflict': return t(`${k}mergeConflict`)
      case 'tickTimeout': return t(`${k}tickTimeout`)
      case 'toState': return t(`${k}toState`, { status: statusLabel(issue.status) })
    }
  }
}

// —— 任务产物（手搓流水线：tRPC artifacts，无内容纯元数据）——
export type ArtifactMeta = Outputs['artifacts']['artifacts'][number]

// —— 验收目标（丁档，2026-12-22，规格 08）：冻结的目标与历次评估（tRPC outcomeGet）——
type OutcomeEvaluationView = Outputs['outcomeGet']['evaluations'][number]

/** 《验收结论》产物的一行：展开才懒拉正文（doc 不可变，staleTime Infinity——照 ArtifactRow 的取数策略） */
function VerdictArtifactRow({ artifactId, name }: { artifactId: number; name: string }) {
  const { t } = useTranslation()
  const api = useTRPC()
  const [open, setOpen] = useState(false)
  const detail = useQuery(api.artifact.queryOptions({ id: artifactId }, { enabled: open, staleTime: Infinity, retry: 0 }))
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="cursor-pointer list-none [&::-webkit-details-marker]:hidden">
        <span className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground">
          <ChevronRight className={cn('size-3 shrink-0 transition-transform', open && 'rotate-90')} />
          {t('page.outcome.viewVerdict')}
          <span className="sr-only">{name}</span>
        </span>
      </summary>
      {open && (
        detail.isError ? (
          <p className="mt-1 text-xs text-muted-foreground">
            {t('page.outcome.loadFailed', { msg: detail.error instanceof Error ? detail.error.message : String(detail.error) })}
          </p>
        ) : (
          <pre className="mt-1 max-h-64 overflow-y-auto whitespace-pre-wrap break-words rounded-md bg-muted p-2 text-xs leading-relaxed">
            {detail.data?.content || t('page.components.taskArtifacts.noContent')}
          </pre>
        )
      )}
    </details>
  )
}

/** 验收目标区：冻结的目标（交付要求／评分标准／修订上限／评估者）＋每次评估（结论徽标、摘要、缺项、那份《验收结论》） */
function OutcomeSection({ id }: { id: string }) {
  const { t, i18n } = useTranslation()
  const vt = useVt()
  const api = useTRPC()
  const res = useQuery(api.outcomeGet.queryOptions({ id }, { staleTime: 10_000, retry: 0 }))
  if (res.isError) {
    return (
      <>
        <span className="self-start text-muted-foreground">{t('page.outcome.title')}</span>
        <span className="text-xs text-muted-foreground">
          {t('page.outcome.loadFailed', { msg: res.error instanceof Error ? res.error.message : String(res.error) })}
        </span>
      </>
    )
  }
  const goal = res.data?.outcome ?? null
  const evaluations = res.data?.evaluations ?? []
  return (
    <>
      <span className="self-start text-muted-foreground">{t('page.outcome.title')}</span>
      <div className="min-w-0 space-y-2 text-[13px]" data-testid="task-outcome">
        {goal == null ? (
          <p className="text-muted-foreground">{t('page.outcome.none')}</p>
        ) : (
          <div className="space-y-1.5">
            <div className="grid grid-cols-[92px_1fr] gap-x-2 gap-y-1">
              <span className="text-muted-foreground">{t('page.outcome.description')}</span>
              <span className="whitespace-pre-wrap break-words">{goal.description}</span>
              <span className="self-start text-muted-foreground">{t('page.outcome.rubric')}</span>
              <span className="whitespace-pre-wrap break-words">{goal.rubric}</span>
              <span className="text-muted-foreground">{t('page.outcome.maxIterations')}</span>
              <span>{vt('page.outcome.iterationsCount', { n: goal.maxIterations })}</span>
              <span className="text-muted-foreground">{t('page.outcome.evaluator')}</span>
              <span className="min-w-0 break-words">
                {vt('page.outcome.evaluatorPinned', {
                  name: String((goal.evaluator.agent as { name?: unknown } | undefined)?.name ?? goal.evaluator.id),
                  n: goal.evaluator.version,
                })}
              </span>
            </div>
            <div className="border-t border-border pt-1.5">
              <p className="mb-1 text-xs font-medium text-muted-foreground">{t('page.outcome.evaluations')}</p>
              {evaluations.length === 0 ? (
                <p className="text-xs text-muted-foreground">{t('page.outcome.evaluationEmpty')}</p>
              ) : (
                <ul className="space-y-2" data-testid="task-outcome-evaluations">
                  {evaluations.map((e: OutcomeEvaluationView) => (
                    <li key={e.id} className="space-y-0.5">
                      <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        <span className="font-medium">{vt('page.outcome.iterationN', { n: e.iteration })}</span>
                        <Badge variant={e.verdict === 'satisfied' ? 'default' : e.verdict === 'failed' || e.verdict === 'interrupted' || e.verdict === 'max_iterations_reached' ? 'destructive' : 'outline'}>
                          {t(`page.outcome.verdict.${e.verdict}`)}
                        </Badge>
                        <span className="text-xs text-muted-foreground">{fmtTime(e.createdAt, i18n.language)}</span>
                      </p>
                      {e.summary && <p className="whitespace-pre-wrap break-words text-[13px]">{e.summary}</p>}
                      {e.gaps.length > 0 && (
                        <ul className="ml-4 list-disc space-y-0.5 text-xs text-muted-foreground">
                          {e.gaps.map((g, gi) => <li key={gi} className="break-words">{g}</li>)}
                        </ul>
                      )}
                      {e.artifactId !== null && <VerdictArtifactRow artifactId={e.artifactId} name={t('page.outcome.viewVerdict')} />}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        )}
      </div>
    </>
  )
}

/** GET tRPC artifacts——取数策略同 useTaskEvents（开弹窗取一次、动作成功后主动失效）；
 *  无产物时调用方整段不渲染。行有变化（updatedAt）→ 失效重拉。 */
export function useTaskArtifacts(task: { id: string; updatedAt?: string } | null, staleTime = 30_000) {
  const id = task?.id
  const updatedAt = task?.updatedAt ?? ''
  const api = useTRPC()
  const queryClient = useQueryClient()
  const res = useQuery(api.artifacts.queryOptions({ id: id ?? '' }, { enabled: Boolean(id), staleTime, retry: 0 }))
  const prev = useRef({ id, updatedAt })
  useEffect(() => {
    const p = prev.current
    if (id && p.id === id && p.updatedAt !== updatedAt) void queryClient.invalidateQueries({ queryKey: api.artifacts.queryKey({ id }) })
    prev.current = { id, updatedAt }
  }, [id, updatedAt, api, queryClient])
  return res
}

/** 这个任务的文件清单（规格 08「文件」：输入材料里的真文件＋编目后的产物文件）——开弹窗取一次，随产物一起失效 */
export function useTaskFiles(task: { id: string } | null) {
  const api = useTRPC()
  return useQuery(api.filesList.queryOptions({ id: task?.id ?? '' }, { enabled: Boolean(task), staleTime: 30_000, retry: 0 }))
}

/** 产物行：原生 <details>，展开才懒拉内容（doc/log/diff 走 artifact procedure——内容不可变 staleTime
 *  Infinity；file 只列清单不请求）。无内容/读取失败都给一行人话，不出空盒子。
 *  files＝这个任务的文件清单（规格 08「文件」）：file 类产物展开后，编目成可下载的产物文件给下载按钮；
 *  进件材料里的真文件（files 里存的是文件资源 id）显示文件名而不是那串 id。 */
function ArtifactRow({ artifact, files = [] }: { artifact: ArtifactMeta; files?: Outputs['filesList']['files'] }) {
  const { t, i18n } = useTranslation()
  const api = useTRPC()
  const [open, setOpen] = useState(false)
  const wantsContent = artifact.kind !== 'file'
  const detail = useQuery(api.artifact.queryOptions({ id: artifact.id }, { enabled: open && wantsContent, staleTime: Infinity, retry: 0 }))
  const kindKey = `page.components.taskArtifacts.kind.${artifact.kind}`
  const byId = new Map(files.map(f => [f.id, f]))
  const named = (f: string) => byId.get(f)?.filename ?? f
  const downloads = files.filter(f => f.downloadable && f.artifactId === artifact.id)
  return (
    <li>
      <details onToggle={(e) => setOpen(e.currentTarget.open)}>
        <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-2 gap-y-0.5 [&::-webkit-details-marker]:hidden">
          <ChevronRight className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')} />
          <span className="font-medium">{artifact.name}</span>
          <Badge variant="outline">{i18n.exists(kindKey) ? t(kindKey) : artifact.kind}</Badge>
          {artifact.version > 1 && (
            <span className="text-xs text-muted-foreground">{t('page.components.taskArtifacts.version', { n: artifact.version })}</span>
          )}
          {artifact.producer && (
            <span className="text-xs text-muted-foreground">{t('page.components.taskArtifacts.from', { producer: artifact.producer })}</span>
          )}
          <span className="text-xs text-muted-foreground">{fmtTime(artifact.created_at, i18n.language)}</span>
        </summary>
        {open && wantsContent && (
          detail.isError ? (
            <p className="mt-1 text-xs text-muted-foreground">
              {t('page.components.taskEvents.loadFailed', {
                msg: detail.error instanceof Error ? detail.error.message : String(detail.error),
              })}
            </p>
          ) : (
            <pre className="mt-1 max-h-64 overflow-y-auto whitespace-pre-wrap break-words rounded-md bg-muted p-2 text-xs leading-relaxed">
              {detail.data?.content || t('page.components.taskArtifacts.noContent')}
            </pre>
          )
        )}
        {open && !wantsContent && (
          <ul className="mt-1 space-y-0.5 text-xs text-muted-foreground">
            {(artifact.files ?? []).map(f => <li key={f} className="break-all font-mono">{named(f)}</li>)}
            {(artifact.files ?? []).length === 0 && <li>{t('page.components.taskArtifacts.noContent')}</li>}
            {downloads.length > 0 && (
              <li className="flex flex-wrap gap-1.5 pt-1 font-sans">
                {downloads.map(f => <ArtifactDownloadButton key={f.id} fileId={f.id} filename={f.filename} />)}
              </li>
            )}
          </ul>
        )}
      </details>
    </li>
  )
}

interface TaskActionModalProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  task: TaskActionTarget | null
  /** 任一动作成功后回调（刷新看板/合线图） */
  onDone: () => void
}

// 二次确认按钮（NPopconfirm 的直译：点触发→出确认文案+确认/取消）
export function ConfirmButton({
  label,
  hint,
  onConfirm,
  busy = false,
  variant = 'default',
  size = 'sm',
  destructive = false,
}: {
  label: ReactNode
  hint: string
  onConfirm: () => void
  busy?: boolean
  variant?: 'default' | 'destructive' | 'outline' | 'secondary' | 'ghost'
  size?: 'xs' | 'sm' | 'default'
  destructive?: boolean
}) {
  const { t } = useTranslation()
  const [armed, setArmed] = useState(false)
  if (!armed) {
    return (
      <Button
        size={size}
        variant={variant}
        disabled={busy}
        onClick={() => setArmed(true)}
      >
        {label}
      </Button>
    )
  }
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <span className="max-w-[280px] text-xs leading-snug text-muted-foreground">
        {hint}
      </span>
      <Button
        size="xs"
        variant={destructive ? 'destructive' : 'default'}
        disabled={busy}
        onClick={() => {
          setArmed(false)
          onConfirm()
        }}
      >
        {t('common.confirm')}
      </Button>
      <Button size="xs" variant="ghost" disabled={busy} onClick={() => setArmed(false)}>
        {t('common.cancel')}
      </Button>
    </span>
  )
}

// 状态 → 徽章色系（naive-ui tag type 的 shadcn 近似映射）
const STATUS_VARIANT: Record<string, 'default' | 'secondary' | 'destructive' | 'outline'> = {
  intake: 'outline',
  planning: 'secondary',
  implementing: 'secondary',
  reviewing: 'secondary',
  awaiting_merge: 'outline',
  awaiting_human: 'outline',
  merged: 'default',
  completed: 'default',
  escalated: 'destructive',
  abandoned: 'outline',
}

// 终态：不再出「军团自转处理中」的废弃出口（completed=无合并收工，同样是终态）
const TERMINAL = ['merged', 'completed', 'abandoned']

export function TaskActionModal({ open, onOpenChange, task, onDone }: TaskActionModalProps) {
  const { t, i18n } = useTranslation()
  const vt = useVt()
  const queryClient = useQueryClient()
  const api = useTRPC()
  const auth = useAuth()
  const statusLabel = useTaskStatusLabel()
  const issueLabel = useIssueLabel()
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [merging, setMerging] = useState(false)
  // 等人单（awaiting_human）：签字打回意见（必填）与继续说明（可选）两套表单分开
  const [rejectOpen, setRejectOpen] = useState(false)
  const [rejectNote, setRejectNote] = useState('')
  const [resumeOpen, setResumeOpen] = useState(false)
  const [resumeNote, setResumeNote] = useState('')
  // 补交材料：停在「缺进件材料」的任务，展开后为每份缺的材料出一行
  const [submitOpen, setSubmitOpen] = useState(false)
  // 工具审批：拒绝时可选填一句说明（说明与签字打回共用一份草稿——同一个弹窗里同一时间只有一种停留）
  const [toolRejectOpen, setToolRejectOpen] = useState(false)
  // 自定义工具回传（丙档）：Agent 请求执行自定义工具停等人，人执行完把结果写给 Agent（必填）
  const [customToolResult, setCustomToolResult] = useState('')
  // 钩子一律声明在 `if (!task) return null` 之前：之后声明的钩子会在任务出现时多渲染一个，React 直接崩（2026-12-21 真 浏览器验收抓到过）

  // 引擎状态：复用看板同一份 stats 缓存，只在弹窗打开时取（关着不请求、不轮询）
  const statsRes = useQuery(api.stats.queryOptions(undefined, { enabled: open && !!task, staleTime: 10_000 }))
  // 事件流（最近问题 / 合并提交 / 备注）：开弹窗取一次；动作成功后主动失效，下次打开即新
  const eventsRes = useTaskEvents(open && task ? task : null)
  const summary = useMemo(() => summarizeTaskEvents(eventsRes.data), [eventsRes.data])
  const mcpCalls = eventsRes.data?.filter(event => event.kind === 'mcp_call').slice(-20).reverse() ?? []
  // 产物列表（无产物整段不渲染）：取数策略同事件流
  const artifactsRes = useTaskArtifacts(open && task ? task : null)
  // 文件清单：file 类产物展开后的下载按钮、进件真文件的文件名
  const filesRes = useTaskFiles(open && task ? task : null)
  // 节点会话（丙档 3C，规格 05）：这一步的会话——最新在前取第一条；开弹窗才取一次不轮询
  // （实况走 SessionLivePanel 里的 SSE 事件流），动作/刷新靠打开与 staleTime 过期
  const sessionsRes = useQuery(
    api.sessionsList.queryOptions(
      { taskId: task?.id ?? '', kind: 'node' },
      { enabled: open && !!task, staleTime: 10_000, retry: 0 },
    ),
  )
  // 最新在前（后端按 id 升序，id 倒排即可）
  const artifacts = useMemo(() => (artifactsRes.data?.artifacts ?? []).slice().sort((a, b) => b.id - a.id), [artifactsRes.data])
  // 等人单：最近一条 hold 事件（后端升序，取末条）——「在等什么」+ 按停留种类出操作
  const hold = useMemo(
    () => eventsRes.data?.filter(event => event.kind === 'hold').slice(-1)[0],
    [eventsRes.data],
  )
  const holdKind = hold ? str(hold.payload.kind) : ''
  // 这次停下缺的进件材料（后端 hold 事件的 missingMaterials）：有才出「补交材料」
  const missingMaterials = useMemo(
    () => (holdKind === 'input_missing' && Array.isArray(hold?.payload.missingMaterials)
      ? (hold.payload.missingMaterials as unknown[]).map(str).filter(Boolean)
      : []),
    [hold, holdKind],
  )
  // 自定义工具回传（丙档）：hold 事件 payload＝{ kind:'custom_tool', station, tool, input }——
  // 「在等什么」里亮出工具名与请求的入参 JSON（长就滚）
  const holdTool = hold ? str(hold.payload.tool) : ''
  const holdInputJson = hold && holdKind === 'custom_tool' && hold.payload.input != null
    ? JSON.stringify(hold.payload.input, null, 2)
    : ''
  // 拍超时事件本身不带文字——用时长/上限拼一句
  const issueText = (issue: TaskIssue): string =>
    issue.kind === 'tickTimeout' && issue.elapsedS !== null
      ? t('page.components.taskEvents.tickTimeoutDetail', { phase: issue.phase, elapsed: issue.elapsedS, limit: issue.limitS ?? '—' })
      : issue.text

  useEffect(() => {
    if (open) {
      setNote('')
      setRejectOpen(false)
      setRejectNote('')
      setResumeOpen(false)
      setResumeNote('')
      setSubmitOpen(false)
      setCustomToolResult('')
    }
  }, [open])

  if (!task) return null

  // 这一步的会话（清单最新在前，没有就整段不渲染——老任务/非 Agent 节点没有会话）
  const nodeSession = sessionsRes.data?.sessions?.[0]

  // 任一动作落库 → 该任务事件流与产物列表失效（备注/升级原因/产物下次打开即新；只有开着的观察者会重拉）
  const touchTask = () => {
    void queryClient.invalidateQueries({ queryKey: api.events.queryKey({ id: task.id }) })
    void queryClient.invalidateQueries({ queryKey: api.artifacts.queryKey({ id: task.id }) })
  }

  const run = async (label: string, fn: () => Promise<unknown>) => {
    if (busy) return
    setBusy(true)
    try {
      await fn()
      toast.success(label)
      touchTask()
      onOpenChange(false)
      onDone()
    } catch (e) {
      toast.error(toApiError(e).message)
    }
    setBusy(false)
  }

  // 签字合并（2026-11-13 案）：点击即显「合并中」（spinner+禁点），看板行乐观点亮 merging 徽章，
  // 完成 toast 报合并提交号；失败/409 人话 error toast——30s+ 合并全程不再静默灰按钮。
  const onMerge = async () => {
    if (busy || merging) return
    setMerging(true)
    // 乐观点亮看板行「合并中」0 延迟；5s 内服务端 merging 字段（稳定源）接管
    queryClient.setQueryData(api.board.queryKey(undefined), old =>
      (old ?? []).map(x => (x.id === task.id ? { ...x, merging: { since: new Date().toISOString() } } : x)),
    )
    try {
      const r = await trpc.merge.mutate({ id: task.id })
      toast.success(vt('page.components.taskAction.mergedToast', { id: task.id.slice(0, 8), sha: r.mergeCommit.slice(0, 12) }))
      touchTask()
      onOpenChange(false)
      onDone()
    } catch (e) {
      toast.error(toApiError(e).message)
      void queryClient.invalidateQueries(api.board.pathFilter()) // 失败/409：刷回服务端真相（对方在合则徽章仍在）
    }
    setMerging(false)
  }
  // 「重试合并」：合并失败升级单（或待签单）环境处置后重跑合并闭环——≠ resume（resume=定向重做施工）
  const onRetryMerge = () =>
    run(vt('page.components.taskAction.retryMergedToast', { id: task.id.slice(0, 8) }), () =>
      trpc.mergeRetry.mutate({ id: task.id }))
  const onResume = () => {
    if (!note.trim()) {
      toast.warning(t('page.components.taskAction.noteRequired'))
      return
    }
    run(t('page.components.taskAction.resumedToast'), () =>
      trpc.resume.mutate({ id: task.id, note: note.trim() }))
  }
  const onRevert = () =>
    run(t('page.components.taskAction.revertedToast'), () =>
      trpc.revert.mutate({ id: task.id }))
  // 废单出口（首跑事故修刀）：毙单=军团永不再碰；与「打回重做」严格区分——打回是返工不是否决
  const onAbandon = () =>
    run(vt('page.components.taskAction.abandonedToast', { id: task.id.slice(0, 8) }), () =>
      trpc.abandon.mutate({ id: task.id, ...(note.trim() ? { note: note.trim() } : {}) }))
  // 终态归档（后端早已就绪，前端首接）：不可逆，仅终态单可见
  const onArchive = () =>
    run(vt('page.components.taskAction.archivedToast', { id: task.id.slice(0, 8) }), () =>
      trpc.archive.mutate({ id: task.id }))
  // —— 等人单（awaiting_human + hold 事件）——
  // 签字放行：signoff procedure（需签字权，按钮与锁提示双闸）；打回意见必填——反馈线生效的关键，与旧打回同一纪律
  const onSignoffApprove = () =>
    run(t('page.components.taskEvents.signoffApprovedToast'), () =>
      trpc.signoff.mutate({ id: task.id, action: 'approve' }))
  const onSignoffReject = () =>
    run(t('page.components.taskEvents.signoffRejectedToast'), () =>
      trpc.signoff.mutate({ id: task.id, action: 'reject', note: rejectNote.trim() }))
  // 工具审批：Agent 申请用一个没放行的工具——批准（放行那一个工具重跑）／拒绝（说明可选，交给节点不带它重跑）
  const onToolApprove = () =>
    run(t('page.components.taskEvents.toolApproveToast'), () =>
      trpc.toolApprove.mutate({ id: task.id, action: 'approve' }))
  const onToolReject = () =>
    run(t('page.components.taskEvents.toolRejectToast'), () =>
      trpc.toolApprove.mutate({ id: task.id, action: 'reject', ...(rejectNote.trim() ? { note: rejectNote.trim() } : {}) }))
  // 继续（其余 hold 种类）：说明可选，填了就交给停着的那个节点
  const onResumeHold = () =>
    run(t('page.components.taskEvents.resumedToast'), () =>
      trpc.resume.mutate({ id: task.id, ...(resumeNote.trim() ? { note: resumeNote.trim() } : {}) }))
  // 回传自定义工具结果（丙档）：工具名要与这次等待回传的那一个一致（后端校验），结果必填——
  // 成功后节点带着结果重跑；回包顺手刷看板（任务离开等人态）
  const onCustomToolResult = () => {
    if (!customToolResult.trim()) {
      toast.warning(t('page.components.taskEvents.customToolResultRequired'))
      return
    }
    run(t('page.components.taskEvents.customToolResultToast'), async () => {
      await trpc.customToolResult.mutate({ id: task.id, tool: holdTool, result: customToolResult.trim() })
      void queryClient.invalidateQueries(api.board.pathFilter())
    })
  }
  // 补交材料：缺的都齐了后端直接让任务从停下的节点继续（回包 resumed）。不走 run——提示语按是否继续分两种
  const onSubmitMaterials = async (materials: IntakeMaterial[]) => {
    if (busy) return
    setBusy(true)
    try {
      const r = await trpc.addMaterials.mutate({ id: task.id, materials })
      toast.success(r.resumed
        ? t('page.components.intake.submitResumedToast')
        : vt('page.components.intake.submitAddedToast', { names: r.added.join('、') }))
      touchTask()
      void queryClient.invalidateQueries(api.board.pathFilter())
      onOpenChange(false)
      onDone()
    } catch (e) {
      toast.error(toApiError(e).message)
    }
    setBusy(false)
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[520px]">
        <DialogHeader>
          <DialogTitle>{t('page.components.taskAction.title')}</DialogTitle>
        </DialogHeader>
        <div className="grid grid-cols-[auto_1fr] items-center gap-x-4 gap-y-2 text-sm">
          <span className="text-muted-foreground">{t('page.components.taskAction.task')}</span>
          <span className="font-mono text-xs">{task.id.slice(0, 8)}</span>
          <span className="text-muted-foreground">{t('page.components.taskAction.titleLabel')}</span>
          <span className="leading-snug">{task.title}</span>
          {/* 从 Issue 进来的单：一行来源链接（手工提的单没有这一行） */}
          {task.externalRef ? (
            <>
              <span className="text-muted-foreground">{t('page.components.taskAction.issueLabel')}</span>
              <IssueLink externalRef={task.externalRef} className="text-sm" />
            </>
          ) : null}
          {/* 状态给人话（原始枚举留在 title 里备查） */}
          <span className="text-muted-foreground">{t('page.components.taskAction.status')}</span>
          <span>
            <Badge variant={STATUS_VARIANT[task.status] ?? 'outline'} title={task.status}>
              {statusLabel(task.status)}
            </Badge>
          </span>
          {/* 等人单：最近一条 hold 的人话原因 + 停留种类徽章（hold 不进故障摘要，故不与「最近问题」重复） */}
          {task.status === 'awaiting_human' && hold && (
            <>
              <span className="self-start text-muted-foreground">{t('page.components.taskEvents.waiting')}</span>
              <div className="min-w-0 text-[13px]" data-testid="waiting-for">
                <p className="whitespace-pre-wrap break-words">{str(hold.payload.reason)}</p>
                {/* 被打断（丙档 3C）：继续的语义与人话提示——继续＝这一步从头重跑，也可以废弃 */}
                {holdKind === 'interrupted' && (
                  <p className="mt-0.5 text-xs text-muted-foreground" data-testid="interrupted-hint">
                    {t('page.components.taskEvents.interruptedHint')}
                  </p>
                )}
                {/* 验收目标闸的两种停下（丁档）：额度用完＝已有文件保留、继续＝再评一次；评估没跑成＝不占额度、处置后重评 */}
                {holdKind === 'outcome_unmet' && (
                  <p className="mt-0.5 text-xs text-muted-foreground" data-testid="outcome-unmet-hint">
                    {t('page.components.taskEvents.outcomeUnmetHint')}
                  </p>
                )}
                {holdKind === 'outcome_failed' && (
                  <p className="mt-0.5 text-xs text-muted-foreground" data-testid="outcome-failed-hint">
                    {t('page.components.taskEvents.outcomeFailedHint')}
                  </p>
                )}
                {holdKind === 'custom_tool' && (
                  <div className="mt-1 space-y-1">
                    <p className="break-all font-mono text-xs font-medium">
                      {t('page.components.taskEvents.customToolInput', { tool: holdTool })}
                    </p>
                    {holdInputJson && (
                      <pre className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded-md bg-muted p-2 font-mono text-xs leading-relaxed">
                        {holdInputJson}
                      </pre>
                    )}
                  </div>
                )}
                <p className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <Badge variant="outline">
                    {i18n.exists(`page.components.taskEvents.holdKind.${holdKind}`)
                      ? t(`page.components.taskEvents.holdKind.${holdKind}`)
                      : holdKind}
                  </Badge>
                  {fmtTime(hold.created_at, i18n.language)}
                </p>
              </div>
            </>
          )}
          {/* 验收目标（丁档，2026-12-22）：冻结的目标与历次评估——带目标的任务才出实质内容，没带的给一句说明 */}
          <OutcomeSection id={task.id} />
          <span className="text-muted-foreground">{t('page.components.engine.title')}</span>
          <span>
            <EngineBadge stats={statsRes.data} offline={statsRes.isError} />
          </span>
          {/* 这一步的会话（丙档 3C）：实况面板——运行中＝流式正文＋本轮工具＋打断/中途追加指令；
              空闲＝状态/停止原因/用量＋可折叠最近事件；有节点会话才渲染 */}
          {nodeSession && (
            <>
              <span className="self-start text-muted-foreground">{t('page.components.taskEvents.taskSession.title')}</span>
              <div className="min-w-0">
                <SessionLivePanel session={nodeSession} />
              </div>
            </>
          )}
          {summary.mergeCommit && (
            <>
              <span className="text-muted-foreground">{t('page.components.taskEvents.mergeCommit')}</span>
              <span className="min-w-0 break-all font-mono text-xs" data-testid="merge-commit">{summary.mergeCommit}</span>
            </>
          )}
          {summary.issue && (
            <>
              <span className="self-start text-muted-foreground">{t('page.components.taskEvents.issue')}</span>
              <div className="min-w-0 text-[13px]" data-testid="latest-issue">
                <p>
                  <span className="font-medium">{issueLabel(summary.issue)}</span>
                  <span className="ml-2 text-xs text-muted-foreground">{fmtTime(summary.issue.at, i18n.language)}</span>
                </p>
                {issueText(summary.issue) ? (
                  <p className="mt-0.5 max-h-40 overflow-y-auto whitespace-pre-wrap break-words">{issueText(summary.issue)}</p>
                ) : null}
              </div>
            </>
          )}
          {summary.note && (
            <>
              <span className="self-start text-muted-foreground">{t('page.components.taskEvents.note')}</span>
              <div className="min-w-0 text-[13px]">
                <p className="whitespace-pre-wrap break-words">{summary.note.text}</p>
                <p className="mt-0.5 text-xs text-muted-foreground">{fmtTime(summary.note.at, i18n.language)}</p>
              </div>
            </>
          )}
          {artifacts.length > 0 && (
            <>
              <span className="self-start text-muted-foreground">{t('page.components.taskArtifacts.title')}</span>
              <ul className="min-w-0 space-y-1.5 text-[13px]" data-testid="task-artifacts">
                {artifacts.map(a => <ArtifactRow key={a.id} artifact={a} files={filesRes.data?.files} />)}
              </ul>
            </>
          )}
          {mcpCalls.length > 0 && (
            <>
              <span className="self-start text-muted-foreground">{t('page.components.taskEvents.mcpCalls')}</span>
              <ul className="max-h-44 min-w-0 space-y-1 overflow-y-auto text-xs" data-testid="mcp-calls">
                {mcpCalls.map(({ id, payload, created_at }) => {
                  const outcome = str(payload.outcome)
                  const reason = str(payload.reason)
                  const k = 'page.components.taskEvents.'
                  const source = [payload.station, payload.agent, payload.connectionId, payload.tool].map(str).filter(Boolean).join(' · ')
                  return <li key={id} className="break-words">
                    <span className="font-medium">{i18n.exists(`${k}mcpOutcome.${outcome}`) ? t(`${k}mcpOutcome.${outcome}`) : outcome}</span>
                    {source && <span> · {source}</span>}
                    {reason && i18n.exists(`${k}mcpReason.${reason}`) && <span> · {t(`${k}mcpReason.${reason}`)}</span>}
                    <div className="text-muted-foreground">{fmtTime(created_at, i18n.language)}{typeof payload.durationMs === 'number' && ` · ${payload.durationMs} ms`}</div>
                  </li>
                })}
              </ul>
            </>
          )}
          {eventsRes.isError && (
            <>
              <span className="self-start text-muted-foreground">{t('page.components.taskEvents.title')}</span>
              <span className="text-xs text-muted-foreground">
                {t('page.components.taskEvents.loadFailed', {
                  msg: eventsRes.error instanceof Error ? eventsRes.error.message : String(eventsRes.error),
                })}
              </span>
            </>
          )}
        </div>

        {!auth.canApprove && ['awaiting_merge', 'awaiting_human', 'escalated'].includes(task.status) && (
          <p className="mt-2 flex items-start gap-2 rounded-md bg-muted p-2.5 text-xs leading-relaxed text-muted-foreground">
            <Lock className="mt-0.5 size-3.5 shrink-0" />
            {t('page.auth.lock.approve')}
          </p>
        )}

        {auth.canApprove && task.status === 'awaiting_merge' && (
          <div className="mt-2 space-y-3">
            {merging ? (
              <Button size="sm" disabled data-testid="merge-merging">
                <Loader2 className="animate-spin" />
                {t('page.components.taskAction.mergingBtn')}
              </Button>
            ) : (
              <ConfirmButton
                label={t('page.components.taskAction.mergeBtn')}
                hint={t('page.components.taskAction.mergeHint')}
                onConfirm={onMerge}
                busy={busy}
              />
            )}
            <ConfirmButton
              label={t('page.components.taskAction.retryMergeBtn')}
              hint={t('page.components.taskAction.retryMergeHint')}
              onConfirm={onRetryMerge}
              busy={busy}
              variant="outline"
            />
            <p className="text-xs text-muted-foreground">
              {t('page.components.taskAction.resumeHead')}
            </p>
            <div className="flex items-center gap-2">
              <Input
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder={t('page.components.taskAction.resumePh')}
                className="max-w-[340px]"
              />
              <Button size="sm" disabled={busy || merging} onClick={onResume}>
                {t('page.components.taskAction.resumeBtn')}
              </Button>
            </div>
            {auth.isAdmin && (
              <ConfirmButton
                label={t('page.components.taskAction.abandonBtn')}
                hint={t('page.components.taskAction.abandonHint')}
                onConfirm={onAbandon}
                busy={busy || merging}
                variant="ghost"
                destructive
              />
            )}
          </div>
        )}

        {auth.canApprove && task.status === 'escalated' && (
          <div className="mt-2 space-y-3">
            <ConfirmButton
              label={t('page.components.taskAction.retryMergeBtn')}
              hint={t('page.components.taskAction.retryMergeEscalatedHint')}
              onConfirm={onRetryMerge}
              busy={busy}
              variant="outline"
            />
            <p className="text-xs text-muted-foreground">
              {t('page.components.taskAction.escalatedHead')}
            </p>
            <div className="flex items-center gap-2">
              <Input
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder={t('page.components.taskAction.escalatedResumePh')}
                className="max-w-[340px]"
              />
              <Button size="sm" variant="destructive" disabled={busy} onClick={onResume}>
                {t('page.components.taskAction.resumeBtn')}
              </Button>
            </div>
            {auth.isAdmin && (
              <ConfirmButton
                label={t('page.components.taskAction.abandonBtn')}
                hint={t('page.components.taskAction.escalatedAbandonHint')}
                onConfirm={onAbandon}
                busy={busy}
                variant="ghost"
                destructive
              />
            )}
          </div>
        )}

        {/* 等人单操作：等签字→通过/打回（意见必填，签字权双闸）；其余停留→继续（说明可选）+ 管理员废弃 */}
        {task.status === 'awaiting_human' && (
          <div className="mt-2 space-y-3">
            {holdKind === 'signoff' ? (
              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" disabled={busy || !auth.canApprove} data-testid="signoff-approve" onClick={onSignoffApprove}>
                  {t('page.components.taskEvents.signoffApprove')}
                </Button>
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={busy || !auth.canApprove}
                  data-testid="signoff-reject"
                  onClick={() => setRejectOpen(v => !v)}
                >
                  {t('page.components.taskEvents.signoffReject')}
                </Button>
              </div>
            ) : holdKind === 'tool_approval' ? (
              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" disabled={busy || !auth.canApprove} data-testid="tool-approve" onClick={onToolApprove}>
                  {t('page.components.taskEvents.toolApprove')}
                </Button>
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={busy || !auth.canApprove}
                  data-testid="tool-reject"
                  onClick={() => setToolRejectOpen(v => !v)}
                >
                  {t('page.components.taskEvents.toolReject')}
                </Button>
              </div>
            ) : holdKind === 'custom_tool' ? (
              // 自定义工具回传（丙档）：结果必填——空着不许回传；成功后节点带着结果重跑
              <div className="space-y-2">
                <p className="text-xs text-muted-foreground">{t('page.components.taskEvents.customToolTitle')}</p>
                <Textarea
                  value={customToolResult}
                  onChange={(e) => setCustomToolResult(e.target.value)}
                  rows={3}
                  className="max-w-[460px]"
                  aria-label={t('page.components.taskEvents.customToolResultLabel')}
                  placeholder={t('page.components.taskEvents.customToolResultPlaceholder')}
                  data-testid="custom-tool-result-input"
                />
                <div className="flex justify-end">
                  <Button
                    size="sm"
                    disabled={busy || !auth.canApprove || !customToolResult.trim()}
                    data-testid="custom-tool-result"
                    onClick={onCustomToolResult}
                  >
                    {t('page.components.taskEvents.customToolResultConfirm')}
                  </Button>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                {missingMaterials.length > 0 && (
                  <Button size="sm" disabled={busy} data-testid="submit-materials-open" onClick={() => setSubmitOpen(v => !v)}>
                    {t('page.components.intake.submitBtn')}
                  </Button>
                )}
                <Button size="sm" disabled={busy} data-testid="hold-resume" onClick={() => setResumeOpen(v => !v)}>
                  {t('page.components.taskEvents.resumeBtn')}
                </Button>
                {auth.isAdmin && (
                  <ConfirmButton
                    label={t('page.components.taskAction.abandonBtn')}
                    hint={t('page.components.taskAction.runningAbandonHint')}
                    onConfirm={onAbandon}
                    busy={busy}
                    variant="ghost"
                    destructive
                  />
                )}
              </div>
            )}
            {holdKind === 'signoff' && rejectOpen && (
              <div className="space-y-2">
                <p className="text-xs text-muted-foreground">{t('page.components.taskEvents.signoffNoteLabel')}</p>
                <Textarea value={rejectNote} onChange={(e) => setRejectNote(e.target.value)} rows={3} className="max-w-[460px]" />
                <div className="flex justify-end">
                  <Button
                    size="sm"
                    variant="destructive"
                    disabled={busy || !rejectNote.trim()}
                    data-testid="signoff-reject-confirm"
                    onClick={onSignoffReject}
                  >
                    {t('page.components.taskEvents.signoffConfirm')}
                  </Button>
                </div>
              </div>
            )}
            {holdKind === 'tool_approval' && toolRejectOpen && (
              <div className="space-y-2">
                <p className="text-xs text-muted-foreground">{t('page.components.taskEvents.toolRejectNoteLabel')}</p>
                <Textarea value={rejectNote} onChange={(e) => setRejectNote(e.target.value)} rows={3} className="max-w-[460px]" />
                <div className="flex justify-end">
                  <Button size="sm" variant="destructive" disabled={busy} data-testid="tool-reject-confirm" onClick={onToolReject}>
                    {t('page.components.taskEvents.toolRejectConfirm')}
                  </Button>
                </div>
              </div>
            )}
            {missingMaterials.length > 0 && submitOpen && (
              <SubmitMaterials
                required={missingMaterials}
                busy={busy}
                onCancel={() => setSubmitOpen(false)}
                onSubmit={onSubmitMaterials}
              />
            )}
            {holdKind !== 'signoff' && resumeOpen && (
              <div className="space-y-2">
                <p className="text-xs text-muted-foreground">{t('page.components.taskEvents.resumeNoteLabel')}</p>
                <Textarea value={resumeNote} onChange={(e) => setResumeNote(e.target.value)} rows={3} className="max-w-[460px]" />
                <div className="flex justify-end">
                  <Button size="sm" disabled={busy} data-testid="hold-resume-confirm" onClick={onResumeHold}>
                    {t('page.components.taskEvents.resumeConfirm')}
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}

        {auth.caps()?.read && task.status === 'merged' && (
          <div className="mt-2 space-y-3">
            {auth.isAdmin && (
              <ConfirmButton
                label={t('page.components.taskAction.revertBtn')}
                hint={t('page.components.taskAction.revertHint')}
                onConfirm={onRevert}
                busy={busy}
                variant="ghost"
                destructive
              />
            )}
            <ConfirmButton
              label={t('page.components.taskAction.archiveBtn')}
              hint={t('page.components.taskAction.archiveHint')}
              onConfirm={onArchive}
              busy={busy}
              variant="ghost"
              destructive
            />
          </div>
        )}

        {auth.isAdmin &&
          !TERMINAL.includes(task.status) &&
          task.status !== 'awaiting_merge' &&
          task.status !== 'awaiting_human' &&
          task.status !== 'escalated' && (
            <div className="mt-2 space-y-3">
              <p className="text-xs text-muted-foreground">
                {t('page.components.taskAction.runningHead')}
              </p>
              <div className="flex items-center gap-2">
                <Input
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder={t('page.components.taskAction.abandonReasonPh')}
                  className="max-w-[300px]"
                />
                <ConfirmButton
                  label={t('page.components.taskAction.abandonBtn')}
                  hint={t('page.components.taskAction.runningAbandonHint')}
                  onConfirm={onAbandon}
                  busy={busy}
                  variant="ghost"
                  destructive
                />
              </div>
            </div>
          )}

        {auth.caps()?.read && task.status === 'abandoned' && (
          <div className="mt-2 space-y-3">
            <p className="text-xs text-muted-foreground">
              {t('page.components.taskAction.terminalHint')}
            </p>
            <ConfirmButton
              label={t('page.components.taskAction.archiveBtn')}
              hint={t('page.components.taskAction.archiveHint')}
              onConfirm={onArchive}
              busy={busy}
              destructive
            />
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}

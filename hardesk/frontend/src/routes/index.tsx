// 看板页：统计三卡 + 单列表（根单/子单两层缩进）+ 闸徽章 + 任务台/拆解草案入口。Plane 桥退役后不再按来源分组。
// 2026-12 增补：顶部引擎状态条（运行/空闲，/stats）、状态徽章人话、带故障标记的行内「最近问题」——
// 事件流（/api/events/:id）只给这些行按需取且不轮询（key 带 updatedAt，行没变不重拉），其余行零请求。
import { useEffect, useMemo, useState } from 'react'
import { createFileRoute } from '@tanstack/react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Loader2 } from 'lucide-react'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Toaster } from '@/components/ui/sonner'
import {
  EngineBadge, TaskActionModal, useIssueLabel, useTaskIssue, useTaskStatusLabel, useVt,
} from '@/components/task-action-modal'
import { DecomposeDrawer } from '@/components/decompose-drawer'
import { j } from '@/lib/api'

export const Route = createFileRoute('/')({
  component: () => <Board />,
})

interface BoardTask {
  id: string
  title: string
  status: string
  parent: string | null
  gates: Record<string, 'pass' | 'fail' | 'pending'>
  escalation: string[]
  skills?: string[]
  integration?: { strategy: string; intents: { base: string; branch: string }; safety: string; verification: string; resolution?: string } | null
  archivedAt?: string | null
  /** 板面 updatedAt：事件流缓存 key 的一部分——行有变化才重拉「最近问题」 */
  updatedAt: string
  /** 合并瞬态（2026-11-13 案）：服务端合并租约活着→ since 锚点；不在合并→ null */
  merging?: { since: string } | null
}

interface Stats {
  merged: number
  autoMerged: number
  signed: number
  awaiting: number
  escalated: number
  autoOff: boolean
  agentCards: number
  workflow: string
  openUrgent?: number
  projectName?: string
  /** 引擎心跳（ISO）与循环在跑标志（loopRunning 缺省的旧 serve → engineState 按心跳计龄兜底） */
  heartbeat?: string | null
  loopRunning?: boolean
  /** 生效的自动合并开关（policy.autoMerge 的实际值；缺省的旧 serve 视同开——与熔断 autoOff 分开显示） */
  autoMerge?: boolean
}

const TERMINAL = ['merged', 'completed', 'abandoned']

// Vue 版状态→tag 色的 shadcn 近似映射
const STATUS_VARIANT: Record<string, 'default' | 'secondary' | 'destructive' | 'outline'> = {
  intake: 'outline',
  planning: 'secondary',
  awaiting_decompose: 'outline',
  implementing: 'secondary',
  reviewing: 'secondary',
  awaiting_merge: 'outline',
  merged: 'default',
  awaiting_human: 'outline',
  completed: 'default',
  blocked: 'outline',
  escalated: 'destructive',
  abandoned: 'outline',
}

const gate = (g: 'pass' | 'fail' | 'pending' | undefined) =>
  g === 'pass' ? '✓' : g === 'fail' ? '✗' : '·'

/** 超长合并警示阈值（秒）：正常合并 30s+（git+全套复验可到几分钟）；超阈转警示色——「在合并」≠
 *  「卡死」，但太久该起疑（tooltip 指路查进程/坞位）。2026-11-13 案基准：合并全程 30s+。 */
const MERGE_WARN_SECONDS = 150

// 合并瞬态徽章：服务端 merging.since 锚定 + 本地每秒自走（5s 轮询间隙不闪回）。
function MergingBadge({ since }: { since: string }) {
  const { t } = useTranslation()
  const vt = useVt()
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [])
  const secs = Math.max(0, Math.round((now - new Date(since).getTime()) / 1000))
  const long = secs > MERGE_WARN_SECONDS
  return (
    <Badge
      variant="outline"
      data-testid="merging-badge"
      title={long ? t('page.home.mergingLong') : undefined}
      className={
        long
          ? 'border-amber-500/60 bg-amber-500/10 text-amber-600 dark:text-amber-400'
          : 'border-sky-500/60 bg-sky-500/10 text-sky-600 dark:text-sky-400'
      }
    >
      <Loader2 className="animate-spin" />
      {vt('page.home.mergingBadge', { n: secs })}
    </Badge>
  )
}

/** 引擎状态条：● 运行中/空闲（/stats 的 loopRunning，缺省按心跳计龄）+ 在途任务数；空闲时带「拉起前不推进」提示。
 *  零额外请求——复用看板 5s 轮询的同一份 stats。 */
function EngineStrip({ stats, offline, active }: { stats: Stats | undefined; offline: boolean; active: number }) {
  const { t } = useTranslation()
  return (
    <div
      data-testid="engine-strip"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border bg-muted/40 px-3 py-2 text-[13px]"
    >
      {stats === undefined && !offline ? (
        <Skeleton className="h-4 w-36" />
      ) : (
        <EngineBadge stats={stats} offline={offline} idleHint={t('page.components.engine.idleHint')} />
      )}
      <span className="text-muted-foreground">{t('page.components.engine.activeCount', { n: active })}</span>
    </div>
  )
}

/** 板面已有「故障标记」的行才去拉事件流：阻塞/升级/等人、open 升级、某闸 fail——其余行零请求 */
function needsIssue(task: BoardTask): boolean {
  return (
    task.status === 'blocked' ||
    task.status === 'awaiting_human' ||
    task.status === 'escalated' ||
    (task.escalation?.length ?? 0) > 0 ||
    Object.values(task.gates ?? {}).some((g) => g === 'fail')
  )
}

/** 行内「最近问题」一行（全文在 title）：事件流 key 带 updatedAt——行没变不重拉；不轮询 */
function RowIssue({ task }: { task: BoardTask }) {
  const { t } = useTranslation()
  const issueLabel = useIssueLabel()
  const issue = useTaskIssue(task, Infinity)
  if (!issue) return null
  const label = issueLabel(issue)
  const line = issue.kind === 'tickTimeout' ? '' : (issue.text.split('\n').map((s) => s.trim()).filter(Boolean)[0] ?? '')
  return (
    <span className="text-muted-foreground" title={line ? `${label}\n${issue.text}` : label}>
      {` · ${t('page.components.taskEvents.issue')}: ${label}${line ? ` — ${line}` : ''}`}
    </span>
  )
}

function Board() {
  const { t } = useTranslation()
  const vt = useVt()
  const statusLabel = useTaskStatusLabel()
  const queryClient = useQueryClient()

  const board = useQuery({
    queryKey: ['board'],
    queryFn: () => j<BoardTask[]>('/api/board'),
    refetchInterval: 5_000,
  })
  const stats = useQuery({
    queryKey: ['stats'],
    queryFn: () => j<Stats>('/api/stats'),
    refetchInterval: 5_000,
  })

  const tasks = useMemo(
    () => (board.data ?? []).filter((x) => !x.archivedAt),
    [board.data],
  )

  // 根单+子单两层的深度缩进行（与 Vue rows computed 同构）
  const rows = useMemo(() => {
    const out: { task: BoardTask; depth: number }[] = []
    for (const r of tasks.filter((x) => !x.parent)) {
      out.push({ task: r, depth: 0 })
      for (const k of tasks.filter((x) => x.parent === r.id)) out.push({ task: k, depth: 1 })
    }
    return out
  }, [tasks])

  // M12b：行内按钮统一开任务台弹窗（签字/打回/回滚都在弹窗内确认与输意见，与合线图同源）
  const [showAction, setShowAction] = useState(false)
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null)
  const activeTask = board.data?.find(task => task.id === activeTaskId) ?? null
  const openAction = (task: BoardTask) => {
    setActiveTaskId(task.id)
    setShowAction(true)
  }

  // 拆解草案抽屉（Slice 1 两段化）：等拆解态出「拆解草案」入口
  const [showDecompose, setShowDecompose] = useState(false)
  const [decomposeTaskId, setDecomposeTaskId] = useState<string | null>(null)
  const openDecompose = (task: BoardTask) => {
    setDecomposeTaskId(task.id)
    setShowDecompose(true)
  }

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['board'] })
    void queryClient.invalidateQueries({ queryKey: ['stats'] })
  }

  const urgent = stats.data?.openUrgent ?? 0
  // 在途任务（非终态）——引擎条里「有几个在跑」
  const active = useMemo(() => tasks.filter((x) => !TERMINAL.includes(x.status)).length, [tasks])

  return (
    <div className="space-y-4">
      <Toaster />
      {/* 引擎状态条 */}
      <EngineStrip stats={stats.data} offline={stats.isError} active={active} />
      {/* 统计三卡 */}
      <div className="grid gap-4 md:grid-cols-3">
        <Card>
          <CardHeader>
            <CardTitle className="text-xs font-normal text-muted-foreground">
              {t('page.home.statMerged')}
            </CardTitle>
          </CardHeader>
          <CardContent className="text-2xl font-semibold tabular-nums">
            {vt('page.home.statMergedVal', {
              total: stats.data?.merged ?? 0,
              auto: stats.data?.autoMerged ?? 0,
              signed: stats.data?.signed ?? 0,
            })}
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="text-xs font-normal text-muted-foreground">
              {t('page.home.statAwaiting')}
            </CardTitle>
          </CardHeader>
          <CardContent className="text-2xl font-semibold tabular-nums">
            {stats.isPending ? (
              <Skeleton className="h-8 w-20" />
            ) : (
              `${stats.data?.awaiting ?? 0} / ${stats.data?.escalated ?? 0}`
            )}
          </CardContent>
        </Card>
        <Card className={urgent > 0 ? 'ring-2 ring-destructive/50' : undefined}>
          <CardHeader>
            <CardTitle className="text-xs font-normal text-muted-foreground">
              {vt('page.home.statLegion', {
                n: stats.data?.agentCards ?? 0,
                wf: stats.data?.workflow ?? '',
              })}
            </CardTitle>
          </CardHeader>
          <CardContent className="text-2xl font-semibold tabular-nums">
            {stats.isPending ? (
              <Skeleton className="h-8 w-40" />
            ) : urgent > 0 ? (
              vt('page.home.urgentVal', { n: urgent })
            ) : stats.data?.autoOff ? (
              t('page.home.fuseVal')
            ) : stats.data?.autoMerge === false ? (
              // 自动档关≠熔断：策略本身不自动合并（转人工签字），与上面的熔断分开报
              t('page.home.autoOffVal')
            ) : (
              t('page.home.autoOnVal')
            )}
          </CardContent>
        </Card>
      </div>

      {board.isError && (
        <Badge variant="destructive">
          {vt('page.home.loadError', {
            msg: board.error instanceof Error ? board.error.message : String(board.error),
          })}
        </Badge>
      )}
      {board.isPending && <Skeleton className="h-64 w-full" />}

      <Card>
        <CardContent>
          {rows.length === 0 && (
            <p className="py-4 text-center text-sm text-muted-foreground">
              {t('page.home.emptyLocal')}
            </p>
          )}
          {rows.map(({ task, depth }) => (
              <div
                key={task.id}
                className="flex items-center gap-2.5 border-b py-1.5 last:border-b-0"
                style={{ paddingLeft: depth * 28 }}
              >
                <span className="font-mono text-xs text-muted-foreground">
                  {task.id.slice(0, 8)}
                </span>
                {/* 状态人话（原始枚举留在 title 备查） */}
                <Badge variant={STATUS_VARIANT[task.status] ?? 'outline'} title={task.status}>
                  {statusLabel(task.status)}
                </Badge>
                {task.merging ? <MergingBadge since={task.merging.since} /> : null}
                {/* 闸门标记：有过结果才显示。手搭流程的任务不走这三道闸，一排永远的「·」只是噪音（2026-12-04 验收） */}
                {Object.values(task.gates ?? {}).some((g) => g !== 'pending') ? (
                  <span className="whitespace-nowrap text-xs text-muted-foreground">
                    {vt('page.home.gateHead', {
                      s: gate(task.gates?.self_check),
                      r: gate(task.gates?.review),
                      x: gate(task.gates?.rerun),
                    })}
                    {task.gates?.design_review
                      ? vt('page.home.gateDesign', { d: gate(task.gates.design_review) })
                      : ''}
                    ]
                  </span>
                ) : null}
                {task.escalation?.map((e) => (
                  <Badge key={e} variant="destructive">
                    ⚠{e}
                  </Badge>
                ))}
                {task.integration && (
                  <Badge
                    variant={task.integration.strategy === 'escalate' ? 'destructive' : 'secondary'}
                    title={vt('page.home.integrationTooltip', {
                      strategy: task.integration.strategy,
                      base: task.integration.intents.base,
                      branch: task.integration.intents.branch,
                      safety: task.integration.safety,
                      verification: task.integration.verification,
                      resolution: task.integration.resolution ?? '—',
                    })}
                    className="cursor-help"
                  >
                    {vt('page.home.integrationBadge', { strategy: task.integration.strategy })}
                  </Badge>
                )}
                <span className="min-w-0 flex-1 truncate text-sm" title={task.title}>
                  {depth === 1 ? '└ ' : ''}
                  {task.title}
                  {/* 带故障标记的行：接一段「最近问题」（事件流按需取，见 RowIssue） */}
                  {needsIssue(task) ? <RowIssue task={task} /> : null}
                </span>
                <div className="flex shrink-0 items-center gap-1.5">
                  {task.status === 'awaiting_decompose' && (
                    <Button
                      size="xs"
                      variant="outline"
                      className="font-medium"
                      onClick={() => openDecompose(task)}
                    >
                      {t('page.home.decomposeBtn')}
                    </Button>
                  )}
                  {task.skills?.map((s) => (
                    <Badge key={s} variant="secondary">
                      {s}
                    </Badge>
                  ))}
                  {/* M12b 终态收窄后放开 merged：行内可进弹窗归档（abandoned 原本就有入口） */}
                  <Button size="xs" variant="outline" onClick={() => openAction(task)}>
                    {t('page.home.actionBtn')}
                  </Button>
                </div>
              </div>
            ))}
        </CardContent>
      </Card>

      <TaskActionModal
        open={showAction}
        onOpenChange={setShowAction}
        task={activeTask}
        onDone={refresh}
      />
      <DecomposeDrawer
        open={showDecompose}
        onOpenChange={setShowDecompose}
        taskId={decomposeTaskId}
        onDone={() => {
          setDecomposeTaskId(null)
          refresh()
        }}
      />
    </div>
  )
}

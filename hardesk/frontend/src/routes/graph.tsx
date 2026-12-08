// 任务合线图（React 版）：SVG 自绘泳道——线性 master 主干 + 短任务支线，布局数学与 Vue 版逐行对齐。
// M12b：点 commit 弹任务台（有 taskId）或轻量 commit 详情（无）。
import { useMemo, useState } from 'react'
import { createFileRoute } from '@tanstack/react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Skeleton } from '@/components/ui/skeleton'
import { Toaster } from '@/components/ui/sonner'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { TaskActionModal, useVt, type TaskActionTarget } from '@/components/task-action-modal'
import { j } from '@/lib/api'

export const Route = createFileRoute('/graph')({
  component: () => <GraphPage />,
})

interface GraphCommit {
  sha: string
  short: string
  parents: string[]
  author: string
  ts: number
  subject: string
  taskId?: string
  isMerge: boolean
}
interface GitGraph {
  commits: GraphCommit[]
  tasks: Record<string, { title: string; status: string }>
}

// Vue 版泳道调色板（原封）
const PALETTE = [
  '#2080f0', '#f0a020', '#d03050', '#7c29cd', '#18a058', '#0099a8',
  '#c2413f', '#8a6d3b', '#4a7ba6', '#a6437a', '#5c8a28', '#996b1f',
]

const colorOf = (taskId?: string) => {
  if (!taskId) return '#999'
  let h = 0
  for (const ch of taskId) h = (h * 31 + ch.charCodeAt(0)) >>> 0
  return PALETTE[h % PALETTE.length]
}

function GraphPage() {
  const { t } = useTranslation()
  const vt = useVt()
  const queryClient = useQueryClient()
  const [limit, setLimit] = useState(200)

  const graph = useQuery({
    queryKey: ['gitgraph', limit],
    queryFn: () => j<GitGraph>(`/api/gitgraph?limit=${limit}`),
  })

  // M12b：点 commit 弹任务台（有 taskId）或轻量 commit 详情（无）
  const [showTask, setShowTask] = useState(false)
  const [activeTask, setActiveTask] = useState<TaskActionTarget | null>(null)
  const [showCommit, setShowCommit] = useState(false)
  const [activeCommit, setActiveCommit] = useState<GraphCommit | null>(null)

  const openCommit = (c: GraphCommit) => {
    if (c.taskId) {
      const task = graph.data?.tasks[c.taskId]
      setActiveTask({
        id: c.taskId,
        title: task?.title ?? c.taskId.slice(0, 8),
        status: task?.status ?? 'unknown',
      })
      setShowTask(true)
    } else {
      setActiveCommit(c)
      setShowCommit(true)
    }
  }

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['gitgraph'] })
  }

  // —— 泳道布局（与 Vue layout computed 同构） ——
  const layout = useMemo(() => {
    const g = graph.data
    if (!g) return null
    const commits = g.commits
    const bySha = new Map(commits.map((c, i) => [c.sha, i]))

    // 主干 = HEAD 的 first-parent 链
    const spine = new Set<string>()
    let cur: string | undefined = commits[0]?.sha
    while (cur && bySha.has(cur)) {
      spine.add(cur)
      cur = commits[bySha.get(cur)!].parents[0]
    }
    // 支线 = 任务各自一条道（首现顺序编号）
    const taskLane = new Map<string, number>()
    let nextLane = 1
    for (const c of commits) {
      if (spine.has(c.sha) || !c.taskId || taskLane.has(c.taskId)) continue
      taskLane.set(c.taskId, nextLane++)
    }
    const laneOf = (c: GraphCommit) =>
      spine.has(c.sha) ? 0 : c.taskId ? (taskLane.get(c.taskId) ?? 0) : 0

    // 几何
    const rowH = 26
    const laneW = 26
    const dotR = 4.5
    const maxLane = Math.max(0, ...commits.map((c) => laneOf(c)))
    const labelX = (maxLane + 1) * laneW + 16
    const x = (lane: number) => 20 + lane * laneW
    const y = (row: number) => 20 + row * rowH

    // 每行向各 parent 画连线（同道竖线；异道贝塞尔=汇入/分叉弧）
    const edges: { d: string; color: string }[] = []
    commits.forEach((c, i) => {
      const li = laneOf(c)
      for (const p of c.parents) {
        const pj = bySha.get(p)
        if (pj === undefined) continue
        const lj = laneOf(commits[pj])
        const color =
          li === 0 ? (lj === 0 ? '#555' : colorOf(c.taskId)) : colorOf(c.taskId) || '#555'
        if (li === lj) {
          edges.push({ d: `M ${x(li)} ${y(i)} L ${x(lj)} ${y(pj)}`, color })
        } else {
          const mx = (x(li) + x(lj)) / 2
          edges.push({
            d: `M ${x(li)} ${y(i)} C ${mx} ${y(i)}, ${mx} ${y(pj)}, ${x(lj)} ${y(pj)}`,
            color,
          })
        }
      }
    })

    const legendTasks = [...taskLane.keys()].slice(0, 14).map((id) => ({
      id,
      color: colorOf(id),
      title: g.tasks[id]?.title ?? id.slice(0, 8),
      status: g.tasks[id]?.status ?? '',
    }))
    return {
      commits,
      spine,
      laneOf,
      edges,
      x,
      y,
      dotR,
      labelX,
      width: labelX + 660,
      height: commits.length * rowH + 40,
      legendTasks,
    }
  }, [graph.data])

  return (
    <div className="space-y-4">
      <Toaster />
      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('page.graph.title')}</CardTitle>
          <div className="col-start-2 flex items-center gap-3">
            <span className="text-xs text-muted-foreground">{t('page.graph.legendHint')}</span>
            <Select
              value={limit}
              onValueChange={(v) => {
                if (v !== null && v !== undefined) setLimit(Number(v))
              }}
              items={[50, 100, 200, 500].map((v) => ({
                value: v,
                label: vt('page.graph.limitOpt', { v }),
              }))}
            >
              <SelectTrigger size="sm" className="w-[130px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {[50, 100, 200, 500].map((v) => (
                  <SelectItem key={v} value={v}>
                    {vt('page.graph.limitOpt', { v })}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </CardHeader>
        <CardContent>
          {graph.isError && (
            <Badge variant="destructive">
              {graph.error instanceof Error ? graph.error.message : String(graph.error)}
            </Badge>
          )}
          {graph.isPending && <Skeleton className="h-96 w-full" />}
          {layout && (
            <div className="max-h-[calc(100vh-240px)] overflow-auto rounded-md border">
              <svg
                width={layout.width}
                height={layout.height}
                viewBox={`0 0 ${layout.width} ${layout.height}`}
              >
                {layout.edges.map((e, i) => (
                  <path
                    key={`e${i}`}
                    d={e.d}
                    stroke={e.color}
                    strokeWidth={1.6}
                    fill="none"
                    opacity={0.85}
                  />
                ))}
                {layout.commits.map((c, i) => {
                  const task = c.taskId ? graph.data?.tasks[c.taskId] : undefined
                  return (
                    <g key={c.sha} onClick={() => openCommit(c)} className="cursor-pointer">
                      <title>
                        {`${c.subject}\n${c.author} · ${new Date(c.ts).toLocaleString()}${
                          c.taskId
                            ? vt('page.graph.taskTip', {
                                title: task?.title ?? c.taskId.slice(0, 8),
                                status: task?.status ?? '',
                              })
                            : ''
                        }`}
                      </title>
                      <circle
                        cx={layout.x(layout.laneOf(c))}
                        cy={layout.y(i)}
                        r={c.isMerge ? 6 : layout.dotR}
                        fill={layout.laneOf(c) === 0 ? 'var(--foreground)' : colorOf(c.taskId)}
                        stroke={c.isMerge ? 'var(--background)' : 'none'}
                        strokeWidth={1.5}
                      />
                      <rect
                        x={layout.labelX - 6}
                        y={layout.y(i) - 10}
                        width={layout.width - layout.labelX}
                        height={20}
                        fill="transparent"
                      />
                      <text
                        x={layout.labelX}
                        y={layout.y(i) + 4}
                        style={{ fontSize: '12px', fontFamily: 'monospace' }}
                        fill="var(--muted-foreground)"
                      >
                        {c.short}
                      </text>
                      <text
                        x={layout.labelX + 62}
                        y={layout.y(i) + 4}
                        style={{ fontSize: '12px' }}
                        fill={c.taskId ? colorOf(c.taskId) : 'var(--foreground)'}
                      >
                        {(
                          c.taskId ? (graph.data?.tasks[c.taskId]?.title ?? c.subject) : c.subject
                        ).slice(0, 46)}
                        {c.isMerge ? t('page.graph.mergedInto') : ''}
                      </text>
                    </g>
                  )
                })}
              </svg>
            </div>
          )}
        </CardContent>
      </Card>

      {layout && layout.legendTasks.length > 0 && (
        <Card size="sm">
          <CardHeader>
            <CardTitle className="text-sm">{t('page.graph.legendTitle')}</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="flex flex-wrap gap-x-4 gap-y-2">
              {layout.legendTasks.map((task) => (
                <button
                  key={task.id}
                  type="button"
                  className="flex cursor-pointer items-center gap-1.5 text-left text-xs"
                  onClick={() => openCommit({ taskId: task.id } as GraphCommit)}
                >
                  <span
                    className="inline-block size-2.5 shrink-0 rounded-full"
                    style={{ background: task.color }}
                  />
                  {task.title.slice(0, 24)}
                  {vt('page.graph.legendStatus', { s: task.status })}
                </button>
              ))}
            </div>
          </CardContent>
        </Card>
      )}

      <TaskActionModal
        open={showTask}
        onOpenChange={setShowTask}
        task={activeTask}
        onDone={refresh}
      />

      <Dialog open={showCommit} onOpenChange={setShowCommit}>
        <DialogContent className="sm:max-w-[460px]">
          <DialogHeader>
            <DialogTitle>{t('page.graph.commitTitle')}</DialogTitle>
          </DialogHeader>
          {activeCommit && (
            <div className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
              <span className="text-muted-foreground">{t('page.graph.dSha')}</span>
              <span className="font-mono text-xs">{activeCommit.sha.slice(0, 12)}</span>
              <span className="text-muted-foreground">{t('page.graph.dSubject')}</span>
              <span>{activeCommit.subject}</span>
              <span className="text-muted-foreground">{t('page.graph.dAuthor')}</span>
              <span>{activeCommit.author}</span>
              <span className="text-muted-foreground">{t('page.graph.dTime')}</span>
              <span>{new Date(activeCommit.ts).toLocaleString()}</span>
              <span className="text-muted-foreground">{t('page.graph.dOwner')}</span>
              <span>
                <Badge variant="outline">{t('page.graph.trunkTag')}</Badge>
              </span>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  )
}

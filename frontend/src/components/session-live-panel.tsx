// 节点会话实况面板（2026-12-21 乙档 3C，规格 05「打断与中途追加指令」）：任务台「这一步的会话」。
// 订阅走 lib/session-events（先开流、再按 processed_at 补拉历史、断线自动重连重补，规格 05「断线续传」）；
// 打断＝发 user.interrupt（这一步停住，任务转等人：继续＝从头重跑，或废弃）；
// 中途追加指令＝发 user.message（工具返回后、下一次模型请求前进当前轮；idle 时服务端 409 整批拒绝——人话进 error toast）。
// 会话行是打开弹窗那刻的快照：状态/停止原因/用量以事件流里最近一条对应事件为准。
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { ChevronRight } from 'lucide-react'
import { cn } from 'cn'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { toApiError } from '@/lib/api'
import {
  sendSessionEvents,
  streamingText,
  useSessionEvents,
  type SessionEvent,
  type SessionRow,
} from '@/lib/session-events'

const K = 'page.components.taskEvents.taskSession.'
const STREAM_CAP = 6000 // 流式正文封顶：只留最近 6000 字——看当下，不看旧账
const EVENT_TEXT_CAP = 600 // 空闲事件列表里单条文字的封顶（消息/思考/结果都不整段铺开）
const EVENT_ROWS = 50 // 空闲事件列表只出最近 50 条

/** 未知形状压成一行：字符串直接用，对象走 JSON；空白压扁，超长截断 */
function oneLine(v: unknown, cap = 96): string {
  if (v == null) return ''
  const raw = typeof v === 'string' ? v : JSON.stringify(v)
  const flat = raw.replace(/\s+/g, ' ').trim()
  return flat.length > cap ? `${flat.slice(0, cap)}…` : flat
}

/** 长文本截断（消息/思考在事件列表里不整段铺开） */
function capText(v: unknown, cap = EVENT_TEXT_CAP): string {
  const s = typeof v === 'string' ? v.trim() : ''
  return s.length > cap ? `${s.slice(0, cap)}…` : s
}

const fmtNum = (n: number): string => (Number.isFinite(n) ? Math.round(n).toLocaleString() : '0')

/** 本轮一次工具调用：use 事件＋按 id 配对的结果（pending: 开头的 id 是等审批的请求，不是执行） */
interface ToolCall {
  id: string
  name: string
  input: string
  /** true=成功 / false=失败 / null=还没回 */
  ok: boolean | null
  output: string
  pendingApproval: boolean
}

// —— 空闲时的可折叠事件列表（最近 50 条，按事件名出人话，不铺原始 JSON）——
function EventRow({ event }: { event: SessionEvent }) {
  const { t, i18n } = useTranslation()
  const p = event.payload ?? {}
  switch (event.name) {
    case 'user.message':
      return (
        <li className="break-words">
          <span className="font-medium">{t(`${K}eventUser`)}</span>
          <span className="mx-1 text-muted-foreground">·</span>
          {capText(p.text)}
        </li>
      )
    case 'agent.message':
      if (p.delta === true) return null // 流式碎片不进列表——收口那条（delta:false）才是本轮的读得见的产出
      return (
        <li className="break-words">
          <span className="font-medium">{t(`${K}eventMessage`)}</span>
          <span className="mx-1 text-muted-foreground">·</span>
          {capText(p.text)}
        </li>
      )
    case 'agent.thinking':
      return <li className="break-words text-muted-foreground">{t(`${K}eventThinking`)}：{capText(p.text)}</li>
    case 'agent.tool_use':
    case 'agent.mcp_tool_use':
    case 'agent.custom_tool_use': {
      const name = typeof p.name === 'string' ? p.name : typeof p.tool === 'string' ? p.tool : ''
      const pending = typeof p.id === 'string' && p.id.startsWith('pending:')
      return (
        <li className="break-words">
          <span className="font-medium">{t(`${K}eventToolUse`)}</span>
          {name && <span className="mx-1 text-muted-foreground">·</span>}
          <span className="font-mono">{name}</span>
          {p.input != null && <span className="text-muted-foreground"> · {oneLine(p.input)}</span>}
          {pending && <span className="text-amber-600 dark:text-amber-400"> · {t(`${K}pendingApproval`)}</span>}
        </li>
      )
    }
    case 'agent.tool_result':
    case 'agent.mcp_tool_result':
      return (
        <li className="break-words">
          <span className="font-medium">{t(`${K}eventToolResult`)}</span>
          <span className={cn('ml-1.5', p.isError === true ? 'text-destructive' : 'text-emerald-600 dark:text-emerald-400')}>
            {p.isError === true ? '✗' : '✓'}
          </span>
          {p.output != null && <span className="text-muted-foreground"> · {oneLine(p.output)}</span>}
        </li>
      )
    case 'session.error':
      return (
        <li className="break-words text-destructive">
          <span className="font-medium">{t(`${K}eventError`)}</span>
          <span className="mx-1 text-muted-foreground">·</span>
          {capText(p.message)}
        </li>
      )
    case 'session.status_running':
      return <li className="text-muted-foreground">{t(`${K}eventStatus`)}：{t(`${K}running`)}</li>
    case 'session.status_idle': {
      const sr = p.stop_reason as { type?: unknown } | undefined
      const srLabel =
        sr && typeof sr.type === 'string'
          ? i18n.exists(`${K}stopReason.${sr.type}`) ? t(`${K}stopReason.${sr.type}`) : sr.type
          : ''
      return (
        <li className="text-muted-foreground">
          {t(`${K}eventStatus`)}：{t(`${K}idle`)}{srLabel ? ` · ${srLabel}` : ''}
        </li>
      )
    }
    default:
      return null // span.* / session.usage / session.updated 等内部事件不出——噪音
  }
}

export function SessionLivePanel({ session }: { session: SessionRow }) {
  const { t, i18n } = useTranslation()
  // 先开流再补拉（lib/session-events）：live=false = 断线重连中
  const { events, live } = useSessionEvents(session.id, { history: true, max: 200 })

  const [confirming, setConfirming] = useState(false)
  const [steer, setSteer] = useState('')
  const [showEvents, setShowEvents] = useState(false)
  const [busy, setBusy] = useState(false)
  const streamEl = useRef<HTMLDivElement | null>(null)

  // 事件流里最近一条状态事件（events 已按时间升序，顺序扫一遍取末条）
  const lastStatus = useMemo<SessionEvent | null>(() => {
    let last: SessionEvent | undefined
    for (const e of events) {
      if (e.name === 'session.status_running' || e.name === 'session.status_idle') last = e
    }
    return last ?? null
  }, [events])
  // 本轮起点：最近一条 status_running——流式正文与工具调用都只看它之后的事件
  const turnAnchor = useMemo<SessionEvent | null>(() => {
    let last: SessionEvent | undefined
    for (const e of events) {
      if (e.name === 'session.status_running') last = e
    }
    return last ?? null
  }, [events])
  // 最近一次会话累计用量快照（session.usage 整体覆盖）
  const lastUsage = useMemo<SessionEvent | null>(() => {
    let last: SessionEvent | undefined
    for (const e of events) {
      if (e.name === 'session.usage') last = e
    }
    return last ?? null
  }, [events])

  const status: SessionRow['status'] = lastStatus
    ? lastStatus.name === 'session.status_running' ? 'running' : 'idle'
    : session.status
  const running = status === 'running'
  const stopReason = useMemo<SessionRow['stop_reason']>(() => {
    if (lastStatus?.name === 'session.status_idle') {
      const sr = lastStatus.payload.stop_reason as SessionRow['stop_reason'] | undefined
      if (sr && typeof sr.type === 'string') return sr
    }
    return session.stop_reason ?? null
  }, [lastStatus, session.stop_reason])
  const usage = useMemo<SessionRow['usage']>(
    () => (lastUsage ? (lastUsage.payload.usage as SessionRow['usage']) : session.usage),
    [lastUsage, session.usage],
  )

  // 流式正文：本轮 status_running 之后的 agent.message 增量（lib 的 streamingText 按 sinceEventId 切）
  const streamText = useMemo(
    () => streamingText(events, running ? turnAnchor?.id : undefined),
    [events, running, turnAnchor],
  )
  // 本轮工具调用：use 事件按 id 配对 result（同一轮里 result 可能先于 use 到达的乱序也认）
  const toolCalls = useMemo<ToolCall[]>(() => {
    const start = turnAnchor ? events.findIndex(e => e.id === turnAnchor.id) + 1 : 0
    const turn = events.slice(start)
    const results = new Map<string, { ok: boolean; output: string }>()
    for (const e of turn) {
      if (e.name === 'agent.tool_result' || e.name === 'agent.mcp_tool_result') {
        const id = typeof e.payload.id === 'string' ? e.payload.id : ''
        if (id) results.set(id, { ok: e.payload.isError !== true, output: oneLine(e.payload.output) })
      }
    }
    const calls: ToolCall[] = []
    for (const e of turn) {
      if (e.name === 'agent.tool_use' || e.name === 'agent.mcp_tool_use') {
        const id = typeof e.payload.id === 'string' ? e.payload.id : ''
        const r = id ? results.get(id) : undefined
        calls.push({
          id: id || `${e.id}`,
          name: typeof e.payload.name === 'string' ? e.payload.name : '',
          input: oneLine(e.payload.input),
          ok: r ? r.ok : null,
          output: r?.output ?? '',
          pendingApproval: id.startsWith('pending:'),
        })
      }
    }
    return calls
  }, [events, turnAnchor])

  // 流式正文追加即滚到底（capped display：超长只留尾部，配合 max-h 内滚）
  useEffect(() => {
    streamEl.current?.scrollTo({ top: streamEl.current.scrollHeight })
  }, [streamText, toolCalls.length])

  const send = async (fn: () => Promise<unknown>, okKey: string): Promise<boolean> => {
    setBusy(true)
    try {
      await fn()
      toast.success(t(okKey))
      return true
    } catch (e) {
      // 服务端的人话整批拒绝信息（如 idle 时发 user.message 的 409「要转向，先打断再发」）原样进 toast
      toast.error(t(`${K}sendFailed`, { message: toApiError(e).message }))
      return false
    } finally {
      setBusy(false)
    }
  }
  const onInterrupt = async () => {
    const ok = await send(
      () => sendSessionEvents(session.id, [{ name: 'user.interrupt', payload: {} }]),
      `${K}sentInterrupt`,
    )
    if (ok) setConfirming(false)
  }
  const onSteer = async () => {
    const text = steer.trim()
    if (!text) return
    const ok = await send(
      () => sendSessionEvents(session.id, [{ name: 'user.message', payload: { text } }]),
      `${K}sentSteer`,
    )
    if (ok) setSteer('')
  }

  const statusLabel =
    status === 'running' ? t(`${K}running`)
    : status === 'idle' ? t(`${K}idle`)
    : status === 'rescheduling' ? t(`${K}rescheduling`)
    : t(`${K}terminated`)

  return (
    <div className="min-w-0 space-y-2" data-testid="session-panel">
      {/* 头：节点名 + 状态徽章 +（空闲时的）停止原因 + 累计用量 */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="font-medium">{session.node_name || session.title || t(`${K}title`)}</span>
        <Badge variant={running ? 'default' : status === 'terminated' ? 'destructive' : 'secondary'}>
          {statusLabel}
        </Badge>
        {running && !live && <Badge variant="outline">{t(`${K}reconnecting`)}</Badge>}
        {status === 'idle' && stopReason && (
          <Badge variant="outline" data-testid="session-stop-reason" title={stopReason.type}>
            {i18n.exists(`${K}stopReason.${stopReason.type}`)
              ? t(`${K}stopReason.${stopReason.type}`)
              : stopReason.type}
          </Badge>
        )}
        <span className="text-xs tabular-nums text-muted-foreground" data-testid="session-usage">
          {t(`${K}usage`, { input: fmtNum(usage.input), output: fmtNum(usage.output) })}
        </span>
      </div>

      {running ? (
        <>
          {/* 流式正文（封顶展示，自动滚到底） */}
          <div
            ref={streamEl}
            data-testid="session-stream"
            className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words rounded-md bg-muted/40 p-2.5 text-[13px] leading-relaxed"
          >
            {(streamText.length > STREAM_CAP ? `…${streamText.slice(-STREAM_CAP)}` : streamText) ||
              t(`${K}streamPlaceholder`)}
          </div>
          {toolCalls.length > 0 && (
            <ul className="space-y-1 text-xs">
              <li className="font-medium text-muted-foreground">{t(`${K}toolCalls`)}</li>
              {toolCalls.map(c => (
                <li key={c.id} className="break-words">
                  <span className="font-mono font-medium">{c.name}</span>
                  {c.input && <span className="text-muted-foreground"> · {c.input}</span>}
                  {c.pendingApproval ? (
                    <span className="text-amber-600 dark:text-amber-400"> · {t(`${K}pendingApproval`)}</span>
                  ) : c.ok === true ? (
                    <span className="text-emerald-600 dark:text-emerald-400"> ✓</span>
                  ) : c.ok === false ? (
                    <span className="text-destructive"> ✗{c.output ? ` · ${c.output}` : ''}</span>
                  ) : (
                    <span className="text-muted-foreground"> …</span>
                  )}
                </li>
              ))}
            </ul>
          )}
          {/* 打断（二次确认）+ 中途追加指令——只在运行中可点 */}
          <div className="flex flex-wrap items-center gap-2">
            {confirming ? (
              <>
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={busy}
                  data-testid="session-interrupt-confirm"
                  onClick={() => void onInterrupt()}
                >
                  {t(`${K}interruptConfirm`)}
                </Button>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirming(false)}>
                  {t('common.cancel')}
                </Button>
              </>
            ) : (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                data-testid="session-interrupt"
                onClick={() => setConfirming(true)}
              >
                {t(`${K}interrupt`)}
              </Button>
            )}
          </div>
          <div className="flex items-end gap-2">
            <Textarea
              value={steer}
              onChange={(e) => setSteer(e.target.value)}
              rows={2}
              className="min-w-0 flex-1"
              aria-label={t(`${K}steerPlaceholder`)}
              placeholder={t(`${K}steerPlaceholder`)}
              data-testid="session-steer-input"
            />
            <Button
              size="sm"
              disabled={busy || !steer.trim()}
              data-testid="session-steer-send"
              onClick={() => void onSteer()}
            >
              {t(`${K}steerSend`)}
            </Button>
          </div>
        </>
      ) : (
        // 空闲：可折叠的最近 50 条事件（读得懂的行，不铺原始 JSON）
        <details onToggle={(e) => setShowEvents(e.currentTarget.open)}>
          <summary className="flex cursor-pointer list-none items-center gap-1 text-xs text-muted-foreground [&::-webkit-details-marker]:hidden">
            <ChevronRight className={cn('size-3.5 shrink-0 transition-transform', showEvents && 'rotate-90')} />
            {showEvents ? t(`${K}hideEvents`) : t(`${K}showEvents`)}
          </summary>
          <ul className="mt-1 space-y-1 text-xs">
            {events.length === 0 && <li className="text-muted-foreground">{t(`${K}emptyEvents`)}</li>}
            {events.slice(-EVENT_ROWS).map(e => <EventRow key={e.id} event={e} />)}
          </ul>
        </details>
      )}
    </div>
  )
}

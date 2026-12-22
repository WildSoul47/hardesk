// 聊天会话的对话流（2026-12-21 乙档，规格 05「事件」）：从会话事件（历史补拉＋实时流）拼出消息列表。
// - 用户气泡＝user.message；助手回合＝session.status_running 与下一条 session.status_idle 之间的内容：
//   agent.message 的 delta:true 先流式拼着显示，delta:false 的最终回复到了就整体替换；
// - agent.thinking 拼成思考块；agent.tool_use／tool_result 收成一行「用了 read/grep…」（点开看入参）；
// - session.error 内联出破坏色＋标准重试提示；status_idle 带的停止原因出徽标（end_turn 不出）。
// 自动滚底：只有本来就在底部附近（80px 内）才跟着滚——用户往上翻历史就不打扰。
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import type { SessionEvent } from '@/lib/session-events'

const payloadText = (payload: Record<string, unknown>): string =>
  typeof payload.text === 'string' ? payload.text : ''

/** status_idle 带的停止原因（payload.stop_reason.type）；形状不对时给 null（不出徽标） */
function stopTypeOf(payload: Record<string, unknown>): string | null {
  const sr = payload.stop_reason
  if (!sr || typeof sr !== 'object') return null
  const type = (sr as { type?: unknown }).type
  return typeof type === 'string' ? type : null
}

interface ToolCall {
  id: string
  name: string
  input: unknown
  failed: boolean
}

interface Turn {
  key: string
  streaming: string
  final: string
  hasFinal: boolean
  thinking: string
  tools: ToolCall[]
  stopType: string | null
}

const emptyTurn = (key: string): Turn => ({
  key, streaming: '', final: '', hasFinal: false, thinking: '', tools: [], stopType: null,
})

type Item =
  | { kind: 'user'; key: string; text: string }
  | { kind: 'turn'; key: string; turn: Turn }
  | { kind: 'error'; key: string; message: string }

/** 事件 → 对话条目（按回合分组；回合外的 agent 事件也兜住，不丢字）。同时给出「是否有回合在跑」。 */
function buildTranscript(events: SessionEvent[]): { items: Item[]; running: boolean } {
  const items: Item[] = []
  let current: Turn | null = null
  let running = false
  for (const e of events) {
    const p: Record<string, unknown> = e.payload
    if (e.name === 'user.message') {
      current = null
      // 注意 running 不动：跑动中再来的 user.message 是追加指令（转向），回合没停——打断按钮和转向提示都还在
      items.push({ kind: 'user', key: e.id, text: payloadText(p) })
    } else if (e.name === 'session.status_running') {
      current = emptyTurn(`turn:${e.id}`)
      running = true
      items.push({ kind: 'turn', key: e.id, turn: current })
    } else if (e.name === 'session.status_idle') {
      if (current) current.stopType = stopTypeOf(p)
      running = false
    } else if (e.name === 'session.error') {
      items.push({ kind: 'error', key: e.id, message: payloadText(p) })
    } else if (e.name === 'agent.message' || e.name === 'agent.thinking' || e.name === 'agent.tool_use' || e.name === 'agent.tool_result') {
      if (!current) { current = emptyTurn(`turn:${e.id}`); items.push({ kind: 'turn', key: e.id, turn: current }) }
      if (e.name === 'agent.message') {
        if (p.delta === true) current.streaming += payloadText(p)
        else { current.final = payloadText(p); current.hasFinal = true }
      } else if (e.name === 'agent.thinking') {
        current.thinking += payloadText(p)
      } else if (e.name === 'agent.tool_use') {
        current.tools.push({
          id: typeof p.id === 'string' ? p.id : `tool-${current.tools.length}`,
          name: typeof p.name === 'string' ? p.name : '?',
          input: p.input,
          failed: false,
        })
      } else {
        const id = typeof p.id === 'string' ? p.id : ''
        const tool = current.tools.find(tc => tc.id === id)
        if (tool) tool.failed = p.isError === true
      }
    }
    // 其余事件（session.updated/usage/deleted、span.*）不进对话流
  }
  return { items, running }
}

/** 停止原因徽标的文案与配色（end_turn 不出徽标——正常收口没什么可说的） */
function stopBadge(type: string, t: (k: string) => string): { label: string; variant: 'destructive' | 'secondary' } | null {
  if (type === 'end_turn') return null
  if (type === 'retries_exhausted') return { label: t('page.ask.stopRetries'), variant: 'destructive' }
  if (type === 'refusal') return { label: t('page.ask.stopRefusal'), variant: 'destructive' }
  if (type === 'requires_action') return { label: t('page.ask.stopAction'), variant: 'secondary' }
  return { label: type, variant: 'secondary' }
}

function ToolRow({ tool }: { tool: ToolCall }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  return (
    <div>
      <button
        type="button"
        onClick={() => setOpen(prev => !prev)}
        className="inline-flex items-center gap-1 text-xs text-muted-foreground underline-offset-2 hover:underline"
      >
        {t('page.ask.toolLine', { name: tool.name })}
        {tool.failed && <Badge variant="destructive">{t('page.ask.toolFailed')}</Badge>}
      </button>
      {open && (
        <pre className="mt-1 overflow-x-auto rounded bg-muted/40 p-2 text-[11px] whitespace-pre-wrap break-words">
          {JSON.stringify(tool.input, null, 2)}
        </pre>
      )}
    </div>
  )
}

function TurnBlock({ turn, isLive, agentName }: { turn: Turn; isLive: boolean; agentName: string }) {
  const { t } = useTranslation()
  const text = turn.hasFinal ? turn.final : turn.streaming
  const stop = turn.stopType ? stopBadge(turn.stopType, t) : null
  // 回合收口后一点内容都没有（没字没思考没工具、停止原因也不出徽标）就整块不渲染
  if (!isLive && !text.trim() && !turn.thinking.trim() && turn.tools.length === 0 && !stop) return null
  return (
    <div className="mb-3">
      <Badge variant="secondary">{agentName}</Badge>
      <div className="mt-1 ml-1.5 space-y-1.5">
        {turn.thinking.trim() && (
          <div className="rounded-md bg-muted/40 px-2.5 py-1.5 text-[13px] text-muted-foreground">
            <span className="mr-1.5 font-medium">{t('page.ask.thinkingLabel')}</span>
            <span className="whitespace-pre-wrap break-words">{turn.thinking}</span>
          </div>
        )}
        {turn.tools.map(tool => <ToolRow key={tool.id} tool={tool} />)}
        {text.trim() && (
          <div
            data-testid="chat-assistant-message"
            className="rounded-md bg-secondary px-2.5 py-2 text-sm whitespace-pre-wrap break-words"
          >
            {text}
            {isLive && !turn.hasFinal && <span className="animate-pulse">▍</span>}
          </div>
        )}
        {isLive && !text.trim() && (
          <span className="inline-flex items-center gap-1.5 text-sm text-muted-foreground">
            <span className="inline-block size-4 animate-spin rounded-full border-2 border-muted-foreground border-t-transparent" />
            {t('page.ask.working')}
          </span>
        )}
        {stop && (
          <div>
            <Badge variant={stop.variant}>{stop.label}</Badge>
          </div>
        )}
      </div>
    </div>
  )
}

/** 对话流：events 由调用方的 useSessionEvents 给（历史＋实时，已去重按序）；live=false 时出重连提示 */
export function ChatTranscript({ events, live, agentName }: { events: SessionEvent[]; live: boolean; agentName: string }) {
  const { t } = useTranslation()
  const boxRef = useRef<HTMLDivElement | null>(null)
  const nearBottomRef = useRef(true)
  const { items, running } = useMemo(() => buildTranscript(events), [events])
  // 只有最后一个回合可能是活的（在跑）：活回合的流式文本才带光标、空内容才出「工作中」
  const lastTurnIdx = useMemo(() => {
    for (let i = items.length - 1; i >= 0; i--) if (items[i]!.kind === 'turn') return i
    return -1
  }, [items])

  const onScroll = () => {
    const el = boxRef.current
    if (!el) return
    nearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
  }
  useEffect(() => {
    const el = boxRef.current
    if (el && nearBottomRef.current) el.scrollTo({ top: el.scrollHeight })
  }, [events])

  return (
    <div className="space-y-1">
      {!live && (
        <div>
          <Badge variant="destructive">{t('page.ask.reconnecting')}</Badge>
        </div>
      )}
      <div
        ref={boxRef}
        onScroll={onScroll}
        data-testid="chat-transcript"
        className="h-[420px] overflow-y-auto rounded-md border bg-muted/30 p-3"
      >
        {items.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t('page.ask.emptyHint')}</p>
        ) : (
          items.map((item, i) => {
            if (item.kind === 'user') {
              return (
                <div key={item.key} className="mb-2.5">
                  <Badge>{t('page.ask.you')}</Badge>
                  <div
                    data-testid="chat-user-message"
                    className="mt-1 ml-1.5 rounded-md bg-primary/10 px-2.5 py-2 text-sm whitespace-pre-wrap break-words"
                  >
                    {item.text}
                  </div>
                </div>
              )
            }
            if (item.kind === 'error') {
              return (
                <div
                  key={item.key}
                  data-testid="chat-error"
                  className="mb-2.5 rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-2 text-sm text-destructive"
                >
                  <div className="whitespace-pre-wrap break-words">{item.message}</div>
                  <div className="mt-1 text-xs opacity-80">{t('page.ask.errorRetryHint')}</div>
                </div>
              )
            }
            return (
              <TurnBlock
                key={item.key}
                turn={item.turn}
                isLive={running && i === lastTurnIdx}
                agentName={agentName}
              />
            )
          })
        )}
      </div>
    </div>
  )
}

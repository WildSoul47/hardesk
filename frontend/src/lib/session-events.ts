// 会话事件的订阅（2026-12-21 乙档，规格 05「三个接口」与「断线续传」）：先开实时流（live-only，不回放历史），
// 再从最后一个处理时间（processed_at，大于等于）补拉历史、翻完游标、按事件 id 去重；断线由浏览器自动重连，
// 每次连上再补拉一次——所以顺序反了也不丢事件。发事件走 REST（一批 1–10 条，整批原子校验）。
// 类型一律从 tRPC 推导（Outputs['sessionsEvents']），不手抄服务端的形状。
import { useEffect, useMemo, useRef, useState } from 'react'
import { PLATFORM_EVENT_NAMES, USER_EVENT_NAMES } from '@shared/schemas/sessions'
import type { Outputs } from '@/lib/trpc'

export type SessionEvent = Outputs['sessionsEvents']['events'][number]
export type SessionRow = Outputs['sessionsGet']['session']

const BASE = '/api/sessions'

/** 多项目模式下会话路由带项目前缀（/api/p/<项目名>/sessions）；由应用外壳在项目就绪时设置 */
let sessionBase = BASE
export function setSessionBase(projectAlias: string | null, multi: boolean) {
  sessionBase = multi && projectAlias ? `/api/p/${encodeURIComponent(projectAlias)}/sessions` : BASE
}

const byOrder = (a: SessionEvent, b: SessionEvent) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

/** 把一条事件并进按时间排好的列表（按 id 去重；流里先到、补拉后到同一条不算两次） */
function mergeEvent(list: SessionEvent[], event: SessionEvent): SessionEvent[] {
  if (list.some(e => e.id === event.id)) return list
  const next = [...list, event]
  next.sort(byOrder)
  return next.length > 2000 ? next.slice(next.length - 2000) : next
}

/** 补拉历史：从 processedAt（含）起、按游标翻页，直到翻完 */
async function fetchHistory(sessionId: string, opts: { names?: string[]; processedAt?: string; limit?: number }): Promise<SessionEvent[]> {
  const out: SessionEvent[] = []
  let cursor: string | undefined
  for (let page = 0; page < 20; page++) {
    const q = new URLSearchParams()
    if (opts.names?.length) q.set('names', opts.names.join(','))
    if (opts.processedAt) q.set('processed_at', opts.processedAt)
    if (cursor) q.set('cursor', cursor)
    q.set('limit', String(opts.limit ?? 500))
    const res = await fetch(`${sessionBase}/${encodeURIComponent(sessionId)}/events?${q}`)
    if (!res.ok) break
    const body = (await res.json()) as { events?: SessionEvent[]; nextCursor?: string | null }
    for (const e of body.events ?? []) out.push(e)
    if (!body.nextCursor) break
    cursor = body.nextCursor
  }
  return out
}

/** 发一批客户端事件（1–10 条，整批原子：一条不合法整批不写入）。回包带服务端逐条的处理结果 */
export async function sendSessionEvents(sessionId: string, events: Array<{ name: string; payload: Record<string, unknown> }>): Promise<{ events: SessionEvent[]; errors: Array<{ index: number; message: string }> }> {
  const res = await fetch(`${sessionBase}/${encodeURIComponent(sessionId)}/events`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ events }),
  })
  const body = (await res.json().catch(() => ({}))) as { error?: string; errors?: string[]; events?: SessionEvent[]; message?: string }
  if (!res.ok) {
    const detail = body.errors?.length ? body.errors.join('；') : (body.error ?? body.message ?? `HTTP ${res.status}`)
    throw new Error(detail)
  }
  return { events: body.events ?? [], errors: [] }
}

/** 订阅一个会话的事件：先开流再补拉；断线重连后自动再补拉。
 *  names＝只关心的事件名（缺省全部平台事件）；history＝false 时不补拉历史（只要实时）。 */
export function useSessionEvents(sessionId: string | null, opts: { names?: string[]; history?: boolean; max?: number } = {}): { events: SessionEvent[]; live: boolean } {
  const names = opts.names
  const namesKey = useMemo(() => (names?.length ? [...names].sort().join(',') : ''), [names])
  const history = opts.history !== false
  const [events, setEvents] = useState<SessionEvent[]>([])
  const [live, setLive] = useState(false)
  const state = useRef<{ anchor?: string; streamed: Set<string> }>({ streamed: new Set() })

  useEffect(() => {
    if (!sessionId) { setEvents([]); setLive(false); return }
    state.current = { anchor: undefined, streamed: new Set() }
    // 客户端事件（user.message 等）也要监听：流是全量推的，但客户端不发 listener 就收不到——
    // 自己刚发的消息要等重连补拉才出现（真环境验收 2026-12-22 抓到：提问后气泡几十秒不渲染）。
    const listen = ([...PLATFORM_EVENT_NAMES, ...USER_EVENT_NAMES] as readonly string[]).filter(n => !namesKey || namesKey.split(',').includes(n))
    const es = new EventSource(`${sessionBase}/${encodeURIComponent(sessionId)}/stream`)
    let closed = false
    const push = (event: SessionEvent) => { if (!closed) setEvents(list => mergeEvent(list, event)) }
    const backfill = async () => {
      if (!history) return
      // 最后处理时间：流里到过的最大的 created_at（含端点，重复的按 id 去重）；一条都没到过就从头拉
      const anchor = state.current.anchor
      try {
        const got = await fetchHistory(sessionId, { names: namesKey ? namesKey.split(',') : undefined, processedAt: anchor })
        if (closed) return
        // 先开流、后补拉期间流里先到的事件不算漏：按 id 合并；锚点往前挪到补回来的最后一条
        for (const e of got) if (e.processed_at && (!state.current.anchor || e.processed_at > state.current.anchor!)) state.current.anchor = e.processed_at
        setEvents(list => got.reduce(mergeEvent, list))
      } catch { /* 补拉失败不算事：下一次重连再补 */ }
    }
    es.onopen = () => { if (closed) return; setLive(true); void backfill() }
    es.onerror = () => { if (!closed) setLive(false) }
    for (const name of listen) {
      es.addEventListener(name, (message) => {
        try {
          const data = JSON.parse((message as MessageEvent).data) as Record<string, unknown>
          const createdAt = typeof data.created_at === 'string' ? data.created_at : new Date().toISOString()
          const { created_at: _c, ...payload } = data
          const id = (message as MessageEvent).lastEventId || `${createdAt}:${name}:${Math.random()}`
          state.current.streamed.add(id)
          if (createdAt > (state.current.anchor ?? '')) state.current.anchor = createdAt
          push({ id, session_id: sessionId, name, payload, created_at: createdAt, processed_at: createdAt } as unknown as SessionEvent)
        } catch { /* 坏帧丢弃 */ }
      })
    }
    return () => { closed = true; es.close(); setLive(false) }
  }, [sessionId, namesKey, history])

  return { events: opts.max ? events.slice(-opts.max) : events, live }
}

/** 实时流里的文字增量拼成一句：agent.message 的 delta:true 按顺序接起来 */
export function streamingText(events: SessionEvent[], sinceEventId?: string): string {
  const start = sinceEventId ? events.findIndex(e => e.id === sinceEventId) + 1 : 0
  return events.slice(start).filter(e => e.name === 'agent.message' && e.payload.delta === true).map(e => String(e.payload.text ?? '')).join('')
}

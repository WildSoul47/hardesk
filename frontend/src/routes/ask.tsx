// 和 Agent 聊页（React 版，2026-12-21 乙档）：聊天走「聊天会话」（规格 05 §一）——
// 选定 Agent 后建/续聊天会话（agentId→sessionId 存 localStorage（hardesk.chat.sessions），刷新接着聊；
// 「新对话」另起一份）。消息用 REST 发事件（lib/session-events）：空闲时发 user.message 起一轮；
// 跑动中再发＝中途追加指令（转向，下一次模型调用前送达）；user.interrupt 打断本轮。
// 对话流从会话事件（先开流再补拉历史，断线重连自动续）拼，见 components/chat-transcript.tsx。
// 进件走直表单（标题+硬验收标准+点名流程）——这一块原样保留，与聊天互不相干。
import { useEffect, useMemo, useState } from 'react'
import { createFileRoute } from '@tanstack/react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { ChevronDown } from 'lucide-react'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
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
import { useVt } from '@/components/task-action-modal'
import { MaterialsEditor, emptyMaterial, filledMaterials, intakeMaterialRowProblems, type IntakeMaterial } from '@/components/intake-materials'
import { ChatTranscript } from '@/components/chat-transcript'
import { sendSessionEvents, useSessionEvents } from '@/lib/session-events'
import { cn } from 'cn'
import { toApiError } from '@/lib/api'
import { trpc, useTRPC, type Outputs } from '@/lib/trpc'

export const Route = createFileRoute('/ask')({
  component: () => <AskPage />,
})

type LibraryAgent = Outputs['agentsList']['agents'][number]
type ChatSessionRow = Outputs['sessionsList']['sessions'][number]

const CHAT_SESSIONS_KEY = 'hardesk.chat.sessions'
const TITLE_MAX = 40
// 验收目标闸（丁档，2026-12-22）：所选流程里有这一闸，提单表单才出「验收目标」区（类型串与后端 workflow.ts 同步）
const OUTCOME_GATE = 'hardesk.gate.outcome'

/** agentId → sessionId 的续聊映射：只收字符串键值，坏数据当没有 */
function loadSessionMap(): Record<string, string> {
  try {
    const raw = localStorage.getItem(CHAT_SESSIONS_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(parsed)) if (typeof v === 'string') out[k] = v
    return out
  } catch {
    return {}
  }
}

function saveSessionMap(map: Record<string, string>): void {
  try {
    localStorage.setItem(CHAT_SESSIONS_KEY, JSON.stringify(map))
  } catch { /* 存不进去就只在内存里续聊 */ }
}

/** 会话快照里冻结的 Agent id（会话条按它对号到当前 Agent；不是本页建的就给 null） */
function snapshotAgentId(row: ChatSessionRow): string | null {
  const agent = (row.snapshot as { agent?: { id?: unknown } } | null)?.agent
  return typeof agent?.id === 'string' ? agent.id : null
}

/** 会话条标题＝首条用户消息截断 */
const titleFrom = (text: string): string => (text.length > TITLE_MAX ? `${text.slice(0, TITLE_MAX)}…` : text)

/** 时间统一本地的短格式（月-日 时:分）；坏时间给空串 */
function fmtTime(v: string, locale: string): string {
  const d = new Date(v)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(locale, { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

function AskPage() {
  const { t, i18n } = useTranslation()
  const vt = useVt()
  const api = useTRPC()
  const qc = useQueryClient()
  // Agent 库清单：只跟没归档的聊（归档=只读留档，不再接客）
  const library = useQuery(api.agentsList.queryOptions())
  // 进件必选工作流（后端手搭管线清单）
  const workflows = useQuery(api.workflows.queryOptions())
  // 最近聊天会话（新的在前，100 条封顶）
  const chatSessions = useQuery(api.sessionsList.queryOptions({ kind: 'chat' }))

  const agents = (library.data?.agents ?? []).filter((a) => !a.archived)
  const [agentId, setAgentId] = useState<string | null>(null)
  useEffect(() => {
    if (!agentId && agents.length > 0) setAgentId(agents[0]!.id)
  }, [agents, agentId])

  // agentId → sessionId 的续聊映射（localStorage）：换 Agent 自动接上各自上次聊的会话
  const [sessionMap, setSessionMap] = useState<Record<string, string>>(loadSessionMap)
  const rememberSession = (aid: string, sid: string) => {
    setSessionMap(prev => {
      const next = { ...prev, [aid]: sid }
      saveSessionMap(next)
      return next
    })
  }

  const activeId = agentId ? sessionMap[agentId] ?? null : null
  // 存着的会话可能已被清掉：读一下详情，404 就从映射里摘掉（会话还在就接着聊）
  const activeGet = useQuery(api.sessionsGet.queryOptions({ id: activeId ?? '' }, { enabled: !!activeId, retry: false }))
  useEffect(() => {
    if (!activeId || !activeGet.isError) return
    if (toApiError(activeGet.error).status !== 404) return
    setSessionMap(prev => {
      const next: Record<string, string> = {}
      for (const [k, v] of Object.entries(prev)) if (v !== activeId) next[k] = v
      saveSessionMap(next)
      return next
    })
  }, [activeId, activeGet.isError, activeGet.error])

  // 冻结快照要 Agent 定义（创建那一刻冻结进会话）：建会话（新对话/首条消息）之前先拿到
  const agentDef = useQuery(api.agentsGet.queryOptions({ id: agentId ?? '' }, { enabled: !!agentId, retry: false }))
  // 对话流：先开实时流再补拉历史（规格 05「断线续传」），live=false 表示流断了
  const { events, live } = useSessionEvents(activeId, { history: true })
  // 一轮在不在跑：最后一条状态事件说了算（status_running 后没等到 status_idle＝还在跑）
  const turnRunning = useMemo(() => {
    let r = false
    for (const e of events) {
      if (e.name === 'session.status_running') r = true
      else if (e.name === 'session.status_idle') r = false
    }
    return r
  }, [events])

  const [q, setQ] = useState('')
  const [creating, setCreating] = useState(false)
  const [busy, setBusy] = useState(false)
  const [interrupting, setInterrupting] = useState(false)

  // 当前会话标题（详情里拿；空＝还没起名）——首条消息发出时顺手拿它当会话标题
  const sessionTitle = activeGet.data?.session.title ?? null

  const chatRows = chatSessions.data?.sessions ?? []
  // 会话条只列当前 Agent 的（建会话时 Agent 冻结进了快照，按快照对号）；新的在上
  const agentRows = chatRows.filter((r) => snapshotAgentId(r) === agentId)
  const agentName = agents.find((a) => a.id === agentId)?.name ?? t('page.ask.agent')

  // 建聊天会话（快照冻结 Agent 定义）：「新对话」按钮与首条消息共用
  const createChatSession = async (): Promise<string | null> => {
    if (!agentId || creating) return null
    const def = agentDef.data
    if (!def) return null
    setCreating(true)
    try {
      const r = await trpc.sessionsCreate.mutate({ kind: 'chat', snapshot: { agent: def.agent } })
      rememberSession(agentId, r.session.id)
      // 详情缓存直接播种（title 空＝待首条消息起名）；清单刷新让会话条马上出现
      qc.setQueryData(api.sessionsGet.queryOptions({ id: r.session.id }).queryKey, { session: r.session })
      void qc.invalidateQueries(api.sessionsList.pathFilter())
      return r.session.id
    } catch (e) {
      toast.error(toApiError(e).message)
      return null
    } finally {
      setCreating(false)
    }
  }

  const send = async () => {
    const text = q.trim()
    if (!text || !agentId || busy) return
    setBusy(true)
    try {
      const sid = activeId ?? (await createChatSession())
      if (!sid) return
      // 首条消息顺手起标题（＝首条用户消息截断）：标题还是空才起，不覆盖人起过的
      if (sessionTitle === '') {
        void trpc.sessionsUpdate.mutate({ id: sid, title: titleFrom(text) })
          .then(() => {
            void qc.invalidateQueries(api.sessionsList.pathFilter())
            void qc.invalidateQueries(api.sessionsGet.pathFilter())
          })
          .catch(() => { /* 起名失败不影响发消息 */ })
      }
      await sendSessionEvents(sid, [{ name: 'user.message', payload: { text } }])
      setQ('')
    } catch (e) {
      // 服务端拒收（409「要转向，先打断再发」等）：按服务端的话提示，输入框留着不吞字
      toast.error(t('page.ask.sendFailed', { message: toApiError(e).message }))
    } finally {
      setBusy(false)
    }
  }

  const interrupt = async () => {
    if (!activeId || interrupting) return
    setInterrupting(true)
    try {
      await sendSessionEvents(activeId, [{ name: 'user.interrupt', payload: {} }])
    } catch (e) {
      toast.error(t('page.ask.sendFailed', { message: toApiError(e).message }))
    } finally {
      setInterrupting(false)
    }
  }

  // 进件表单
  const [showFile, setShowFile] = useState(false)
  const [fileTitle, setFileTitle] = useState('')
  const [fileAccept, setFileAccept] = useState('')
  const [fileWorkflow, setFileWorkflow] = useState('')
  const [filing, setFiling] = useState(false)
  // 附带材料（可选）：每份「名称＋正文」各成一份产物；一行都没填=没附
  const [fileMaterials, setFileMaterials] = useState<IntakeMaterial[]>([emptyMaterial()])
  const fileMaterialProblems = intakeMaterialRowProblems(filledMaterials(fileMaterials), {
    unnamed: t('page.components.intake.rowUnnamed'),
    sheetName: t('page.components.intake.rowSheetName'),
    dup: (n) => t('page.components.intake.rowDup', { n }),
    empty: t('page.components.intake.rowEmpty'),
  })

  // 工作流选项：清单里每条流程（提单必选一条，没有「默认线」这一说了）
  const workflowItems = (workflows.data?.workflows ?? []).map((w) => ({ value: w.file, label: w.name }))
  const selectedWorkflow = (workflows.data?.workflows ?? []).find((w) => w.file === fileWorkflow)
  // 所选流程的文档（只为看有没有验收目标闸；选了流程才取）
  const wfDoc = useQuery(api.workflow.queryOptions({ name: fileWorkflow }, { enabled: !!fileWorkflow, retry: false }))
  const hasOutcomeGate = !!wfDoc.data?.nodes?.some((n) => n.type === OUTCOME_GATE)

  // —— 提单表单的验收目标区（丁档，2026-12-22）：交付要求／评分标准／修订上限（1–20，缺省 3）／评估者
  //    （库里的 Agent，缺省跟随最新、可钉当前版）。提单那一刻整份冻结进任务，之后改库不影响这张单。 ——
  const [outcomeOpen, setOutcomeOpen] = useState(false)
  const [outcomeDesc, setOutcomeDesc] = useState('')
  const [outcomeRubric, setOutcomeRubric] = useState('')
  const [outcomeMax, setOutcomeMax] = useState('3')
  const [outcomeEvaluator, setOutcomeEvaluator] = useState('')
  const [outcomePin, setOutcomePin] = useState<number | null>(null) // null=跟随最新
  // 没选评估者时缺省第一份没归档的；钉的版本对不上清单里那份的现状＝跟随最新（派生值，不开 effect）
  const outcomeEvaluatorId = outcomeEvaluator || agents[0]?.id || ''
  const evaluatorRow = agents.find((a) => a.id === outcomeEvaluatorId)
  const outcomePinValue = outcomePin !== null && evaluatorRow?.version === outcomePin ? outcomePin : null
  const outcomeMaxValue = Number(outcomeMax)
  const outcomeMaxValid = Number.isInteger(outcomeMaxValue) && outcomeMaxValue >= 1 && outcomeMaxValue <= 20
  const outcomeReady = !hasOutcomeGate || !outcomeOpen || (!!outcomeDesc.trim() && !!outcomeRubric.trim() && !!outcomeEvaluatorId && outcomeMaxValid)
  /** 打开对话框（或提单成功）时把验收目标区回到初始 */
  const resetOutcomeForm = () => {
    setOutcomeOpen(false)
    setOutcomeDesc('')
    setOutcomeRubric('')
    setOutcomeMax('3')
    setOutcomeEvaluator('')
    setOutcomePin(null)
  }
  // 清单到了还没有选中项就默认第一条（对话框一打开就有的选；不改人不满意的手选）
  useEffect(() => {
    if (!fileWorkflow && workflowItems.length > 0) setFileWorkflow(workflowItems[0]!.value)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- workflowItems 每次渲染都是新数组，认 fileWorkflow 与清单长度即可
  }, [fileWorkflow, workflowItems.length])

  const file = async () => {
    if (!fileTitle.trim() || !fileAccept.trim() || !fileWorkflow || filing || fileMaterialProblems.some(Boolean) || !outcomeReady) return
    setFiling(true)
    try {
      const materials = filledMaterials(fileMaterials)
      // 验收目标（丁档）：区开着且填齐了才随单带上（提单那一刻在服务端冻结评估者）
      const outcome = hasOutcomeGate && outcomeOpen && outcomeReady
        ? {
            description: outcomeDesc.trim(),
            rubric: outcomeRubric.trim(),
            ...(outcomeMaxValue !== 3 ? { maxIterations: outcomeMaxValue } : {}),
            evaluator: { id: outcomeEvaluatorId, ...(outcomePinValue !== null ? { version: outcomePinValue } : {}) },
          }
        : undefined
      const r = await trpc.fileTask.mutate({
        title: fileTitle.trim(),
        acceptanceCriteria: fileAccept.trim(),
        workflow: fileWorkflow,
        ...(materials.length ? { materials } : {}),
        ...(outcome ? { outcome } : {}),
      })
      const wfName = selectedWorkflow?.name
      toast.success(
        vt('page.ask.filedToast', { id: r.filed.slice(0, 8), title: r.title }) +
          (wfName ? ` · ${vt('page.ask.filedWorkflow', { name: wfName })}` : ''),
      )
      setShowFile(false)
      setFileTitle('')
      setFileAccept('')
      setFileWorkflow('')
      setFileMaterials([emptyMaterial()])
      resetOutcomeForm()
    } catch (e) {
      toast.error(toApiError(e).message)
    }
    setFiling(false)
  }

  // 选项文案：名字（id · 行为档非自主时标注）
  const optionLabel = (a: LibraryAgent) =>
    a.mode && a.mode !== 'auto' ? `${a.name}（${a.id} · ${a.mode}）` : `${a.name}（${a.id}）`

  return (
    <div className="space-y-4">
      <Toaster />
      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('page.ask.title')}</CardTitle>
          <div className="col-start-2 flex justify-end gap-2">
            <Button
              size="sm"
              variant="outline"
              data-testid="chat-new"
              disabled={!agentId || !agentDef.data || creating}
              onClick={() => void createChatSession()}
            >
              {t('page.ask.newChat')}
            </Button>
            <Button size="sm" variant="outline" onClick={() => { resetOutcomeForm(); setShowFile(true) }}>
              {t('page.ask.fileBtn')}
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          {library.isPending && <Skeleton className="h-9 w-96" />}
          {library.isError && (
            <Badge variant="destructive">
              {library.error instanceof Error ? library.error.message : String(library.error)}
            </Badge>
          )}
          {agents.length > 0 && (
            <div className="flex items-center gap-2">
              <Badge variant="secondary">{t('page.ask.askWho')}</Badge>
              <Select
                value={agentId}
                onValueChange={(v) => v && setAgentId(String(v))}
                items={agents.map((a) => ({ value: a.id, label: optionLabel(a) }))}
              >
                <SelectTrigger className="w-full max-w-[340px]">
                  <SelectValue placeholder={t('page.ask.pickAgent')} />
                </SelectTrigger>
                <SelectContent>
                  {agents.map((a) => (
                    <SelectItem key={a.id} value={a.id}>
                      {optionLabel(a)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
          {agentRows.length > 0 && (
            <div className="flex items-start gap-2">
              <Badge variant="secondary">{t('page.ask.conversations')}</Badge>
              <div
                data-testid="chat-sessions"
                className="flex max-h-24 flex-1 flex-wrap content-start gap-1.5 overflow-y-auto"
              >
                {agentRows.map((row) => {
                  const current = row.id === activeId
                  return (
                    <button
                      key={row.id}
                      type="button"
                      onClick={() => { if (agentId) rememberSession(agentId, row.id) }}
                      className={cn(
                        'max-w-[240px] truncate rounded-md border px-2 py-1 text-xs',
                        current
                          ? 'border-primary bg-primary/10 text-foreground'
                          : 'text-muted-foreground hover:bg-muted',
                      )}
                    >
                      {row.title || t('page.ask.untitled')}
                      <span className="ml-1.5 opacity-70">{fmtTime(String(row.updated_at), i18n.language)}</span>
                    </button>
                  )
                })}
              </div>
            </div>
          )}
          <ChatTranscript key={activeId ?? 'none'} events={events} live={activeId ? live : true} agentName={agentName} />
          <div className="space-y-1.5" data-testid="chat-composer">
            {turnRunning && (
              <p className="text-xs text-muted-foreground">{t('page.ask.steerHint')}</p>
            )}
            <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
              <Textarea
                value={q}
                onChange={(e) => setQ(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault()
                    void send()
                  }
                }}
                placeholder={turnRunning ? t('page.ask.addInstructionsPh') : t('page.ask.inputPh')}
                rows={2}
                className="max-h-48 min-h-10 flex-1"
              />
              <div className="flex gap-2">
                {turnRunning && (
                  <Button
                    variant="destructive"
                    data-testid="chat-interrupt"
                    disabled={!activeId || interrupting}
                    onClick={() => void interrupt()}
                  >
                    {t('page.ask.interrupt')}
                  </Button>
                )}
                <Button
                  data-testid="chat-send"
                  disabled={!q.trim() || busy || creating || !agentId || (!activeId && !agentDef.data)}
                  onClick={() => void send()}
                >
                  {busy ? '…' : t('page.ask.send')}
                </Button>
              </div>
            </div>
          </div>
        </CardContent>
      </Card>

      <Dialog open={showFile} onOpenChange={setShowFile}>
        <DialogContent className="sm:max-w-[560px]">
          <DialogHeader>
            <DialogTitle>{t('page.ask.fileModalTitle')}</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="ask-file-title">{t('page.ask.fileTitleLabel')}</Label>
              <Input
                id="ask-file-title"
                value={fileTitle}
                onChange={(e) => setFileTitle(e.target.value)}
                placeholder={t('page.ask.fileTitlePh')}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="ask-file-accept">{t('page.ask.fileAcceptLabel')}</Label>
              <Textarea
                id="ask-file-accept"
                rows={6}
                value={fileAccept}
                onChange={(e) => setFileAccept(e.target.value)}
                placeholder={t('page.ask.fileAcceptPh')}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="ask-file-workflow">{t('page.ask.workflowLabel')}</Label>
              <Select
                value={fileWorkflow || null}
                onValueChange={(v) => v && setFileWorkflow(String(v))}
                items={workflowItems}
              >
                <SelectTrigger id="ask-file-workflow" className="w-full">
                  <SelectValue placeholder={t('page.ask.workflowNeedPick')} />
                </SelectTrigger>
                <SelectContent>
                  {workflowItems.map((w) => (
                    <SelectItem key={w.value} value={w.value}>
                      {w.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {selectedWorkflow?.description && (
                <p className="text-[13px] text-muted-foreground">
                  {selectedWorkflow.description}
                </p>
              )}
            </div>
            <MaterialsEditor materials={fileMaterials} onChange={setFileMaterials} testId="ask-file-materials" />
            {/* 验收目标（丁档）：所选流程里有验收目标闸才出——可折叠，展开后交付要求／评分标准／修订上限／评估者 */}
            {hasOutcomeGate && (
              <div className="flex flex-col gap-2.5" data-testid="ask-file-outcome">
                <button
                  type="button"
                  className="flex items-center gap-1.5 text-left text-[13px] font-medium"
                  onClick={() => setOutcomeOpen((v) => !v)}
                >
                  <ChevronDown className={`size-3.5 shrink-0 text-muted-foreground transition-transform ${outcomeOpen ? 'rotate-180' : ''}`} />
                  {t('page.flow.outcomeSectionOptional')}
                </button>
                {outcomeOpen && (
                  <div className="flex flex-col gap-2.5 rounded-md border border-border p-2.5">
                    <p className="text-xs leading-5 text-muted-foreground">{t('page.flow.outcomeSectionToggle')}</p>
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor="ask-file-outcome-desc">{t('page.flow.outcomeDescLabel')}</Label>
                      <Textarea
                        id="ask-file-outcome-desc"
                        className="min-h-16 text-sm"
                        value={outcomeDesc}
                        placeholder={t('page.flow.outcomeDescPh')}
                        onChange={(e) => setOutcomeDesc(e.target.value)}
                      />
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor="ask-file-outcome-rubric">{t('page.flow.outcomeRubricLabel')}</Label>
                      <Textarea
                        id="ask-file-outcome-rubric"
                        className="min-h-16 text-sm"
                        value={outcomeRubric}
                        placeholder={t('page.flow.outcomeRubricPh')}
                        onChange={(e) => setOutcomeRubric(e.target.value)}
                      />
                    </div>
                    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-[130px_1fr]">
                      <div className="flex flex-col gap-1.5">
                        <Label htmlFor="ask-file-outcome-max">{t('page.flow.outcomeMaxLabel')}</Label>
                        <Input
                          id="ask-file-outcome-max"
                          type="number"
                          min={1}
                          max={20}
                          value={outcomeMax}
                          onChange={(e) => setOutcomeMax(e.target.value)}
                          aria-invalid={!outcomeMaxValid}
                        />
                      </div>
                      <div className="flex flex-col gap-1.5">
                        <Label htmlFor="ask-file-outcome-evaluator">{t('page.flow.outcomeEvaluatorLabel')}</Label>
                        <Select
                          items={agents.map((a) => ({ value: a.id, label: `${a.name}（${a.id} · v${a.version}）` }))}
                          value={outcomeEvaluatorId || null}
                          onValueChange={(v) => { setOutcomeEvaluator(String(v ?? '')); setOutcomePin(null) }}
                        >
                          <SelectTrigger id="ask-file-outcome-evaluator" className="w-full">
                            <SelectValue placeholder={t('page.ask.pickAgent')} />
                          </SelectTrigger>
                          <SelectContent>
                            {agents.map((a) => (
                              <SelectItem key={a.id} value={a.id}>
                                {`${a.name}（${a.id} · v${a.version}）`}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                    </div>
                    {!outcomeMaxValid && <p className="text-xs text-destructive">{vt('page.flow.outcomeMaxHint')}</p>}
                    {evaluatorRow?.version ? (
                      <div className="flex flex-col gap-1.5">
                        <Label htmlFor="ask-file-outcome-pin">{t('page.flow.agentVersionLabel')}</Label>
                        <Select
                          items={[
                            { value: 'latest', label: t('page.flow.agentVersionFollow') },
                            { value: String(evaluatorRow.version), label: vt('page.flow.agentVersionPin', { n: evaluatorRow.version }) },
                          ]}
                          value={outcomePinValue === null ? 'latest' : String(outcomePinValue)}
                          onValueChange={(v) => setOutcomePin(v === 'latest' || v === null ? null : Number(v))}
                        >
                          <SelectTrigger id="ask-file-outcome-pin" className="w-full">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="latest">{t('page.flow.agentVersionFollow')}</SelectItem>
                            <SelectItem value={String(evaluatorRow.version)}>{vt('page.flow.agentVersionPin', { n: evaluatorRow.version })}</SelectItem>
                          </SelectContent>
                        </Select>
                        <p className="text-xs leading-5 text-muted-foreground">{t('page.flow.outcomeEvaluatorHint')}</p>
                      </div>
                    ) : null}
                    {agents.length === 0 && <p className="text-xs leading-5 text-muted-foreground">{t('page.flow.outcomeEvaluatorEmpty')}</p>}
                  </div>
                )}
              </div>
            )}
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setShowFile(false)}>
                {t('page.ask.cancel')}
              </Button>
              <Button
                disabled={!fileTitle.trim() || !fileAccept.trim() || !fileWorkflow || filing || fileMaterialProblems.some(Boolean) || !outcomeReady}
                onClick={() => void file()}
              >
                {t('page.ask.fileConfirm')}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}

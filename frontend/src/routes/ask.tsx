// 问 Agent 页（React 版）：选库里的某份 Agent 直接问——多轮消息列表（客户端历史，无服务端会话——YAGNI）。
// 问谁带谁的定义（模型/人设/执行器，后端按 Agent 库解析）；进件走直表单（标题+硬验收标准+点名流程）。
import { useEffect, useRef, useState } from 'react'
import { createFileRoute } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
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
import { toApiError } from '@/lib/api'
import { trpc, useTRPC, type Outputs } from '@/lib/trpc'

export const Route = createFileRoute('/ask')({
  component: () => <AskPage />,
})

type LibraryAgent = Outputs['agentsList']['agents'][number]

interface ChatMsg {
  role: 'user' | 'agent'
  text: string
}

function AskPage() {
  const { t } = useTranslation()
  const vt = useVt()
  const api = useTRPC()
  // Agent 库清单：只问没归档的（归档=只读留档，不再接客）
  const library = useQuery(api.agentsList.queryOptions())
  // 进件必选工作流（后端手搭管线清单）
  const workflows = useQuery(api.workflows.queryOptions())

  const agents = (library.data?.agents ?? []).filter((a) => !a.archived)
  const [agentId, setAgentId] = useState<string | null>(null)
  useEffect(() => {
    if (!agentId && agents.length > 0) setAgentId(agents[0]!.id)
  }, [agents, agentId])

  const [q, setQ] = useState('')
  const [messages, setMessages] = useState<ChatMsg[]>([])
  const [loading, setLoading] = useState(false)
  const listEl = useRef<HTMLDivElement | null>(null)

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
  // 清单到了还没有选中项就默认第一条（对话框一打开就有的选；不改人不满意的手选）
  useEffect(() => {
    if (!fileWorkflow && workflowItems.length > 0) setFileWorkflow(workflowItems[0]!.value)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- workflowItems 每次渲染都是新数组，认 fileWorkflow 与清单长度即可
  }, [fileWorkflow, workflowItems.length])

  useEffect(() => {
    listEl.current?.scrollTo({ top: listEl.current.scrollHeight })
  }, [messages, loading])

  const send = async () => {
    if (!q.trim() || !agentId || loading) return
    const question = q.trim()
    setMessages((prev) => [...prev, { role: 'user', text: question }])
    setQ('')
    setLoading(true)
    const agent = agents.find((a) => a.id === agentId)
    try {
      const r = await trpc.ask.mutate({ q: question, agentId })
      setMessages((prev) => [
        ...prev,
        {
          role: 'agent',
          text: `${vt('page.ask.agentReply', { name: agent?.name ?? agentId })}\n${r.answer}`,
        },
      ])
    } catch (e) {
      setMessages((prev) => [
        ...prev,
        { role: 'agent', text: `⚠ ${toApiError(e).message}` },
      ])
    }
    setLoading(false)
  }

  const file = async () => {
    if (!fileTitle.trim() || !fileAccept.trim() || !fileWorkflow || filing || fileMaterialProblems.some(Boolean)) return
    setFiling(true)
    try {
      const materials = filledMaterials(fileMaterials)
      const r = await trpc.fileTask.mutate({
        title: fileTitle.trim(),
        acceptanceCriteria: fileAccept.trim(),
        workflow: fileWorkflow,
        ...(materials.length ? { materials } : {}),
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
          <Button size="sm" variant="outline" className="col-start-2" onClick={() => setShowFile(true)}>
            {t('page.ask.fileBtn')}
          </Button>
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
          <div
            ref={listEl}
            className="h-[420px] overflow-y-auto rounded-md border bg-muted/30 p-3"
          >
            {messages.length === 0 && (
              <p className="text-sm text-muted-foreground">{t('page.ask.emptyHint')}</p>
            )}
            {messages.map((m, i) => (
              <div key={i} className="mb-2.5">
                <Badge variant={m.role === 'user' ? 'default' : 'secondary'}>
                  {m.role === 'user' ? t('page.ask.you') : t('page.ask.agent')}
                </Badge>
                <div
                  className={`mt-1 ml-1.5 rounded-md px-2.5 py-2 text-sm whitespace-pre-wrap ${
                    m.role === 'user' ? 'bg-primary/10' : 'bg-secondary'
                  }`}
                >
                  {m.text}
                </div>
              </div>
            ))}
            {loading && (
              <span className="inline-block size-4 animate-spin rounded-full border-2 border-muted-foreground border-t-transparent" />
            )}
          </div>
          <div className="flex gap-2">
            <Input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void send()
              }}
              placeholder={t('page.ask.inputPh')}
              className="max-w-[560px]"
            />
            <Button disabled={!agentId || loading} onClick={() => void send()}>
              {loading ? '…' : t('page.ask.send')}
            </Button>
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
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setShowFile(false)}>
                {t('page.ask.cancel')}
              </Button>
              <Button
                disabled={!fileTitle.trim() || !fileAccept.trim() || !fileWorkflow || filing || fileMaterialProblems.some(Boolean)}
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

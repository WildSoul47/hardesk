// 对话页（M12 React 版）：选卡直接问——多轮消息列表（客户端历史，无服务端会话——YAGNI）。
// 问谁带谁的上下文（后端 askContextFor）：PM 带看板、评审带打回意见、实现者带反馈线。
// 进件走直表单（标题+硬验收标准，人写人负责）。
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
import { j } from '@/lib/api'

export const Route = createFileRoute('/ask')({
  component: () => <AskPage />,
})

interface AgentCard {
  slug: string
  name: string
  role: string
  skills?: (string | { identifier: string; mode?: string })[] | null
  mode?: 'auto' | 'plan' | 'ask' | 'implement' | null
}

interface ChatMsg {
  role: 'user' | 'agent'
  text: string
}

/** GET /api/workflows → workflows[]（file=去 .json 的文件名；name/description 人话） */
interface WorkflowInfo {
  file: string
  name: string
  description: string
}

function AskPage() {
  const { t } = useTranslation()
  const vt = useVt()
  const agents = useQuery({
    queryKey: ['agents'],
    queryFn: () => j<AgentCard[]>('/api/agents'),
  })
  // 进件可选工作流（后端手搭管线列表；['workflows'] 键供其他页复用缓存）
  const workflows = useQuery({
    queryKey: ['workflows'],
    queryFn: () => j<{ workflows: WorkflowInfo[]; default: string }>('/api/workflows'),
  })

  const cards = agents.data ?? []
  const [slug, setSlug] = useState<string | null>(null)
  useEffect(() => {
    if (!slug && cards.length > 0) {
      const pm = cards.find((c) => c.role === 'pm') ?? cards[0]
      setSlug(pm.slug)
    }
  }, [cards, slug])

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

  // 工作流选项：首项默认开发线（value=''→POST 不带 workflow），其余=非 dev 的手搭管线
  const workflowItems = [
    { value: '', label: t('page.ask.workflowDefault') },
    ...(workflows.data?.workflows ?? [])
      .filter((w) => w.file !== 'dev')
      .map((w) => ({ value: w.file, label: w.name })),
  ]
  const selectedWorkflow = (workflows.data?.workflows ?? []).find((w) => w.file === fileWorkflow)

  useEffect(() => {
    listEl.current?.scrollTo({ top: listEl.current.scrollHeight })
  }, [messages, loading])

  const send = async () => {
    if (!q.trim() || !slug || loading) return
    const question = q.trim()
    setMessages((prev) => [...prev, { role: 'user', text: question }])
    setQ('')
    setLoading(true)
    const card = cards.find((c) => c.slug === slug)
    try {
      const r = await j<{ answer: string }>('/api/ask', {
        method: 'POST',
        body: JSON.stringify({ q: question, slug }),
      })
      setMessages((prev) => [
        ...prev,
        {
          role: 'agent',
          text: `${vt('page.ask.agentReply', { name: card?.name ?? slug, role: card?.role ?? '' })}\n${r.answer}`,
        },
      ])
    } catch (e) {
      setMessages((prev) => [
        ...prev,
        { role: 'agent', text: `⚠ ${e instanceof Error ? e.message : String(e)}` },
      ])
    }
    setLoading(false)
  }

  const file = async () => {
    if (!fileTitle.trim() || !fileAccept.trim() || filing || fileMaterialProblems.some(Boolean)) return
    setFiling(true)
    try {
      const materials = filledMaterials(fileMaterials)
      const r = await j<{ filed: string; title: string }>('/api/tasks', {
        method: 'POST',
        body: JSON.stringify({
          title: fileTitle.trim(),
          acceptanceCriteria: fileAccept.trim(),
          // 选了手搭管线才带 workflow；空串=默认开发线（不带字段）
          ...(fileWorkflow ? { workflow: fileWorkflow } : {}),
          ...(materials.length ? { materials } : {}),
        }),
      })
      const wfName = selectedWorkflow?.name
      toast.success(
        vt('page.ask.filedToast', { id: r.filed.slice(0, 8), title: r.title }) +
          (fileWorkflow && wfName
            ? ` · ${vt('page.ask.filedWorkflow', { name: wfName })}`
            : ''),
      )
      setShowFile(false)
      setFileTitle('')
      setFileAccept('')
      setFileWorkflow('')
      setFileMaterials([emptyMaterial()])
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e))
    }
    setFiling(false)
  }

  // 选项文案随语言即时重译（与 Vue options computed 同构）
  const optionLabel = (c: AgentCard) => {
    const skills = (c.skills ?? [])
      .map((s) => (typeof s === 'string' ? s : s.identifier))
      .join(',')
    const mode =
      c.mode && c.mode !== 'auto'
        ? c.mode === 'plan'
          ? t('page.ask.optModePlan')
          : c.mode === 'ask'
            ? t('page.ask.optModeAsk')
            : t('page.ask.optModeImplement')
        : ''
    const skillSuffix = skills ? vt('page.ask.optSkills', { list: skills }) : ''
    return `${c.name}（${c.slug}${mode}${skillSuffix}）`
  }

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
          {agents.isPending && <Skeleton className="h-9 w-96" />}
          {agents.isError && (
            <Badge variant="destructive">
              {agents.error instanceof Error ? agents.error.message : String(agents.error)}
            </Badge>
          )}
          {cards.length > 0 && (
            <div className="flex items-center gap-2">
              <Badge variant="secondary">{t('page.ask.askWho')}</Badge>
              <Select
                value={slug}
                onValueChange={(v) => v && setSlug(String(v))}
                items={cards.map((c) => ({ value: c.slug, label: optionLabel(c) }))}
              >
                <SelectTrigger className="w-full max-w-[340px]">
                  <SelectValue placeholder={t('page.ask.pickCard')} />
                </SelectTrigger>
                <SelectContent>
                  {cards.map((c) => (
                    <SelectItem key={c.slug} value={c.slug}>
                      {optionLabel(c)}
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
                  {m.role === 'user' ? t('page.ask.you') : t('page.ask.card')}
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
            <Button disabled={!slug || loading} onClick={() => void send()}>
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
                value={fileWorkflow}
                onValueChange={(v) => setFileWorkflow(String(v ?? ''))}
                items={workflowItems}
              >
                <SelectTrigger id="ask-file-workflow" className="w-full">
                  <SelectValue placeholder={t('page.ask.workflowDefault')} />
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
                disabled={!fileTitle.trim() || !fileAccept.trim() || filing || fileMaterialProblems.some(Boolean)}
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

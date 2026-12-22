// Agent 库页（批 1 UI）：带版本的 Agent 清单（点卡片进编辑）＋新建＋归档＋版本历史；
// 损坏文件单列一条横幅（清单里看不到它们，界面上看得见、修得了）。
// 数据面走 tRPC agentsList / agentsGet / agentsSave / agentsArchive / agentsVersions；
// 保存＝补丁（省略的不动、写的整体替换、metadata 按键合并）＋expectedVersion 防覆盖（409 给「刷新重试」）。
// 表单本体在 components/agents/agent-fields.tsx（批 2 的画布节点浮层复用）；选项清单与 MCP 登记
// 抽在 components/agents/use-agent-options.ts、mcp-register-dialog.tsx（批 2 起两处共用）。
import { useState } from 'react'
import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { History, Loader2, Plus } from 'lucide-react'
import { toast } from 'sonner'
import {
  AGENT_ID_PATTERN,
  AGENT_ID_RULE,
  type AgentDefinition,
  type AgentMode,
} from '@shared/schemas/agentDef'
import type { AgentPatchInput } from '@shared/schemas/agentDefinition'
import { AgentFields } from '@/components/agents/agent-fields'
import { McpRegisterDialog } from '@/components/agents/mcp-register-dialog'
import { EvalPanel, type EvalTarget } from '@/components/agents/eval-panel'
import { defaultModelIdOf, useAgentOptions } from '@/components/agents/use-agent-options'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardAction, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { Toaster } from '@/components/ui/sonner'
import { toApiError } from '@/lib/api'
import { trpc, useTRPC } from '@/lib/trpc'
import { useAuth } from '@/lib/auth'
import { cn } from 'cn'

export const Route = createFileRoute('/agents')({
  component: () => <AgentsPage />,
})

/** 编辑态托架：正在编辑哪个 id（草稿与版本都是派生态，见下） */
interface EditSession { id: string }

function AgentsPage() {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const api = useTRPC()
  const navigate = useNavigate()
  const { isAdmin } = useAuth()

  // ===== 清单与选项数据面 =====
  const listRes = useQuery(api.agentsList.queryOptions())
  // 选项清单（执行器/技能/MCP/记忆库）的取数与拼装抽在 useAgentOptions——画布节点浮层用的是同一份
  const { harnessOptions, skillOptions, mcpOptions, memoryStores, harnessReady, hasProviderModel } = useAgentOptions()

  const agents = listRes.data?.agents ?? []
  const broken = listRes.data?.broken ?? []

  // ===== 编辑弹窗 =====
  const [edit, setEdit] = useState<EditSession | null>(null)
  // 草稿：null＝跟库里的那份（getRes.data，加载回来或冲突刷新后都跟）；一动键就落地到本地
  const [draft, setDraft] = useState<AgentDefinition | null>(null)
  // 保存成功后落地的版本（＝下次保存的 expectedVersion）；null＝跟 getRes（还没改过）
  const [savedVersion, setSavedVersion] = useState<number | null>(null)
  const [conflictMsg, setConflictMsg] = useState<string | null>(null)
  const [saveErrors, setSaveErrors] = useState<string[]>([])
  const [showVersions, setShowVersions] = useState(false)
  const [openVersion, setOpenVersion] = useState<number | null>(null)
  const [confirmArchive, setConfirmArchive] = useState(false)
  // 评测面板：从卡片上的「评测」入口打开（对哪份 Agent 做评测/自迭代/草稿）
  const [evalFor, setEvalFor] = useState<EvalTarget | null>(null)

  const getRes = useQuery(
    api.agentsGet.queryOptions({ id: edit?.id ?? '' }, { enabled: edit !== null, staleTime: Infinity, retry: 0 }),
  )
  const currentDraft = draft ?? getRes.data?.agent ?? null
  const expectedVersion = savedVersion ?? getRes.data?.agent.version

  const openEdit = (id: string) => {
    setDraft(null)
    setSavedVersion(null)
    setConflictMsg(null)
    setSaveErrors([])
    setShowVersions(false)
    setOpenVersion(null)
    setConfirmArchive(false)
    setEdit({ id })
  }
  const closeEdit = () => setEdit(null)
  /** 冲突后的「刷新到最新版」：丢掉本地草稿跟回库里，横幅一并清掉 */
  const reloadEdit = () => {
    setDraft(null)
    setSavedVersion(null)
    setConflictMsg(null)
    setSaveErrors([])
    void getRes.refetch()
  }

  const editSave = useMutation({
    mutationFn: (input: { agent: AgentPatchInput; expectedVersion?: number }) => trpc.agentsSave.mutate(input),
    onSuccess: (res, vars) => {
      setSaveErrors([])
      setConflictMsg(null)
      if (res.agent.version === vars.expectedVersion) toast.info(t('page.agents.edit.noChangeToast'))
      else toast.success(t('page.agents.edit.savedToast', { id: res.agent.id, n: res.agent.version }))
      setDraft(res.agent)
      setSavedVersion(res.agent.version)
      void qc.invalidateQueries(api.agentsList.pathFilter())
      void qc.invalidateQueries(api.agentsGet.pathFilter())
      void qc.invalidateQueries(api.agentsVersions.pathFilter())
    },
    onError: e => {
      const err = toApiError(e)
      setSaveErrors(err.errors.length ? err.errors : [err.message])
      if (err.code === 'version_conflict') setConflictMsg(err.message)
      toast.error(err.message)
    },
  })

  const archiveMutation = useMutation({
    mutationFn: (id: string) => trpc.agentsArchive.mutate({ id }),
    onSuccess: (_res, id) => {
      toast.success(t('page.agents.edit.archivedToast', { id }))
      setConfirmArchive(false)
      void qc.invalidateQueries(api.agentsList.pathFilter())
      // 编辑弹窗里的归档态（archived 徽标/按钮）随 agentsGet 重取刷新
      void qc.invalidateQueries(api.agentsGet.pathFilter())
    },
    onError: e => toast.error(toApiError(e).message),
  })

  const versionsRes = useQuery(
    api.agentsVersions.queryOptions({ id: edit?.id ?? '' }, { enabled: edit !== null && showVersions, retry: 0 }),
  )

  // ===== 新建弹窗 =====
  const [createOpen, setCreateOpen] = useState(false)
  const [createId, setCreateId] = useState('')
  const [createDraft, setCreateDraft] = useState<AgentDefinition | null>(null)
  const [createErrors, setCreateErrors] = useState<string[]>([])

  const defaultModelId = () => defaultModelIdOf(harnessOptions)
  const openCreate = () => {
    setCreateId('')
    setCreateErrors([])
    setCreateDraft({
      id: '',
      name: '',
      description: '',
      metadata: {},
      model: { id: defaultModelId(), params: {} },
      harness: 'pi',
      mode: 'auto',
      tools: [],
      system: '',
      skills: [],
      memory: [],
      limits: {},
      version: 1,
    })
    setCreateOpen(true)
  }
  const createIdOk = AGENT_ID_PATTERN.test(createId.trim())

  const createMutation = useMutation({
    mutationFn: (agent: AgentPatchInput) => trpc.agentsSave.mutate({ agent }),
    onSuccess: res => {
      toast.success(t('page.agents.create.createdToast', { id: res.agent.id, n: res.agent.version }))
      setCreateOpen(false)
      setCreateDraft(null)
      void qc.invalidateQueries(api.agentsList.pathFilter())
    },
    onError: e => {
      const err = toApiError(e)
      setCreateErrors(err.errors.length ? err.errors : [err.message])
      toast.error(err.message)
    },
  })

  // ===== 「添加 MCP」当场登记（编辑/新建两处共用一张小表单——McpRegisterDialog，登记成功即选中） =====
  const [mcpOpen, setMcpOpen] = useState(false)
  const [mcpTarget, setMcpTarget] = useState<'edit' | 'create'>('edit')
  const openMcp = (target: 'edit' | 'create') => {
    setMcpTarget(target)
    setMcpOpen(true)
  }
  const mcpCreated = (id: string) => {
    // 当场选中：挂到发起方那份草稿上（编辑草稿还没落地时取 query 里的库版）
    if (mcpTarget === 'edit' && currentDraft) setDraft({ ...currentDraft, tools: [...currentDraft.tools, { type: 'mcp', server: id, configs: [] }] })
    if (mcpTarget === 'create' && createDraft) setCreateDraft({ ...createDraft, tools: [...createDraft.tools, { type: 'mcp', server: id, configs: [] }] })
  }

  const modeLabels: Record<AgentMode, string> = {
    auto: t('page.agents.card.modeAuto'),
    plan: t('page.agents.card.modePlan'),
    ask: t('page.agents.card.modeAsk'),
    implement: t('page.agents.card.modeImplement'),
  }
  const harnessNameOf = (name: string) => harnessOptions.find(h => h.name === name)?.displayName ?? name
  const loading = listRes.isPending

  /** 草稿 → 保存补丁：id/version 不进补丁（version 是库管的）。metadata/params 的值全程只可能是
   *  JSON 值（读进来就是 JSON；键值行要么 JSON.parse 要么存字符串），这里收窄成补丁要的 JSON 形状 */
  const patchOf = (d: AgentDefinition, id: string): AgentPatchInput => {
    const { version: _version, id: _draftId, ...rest } = d
    return {
      ...rest,
      id,
      metadata: rest.metadata as AgentPatchInput['metadata'],
      tools: rest.tools as AgentPatchInput['tools'], // 自定义工具的 input_schema 同理：定义里是 unknown 值，补丁要 JSON 值
      model: {
        id: rest.model.id,
        ...(rest.model.effort !== undefined ? { effort: rest.model.effort } : {}),
        params: rest.model.params as NonNullable<AgentPatchInput['model']>['params'],
      },
    }
  }

  const errorList = (errors: string[]) =>
    errors.length > 0 && (
      <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/5 p-2.5">
        <p className="text-xs font-medium text-destructive">{t('page.agents.edit.errorsTitle')}</p>
        <ul className="mt-1 list-disc space-y-0.5 pl-4">
          {errors.map((m, i) => (
            <li key={i} className="text-xs leading-5 text-destructive">{m}</li>
          ))}
        </ul>
      </div>
    )

  return (
    <div className="flex flex-col gap-4">
      <Toaster position="top-center" />

      <Card className="py-0">
        <CardHeader className="border-b! py-4">
          <CardTitle className="text-base">{t('page.agents.title')}</CardTitle>
          <CardAction className="flex items-center gap-2">
            <span className="text-xs text-muted-foreground">{t('page.agents.clickHint')}</span>
            <Button size="sm" onClick={openCreate}>
              <Plus />
              {t('page.agents.newAgent')}
            </Button>
          </CardAction>
        </CardHeader>
        <CardContent className="flex flex-col gap-4 py-4">
          {broken.length > 0 && (
            <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/5 p-3">
              <p className="text-[13px] font-medium text-destructive">{t('page.agents.brokenTitle')}</p>
              <ul className="mt-1.5 space-y-1">
                {broken.map(b => (
                  <li key={b.file} className="text-xs leading-5">
                    <span className="font-mono">{b.file}</span> — {b.error}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {loading ? (
            <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
              {Array.from({ length: 6 }, (_, i) => (
                <Skeleton key={i} className="h-32" />
              ))}
            </div>
          ) : agents.length === 0 && broken.length === 0 ? (
            <div className="rounded-xl border border-dashed px-5 py-12 text-center">
              <p className="mx-auto max-w-md text-sm text-muted-foreground">
                {harnessReady && !hasProviderModel ? t('page.agents.emptyNoProvider') : t('page.agents.empty')}
              </p>
              {harnessReady && !hasProviderModel && (
                <Button size="sm" variant="outline" className="mt-3" onClick={() => void navigate({ to: '/settings' })}>
                  {t('page.agents.emptyNoProviderLink')}
                </Button>
              )}
            </div>
          ) : (
            <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
              {agents.map(a => (
                <Card
                  key={a.id}
                  size="sm"
                  role="button"
                  tabIndex={0}
                  aria-label={a.name}
                  onClick={() => openEdit(a.id)}
                  onKeyDown={e => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      openEdit(a.id)
                    }
                  }}
                  className="cursor-pointer border-l-[3px] border-l-primary py-0 transition-shadow hover:shadow-md focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
                >
                  <CardHeader className="border-b! py-3">
                    <CardTitle className="flex min-w-0 flex-wrap items-center gap-1.5 text-sm font-semibold">
                      <span className="truncate">{a.name}</span>
                      <Badge variant="secondary" className="font-mono text-[10px] font-normal">{a.id}</Badge>
                      {a.archived && <Badge variant="destructive" className="text-[10px]">{t('page.agents.card.archived')}</Badge>}
                    </CardTitle>
                  </CardHeader>
                  <CardContent className="grid gap-1.5 py-3">
                    <p className="m-0 line-clamp-2 text-[11px] leading-snug text-muted-foreground">
                      {a.description || t('page.agents.card.noDesc')}
                    </p>
                    <div className="flex flex-wrap items-center gap-1">
                      <Badge variant="secondary" className="text-[10px]">
                        {a.model.id}{a.model.effort ? ` · ${a.model.effort}` : ''}
                      </Badge>
                      <Badge variant="outline" className="text-[10px]">{harnessNameOf(a.harness)}</Badge>
                      <Badge variant="outline" className="border-amber-500/40 bg-amber-500/10 text-[10px] text-amber-700 dark:text-amber-400">
                        {modeLabels[a.mode] ?? a.mode}
                      </Badge>
                      <Badge variant="outline" className="text-[10px] text-muted-foreground">
                        {t('page.agents.card.version', { n: a.version })}
                      </Badge>
                      <span className="flex-1" />
                      <Button
                        size="xs"
                        variant="outline"
                        aria-label={`${t('page.agents.evalEntry')} · ${a.name}`}
                        onClick={e => {
                          e.stopPropagation()
                          setEvalFor({ id: a.id, name: a.name, version: a.version })
                        }}
                      >
                        {t('page.agents.evalEntry')}
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {/* ===== 编辑弹窗 ===== */}
      <Dialog open={edit !== null} onOpenChange={v => { if (!v) closeEdit() }}>
        <DialogContent className="max-h-[86vh] overflow-y-auto sm:max-w-[880px]">
          <DialogHeader>
            <DialogTitle>{t('page.agents.edit.title')}</DialogTitle>
            <DialogDescription className="font-mono">{edit?.id}</DialogDescription>
          </DialogHeader>

          {conflictMsg && (
            <div role="alert" className="flex flex-wrap items-center gap-2 rounded-md border border-amber-500/50 bg-amber-500/10 p-2.5">
              <p className="min-w-0 flex-1 text-xs leading-5 text-amber-700 dark:text-amber-400">
                <span className="font-medium">{t('page.agents.edit.conflictTitle')}</span> {conflictMsg}
              </p>
              <Button size="xs" variant="outline" onClick={reloadEdit}>
                {getRes.isFetching ? <Loader2 className="animate-spin" /> : null}
                {t('page.agents.edit.reload')}
              </Button>
            </div>
          )}
          {getRes.isError && (
            <p role="alert" className="text-xs text-destructive">
              {t('page.agents.edit.loadFailed', { msg: toApiError(getRes.error).message })}
            </p>
          )}
          {errorList(saveErrors)}

          {currentDraft ? (
            <div key={`${edit?.id}:${expectedVersion ?? ''}`}>
              <AgentFields
                value={currentDraft}
                onChange={setDraft}
                idLocked
                harnesses={harnessOptions}
                skills={skillOptions}
                mcps={mcpOptions} memoryStores={memoryStores}
                onAddMcp={isAdmin ? () => openMcp('edit') : undefined}
              />
            </div>
          ) : (
            <div className="space-y-3">
              <Skeleton className="h-8 w-2/3" />
              <Skeleton className="h-8 w-full" />
              <Skeleton className="h-8 w-1/2" />
            </div>
          )}

          {showVersions && (
            <div className="rounded-lg border">
              <p className="border-b bg-muted/40 px-3 py-2 text-[13px] font-medium">{t('page.agents.edit.versions')}</p>
              {versionsRes.isPending ? (
                <div className="px-3 py-3"><Skeleton className="h-6 w-1/2" /></div>
              ) : versionsRes.isError ? (
                <p role="alert" className="px-3 py-3 text-xs text-destructive">{t('page.agents.edit.versionsLoadFailed')}</p>
              ) : (versionsRes.data?.versions.length ?? 0) === 0 ? (
                <p className="px-3 py-3 text-xs text-muted-foreground">{t('page.agents.edit.versionsEmpty')}</p>
              ) : (
                <ul className="divide-y">
                  {(versionsRes.data?.versions ?? []).map(v => (
                    <li key={v.version} className="px-3 py-2 text-xs">
                      <button
                        type="button"
                        className="flex w-full items-center gap-2 text-left hover:text-foreground"
                        aria-expanded={openVersion === v.version}
                        onClick={() => setOpenVersion(cur => (cur === v.version ? null : v.version))}
                      >
                        <History className="size-3.5 shrink-0 text-muted-foreground" />
                        <span className="font-medium">{t('page.agents.card.version', { n: v.version })}</span>
                        <span className="text-muted-foreground">{new Date(v.createdAt).toLocaleString()}</span>
                        <span className="ml-auto text-muted-foreground">{t('page.agents.edit.viewJson')}</span>
                      </button>
                      {openVersion === v.version && (
                        <pre className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap rounded-md bg-muted/50 p-2 font-mono text-[11px] leading-4">
                          {JSON.stringify(v.definition, null, 2)}
                        </pre>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          <DialogFooter className="border-t pt-3 sm:justify-between">
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="destructive"
                disabled={!edit || !currentDraft || (getRes.data?.archived ?? false) || archiveMutation.isPending}
                onClick={() => edit && setConfirmArchive(true)}
              >
                {getRes.data?.archived ? t('page.agents.edit.archived') : t('page.agents.edit.archive')}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setShowVersions(v => !v)}>
                <History />
                {t('page.agents.edit.versions')}
              </Button>
            </div>
            <div className="flex items-center gap-2">
              <Button size="sm" variant="ghost" onClick={closeEdit}>{t('common.cancel')}</Button>
              <Button
                size="sm"
                disabled={currentDraft === null || editSave.isPending}
                onClick={() => {
                  if (!currentDraft || edit === null) return
                  editSave.mutate({
                    agent: patchOf(currentDraft, edit.id),
                    ...(expectedVersion !== undefined ? { expectedVersion } : {}),
                  })
                }}
              >
                {editSave.isPending ? <Loader2 className="animate-spin" /> : null}
                {t('page.agents.edit.save')}
              </Button>
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ===== 归档确认 ===== */}
      <ConfirmDialog
        open={confirmArchive}
        title={t('page.agents.edit.archiveConfirmTitle')}
        description={t('page.agents.edit.archiveConfirmDesc')}
        confirmLabel={t('page.agents.edit.archive')}
        cancelLabel={t('common.cancel')}
        onConfirm={() => edit && archiveMutation.mutate(edit.id)}
        onCancel={() => setConfirmArchive(false)}
      />

      {/* ===== 新建弹窗 ===== */}
      <Dialog open={createOpen} onOpenChange={v => { if (!v) setCreateOpen(false) }}>
        <DialogContent className="max-h-[86vh] overflow-y-auto sm:max-w-[880px]">
          <DialogHeader>
            <DialogTitle>{t('page.agents.create.title')}</DialogTitle>
            <DialogDescription className="sr-only">{t('page.agents.create.title')}</DialogDescription>
          </DialogHeader>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="agent-create-id">{t('page.agents.create.idLabel')}</Label>
            <Input
              id="agent-create-id"
              value={createId}
              placeholder={t('page.agents.create.idPlaceholder')}
              aria-invalid={createId.trim() !== '' && !createIdOk}
              className={cn('font-mono', createId.trim() !== '' && !createIdOk && 'border-destructive focus-visible:ring-destructive/30')}
              onChange={e => setCreateId(e.target.value)}
            />
            <p className={cn('text-xs leading-5', createIdOk ? 'text-muted-foreground' : 'text-amber-700 dark:text-amber-400')}>
              {AGENT_ID_RULE}
            </p>
          </div>

          {errorList(createErrors)}

          {createDraft && (
            <AgentFields
              value={createDraft}
              onChange={setCreateDraft}
              idLocked={false}
              harnesses={harnessOptions}
              skills={skillOptions}
              mcps={mcpOptions} memoryStores={memoryStores}
              onAddMcp={isAdmin ? () => openMcp('create') : undefined}
            />
          )}

          <DialogFooter className="border-t pt-3">
            <Button size="sm" variant="ghost" onClick={() => setCreateOpen(false)}>{t('common.cancel')}</Button>
            <Button
              size="sm"
              disabled={!createIdOk || createDraft === null || createMutation.isPending}
              onClick={() => createDraft && createMutation.mutate(patchOf(createDraft, createId.trim()))}
            >
              {createMutation.isPending ? <Loader2 className="animate-spin" /> : null}
              {t('page.agents.create.create')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ===== 当场登记 MCP ===== */}
      <McpRegisterDialog open={mcpOpen} onOpenChange={setMcpOpen} onCreated={mcpCreated} />

      {/* ===== 评测面板（评测集 / 运行 / 对比 / 自迭代 / 草稿）===== */}
      <Dialog open={evalFor !== null} onOpenChange={v => { if (!v) setEvalFor(null) }}>
        <DialogContent className="max-h-[88vh] overflow-y-auto sm:max-w-[960px]">
          <DialogHeader>
            <DialogTitle>{t('page.evals.panelTitle')}</DialogTitle>
            <DialogDescription className="font-mono">{evalFor?.id}</DialogDescription>
          </DialogHeader>
          {evalFor && <EvalPanel agent={evalFor} agents={agents} canManage={isAdmin} />}
        </DialogContent>
      </Dialog>
    </div>
  )
}

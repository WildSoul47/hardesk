// AR 三支柱配置弹窗（后端 tRPC arConfig*）。2026-12-21 起三支柱各是 Agent 库里一份带版本的 Agent：
// 每根在这里选模型＋推理强度（本项目的供应商清单，与 Agent 编辑器同一处）、改职责说明（缺省＝内置文案），
// 「存入 Agent 库」经 agentsSave 落成库里那份（id 固定 arbp/coe/ssc，职责说明写进 system），随后草稿只存
// 库引用（钉住刚存的版本）；「验证并启用」照旧逐根演练、三根都过才替换已启用那套（启用即钉版本）。
import { useMemo, useState, type ReactNode } from 'react'
import { Link } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { BadgeCheck, ChevronDown, ChevronRight, Loader2, XIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Badge } from '@/components/ui/badge'
import { ThinkingSelect } from '@/components/thinking-select'
import { modelThinkingOf, thinkingChoices, type ModelThinking } from '@/lib/thinking'
import { ApiError, toApiError } from '@/lib/api'
import { trpc, useTRPC } from '@/lib/trpc'
import {
  AR_CONFIG_ROLES, checkArPillar, enableArConfig, saveArDraft,
  type ArConfigResponse, type ArConfigRole, type ArModelOption, type ArPillarSet,
} from '@/lib/ar-config'

export interface ArConfigDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** 启用成功后：界面据此接回用户刚才要做的事（例如回到「新建流程」） */
  onEnabled?: () => void
}

type Running = ArConfigRole | 'enable' | 'save' | null
type CheckView = { state: 'idle' | 'running' | 'passed' | 'failed'; message?: string }
/** 每根支柱在库里的那份 Agent（agentsGet 回包；还没入库＝null） */
type LibAgent = { agent: { id: string; name: string; version: number; model: { id: string; effort?: string }; system: string }; archived: boolean } | null
/** 弹窗里一根支柱的本地编辑态：模型与职责要先「存入 Agent 库」才进草稿（草稿只存库引用＋钉住的版本） */
type PillarForm = { model: string; effort: string; responsibility: string; version?: number }

/** 三根支柱在库里的固定 id 与显示名（services 这根的库 id 是 ssc） */
const PILLAR_IDS: Record<ArConfigRole, string> = { arbp: 'arbp', coe: 'coe', services: 'ssc' }
const PILLAR_NAMES: Record<ArConfigRole, string> = { arbp: 'ARBP · Business Partner', coe: 'Agent CoE', services: 'SSC' }

const isDraftStale = (e: unknown) => e instanceof ApiError && e.status === 409 && e.message.includes('已被更新')
const at = (iso?: string) => (iso ? new Date(iso).toLocaleString() : '')
const text = (e: unknown) => (e instanceof Error ? e.message : String(e))

export function ArConfigDialog({ open, onOpenChange, onEnabled }: ArConfigDialogProps) {
  const { t } = useTranslation()
  const api = useTRPC()
  const config = useQuery(api.arConfig.queryOptions(undefined, { enabled: open }))
  // 模型清单=本项目供应商的模型表（模型设置页维护的那份；多项目模式下 projectLink 自动注入项目别名）
  const harnessList = useQuery(api.harnessList.queryOptions(undefined, { enabled: open }))
  // 三根支柱在库里的现状：版本号、已归档与否、以及首次进弹窗时模型/职责的预填（还没入库＝404，照空处理）
  const libArbp = useQuery(api.agentsGet.queryOptions({ id: PILLAR_IDS.arbp }, { enabled: open, retry: false }))
  const libCoe = useQuery(api.agentsGet.queryOptions({ id: PILLAR_IDS.coe }, { enabled: open, retry: false }))
  const libSsc = useQuery(api.agentsGet.queryOptions({ id: PILLAR_IDS.services }, { enabled: open, retry: false }))
  // 验证进行中不许关窗：请求已经发出，关掉并不等于取消，启用会照常完成。
  const [busy, setBusy] = useState(false)
  // 草稿被人抢先改过时换一个种子键：内层按服务器现状重新起表单，不带旧输入。
  const [seed, setSeed] = useState(0)
  const models = useMemo<ArModelOption[]>(() => {
    const seen = new Map<string, string>()
    for (const h of harnessList.data?.harnesses ?? []) {
      if (h.name !== 'pi') continue // 首版只有 Pi 支持只读建线，支柱只认 pi 供应商的模型表
      for (const p of h.providers) for (const m of p.models) if (!seen.has(m)) seen.set(m, `${m} (${p.name})`)
    }
    return [...seen].map(([value, label]) => ({ value, label }))
  }, [harnessList.data])
  const declared = useMemo(() => modelThinkingOf(harnessList.data?.harnesses), [harnessList.data])
  // 三份「库里现状」都落定（有或没有）才起表单：预填要拿库里的模型与职责说明
  const lib = { arbp: libArbp, coe: libCoe, services: libSsc }
  const libSettled = AR_CONFIG_ROLES.every((role) => !lib[role].isPending)
  const libAgentOf = (role: ArConfigRole): LibAgent => (lib[role].data ? { agent: lib[role].data!.agent, archived: lib[role].data!.archived } : null)
  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v && busy) return; onOpenChange(v) }}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl" data-testid="ar-config-dialog">
        <DialogHeader>
          <DialogTitle>{t('page.flow.arConfig.title')}</DialogTitle>
          <DialogDescription>{t('page.flow.arConfig.description')}</DialogDescription>
        </DialogHeader>
        {config.isPending && <p role="status" className="text-sm text-muted-foreground">{t('page.flow.arConfig.loading')}</p>}
        {config.isError && <p role="alert" className="text-sm text-destructive">{t('page.flow.arConfig.loadError')} {config.error.message}</p>}
        {config.data && libSettled && (
          <ArConfigForm
            key={seed}
            data={config.data}
            lib={{ arbp: libAgentOf('arbp'), coe: libAgentOf('coe'), services: libAgentOf('services') }}
            models={models}
            declared={declared}
            modelsLoading={harnessList.isPending}
            onBusyChange={setBusy}
            onClose={() => onOpenChange(false)}
            onStale={() => { void config.refetch(); setSeed((n) => n + 1); toast.info(t('page.flow.arConfig.stale')) }}
            onEnabled={() => { setBusy(false); onEnabled?.(); onOpenChange(false) }}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}

function CheckBadge({ view }: { view: CheckView }) {
  const { t } = useTranslation()
  const icon = view.state === 'running' ? <Loader2 className="size-3.5 animate-spin" />
    : view.state === 'passed' ? <BadgeCheck className="size-3.5 text-emerald-600" />
      : view.state === 'failed' ? <XIcon className="size-3.5 text-destructive" /> : null
  return (
    <span role="status" data-testid={`ar-check-${view.state}`} className="flex items-center gap-1 text-xs text-muted-foreground">
      {icon}{t(`page.flow.arConfig.check.${view.state}`)}
    </span>
  )
}

function Field({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children}
    </div>
  )
}

function ArConfigForm({ data, lib, models, declared, modelsLoading, onBusyChange, onClose, onStale, onEnabled }: {
  data: ArConfigResponse
  lib: Record<ArConfigRole, LibAgent>
  models: ArModelOption[]
  declared: ModelThinking
  modelsLoading: boolean
  onBusyChange: (busy: boolean) => void
  onClose: () => void
  onStale: () => void
  onEnabled: () => void
}) {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const api = useTRPC()
  const defaults = data.responsibilities
  // 预填：库里有那份就用它的模型与职责说明（system）；草稿里钉住的版本原样带出
  const [form, setForm] = useState<Record<ArConfigRole, PillarForm>>(() => Object.fromEntries(AR_CONFIG_ROLES.map((role) => {
    const def = lib[role]?.agent
    return [role, {
      model: def?.model.id ?? '',
      effort: def?.model.effort ?? '',
      responsibility: def?.system.trim() || defaults[role],
      version: data.state.draft?.[role]?.version ?? def?.version,
    }]
  })) as Record<ArConfigRole, PillarForm>)
  const [advanced, setAdvanced] = useState<Partial<Record<ArConfigRole, boolean>>>({})
  const [running, setRunning] = useState<Running>(null)
  // 「存入 Agent 库」单独记进度：它和逐根验证都可能以某根支柱为单位在跑，状态行要能区分
  const [savingLib, setSavingLib] = useState<ArConfigRole | null>(null)
  const [error, setError] = useState('')
  const patch = (role: ArConfigRole, value: Partial<PillarForm>) => setForm((old) => ({ ...old, [role]: { ...old[role], ...value } }))
  const run = async (label: Running, body: () => Promise<void>) => {
    setRunning(label); onBusyChange(true); setError('')
    try { await body() } catch (e) { if (isDraftStale(e)) onStale(); else setError(text(e)) } finally { setRunning(null); onBusyChange(false) }
  }
  const runLib = async (role: ArConfigRole, body: () => Promise<void>) => {
    setSavingLib(role); onBusyChange(true); setError('')
    try { await body() } catch (e) { if (isDraftStale(e)) onStale(); else setError(text(e)) } finally { setSavingLib(null); onBusyChange(false) }
  }

  const edited = (role: ArConfigRole) => form[role].responsibility.trim() !== defaults[role]
  /** 草稿引用：钉住的版本随表单走（存入 Agent 库成功后更新） */
  const refOf = (role: ArConfigRole) => {
    const { version } = form[role]
    return { id: PILLAR_IDS[role], ...(version !== undefined ? { version } : {}) }
  }
  const normalized: ArPillarSet = Object.fromEntries(AR_CONFIG_ROLES.map((role) => [role, refOf(role)])) as ArPillarSet
  const listKey = (set: ArPillarSet) => JSON.stringify(AR_CONFIG_ROLES.map((r) => set[r]))
  // 有未保存的改动时，之前的验证就对不上这份草稿：一律显示「未验证」
  const dirty = !data.state.draft || listKey(data.state.draft) !== listKey(normalized)
  /** 本地改过但还没「存入 Agent 库」的支柱：验证与启用先不开——跑的是库里那份旧定义 */
  const unsaved = (role: ArConfigRole) => {
    const def = lib[role]?.agent
    const f = form[role]
    if (!def) return f.model !== '' // 还没入库：选了模型就是待存
    return def.model.id !== f.model || (def.model.effort ?? '') !== f.effort || def.system.trim() !== f.responsibility.trim()
  }
  const checkOf = (role: ArConfigRole): CheckView => {
    if (running === role) return { state: 'running' }
    if (dirty || unsaved(role)) return { state: 'idle' }
    const saved = data.state.checks[role]
    return saved ? { state: saved.ok ? 'passed' : 'failed', message: saved.message } : { state: 'idle' }
  }

  const readiness = data.readiness
  const replace = (state: ArConfigResponse['state'], next?: ArConfigResponse['readiness']) =>
    qc.setQueryData(api.arConfig.queryKey(undefined), (old) => (old ? { ...old, state, ...(next ? { readiness: next } : {}) } : old))

  const saveDraft = () => run('save', async () => {
    const { state } = await saveArDraft(normalized, data.state.revision)
    replace(state)
    toast.success(t('page.flow.arConfig.draftSaved'))
  })

  /** 存入 Agent 库：经 agentsSave 落成/更新库里那份（expectedVersion 防覆盖），成功后把草稿引用钉到刚存的版本 */
  const saveLibrary = (role: ArConfigRole) => runLib(role, async () => {
    const f = form[role]
    const { agent } = await trpcSave(role, f, lib[role]?.agent?.version, defaults[role])
    patch(role, { version: agent.version })
    void qc.invalidateQueries(api.agentsGet.pathFilter())
    const refs = { ...normalized, [role]: { id: PILLAR_IDS[role], version: agent.version } } as ArPillarSet
    const { state } = await saveArDraft(refs, data.state.revision)
    replace(state)
    toast.success(t('page.flow.arConfig.librarySaved', { version: agent.version }))
  })

  const verifyAndEnable = () => run('enable', async () => {
    // 先落草稿（没改就不重写），再逐根验证：每根用它库里那份定义（模型与职责说明都在 system/模型字段上）。
    let revision = data.state.revision
    if (dirty) {
      const { state } = await saveArDraft(normalized, revision)
      revision = state.revision
      replace(state)
    }
    let allOk = true
    for (const role of AR_CONFIG_ROLES) {
      setRunning(role)
      const result = await checkArPillar(role)
      revision = result.revision
      qc.setQueryData(api.arConfig.queryKey(undefined), (old) => (old ? { ...old, state: { ...old.state, revision,
        checks: { ...old.state.checks, [role]: { hash: '', at: new Date().toISOString(), by: '', ok: result.ok, message: result.message } } } } : old))
      if (!result.ok) allOk = false
    }
    if (!allOk) { setRunning('enable'); return }
    const { state, readiness: next } = await enableArConfig(revision)
    replace(state, next)
    toast.success(t('page.flow.arConfig.enabledToast'))
    onEnabled()
  })

  const busy = running !== null || savingLib !== null
  const anyUnsaved = AR_CONFIG_ROLES.some((role) => unsaved(role))
  return (
    <div className="space-y-4">
      <div role="status" data-testid={readiness.ready ? 'ar-readiness-ready' : 'ar-readiness-missing'} className="rounded-md border bg-muted/40 p-3 text-sm">
        {readiness.ready ? (
          <p>{t('page.flow.arConfig.enabled', { version: data.state.enabled?.version })} · {t('page.flow.arConfig.enabledAt', { time: at(data.state.enabled?.verifiedAt) })}</p>
        ) : data.state.enabled ? (
          <div className="space-y-1">
            <p>{t('page.flow.arConfig.lostReady')}</p>
            <ul className="list-disc space-y-0.5 pl-5 text-muted-foreground">
              {!readiness.ready && readiness.problems.map((p, i) => <li key={i}>{p.text}</li>)}
            </ul>
          </div>
        ) : (
          <p>{t('page.flow.arConfig.notEnabled')}</p>
        )}
      </div>

      <div className="space-y-3">
        {AR_CONFIG_ROLES.map((role) => {
          const view = checkOf(role)
          const current = form[role].model
          const items = current && !models.some((m) => m.value === current) ? [...models, { value: current, label: current }] : models
          const libEntry = lib[role]
          return (
            <section key={role} data-testid={`ar-pillar-${role}`} className="space-y-3 rounded-lg border p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold">{t(`page.flow.ar.roles.${role}`)}</h3>
                <div className="flex flex-wrap items-center gap-2">
                  {/* 库里那份的现状：第几版、是否已归档；还没入库就明说，链接去 Agent 页 */}
                  {libEntry ? (
                    <span className="text-xs text-muted-foreground">
                      {t('page.flow.arConfig.libraryVersion', { version: libEntry.agent.version })}
                      {libEntry.archived && <Badge variant="secondary" className="ml-1">{t('page.flow.arConfig.archived')}</Badge>}
                    </span>
                  ) : (
                    <span className="text-xs text-amber-600">{t('page.flow.arConfig.notInLibrary')}</span>
                  )}
                  <Link to="/agents" className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground">
                    {t('page.flow.arConfig.openAgentPage')}
                  </Link>
                  <CheckBadge view={view} />
                </div>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field id={`ar-model-${role}`} label={t('page.flow.arConfig.model')}>
                  <Select items={items} value={current || null} disabled={busy} onValueChange={(v) => patch(role, { model: String(v ?? ''), effort: '' })}>
                    <SelectTrigger id={`ar-model-${role}`} className="w-full"><SelectValue placeholder={t('page.flow.arConfig.modelUnset')} /></SelectTrigger>
                    <SelectContent>{items.map((item) => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}</SelectContent>
                  </Select>
                </Field>
                {/* 档位跟着本项目供应商的声明走：这里放开 Pi 的全部档位，由人选 */}
                <Field id={`ar-thinking-${role}`} label={t('page.flow.arConfig.thinking')}>
                  <ThinkingSelect
                    id={`ar-thinking-${role}`}
                    value={form[role].effort}
                    choices={thinkingChoices(declared, form[role].model, form[role].effort)}
                    disabled={busy}
                    onValueChange={(v) => patch(role, { effort: v })}
                  />
                </Field>
              </div>
              <div>
                <button type="button" aria-expanded={!!advanced[role]} disabled={busy} onClick={() => setAdvanced((old) => ({ ...old, [role]: !old[role] }))}
                  className="flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground disabled:opacity-50">
                  {advanced[role] ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
                  {t('page.flow.arConfig.advanced')}
                  {edited(role) && <Badge variant="secondary">{t('page.flow.arConfig.edited')}</Badge>}
                </button>
                {advanced[role] && (
                  <div className="mt-2 space-y-2">
                    <Label htmlFor={`ar-responsibility-${role}`}>{t('page.flow.arConfig.responsibility')}</Label>
                    <Textarea id={`ar-responsibility-${role}`} rows={4} value={form[role].responsibility} disabled={busy}
                      onChange={(e) => patch(role, { responsibility: e.target.value })} />
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-xs leading-5 text-muted-foreground">{t('page.flow.arConfig.responsibilityHint')}</p>
                      <Button type="button" size="sm" variant="ghost" disabled={busy || !edited(role)} onClick={() => patch(role, { responsibility: defaults[role] })}>
                        {t('page.flow.arConfig.restoreDefault')}
                      </Button>
                    </div>
                  </div>
                )}
              </div>
              {unsaved(role) && <p className="text-xs text-amber-600">{t('page.flow.arConfig.unsavedHint')}</p>}
              {view.message && <p className="break-words text-xs text-muted-foreground">{view.message}</p>}
              <div>
                <Button type="button" size="sm" variant="outline" disabled={busy || !form[role].model || libEntry?.archived} onClick={() => void saveLibrary(role)}>
                  {savingLib === role ? <Loader2 className="animate-spin" /> : null}{t('page.flow.arConfig.saveLibrary')}
                </Button>
              </div>
            </section>
          )
        })}
        {modelsLoading
          ? <p className="text-sm text-muted-foreground">{t('page.flow.arConfig.modelsLoading')}</p>
          : models.length === 0 && <p className="text-sm text-destructive">{t('page.flow.arConfig.noModels')}</p>}
      </div>

      {error && <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
      {running && running !== 'save' && running !== 'enable' && (
        <p role="status" className="text-sm text-muted-foreground">{t('page.flow.arConfig.verifying', { role: t(`page.flow.ar.roles.${running}`) })}</p>
      )}
      {savingLib && (
        <p role="status" className="text-sm text-muted-foreground">{t('page.flow.arConfig.savingLibrary', { role: t(`page.flow.ar.roles.${savingLib}`) })}</p>
      )}
      <DialogFooter>
        <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>{t('page.flow.arConfig.close')}</Button>
        <Button type="button" variant="outline" disabled={busy} onClick={() => void saveDraft()}>{t('page.flow.arConfig.saveDraft')}</Button>
        <Button type="button" disabled={busy || models.length === 0 || anyUnsaved} onClick={() => void verifyAndEnable()}>
          {running === 'enable' ? <Loader2 className="animate-spin" /> : null}{t('page.flow.arConfig.verifyEnable')}
        </Button>
      </DialogFooter>
    </div>
  )
}

/** agentsSave 的小包装：错误折成 ApiError（保留 status/code），补丁形状按约定写死（id 固定、行为档 ask、不带工具） */
async function trpcSave(role: ArConfigRole, f: PillarForm, expectedVersion: number | undefined, fallbackResponsibility: string) {
  try {
    return await trpc.agentsSave.mutate({
      agent: {
        id: PILLAR_IDS[role], name: PILLAR_NAMES[role],
        model: { id: f.model, ...(f.effort ? { effort: f.effort } : {}) },
        harness: 'pi', mode: 'ask', tools: [],
        system: f.responsibility.trim() || fallbackResponsibility,
      },
      ...(expectedVersion !== undefined ? { expectedVersion } : {}),
    })
  } catch (e) {
    throw toApiError(e)
  }
}

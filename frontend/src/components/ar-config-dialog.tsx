// AR 三支柱配置弹窗：整个实例一套（后端 /api/ar-config*）。三根支柱各自选模型（实例级供应商），
// 「高级」里可改这根支柱自己的职责说明。「验证并启用」= 逐根用各自的模型跑一小段建线演练，
// 三根都对同一份草稿通过才替换已启用的版本；保存草稿不动已启用的那套。
import { useMemo, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { BadgeCheck, ChevronDown, ChevronRight, Loader2, Plus, Trash2 as Trash2Icon, XIcon } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { ThinkingSelect } from '@/components/thinking-select'
import { thinkingChoices } from '@/lib/thinking'
import { ApiError } from '@/lib/api'
import { useTRPC } from '@/lib/trpc'
import {
  AR_CONFIG_ROLES, checkArPillar, deleteArProvider, enableArConfig, probeArProvider, saveArDraft, saveArProvider,
  type ArConfigResponse, type ArConfigRole, type ArPillarConfig, type ArPillarSet, type ArProviderView, type ArProbeResult,
} from '@/lib/ar-config'

export interface ArConfigDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** 启用成功后：界面据此接回用户刚才要做的事（例如回到「新建流程」） */
  onEnabled?: () => void
}

type Running = ArConfigRole | 'enable' | 'save' | null
type CheckView = { state: 'idle' | 'running' | 'passed' | 'failed'; message?: string }

const isDraftStale = (e: unknown) => e instanceof ApiError && e.status === 409 && e.message.includes('已被更新')
const at = (iso?: string) => (iso ? new Date(iso).toLocaleString() : '')
const text = (e: unknown) => (e instanceof Error ? e.message : String(e))
/** 顺序无关地比两串模型名 */
const sameList = (a: string[], b: string[]) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort())

export function ArConfigDialog({ open, onOpenChange, onEnabled }: ArConfigDialogProps) {
  const { t } = useTranslation()
  const api = useTRPC()
  const config = useQuery(api.arConfig.queryOptions(undefined, { enabled: open }))
  // 验证进行中不许关窗：请求已经发出，关掉并不等于取消，启用会照常完成。
  const [busy, setBusy] = useState(false)
  // 草稿被人抢先改过时换一个种子键：内层按服务器现状重新起表单，不带旧输入。
  const [seed, setSeed] = useState(0)
  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v && busy) return; onOpenChange(v) }}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl" data-testid="ar-config-dialog">
        <DialogHeader>
          <DialogTitle>{t('page.flow.arConfig.title')}</DialogTitle>
          <DialogDescription>{t('page.flow.arConfig.description')}</DialogDescription>
        </DialogHeader>
        {config.isPending && <p role="status" className="text-sm text-muted-foreground">{t('page.flow.arConfig.loading')}</p>}
        {config.isError && <p role="alert" className="text-sm text-destructive">{t('page.flow.arConfig.loadError')} {config.error.message}</p>}
        {config.data && (
          <ArConfigForm
            key={seed}
            data={config.data}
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

function ArConfigForm({ data, onBusyChange, onClose, onStale, onEnabled }: {
  data: ArConfigResponse
  onBusyChange: (busy: boolean) => void
  onClose: () => void
  onStale: () => void
  onEnabled: () => void
}) {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const api = useTRPC()
  const defaults = data.responsibilities
  const [form, setForm] = useState<ArPillarSet>(() => data.state.draft ?? {
    arbp: { harness: 'pi', modelRef: '' }, coe: { harness: 'pi', modelRef: '' }, services: { harness: 'pi', modelRef: '' },
  })
  const [advanced, setAdvanced] = useState<Partial<Record<ArConfigRole, boolean>>>({})
  const [running, setRunning] = useState<Running>(null)
  const [error, setError] = useState('')
  const [providersOpen, setProvidersOpen] = useState(data.providers.length === 0)
  const patch = (role: ArConfigRole, value: Partial<ArPillarConfig>) => setForm((old) => ({ ...old, [role]: { ...old[role], ...value } }))
  const run = async (label: Running, body: () => Promise<void>) => {
    setRunning(label); onBusyChange(true); setError('')
    try { await body() } catch (e) { if (isDraftStale(e)) onStale(); else setError(text(e)) } finally { setRunning(null); onBusyChange(false) }
  }

  const models = useMemo(() => {
    const seen = new Map<string, string>()
    for (const p of data.providers) for (const m of p.models) if (!seen.has(m)) seen.set(m, `${m} (${p.name})`)
    return [...seen].map(([value, label]) => ({ value, label }))
  }, [data.providers])
  const responsibilityOf = (role: ArConfigRole) => form[role].responsibility?.trim() || defaults[role]
  const edited = (role: ArConfigRole) => responsibilityOf(role) !== defaults[role]
  /** 与保存同一口径：职责说明等于内置文案=不存 */
  const normalized: ArPillarSet = Object.fromEntries(AR_CONFIG_ROLES.map((role) => {
    const own = form[role].responsibility?.trim()
    return [role, {
      harness: 'pi', modelRef: form[role].modelRef,
      ...(own && own !== defaults[role] ? { responsibility: own } : {}),
      ...(form[role].thinking ? { thinking: form[role].thinking } : {}),
    }]
  })) as ArPillarSet
  const listKey = (set: ArPillarSet) => JSON.stringify(AR_CONFIG_ROLES.map((r) => set[r]))
  // 有未保存的改动时，之前的验证就对不上这份草稿：一律显示「未验证」
  const dirty = !data.state.draft || listKey(data.state.draft) !== listKey(normalized)
  const checkOf = (role: ArConfigRole): CheckView => {
    if (running === role) return { state: 'running' }
    if (dirty) return { state: 'idle' }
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

  const verifyAndEnable = () => run('enable', async () => {
    // 先落草稿（没改就不重写），再逐根验证：每根用它自己选的模型与职责说明。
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

  const busy = running !== null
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
          const current = form[role].modelRef
          const items = current && !models.some((m) => m.value === current) ? [...models, { value: current, label: current }] : models
          return (
            <section key={role} data-testid={`ar-pillar-${role}`} className="space-y-3 rounded-lg border p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold">{t(`page.flow.ar.roles.${role}`)}</h3>
                <CheckBadge view={view} />
              </div>
              <div className="grid gap-3 sm:grid-cols-3">
                <Field id={`ar-runner-${role}`} label={t('page.flow.arConfig.runner')}>
                  <Input id={`ar-runner-${role}`} value="Pi" readOnly className="bg-muted/40" />
                  <p className="text-xs leading-5 text-muted-foreground">{t('page.flow.arConfig.runnerPi')}</p>
                </Field>
                <Field id={`ar-model-${role}`} label={t('page.flow.arConfig.model')}>
                  <Select items={items} value={current || null} disabled={busy} onValueChange={(v) => patch(role, { modelRef: String(v ?? ''), thinking: undefined })}>
                    <SelectTrigger id={`ar-model-${role}`} className="w-full"><SelectValue placeholder={t('page.flow.arConfig.modelUnset')} /></SelectTrigger>
                    <SelectContent>{items.map((item) => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}</SelectContent>
                  </Select>
                </Field>
                {/* 实例级供应商不声明档位：这里放开 Pi 的全部档位，由人选 */}
                <Field id={`ar-thinking-${role}`} label={t('page.flow.arConfig.thinking')}>
                  <ThinkingSelect
                    id={`ar-thinking-${role}`}
                    value={form[role].thinking ?? ''}
                    choices={thinkingChoices({}, form[role].modelRef, form[role].thinking)}
                    disabled={busy}
                    onValueChange={(v) => patch(role, { thinking: (v || undefined) as ArPillarConfig['thinking'] })}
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
                    <Textarea id={`ar-responsibility-${role}`} rows={4} value={responsibilityOf(role)} disabled={busy}
                      onChange={(e) => patch(role, { responsibility: e.target.value })} />
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-xs leading-5 text-muted-foreground">{t('page.flow.arConfig.responsibilityHint')}</p>
                      <Button type="button" size="sm" variant="ghost" disabled={busy || !edited(role)} onClick={() => patch(role, { responsibility: undefined })}>
                        {t('page.flow.arConfig.restoreDefault')}
                      </Button>
                    </div>
                  </div>
                )}
              </div>
              {view.message && <p className="break-words text-xs text-muted-foreground">{view.message}</p>}
            </section>
          )
        })}
        {models.length === 0 && <p className="text-sm text-destructive">{t('page.flow.arConfig.noModels')}</p>}
      </div>

      <section className="space-y-3 border-t pt-3">
        <button type="button" aria-expanded={providersOpen} onClick={() => setProvidersOpen((v) => !v)} className="flex items-center gap-1 text-sm font-semibold">
          {providersOpen ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
          {t('page.flow.arConfig.providers')}
        </button>
        {providersOpen && <Providers data={data} busy={busy} onChange={() => void qc.invalidateQueries(api.arConfig.pathFilter())} />}
      </section>

      {error && <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
      {running && running !== 'save' && running !== 'enable' && (
        <p role="status" className="text-sm text-muted-foreground">{t('page.flow.arConfig.verifying', { role: t(`page.flow.ar.roles.${running}`) })}</p>
      )}
      <DialogFooter>
        <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>{t('page.flow.arConfig.close')}</Button>
        <Button type="button" variant="outline" disabled={busy} onClick={() => void saveDraft()}>{t('page.flow.arConfig.saveDraft')}</Button>
        <Button type="button" disabled={busy || models.length === 0} onClick={() => void verifyAndEnable()}>
          {running === 'enable' ? <Loader2 className="animate-spin" /> : null}{t('page.flow.arConfig.verifyEnable')}
        </Button>
      </DialogFooter>
    </div>
  )
}

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/ // 与后端 provider name 规则同款

function ProviderEditor({ provider, onCancel, onSaved }: { provider: ArProviderView | null; onCancel: () => void; onSaved: () => void }) {
  const { t } = useTranslation()
  const [name, setName] = useState(provider?.name ?? '')
  const [baseURL, setBaseURL] = useState(provider?.baseURL ?? '')
  // key 只在请求体里走一次：不进 react-query 变量/缓存、不进 toast，保存或取消即抹。
  const [apiKey, setApiKey] = useState('')
  const [modelsText, setModelsText] = useState(provider?.models.join(', ') ?? '')
  const [error, setError] = useState('')
  const [probing, setProbing] = useState(false)
  const [saving, setSaving] = useState(false)
  const [found, setFound] = useState<string[] | null>(null)
  const models = [...new Set(modelsText.split(/[,，\n]/).map((m) => m.trim()).filter(Boolean))]
  const needsKey = provider === null
  const valid = NAME_RE.test(name.trim()) && /^https?:\/\/\S+$/.test(baseURL.trim()) && models.length > 0 && (!needsKey || !!apiKey.trim())
  const invalidMessage = () => {
    if (!NAME_RE.test(name.trim()) || !/^https?:\/\/\S+$/.test(baseURL.trim()) || models.length === 0) return t('page.flow.arConfig.providerInvalid')
    return t('page.flow.arConfig.providerKeyRequired')
  }
  const probe = async () => {
    setProbing(true); setError(''); setFound(null)
    try {
      // 先测后存：未保存的供应商把地址和明文 key 一起给；已存的留空 key=用已存的 key 测已存的地址
      if (needsKey && !apiKey.trim()) throw new Error(t('page.flow.arConfig.providerKeyRequired'))
      const result: ArProbeResult = await probeArProvider({
        ...(provider ? { name: provider.name } : {}), baseURL: baseURL.trim(), ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      })
      if (result.status === 'connected') { setFound(result.models ?? []); toast.success(t('page.flow.arConfig.probeOk', { n: result.models?.length ?? 0 })) }
      else toast.warning(t('page.flow.arConfig.probeFail', { detail: result.detail ?? result.status }))
    } catch (e) { setError(text(e)) } finally { setProbing(false) }
  }
  const save = async () => {
    if (!valid) { setError(invalidMessage()); return }
    setSaving(true); setError('')
    try {
      await saveArProvider({ name: name.trim(), baseURL: baseURL.trim(), models, ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}) })
      setApiKey('')
      toast.success(t('page.flow.arConfig.providerSaved', { name: name.trim() }))
      onSaved()
    } catch (e) { setError(text(e)) } finally { setSaving(false) }
  }
  return (
    <div className="space-y-3 rounded-md border p-3" data-testid="ar-provider-editor">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field id="ar-provider-name" label={t('page.flow.arConfig.fieldName')}>
          <Input id="ar-provider-name" value={name} disabled={!!provider} placeholder={t('page.flow.arConfig.fieldNamePh')} onChange={(e) => { setName(e.target.value); setError('') }} />
        </Field>
        <Field id="ar-provider-url" label={t('page.flow.arConfig.fieldBaseURL')}>
          <Input id="ar-provider-url" value={baseURL} placeholder={t('page.flow.arConfig.fieldBaseURLPh')} onChange={(e) => { setBaseURL(e.target.value); setFound(null); setError('') }} />
        </Field>
        <Field id="ar-provider-key" label={t('page.flow.arConfig.fieldApiKey')}>
          <Input id="ar-provider-key" type="password" value={apiKey} autoComplete="new-password" placeholder={provider ? t('page.flow.arConfig.fieldApiKeyKeep') : ''}
            onChange={(e) => setApiKey(e.target.value)} />
        </Field>
        <Field id="ar-provider-models" label={t('page.flow.arConfig.fieldModels')}>
          <Input id="ar-provider-models" value={modelsText} placeholder={t('page.flow.arConfig.fieldModelsPh')} onChange={(e) => { setModelsText(e.target.value); setFound(null); setError('') }} />
        </Field>
      </div>
      {found && found.length > 0 && !sameList(found, models) && (
        <Button type="button" size="sm" variant="secondary" onClick={() => setModelsText(found.join(', '))}>
          {t('page.flow.arConfig.useFound', { n: found.length })}
        </Button>
      )}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" size="sm" variant="outline" disabled={probing || saving} onClick={() => void probe()}>
          {probing ? <Loader2 className="animate-spin" /> : null}{t('page.flow.arConfig.probe')}
        </Button>
        <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={onCancel}>{t('page.flow.arConfig.cancel')}</Button>
        <Button type="button" size="sm" disabled={saving || !valid} onClick={() => void save()}>
          {saving ? <Loader2 className="animate-spin" /> : null}{t('page.flow.arConfig.save')}
        </Button>
      </div>
    </div>
  )
}

function Providers({ data, busy, onChange }: { data: ArConfigResponse; busy: boolean; onChange: () => void }) {
  const { t } = useTranslation()
  const [editing, setEditing] = useState<ArProviderView | 'new' | null>(null)
  const [deleting, setDeleting] = useState<ArProviderView | null>(null)
  const [removing, setRemoving] = useState(false)
  const remove = async () => {
    if (!deleting) return
    setRemoving(true)
    try { await deleteArProvider(deleting.name); onChange(); toast.success(t('page.flow.arConfig.providerDeleted', { name: deleting.name })) }
    catch (e) { toast.error(text(e)) } finally { setRemoving(false); setDeleting(null) }
  }
  return (
    <div className="space-y-3">
      <p className="text-xs leading-5 text-muted-foreground">{t('page.flow.arConfig.providersHint')}</p>
      {data.providers.length === 0 && !editing && <p className="text-sm text-muted-foreground">{t('page.flow.arConfig.noProviders')}</p>}
      {data.providers.length > 0 && (
        <ul className="divide-y rounded-md border">
          {data.providers.map((p) => (
            <li key={p.name} className="flex flex-wrap items-center justify-between gap-2 p-2 text-sm">
              <div className="min-w-0">
                <p className="font-medium">{p.name}<span className="ml-2 break-all text-xs text-muted-foreground">{p.baseURL}</span></p>
                <p className="break-words text-xs text-muted-foreground">
                  {p.models.join(t('page.flow.listSep'))} ·{' '}
                  {p.keyConfigured
                    ? `${t(p.keySource === 'file' ? 'page.flow.arConfig.keyFile' : 'page.flow.arConfig.keyEnv')}${p.keyMasked ? ` (${p.keyMasked})` : ''}`
                    : <span className="text-destructive">{t('page.flow.arConfig.keyNone')}</span>}
                </p>
              </div>
              <div className="flex gap-1">
                <Button type="button" size="sm" variant="ghost" disabled={busy || !!editing} onClick={() => setEditing(p)}>{t('page.flow.arConfig.editProvider')}</Button>
                <Button type="button" size="sm" variant="ghost" aria-label={t('page.flow.arConfig.deleteProvider')} disabled={busy || !!editing} onClick={() => setDeleting(p)}>
                  <Trash2Icon />
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {editing ? (
        <ProviderEditor key={editing === 'new' ? 'new' : editing.name} provider={editing === 'new' ? null : editing}
          onCancel={() => setEditing(null)} onSaved={() => { setEditing(null); onChange() }} />
      ) : (
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => setEditing('new')}>
          <Plus className="size-3.5" />{t('page.flow.arConfig.addProvider')}
        </Button>
      )}
      <ConfirmDialog
        open={!!deleting}
        title={t('page.flow.arConfig.deleteProviderTitle', { name: deleting?.name ?? '' })}
        description={t('page.flow.arConfig.deleteProviderCopy')}
        confirmLabel={t('page.flow.arConfig.deleteProviderConfirm')}
        cancelLabel={t('page.flow.arConfig.cancel')}
        onCancel={() => { if (!removing) setDeleting(null) }}
        onConfirm={() => void remove()}
      />
    </div>
  )
}

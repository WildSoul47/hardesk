// AR 三支柱配置弹窗：本项目一套（后端 tRPC arConfig*）。三根支柱各自从本项目的供应商清单里选模型，
// 「高级」里可改这根支柱自己的职责说明。「验证并启用」= 逐根用各自的模型跑一小段建线演练，
// 三根都对同一份草稿通过才替换已启用的版本；保存草稿不动已启用的那套。
import { useMemo, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { BadgeCheck, ChevronDown, ChevronRight, Loader2, XIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Badge } from '@/components/ui/badge'
import { ThinkingSelect } from '@/components/thinking-select'
import { thinkingChoices } from '@/lib/thinking'
import { ApiError } from '@/lib/api'
import { useTRPC } from '@/lib/trpc'
import {
  AR_CONFIG_ROLES, checkArPillar, enableArConfig, saveArDraft,
  type ArConfigResponse, type ArConfigRole, type ArModelOption, type ArPillarConfig, type ArPillarSet,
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

export function ArConfigDialog({ open, onOpenChange, onEnabled }: ArConfigDialogProps) {
  const { t } = useTranslation()
  const api = useTRPC()
  const config = useQuery(api.arConfig.queryOptions(undefined, { enabled: open }))
  // 模型清单=本项目供应商的模型表（模型设置页维护的那份；多项目模式下 projectLink 自动注入项目别名）
  const harnessList = useQuery(api.harnessList.queryOptions(undefined, { enabled: open }))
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
            models={models}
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

function ArConfigForm({ data, models, modelsLoading, onBusyChange, onClose, onStale, onEnabled }: {
  data: ArConfigResponse
  models: ArModelOption[]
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
  const [form, setForm] = useState<ArPillarSet>(() => data.state.draft ?? {
    arbp: { harness: 'pi', modelRef: '' }, coe: { harness: 'pi', modelRef: '' }, services: { harness: 'pi', modelRef: '' },
  })
  const [advanced, setAdvanced] = useState<Partial<Record<ArConfigRole, boolean>>>({})
  const [running, setRunning] = useState<Running>(null)
  const [error, setError] = useState('')
  const patch = (role: ArConfigRole, value: Partial<ArPillarConfig>) => setForm((old) => ({ ...old, [role]: { ...old[role], ...value } }))
  const run = async (label: Running, body: () => Promise<void>) => {
    setRunning(label); onBusyChange(true); setError('')
    try { await body() } catch (e) { if (isDraftStale(e)) onStale(); else setError(text(e)) } finally { setRunning(null); onBusyChange(false) }
  }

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
                {/* 档位跟着本项目供应商的声明走：这里放开 Pi 的全部档位，由人选 */}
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
        {modelsLoading
          ? <p className="text-sm text-muted-foreground">{t('page.flow.arConfig.modelsLoading')}</p>
          : models.length === 0 && <p className="text-sm text-destructive">{t('page.flow.arConfig.noModels')}</p>}
      </div>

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

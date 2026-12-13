// 模型设置分区（master-detail）：provider rail 列表 + ProviderCard 编辑器。
// 状态面（草稿/探测/保存）与 Vue 版 settings/index.vue 对齐——先测后存，PUT key → PUT config。
// 新建供应商（Pi / OpenAI 兼容，草稿先测后存）：rail 底「添加供应商」→ 草稿行复用同一张 ProviderCard
// （名称+地址+key+模型）→ POST /api/harness/probe（草稿未入库：名称/地址/key 三者显式才发）→
// POST /api/harness/providers。key 只在请求体里走一次：不进 react-query 变量/缓存、不进 toast、落库即抹。
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Plus } from 'lucide-react'
import { j } from '@/lib/api'
import { ProviderCard } from './provider-card'
import { SectionHeader } from './setting-row'
import { cn } from 'cn'
import type { ConfigResponse, HarnessInfo, ProviderDraft, ProviderRow, ProbeResult } from './types'
import { THINKING_LEVELS, type ModelThinking, type ThinkingLevel } from '@/lib/thinking'

/** 新建供应商落到哪个 harness（Pi 直连 OpenAI 兼容端点） */
const NEW_PROVIDER_HARNESS = 'pi'
/** 草稿行在 rail/编辑器里的 key（真实行是 `<harness>/<name>`；添加成功后由 `pi/<name>` 行接管选中态） */
const NEW_PROVIDER_KEY = `${NEW_PROVIDER_HARNESS}/__new__`
/** 名称=配置键+探测 body 的 provider 名：字母数字开头，仅字母数字 - _ .（与后端 provider-config 的 NAME_RE 同款） */
const PROVIDER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const RESERVED_NAMES = new Set(['__proto__', 'prototype', 'constructor'])

/** 地址须为完整 http(s) URL，不含账号密码/查询串/#（与后端 validateProviderInput 同口径） */
function validBaseURL(u: string): boolean {
  if (!u || u.length > 2048) return false
  try {
    const url = new URL(u)
    return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password && !url.search && !url.hash
  } catch {
    return false
  }
}

const emptyDraft = (): ProviderDraft => ({ apiKeyInput: '', baseURL: '', models: [], modelInput: '', showFound: false, thinking: {} })

/** 只留还在模型表里、且至少勾了一档的声明——保存时写这个 */
const declaredThinking = (d: ProviderDraft): ModelThinking | undefined => {
  const out: ModelThinking = {}
  for (const [m, levels] of Object.entries(d.thinking)) {
    if (d.models.includes(m) && levels.length) out[m] = levels
  }
  return Object.keys(out).length ? out : undefined
}

export function ModelsSection({ harnesses }: { harnesses: HarnessInfo[] }) {
  const { t } = useTranslation()
  const qc = useQueryClient()

  const providerLabels: Record<string, string> = useMemo(
    () => ({ zhipu: t('page.settings.models.zhipuLabel'), deepseek: 'DeepSeek' }),
    [t],
  )
  const protocolOf = (baseURL: string) =>
    baseURL.includes('/anthropic') ? t('page.settings.models.anthropicCompat') : t('page.settings.models.openaiCompat')

  const providers = useMemo<ProviderRow[]>(() => {
    const rows: ProviderRow[] = []
    for (const h of harnesses) {
      for (const p of h.providers ?? []) {
        rows.push({
          key: `${h.name}/${p.name}`,
          harnessName: h.name,
          harnessDisplay: h.displayName,
          name: p.name,
          displayLabel: providerLabels[p.name] ?? p.name,
          protocol: protocolOf(p.baseURL),
          baseURL: p.baseURL,
          apiKeyEnv: p.apiKeyEnv,
          keyConfigured: p.keyConfigured,
          keySource: p.keySource,
          keyMasked: p.keyMasked,
          models: p.models ?? [],
          thinking: p.thinking ?? {},
        })
      }
    }
    return rows
  }, [harnesses, providerLabels, t])

  // 新建草稿：名称单独存（ProviderDraft 是已存 provider 的表单态，不含名称）；草稿行按当前输入现算
  const [creating, setCreating] = useState(false)
  const [newName, setNewName] = useState('')
  const [newDraft, setNewDraft] = useState<ProviderDraft>(emptyDraft)
  const piHarness = harnesses.find(h => h.name === NEW_PROVIDER_HARNESS)
  const newRow = useMemo<ProviderRow>(() => {
    const name = newName.trim()
    return {
      key: NEW_PROVIDER_KEY,
      harnessName: NEW_PROVIDER_HARNESS,
      harnessDisplay: piHarness?.displayName ?? NEW_PROVIDER_HARNESS,
      name,
      displayLabel: name || t('page.settings.models.newProvider'),
      // 本入口只收 OpenAI 兼容轨（含 /anthropic 的地址会被拒）——协议标签固定，不随输入漂
      protocol: t('page.settings.models.openaiCompat'),
      baseURL: '',
      apiKeyEnv: '',
      keyConfigured: false,
      keySource: 'none',
      keyMasked: null,
      models: [],
      thinking: {},
    }
  }, [newName, piHarness, t])
  const railRows = creating ? [...providers, newRow] : providers

  // 表单草稿：已存在的不覆盖（用户正在编辑），新出现的不补
  const [drafts, setDrafts] = useState<Record<string, ProviderDraft>>({})
  const [selected, setSelected] = useState<string | null>(null)
  useEffect(() => {
    setDrafts(prev => {
      const next = { ...prev }
      for (const p of providers) {
        if (!next[p.key]) {
          next[p.key] = { apiKeyInput: '', baseURL: p.baseURL, models: [...p.models], modelInput: '', showFound: false, thinking: p.thinking ? structuredClone(p.thinking) : {} }
        }
      }
      return next
    })
    // 选中态：草稿行仅在新建期间有效；其余须真实存在，否则回落首行
    setSelected(sel => {
      if (creating && sel === NEW_PROVIDER_KEY) return sel
      return providers.some(p => p.key === sel) ? sel : (providers[0]?.key ?? null)
    })
  }, [providers, creating])

  const [probing, setProbing] = useState<string | null>(null)
  const [probeState, setProbeState] = useState<Record<string, ProbeResult>>({})
  const [savingKey, setSavingKey] = useState<string | null>(null)

  const patchDraft = (key: string, patch: Partial<ProviderDraft>) => {
    if (key === NEW_PROVIDER_KEY) {
      setNewDraft(d => ({ ...d, ...patch }))
      return
    }
    setDrafts(prev => {
      const d = prev[key] ?? emptyDraft()
      return { ...prev, [key]: { ...d, ...patch } }
    })
  }
  const draftOf = (key: string): ProviderDraft =>
    key === NEW_PROVIDER_KEY ? newDraft : (drafts[key] ?? emptyDraft())

  const startCreating = () => {
    setNewName('')
    setNewDraft(emptyDraft())
    setProbeState(prev => Object.fromEntries(Object.entries(prev).filter(([k]) => k !== NEW_PROVIDER_KEY)))
    setCreating(true)
    setSelected(NEW_PROVIDER_KEY)
  }
  const cancelCreating = () => {
    setNewDraft(emptyDraft()) // 未添加的 key 随草稿一起丢弃
    setNewName('')
    setCreating(false)
    setSelected(providers[0]?.key ?? null)
  }

  /** 新建草稿校验（与后端 provider-config 同口径——测什么=存什么，前端先拦一遍省一次 400）：
   *  返回第一条人话错误，null=通过。探测查名称/地址/key（后端对未保存 provider 的探针同样三者显式），添加再查模型。 */
  const validateNew = (stage: 'probe' | 'create'): string | null => {
    const name = newName.trim()
    if (!PROVIDER_NAME_RE.test(name) || RESERVED_NAMES.has(name)) return t('page.settings.models.nameRule')
    if (stage === 'create' && providers.some(p => p.harnessName === NEW_PROVIDER_HARNESS && p.name === name)) {
      return t('page.settings.models.nameTaken', { name, harness: newRow.harnessDisplay })
    }
    const baseURL = newDraft.baseURL.trim()
    if (!validBaseURL(baseURL)) return t('page.settings.models.urlInvalid')
    if (baseURL.includes('/anthropic')) return t('page.settings.models.urlOpenAiOnly')
    const apiKey = newDraft.apiKeyInput.trim()
    if (!apiKey) return t(stage === 'probe' ? 'page.settings.models.probeNeedExplicit' : 'page.settings.models.keyRequired')
    if (/\s/.test(apiKey) || apiKey.length > 4096) return t('page.settings.models.keyShape')
    if (stage === 'create') {
      if (newDraft.models.length === 0) return t('page.settings.models.oneModel')
      // 模型歧义：Pi 按模型名选供应商，同一模型只能属于一家（含默认供应商）
      const owner = providers.find(
        p => p.harnessName === NEW_PROVIDER_HARNESS && p.name !== name && p.models.some(m => newDraft.models.includes(m)),
      )
      if (owner) {
        return t('page.settings.models.modelTaken', {
          model: owner.models.find(m => newDraft.models.includes(m)) ?? '',
          owner: owner.displayLabel,
        })
      }
    }
    return null
  }

  const probeMutation = useMutation({
    mutationFn: async (p: ProviderRow) => {
      const d = draftOf(p.key)
      const apiKey = d.apiKeyInput.trim()
      if (p.key === NEW_PROVIDER_KEY) {
        // 草稿未入库：探测只认显式的名称/地址/key（已存 key 绝不会被拿来发往未保存的地址）
        const err = validateNew('probe')
        if (err) throw new Error(err)
      }
      // 先测后存：探测用表单里的值（key 留空=用已存的）
      return j<ProbeResult>('/api/harness/probe', {
        method: 'POST',
        body: JSON.stringify({
          harness: p.harnessName,
          provider: p.name,
          baseURL: d.baseURL,
          ...(apiKey ? { apiKey } : {}),
        }),
      })
    },
    onMutate: p => setProbing(p.key),
    onSuccess: (res, p) => {
      setProbeState(prev => ({ ...prev, [p.key]: res }))
      if (res.status === 'connected') toast.success(t('page.settings.models.probeOkToast', { label: p.displayLabel, n: res.models?.length ?? 0 }))
      else toast.warning(t('page.settings.models.probeFailToast', { label: p.displayLabel, detail: res.detail ?? res.status }))
    },
    onError: e => toast.error(e instanceof Error ? e.message : String(e)),
    onSettled: () => setProbing(null),
  })

  const saveMutation = useMutation({
    mutationFn: async (p: ProviderRow) => {
      const d = draftOf(p.key)
      if (!/^https?:\/\//.test(d.baseURL.trim())) throw new Error(t('page.settings.models.urlRule'))
      if (d.models.length === 0) throw new Error(t('page.settings.models.oneModel'))
      // ① key（输入非空才写——空=保持已存）
      if (d.apiKeyInput.trim()) {
        await j('/api/harness/key', { method: 'PUT', body: JSON.stringify({ env: p.apiKeyEnv, value: d.apiKeyInput.trim() }) })
      }
      // ② baseURL / models → hardesk.json harnesses 节（写后全链校验，坏配置自动回滚）
      const { config } = await j<ConfigResponse>('/api/config')
      const hs = (config.harnesses ?? {}) as Record<string, Record<string, unknown>>
      const h = (hs[p.harnessName] ??= {})
      const provs = ((h.providers as Record<string, Record<string, unknown>>) ??= {})
      provs[p.name] = { ...(provs[p.name] ?? {}), baseURL: d.baseURL.trim(), models: [...d.models], thinking: declaredThinking(d) }
      config.harnesses = hs
      return j<{ saved: boolean; warnings: string[] }>('/api/config', { method: 'PUT', body: JSON.stringify(config) })
    },
    onMutate: p => setSavingKey(p.key),
    onSuccess: (res, p) => {
      if (Array.isArray(res.warnings) && res.warnings.length) toast.warning(res.warnings.join('；'))
      patchDraft(p.key, { apiKeyInput: '' })
      toast.success(t('page.settings.models.savedToast', { label: p.displayLabel }))
      void qc.invalidateQueries({ queryKey: ['harness-list'] })
    },
    onError: e => toast.error(t('page.settings.models.saveFailed', { msg: e instanceof Error ? e.message : String(e) })),
    onSettled: () => setSavingKey(null),
  })

  // 添加供应商（草稿→入库）：变量留空——key/表单值在 mutationFn 里从表单态现读，不进 mutation 变量与结果
  const createMutation = useMutation({
    mutationFn: async () => {
      const err = validateNew('create')
      if (err) throw new Error(err)
      const r = await j<{ warnings?: unknown; restartRequired?: unknown }>('/api/harness/providers', {
        method: 'POST',
        body: JSON.stringify({ name: newRow.name, baseURL: newDraft.baseURL.trim(), models: [...newDraft.models], apiKey: newDraft.apiKeyInput.trim(), thinking: declaredThinking(newDraft) }),
      })
      // 只留 warnings/restartRequired——回包其余字段（provider 行等）不进 react-query 的 mutation 结果
      return {
        warnings: Array.isArray(r?.warnings) ? r.warnings.filter((w): w is string => typeof w === 'string') : [],
        restartRequired: r?.restartRequired === true,
      }
    },
    onMutate: () => setSavingKey(NEW_PROVIDER_KEY),
    onSuccess: async (res) => {
      const name = newRow.name
      if (res.warnings.length) toast.warning(res.warnings.join('；'))
      if (res.restartRequired) toast.warning(t('page.legion.toast.savedRestart', { slug: name }))
      // 入库即抹表单态（key 不留前端）；草稿行退场
      setNewDraft(emptyDraft())
      setNewName('')
      setCreating(false)
      toast.success(t('page.settings.models.createdToast', { label: name }))
      // 列表重拉（新行进 rail）+ agent/config 缓存失效（编制页的 modelRef 候选、PUT /api/config 全量校验都按新 provider 重算）
      await qc.invalidateQueries({ queryKey: ['harness-list'] })
      void qc.invalidateQueries({ queryKey: ['config'] })
      void qc.invalidateQueries({ queryKey: ['agents'] })
      setSelected(`${NEW_PROVIDER_HARNESS}/${name}`)
    },
    onError: e => toast.error(t('page.settings.models.saveFailed', { msg: e instanceof Error ? e.message : String(e) })),
    onSettled: () => setSavingKey(null),
  })

  const deleteKeyMutation = useMutation({
    mutationFn: async (p: ProviderRow) => {
      await j('/api/harness/key', { method: 'DELETE', body: JSON.stringify({ env: p.apiKeyEnv }) })
      return p
    },
    onSuccess: p => {
      toast.success(t('page.settings.models.keyDeletedToast', { label: p.displayLabel }))
      void qc.invalidateQueries({ queryKey: ['harness-list'] })
    },
    onError: e => toast.error(e instanceof Error ? e.message : String(e)),
  })

  const sel = providers.find(p => p.key === selected) ?? null

  const addModel = (p: ProviderRow) => {
    const d = draftOf(p.key)
    const m = d.modelInput.trim()
    if (!m) return
    patchDraft(p.key, { models: d.models.includes(m) ? d.models : [...d.models, m], modelInput: '' })
  }
  const removeModel = (key: string, m: string) => {
    const d = draftOf(key)
    patchDraft(key, { models: d.models.filter(x => x !== m) })
  }
  const toggleFound = (p: ProviderRow, m: string) => {
    const d = draftOf(p.key)
    patchDraft(p.key, { models: d.models.includes(m) ? d.models.filter(x => x !== m) : [...d.models, m] })
  }
  /** 勾／取消某个模型的思考档位；顺序照 Pi 的由低到高 */
  const toggleThinking = (p: ProviderRow, m: string, level: ThinkingLevel) => {
    const d = draftOf(p.key)
    const cur = d.thinking[m] ?? []
    const next = cur.includes(level) ? cur.filter(x => x !== level) : THINKING_LEVELS.filter(l => l === level || cur.includes(l))
    patchDraft(p.key, { thinking: { ...d.thinking, [m]: next } })
  }

  return (
    <section>
      <SectionHeader title={t('page.settings.models.title')} desc={t('page.settings.models.desc')} />
      <div className="mt-2 grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,260px)_minmax(0,1fr)]">
        {/* rail：provider 列表（+ 新建草稿行）+ 底部「添加供应商」 */}
        <div className="flex flex-col gap-2">
          {railRows.map(p => {
            const d = draftOf(p.key)
            const probeOk = probeState[p.key]?.status === 'connected'
            const dotClass = probeOk ? 'bg-emerald-500 shadow-[0_0_0_3px] shadow-emerald-500/25' : p.keyConfigured ? 'bg-emerald-500' : 'bg-border'
            const dotTitle = probeOk ? t('page.settings.models.dotConnected') : p.keyConfigured ? t('page.settings.models.dotKeySet') : t('page.settings.models.dotNoKey')
            return (
              <button
                key={p.key}
                type="button"
                data-testid={p.key === NEW_PROVIDER_KEY ? 'rail-new-provider' : undefined}
                onClick={() => setSelected(p.key)}
                className={cn(
                  'w-full rounded-xl border px-4 py-3 text-left transition-colors',
                  p.key === selected
                    ? 'border-primary/55 bg-primary/5 shadow-[0_0_0_1px] shadow-primary/25'
                    : 'hover:bg-accent/50',
                )}
              >
                <span className="flex items-center gap-2">
                  <span className="flex size-[22px] shrink-0 items-center justify-center rounded-md bg-primary/15 text-xs font-bold text-primary">
                    {p.displayLabel[0]}
                  </span>
                  <span className={cn('min-w-0 flex-1 truncate text-sm font-medium', p.key === NEW_PROVIDER_KEY && !p.name && 'text-muted-foreground')}>
                    {p.displayLabel}
                  </span>
                  <span className={cn('size-2 shrink-0 rounded-full', dotClass)} title={dotTitle} />
                </span>
                <span className="mt-1 block pl-[30px] text-xs text-muted-foreground">
                  {t('page.settings.models.modelsCount', { n: d.models.length, harness: p.harnessDisplay })}
                </span>
              </button>
            )
          })}
          {providers.length === 0 && !creating && (
            <p className="px-2 py-6 text-center text-[13px] text-muted-foreground">{t('page.settings.models.emptyRail')}</p>
          )}
          {piHarness && (
            <button
              type="button"
              data-testid="add-provider"
              disabled={creating}
              onClick={startCreating}
              className={cn(
                'mt-1 flex w-full items-center justify-center gap-1.5 rounded-xl border border-dashed px-4 py-2 text-[13px] text-muted-foreground transition-colors',
                'hover:bg-accent/50 hover:text-foreground disabled:pointer-events-none disabled:opacity-50',
              )}
            >
              <Plus className="size-3.5" />
              {t('page.settings.models.addProvider')}
            </button>
          )}
        </div>
        {/* detail：编辑器（未选中给空态）——新建草稿与已存 provider 同一张 ProviderCard */}
        <div className="min-w-0">
          {creating && selected === NEW_PROVIDER_KEY ? (
            <ProviderCard
              key={NEW_PROVIDER_KEY}
              provider={newRow}
              draft={newDraft}
              probe={probeState[NEW_PROVIDER_KEY]}
              probing={probing === NEW_PROVIDER_KEY}
              saving={savingKey === NEW_PROVIDER_KEY}
              onDraftChange={patch => patchDraft(NEW_PROVIDER_KEY, patch)}
              onAddModel={() => addModel(newRow)}
              onRemoveModel={m => removeModel(NEW_PROVIDER_KEY, m)}
              onToggleFound={m => toggleFound(newRow, m)}
              onToggleThinking={(m, l) => toggleThinking(newRow, m, l)}
              onProbe={() => probeMutation.mutate(newRow)}
              onSave={() => createMutation.mutate()}
              creating={{ name: newName, onNameChange: setNewName, onCancel: cancelCreating }}
            />
          ) : sel ? (
            <ProviderCard
              key={sel.key}
              provider={sel}
              draft={draftOf(sel.key)}
              probe={probeState[sel.key]}
              probing={probing === sel.key}
              saving={savingKey === sel.key}
              onDraftChange={patch => patchDraft(sel.key, patch)}
              onAddModel={() => addModel(sel)}
              onRemoveModel={m => removeModel(sel.key, m)}
              onToggleFound={m => toggleFound(sel, m)}
              onToggleThinking={(m, l) => toggleThinking(sel, m, l)}
              onProbe={() => probeMutation.mutate(sel)}
              onSave={() => saveMutation.mutate(sel)}
              onDeleteKey={() => deleteKeyMutation.mutate(sel)}
            />
          ) : (
            <div className="rounded-xl border border-dashed px-5 py-10 text-center">
              <p className="mb-1 text-sm font-medium text-foreground/70">{t('page.settings.models.emptyTitle')}</p>
              <p className="text-[13px] text-muted-foreground">{t('page.settings.models.emptyHint')}</p>
            </div>
          )}
        </div>
      </div>
    </section>
  )
}

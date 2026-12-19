// provider 编辑器（模型设置 detail 面）：照 Vue 版 ProviderCard.vue 的布局——
// header（kicker+大名+sub）、URL/Key 同行两列、探测行、模型标签区、高级折叠、底部按钮行。
// 新建供应商草稿走同一张卡（creating 属性）：多一行名称、保存=添加、可取消，其余布局/控件不变。
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronDown, ChevronRight, Eye, EyeOff, Loader2, Plus, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from 'cn'
import { THINKING_LEVELS, type ThinkingLevel } from '@/lib/thinking'
import type { ProviderDraft, ProviderRow, ProbeResult } from './types'

export interface ProviderCardProps {
  provider: ProviderRow
  draft: ProviderDraft
  probe?: ProbeResult
  probing: boolean
  saving: boolean
  onDraftChange: (patch: Partial<ProviderDraft>) => void
  onAddModel: () => void
  onRemoveModel: (m: string) => void
  onToggleFound: (m: string) => void
  /** 勾／取消某个模型的思考档位（只在 Pi 供应商上出现） */
  onToggleThinking: (model: string, level: ThinkingLevel) => void
  onProbe: () => void
  onSave: () => void
  /** 删已存 key（新建草稿无已存 key——不传即不出此按钮） */
  onDeleteKey?: () => void
  /** 新建供应商草稿态（Pi / OpenAI 兼容）：多出名称输入、保存=添加、可取消；
   *  无已存 key（环境变量行/删 key 不出现）。其余布局/控件与已存 provider 完全同一套 */
  creating?: { name: string; onNameChange: (v: string) => void; onCancel: () => void }
}

export function ProviderCard(p: ProviderCardProps) {
  const { t } = useTranslation()
  const [revealKey, setRevealKey] = useState(false)

  const { provider: pr, draft: d } = p
  // 探测结果是联合类型：只有真连上去的那一支带 models（「已保存的 key 不发往未保存地址」的拒发分支只有 detail）
  const found = p.probe && 'models' in p.probe ? p.probe.models ?? [] : []
  const creating = p.creating
  const isNew = creating !== undefined
  // 思考档位：只比还在模型表里的声明（移出模型表的旧声明不算未保存改动）
  const thinkingOf = (models: string[], thinking: ProviderDraft['thinking']) =>
    JSON.stringify(models.filter(m => thinking[m]?.length).map(m => [m, thinking[m]]))
  const dirty =
    d.baseURL !== pr.baseURL || JSON.stringify(d.models) !== JSON.stringify(pr.models) ||
    thinkingOf(d.models, d.thinking) !== thinkingOf(pr.models, pr.thinking ?? {})

  const keyHint = isNew
    ? t('page.settings.provider.keyHintNew')
    : pr.keyConfigured
      ? t('page.settings.provider.keyHintSaved', {
          masked: pr.keyMasked,
          source:
            pr.keySource === 'file'
              ? t('page.settings.provider.keySrcFile')
              : t('page.settings.provider.keySrcEnv', { env: pr.apiKeyEnv }),
        })
      : t('page.settings.provider.keyHintUnset', { env: pr.apiKeyEnv })

  let probeMessage = ''
  if (p.probe) {
    const st = p.probe
    if (st.status === 'connected') probeMessage = t('page.settings.provider.probeConnected', { n: st.models?.length ?? 0 })
    else if (st.status === 'auth_error') probeMessage = t('page.settings.provider.probeAuth')
    else if (st.status === 'unreachable') probeMessage = t('page.settings.provider.probeUnreachable')
    else probeMessage = t('page.settings.provider.probeOther', { status: st.status, detail: st.detail ?? '' })
  }

  return (
    <section className="min-w-0 overflow-hidden rounded-xl border">
      <header className="border-b bg-primary/5 px-5 py-4">
        <p className="mb-1 text-xs font-medium text-primary">
          {isNew ? t('page.settings.provider.kickerNew') : t('page.settings.provider.kicker')}
        </p>
        <h3 className="text-lg font-semibold tracking-tight">
          {isNew && !pr.name ? <span className="text-muted-foreground">{pr.displayLabel}</span> : pr.displayLabel}
        </h3>
        <p className="mt-1 text-[13px] text-muted-foreground">
          {pr.harnessDisplay} · {pr.protocol}
          {!isNew && dirty ? <> · {t('page.settings.provider.unsaved')}</> : null}
          {p.probe?.status === 'connected' ? <> · {t('page.settings.provider.connectedDot')}</> : null}
        </p>
      </header>

      <div className="flex flex-col gap-5 px-5 pt-5 pb-4">
        {/* 新建态：名称行（已存 provider 的名称=配置键，不可改名——不出此行） */}
        {creating ? (
          <div className="flex flex-col gap-1.5">
            <label className="text-[13px] font-medium" htmlFor={`name-${pr.key}`}>
              {t('page.settings.provider.nameLabel')}
            </label>
            <Input
              id={`name-${pr.key}`}
              value={creating.name}
              autoComplete="off"
              spellCheck={false}
              placeholder={t('page.settings.provider.namePlaceholder')}
              onChange={e => creating.onNameChange(e.target.value)}
              className="max-w-[420px] font-mono"
            />
            <p className="text-xs leading-relaxed text-muted-foreground">{t('page.settings.provider.nameHelp')}</p>
          </div>
        ) : null}
        {/* 地址与凭据一行两列——同一连接的两半 */}
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 lg:gap-5">
          <div className="flex min-w-0 flex-col gap-1.5">
            <label className="text-[13px] font-medium" htmlFor={`url-${pr.key}`}>
              {t('page.settings.provider.urlLabel')}
            </label>
            <Input
              id={`url-${pr.key}`}
              value={d.baseURL}
              placeholder="https://api.example.com"
              onChange={e => p.onDraftChange({ baseURL: e.target.value })}
            />
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t(isNew ? 'page.settings.provider.urlHelpNew' : 'page.settings.provider.urlHelp')}
            </p>
          </div>
          <div className="flex min-w-0 flex-col gap-1.5">
            <label className="text-[13px] font-medium" htmlFor={`key-${pr.key}`}>
              {t('page.settings.provider.apiKeyLabel')}
            </label>
            <div className="relative">
              <Input
                id={`key-${pr.key}`}
                type={revealKey ? 'text' : 'password'}
                value={d.apiKeyInput}
                autoComplete="off"
                placeholder={pr.keyConfigured ? t('page.settings.provider.keyKeepPlaceholder') : t('page.settings.provider.keyPastePlaceholder')}
                onChange={e => p.onDraftChange({ apiKeyInput: e.target.value })}
                className="pr-9"
              />
              <button
                type="button"
                aria-label={revealKey ? 'Hide' : 'Show'}
                className="absolute top-1/2 right-2 -translate-y-1/2 text-muted-foreground transition-colors hover:text-foreground"
                onClick={() => setRevealKey(v => !v)}
              >
                {revealKey ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
              </button>
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">{keyHint}</p>
          </div>
        </div>

        {/* 连接测试（先测后存：探测用表单里的值）——按钮+结果一行 */}
        <div className="flex w-fit max-w-full flex-wrap items-center gap-3 rounded-lg border border-primary/15 bg-primary/5 px-3 py-2.5">
          <Button size="sm" variant="outline" disabled={p.probing} onClick={p.onProbe}>
            {p.probing ? <Loader2 className="animate-spin" /> : null}
            {t('page.settings.provider.testConnection')}
          </Button>
          {probeMessage && (
            <p className={cn('text-[13px]', p.probe?.status === 'connected' ? 'text-emerald-600 dark:text-emerald-400' : 'text-destructive')}>
              {probeMessage}
            </p>
          )}
        </div>

        {/* 模型 */}
        <div className="flex flex-col gap-1.5">
          <label className="text-[13px] font-medium">{t('page.settings.provider.modelsLabel')}</label>
          <div className="flex flex-col gap-2">
            {d.models.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {d.models.map(m => (
                  <span
                    key={m}
                    className="inline-flex items-center gap-1 rounded-full border bg-muted/50 px-2.5 py-0.5 font-mono text-xs"
                  >
                    {m}
                    <button
                      type="button"
                      aria-label={`${t('page.settings.provider.deleteKey')} ${m}`}
                      className="text-muted-foreground transition-colors hover:text-destructive"
                      onClick={() => p.onRemoveModel(m)}
                    >
                      <X className="size-3" />
                    </button>
                  </span>
                ))}
              </div>
            )}
            <div className="flex max-w-[420px] gap-2">
              <Input
                value={d.modelInput}
                placeholder={t('page.settings.provider.modelInputPlaceholder')}
                onChange={e => p.onDraftChange({ modelInput: e.target.value })}
                onKeyDown={e => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    p.onAddModel()
                  }
                }}
              />
              <Button variant="outline" size="sm" disabled={!d.modelInput.trim()} onClick={p.onAddModel}>
                <Plus />
                {t('page.settings.provider.addModel')}
              </Button>
            </div>
            {found.length > 0 && (
              <div className="text-xs">
                <button
                  type="button"
                  className="inline-flex items-center gap-0.5 text-muted-foreground transition-colors hover:text-foreground"
                  onClick={() => p.onDraftChange({ showFound: !d.showFound })}
                >
                  {d.showFound ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
                  {t('page.settings.provider.foundToggle', { n: found.length })}
                </button>
                {d.showFound && (
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {found.map(m => {
                      const on = d.models.includes(m)
                      return (
                        <button
                          key={m}
                          type="button"
                          onClick={() => p.onToggleFound(m)}
                          className={cn(
                            'rounded-full border px-2.5 py-0.5 font-mono text-[11.5px] transition-colors',
                            on ? 'border-emerald-500/60 text-emerald-600 dark:text-emerald-400' : 'text-muted-foreground hover:text-foreground',
                          )}
                        >
                          {on ? '✓ ' : ''}
                          {m}
                        </button>
                      )
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">{t('page.settings.provider.modelsHelp')}</p>
        </div>

        {/* 思考强度：每个模型下面勾选它支持的档位；一个都不勾＝这个模型不传档位 */}
        {pr.harnessName === 'pi' && d.models.length > 0 && (
          <div className="flex flex-col gap-2">
            <span className="text-[13px] font-medium">{t('page.settings.provider.thinkingLabel')}</span>
            {d.models.map(m => (
              <div key={m} className="flex flex-wrap items-center gap-1.5" data-testid={`thinking-row-${m}`}>
                <span className="min-w-[150px] font-mono text-xs">{m}</span>
                {THINKING_LEVELS.map(level => {
                  const on = (d.thinking[m] ?? []).includes(level)
                  return (
                    <button
                      key={level}
                      type="button"
                      aria-pressed={on}
                      onClick={() => p.onToggleThinking(m, level)}
                      className={cn(
                        'rounded-full border px-2.5 py-0.5 text-[11.5px] transition-colors',
                        on ? 'border-emerald-500/60 text-emerald-600 dark:text-emerald-400' : 'text-muted-foreground hover:text-foreground',
                      )}
                    >
                      {on ? '✓ ' : ''}
                      {level}
                    </button>
                  )
                })}
              </div>
            ))}
            <p className="text-xs leading-relaxed text-muted-foreground">{t('page.settings.provider.thinkingHelp')}</p>
          </div>
        )}

        {/* 高级设置折叠区（details 原生语义） */}
        <details className="rounded-lg border bg-primary/[0.03] px-3.5 py-3">
          <summary className="cursor-pointer select-none text-[13px] font-medium">
            {t('page.settings.provider.advancedSummary')}
          </summary>
          <div className="mt-3 flex flex-col gap-3">
            <div className="flex flex-col gap-1">
              <span className="text-[13px] font-medium">{t('page.settings.provider.envVarLabel')}</span>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {creating ? (
                  t('page.settings.provider.envVarPending')
                ) : (
                  <code className="rounded bg-muted px-1 py-0.5 font-mono">{pr.apiKeyEnv}</code>
                )}
                {t('page.settings.provider.vaultHead')}
                <code className="rounded bg-muted px-1 py-0.5 font-mono">~/.hardesk/credentials.json</code>
                {t('page.settings.provider.vaultTail')}
              </p>
            </div>
            <div className="flex flex-col gap-1">
              <span className="text-[13px] font-medium">{t('page.settings.provider.protocolLabel')}</span>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {t('page.settings.provider.protocolHelp', { protocol: pr.protocol })}
              </p>
            </div>
          </div>
        </details>

        {/* 底部按钮行：保存左，删 key 危险动作右 */}
        <div className="flex items-center gap-2.5 border-t pt-3.5">
          <Button size="sm" disabled={p.saving} onClick={p.onSave}>
            {p.saving ? <Loader2 className="animate-spin" /> : null}
            {isNew ? t('page.settings.provider.createBtn') : t('page.settings.provider.save')}
          </Button>
          {creating ? (
            <Button size="sm" variant="ghost" disabled={p.saving} onClick={creating.onCancel}>
              {t('common.cancel')}
            </Button>
          ) : null}
          {pr.keySource === 'file' && p.onDeleteKey && (
            <Button size="sm" variant="ghost" className="ml-auto text-destructive hover:text-destructive" onClick={p.onDeleteKey}>
              {t('page.settings.provider.deleteKey')}
            </Button>
          )}
        </div>
      </div>
    </section>
  )
}

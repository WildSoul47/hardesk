// 军团卡全维度编辑表单（批 D 从 agent-edit-dialog 抽出共用）：基础 / Prompt / 技能三态 / MCP / 高级。
// 表单态在组件内自持、随 card 重置；提交时打平成 AgentEditPayload 交给宿面（军团弹窗 / 画布抽屉）
// 走同一条保存产道 saveAgentCard。底部动作区（取消/保存按钮）由宿面经 actions 传入。
import { useEffect, useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Loader2, Plus, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from '@/components/ui/select'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import { cn } from 'cn'
import { useTRPC } from '@/lib/trpc'
import { useAuth } from '@/lib/auth'
import { thinkingChoices, type ModelThinking } from '@/lib/thinking'
import { ThinkingSelect } from '@/components/thinking-select'
import { limitsOf } from '@shared/schemas/limits'
import type { AgentCard, AgentEditPayload, AgentProps, SkillMode } from './types'

interface EditForm {
  name: string
  role: string
  modelRef: string
  harness: string
  mode: string
  description: string
  systemPrompt: string
  thinking: string
  skills: { identifier: string; mode: SkillMode }[]
  mcps: string[]
  params: string
  maxCredits: string
  maxRetries: string
}

export function formOf(card: AgentCard | null): EditForm {
  if (!card) {
    return {
      name: '', role: '', modelRef: '', harness: 'pi', mode: 'auto',
      description: '', systemPrompt: '', thinking: '', skills: [], mcps: [], params: '', maxCredits: '', maxRetries: '',
    }
  }
  // props 按配置文件里的形状读（AgentProps）；运行上限读实际生效的那一份（limitsOf：聚成一项的 limits 优先，
  // 这张表单早期写的平铺 maxCredits / maxRetries 也认——保存时统一改写成 limits）
  const props: AgentProps = card.props ?? {}
  const limits = limitsOf(props)
  return {
    name: card.name,
    role: card.role,
    modelRef: card.model_ref,
    harness: card.harness || 'pi',
    mode: card.mode || 'auto',
    description: card.description ?? '',
    systemPrompt: props.systemPrompt ?? '',
    thinking: props.thinking ?? '',
    skills: (card.skills ?? []).map(s =>
      typeof s === 'string' ? { identifier: s, mode: 'pinned' as SkillMode } : { identifier: s.identifier, mode: s.mode ?? 'pinned' },
    ),
    mcps: card.mcps ?? [],
    params: JSON.stringify(props.params ?? {}, null, 2),
    maxCredits: limits?.maxCredits != null ? String(limits.maxCredits) : '',
    maxRetries: limits?.maxRetries != null ? String(limits.maxRetries) : '',
  }
}

function parseNum(s: string): number | null {
  const v = s.trim()
  if (v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

export interface AgentEditorFormProps {
  card: AgentCard | null
  modelOptions: string[]
  skillOptions: { label: string; value: string }[]
  /** harness 下拉选项（宿面拉 tRPC harnessList 生成，含加载兑底） */
  harnessOptions: { label: string; value: string }[]
  /** Pi 各模型声明的思考档位（宿面从 tRPC harnessList 摊平；缺省＝都当没声明，放开全部档位） */
  modelThinking?: ModelThinking
  saving?: boolean
  /** 提交时打平成 payload 交给宿面（宿面走 saveAgentCard 同一条产道） */
  onSave: (payload: AgentEditPayload) => void
  /** 表单与初始值出现/消除差异时上报（画布抽屉用来拦截「未保存的卡片改动」） */
  onDirtyChange?: (dirty: boolean) => void
  /** 底部动作区（取消/保存按钮由宿面提供；type=submit 触发提交） */
  actions?: ReactNode
}

export function AgentEditorForm(p: AgentEditorFormProps) {
  const { t } = useTranslation()
  const { isAdmin } = useAuth()
  const api = useTRPC()
  const registry = useQuery(api.mcp.queryOptions(undefined, { enabled: isAdmin && p.card !== null }))
  const [form, setForm] = useState<EditForm>(() => formOf(p.card))

  // 换卡（或保存后缓存刷新带来新对象）时重置表单
  useEffect(() => {
    setForm(formOf(p.card))
  }, [p.card])

  useEffect(() => {
    p.onDirtyChange?.(JSON.stringify(form) !== JSON.stringify(formOf(p.card)))
  }, [form, p.card, p.onDirtyChange])

  const modeOptions = [
    { label: t('page.legion.modeOptAuto'), value: 'auto' },
    { label: t('page.legion.modeOptPlan'), value: 'plan' },
    { label: t('page.legion.modeOptAsk'), value: 'ask' },
    { label: t('page.legion.modeOptImplement'), value: 'implement' },
  ]
  const skillModeOptions: { label: string; value: SkillMode }[] = [
    { label: t('page.legion.skillPinned'), value: 'pinned' },
    { label: t('page.legion.skillAuto'), value: 'auto' },
    { label: t('page.legion.skillDisabled'), value: 'disabled' },
  ]
  const harnessOptions = p.harnessOptions
  const mcpServers = isAdmin && registry.isSuccess ? registry.data.servers : []
  const enabledMcps = mcpServers.filter(m => m.enabled)
  const enabledMcpIds = new Set(enabledMcps.map(m => m.id))
  const unavailableSelections = [...new Set(form.mcps)].filter(id => !enabledMcpIds.has(id))
  const hasUnavailableAddition = unavailableSelections.some(id => !p.card?.mcps?.includes(id))
  const removeMcp = (id: string) => setForm(f => ({ ...f, mcps: f.mcps.filter(x => x !== id) }))

  const submit = () => {
    if (!p.card || hasUnavailableAddition) return
    p.onSave({
      slug: p.card.slug,
      name: form.name,
      role: form.role,
      modelRef: form.modelRef,
      harness: form.harness,
      mode: form.mode,
      description: form.description,
      systemPrompt: form.systemPrompt,
      thinking: form.harness === 'pi' ? form.thinking : '',
      skills: form.skills,
      mcps: form.mcps,
      params: form.params,
      maxCredits: parseNum(form.maxCredits),
      maxRetries: parseNum(form.maxRetries),
    })
  }

  const field = (id: string, label: string, node: React.ReactNode, hint?: string) => (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      {node}
      {hint ? <p className="text-xs leading-5 text-muted-foreground">{hint}</p> : null}
    </div>
  )

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={e => {
        e.preventDefault()
        submit()
      }}
    >
      <Tabs defaultValue="basic">
        <TabsList className="flex-wrap">
          <TabsTrigger value="basic">{t('page.legion.tabs.basic')}</TabsTrigger>
          <TabsTrigger value="prompt">{t('page.legion.tabs.prompt')}</TabsTrigger>
          <TabsTrigger value="skills">{t('page.legion.tabs.skills')}</TabsTrigger>
          <TabsTrigger value="mcp">{t('page.legion.tabs.mcp')}</TabsTrigger>
          <TabsTrigger value="advanced">{t('page.legion.tabs.advanced')}</TabsTrigger>
        </TabsList>

        {/* 基础 */}
        <TabsContent value="basic" className="mt-4">
          <div className="grid grid-cols-1 gap-x-4 gap-y-4 sm:grid-cols-2">
            {field('agent-name', t('page.legion.form.name'), (
              <Input id="agent-name" value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} />
            ))}
            {field('agent-role', t('page.legion.form.role'), (
              <Input id="agent-role" value={form.role} onChange={e => setForm(f => ({ ...f, role: e.target.value }))} />
            ))}
            {field('agent-model', t('page.legion.form.model'), (
              <Select value={form.modelRef} onValueChange={v => setForm(f => ({ ...f, modelRef: String(v) }))}>
                <SelectTrigger id="agent-model" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {p.modelOptions.map(m => (
                    <SelectItem key={m} value={m}>{m}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ))}
            {form.harness === 'pi' && field('agent-thinking', t('page.legion.form.thinking'), (
              <ThinkingSelect
                id="agent-thinking"
                value={form.thinking}
                choices={thinkingChoices(p.modelThinking ?? {}, form.modelRef, form.thinking)}
                onValueChange={v => setForm(f => ({ ...f, thinking: v }))}
              />
            ))}
            {field('agent-harness', t('page.legion.form.harness'), (
              <Select value={form.harness} onValueChange={v => setForm(f => ({ ...f, harness: String(v) }))}>
                <SelectTrigger id="agent-harness" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {harnessOptions.map(o => (
                    <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ))}
            {field('agent-mode', t('page.legion.form.mode'), (
              <Select value={form.mode} onValueChange={v => setForm(f => ({ ...f, mode: String(v) }))}>
                <SelectTrigger id="agent-mode" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {modeOptions.map(o => (
                    <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ))}
            {field('agent-desc', t('page.legion.form.desc'), (
              <Input id="agent-desc" value={form.description} onChange={e => setForm(f => ({ ...f, description: e.target.value }))} />
            ))}
          </div>
        </TabsContent>

        {/* Prompt */}
        <TabsContent value="prompt" className="mt-4">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="agent-prompt">{t('page.legion.promptLabel')}</Label>
            <Textarea
              id="agent-prompt"
              rows={10}
              placeholder={t('page.legion.promptPlaceholder')}
              value={form.systemPrompt}
              onChange={e => setForm(f => ({ ...f, systemPrompt: e.target.value }))}
            />
          </div>
        </TabsContent>

        {/* 技能三态 */}
        <TabsContent value="skills" className="mt-4">
          <div className="flex flex-col gap-2.5">
            <p className="text-xs text-muted-foreground">{t('page.legion.skillsHint')}</p>
            {form.skills.map((s, i) => (
              <div key={i} className="flex items-center gap-2">
                <div className="min-w-0 flex-1">
                  <Select
                    value={s.identifier || null}
                    onValueChange={v => {
                      const id = String(v)
                      setForm(f => ({ ...f, skills: f.skills.map((x, j) => (j === i ? { ...x, identifier: id } : x)) }))
                    }}
                  >
                    <SelectTrigger size="sm" className="w-full">
                      <SelectValue placeholder={t('page.legion.pickSkill')} />
                    </SelectTrigger>
                    <SelectContent>
                      {p.skillOptions.map(o => (
                        <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="w-[160px] shrink-0">
                  <Select
                    value={s.mode}
                    onValueChange={v => {
                      const mode = String(v) as SkillMode
                      setForm(f => ({ ...f, skills: f.skills.map((x, j) => (j === i ? { ...x, mode } : x)) }))
                    }}
                  >
                    <SelectTrigger size="sm" className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {skillModeOptions.map(o => (
                        <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  className="shrink-0 text-destructive hover:text-destructive"
                  aria-label={t('page.legion.remove')}
                  onClick={() => setForm(f => ({ ...f, skills: f.skills.filter((_, j) => j !== i) }))}
                >
                  <X />
                </Button>
              </div>
            ))}
            <Button
              variant="outline"
              className="w-full border-dashed"
              onClick={() => setForm(f => ({ ...f, skills: [...f.skills, { identifier: '', mode: 'pinned' }] }))}
            >
              <Plus />
              {t('page.legion.addSkillBtn')}
            </Button>
          </div>
        </TabsContent>

        {/* MCP */}
        <TabsContent value="mcp" className="mt-4">
          <div className="flex flex-col gap-2.5">
            <p className="text-xs text-muted-foreground">{t('page.legion.mcpHint')}</p>
            {!isAdmin ? (
              <p className="text-xs text-muted-foreground">{t('page.legion.mcpAdminOnly')}</p>
            ) : registry.isPending ? (
              <p role="status" className="text-xs text-muted-foreground">{t('page.settings.mcp.loading')}</p>
            ) : registry.isError ? (
              <div className="flex items-center gap-2 text-xs">
                <p role="alert" className="text-destructive">{t('page.settings.mcp.loadFailed')}</p>
                <Button type="button" size="xs" variant="outline" onClick={() => void registry.refetch()}>{t('page.settings.mcp.retry')}</Button>
              </div>
            ) : enabledMcps.length === 0 && (
              <p className="text-xs text-muted-foreground">{t('page.legion.mcpEmpty')}</p>
            )}
            <div className="flex flex-wrap gap-2">
              {enabledMcps.map(m => {
                const on = form.mcps.includes(m.id)
                return (
                  <Button
                    key={m.id}
                    type="button"
                    variant="outline"
                    size="sm"
                    title={m.id}
                    onClick={() => {
                      if (on) removeMcp(m.id)
                      else setForm(f => f.mcps.includes(m.id) ? f : { ...f, mcps: [...f.mcps, m.id] })
                    }}
                    className={cn('rounded-full', on && 'border-emerald-500/60 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400')}
                    aria-pressed={on}
                  >
                    {on && <span aria-hidden="true">✓</span>}
                    {m.name}
                  </Button>
                )
              })}
              {unavailableSelections.map(id => {
                const server = mcpServers.find(m => m.id === id)
                const name = server?.name ?? id
                const status = server ? 'page.settings.mcp.disabled'
                  : isAdmin && registry.isSuccess ? 'page.legion.mcpUnregistered' : 'page.legion.mcpUnavailable'
                return (
                  <Button key={id} type="button" variant="outline" size="sm" className="rounded-full text-muted-foreground"
                    onClick={() => removeMcp(id)} aria-label={t('page.legion.mcpRemove', { name })} title={id}>
                    {name} · {t(status)}
                    <X />
                  </Button>
                )
              })}
            </div>
          </div>
        </TabsContent>

        {/* 高级：运行上限（预算 / 重试）/ 参数 */}
        <TabsContent value="advanced" className="mt-4">
          <div className="grid grid-cols-1 gap-x-4 gap-y-4 sm:grid-cols-2">
            {field('agent-credits', t('page.legion.budgetLabel'), (
              <Input
                id="agent-credits"
                type="number"
                min={1000}
                step={10000}
                value={form.maxCredits}
                onChange={e => setForm(f => ({ ...f, maxCredits: e.target.value }))}
              />
            ), t('page.legion.budgetHint'))}
            {field('agent-retries', t('page.legion.retryLabel'), (
              <Input
                id="agent-retries"
                type="number"
                min={0}
                max={10}
                value={form.maxRetries}
                onChange={e => setForm(f => ({ ...f, maxRetries: e.target.value }))}
              />
            ), t('page.legion.retryHint'))}
          </div>
          <div className="mt-4 flex flex-col gap-1.5">
            <Label htmlFor="agent-params">{t('page.legion.paramsLabel')}</Label>
            <Textarea
              id="agent-params"
              rows={4}
              placeholder={'{"temperature": 0.7}'}
              className="font-mono text-xs"
              value={form.params}
              onChange={e => setForm(f => ({ ...f, params: e.target.value }))}
            />
          </div>
        </TabsContent>
      </Tabs>

      {hasUnavailableAddition && (
        <p role="alert" className="text-xs text-destructive">{t('page.legion.mcpStale')}</p>
      )}
      {p.actions ?? (
        <Button type="submit" disabled={p.saving || hasUnavailableAddition}>
          {p.saving ? <Loader2 className="animate-spin" /> : null}
          {t('page.legion.saveBtn')}
        </Button>
      )}
    </form>
  )
}

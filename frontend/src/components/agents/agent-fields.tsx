// Agent 字段编辑器（批 1 UI）：一份 Agent 定义十三字段的受控表单，按「身份/模型/执行器/行为档/工具/
// 系统提示词/技能/记忆挂载/运行上限」九段分节。自包含：不吃页面状态、不发请求——模型/技能/MCP 选项、
// 执行器显示名与 onAddMcp（「添加 MCP」按钮）都由宿面传入；批 2 的画布节点浮层直接内嵌本组件。
// 字段含义见 docs/agent-definition/02-agent.md、03-model-harness-mode-tools.md。
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Plus, X } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { ThinkingSelect } from '@/components/thinking-select'
import { cn } from 'cn'
import {
  AGENT_MODES,
  BUILTIN_TOOLS,
  builtinEntryOf,
  presetBuiltinTools,
  type AgentDefinition,
  type AgentHarness,
  type AgentMode,
  type AgentModel,
  type CustomToolEntry,
  type MemoryMount,
  type PermissionPolicy,
  type SkillMount,
  type ToolConfig,
  type ToolEntry,
} from '@shared/schemas/agentDef'
import type { SkillMode } from '@shared/schemas/skills'
import { SELF_MCP_ID } from '@shared/schemas/mcp'

type BuiltinEntry = Extract<ToolEntry, { type: 'builtin' }>
type McpEntry = Extract<ToolEntry, { type: 'mcp' }>

/** 执行器下拉项：清单来自项目 harnessList；models 已按 provider 摊平并去重，efforts 是该模型声明的推理强度档位 */
export interface AgentHarnessOption {
  name: AgentHarness
  displayName: string
  models: { id: string; efforts: string[] }[]
}
export interface AgentSkillOption { id: string; label: string }
export interface AgentMcpOption { id: string; name: string }
export interface AgentMemoryStoreOption { id: string }

export interface AgentFieldsProps {
  /** 定义形状的对象（编辑＝agentsGet 回包；新建＝页面拼的缺省） */
  value: AgentDefinition
  onChange: (next: AgentDefinition) => void
  /** true＝编辑态：id 只读展示；false＝新建态：id 输入归宿面管，这里不出现 */
  idLocked: boolean
  harnesses: AgentHarnessOption[]
  skills: AgentSkillOption[]
  /** 已启用、可选挂载的 MCP 服务器 */
  mcps: AgentMcpOption[]
  /** 项目里已建的记忆库（挂载只认已建的库——所以这里从清单里选，不手打名字） */
  memoryStores: AgentMemoryStoreOption[]
  /** 「添加 MCP」按钮的回调（当场登记并选中——宿面决定是否提供，如仅管理员） */
  onAddMcp?: () => void
  /** true＝画布上的内联 Agent（批 2）：名称选填，空＝用节点名（库里那份名称必填，不传本开关） */
  nameOptional?: boolean
}


function Section({ title, extra, hint, children }: {
  title: string
  extra?: React.ReactNode
  hint?: string
  children: React.ReactNode
}) {
  return (
    <section className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold tracking-tight">{title}</h3>
        {extra}
        {hint ? <span className="text-xs text-muted-foreground">{hint}</span> : null}
      </div>
      {children}
    </section>
  )
}

function Field({ id, label, children, hint }: {
  id: string
  label: string
  children: React.ReactNode
  hint?: React.ReactNode
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint ? <div className="text-xs leading-5 text-muted-foreground">{hint}</div> : null}
    </div>
  )
}

function RemoveRowButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <Button
      type="button"
      size="icon-sm"
      variant="ghost"
      className="shrink-0 text-destructive hover:text-destructive"
      aria-label={label}
      onClick={onClick}
    >
      <X />
    </Button>
  )
}

// —— 键值对行（metadata / model.params 共用）：对象 ⇄ 行，值尽量保型（能 JSON.parse 就 parse，不行留字符串）——
interface KvRow { key: string; value: string }

function kvRowsOf(record: Record<string, unknown>): KvRow[] {
  return Object.entries(record).map(([key, v]) => ({ key, value: typeof v === 'string' ? v : JSON.stringify(v) }))
}

function kvRecordOf(rows: KvRow[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const r of rows) {
    const k = r.key.trim()
    if (!k) continue
    let v: unknown = r.value
    try {
      v = JSON.parse(r.value) as unknown
    } catch {
      /* 非法 JSON＝按字符串存 */
    }
    out[k] = v
  }
  return out
}

function KeyValueRows({ record, onRecordChange, keyPlaceholder, valuePlaceholder, addLabel, removeLabel }: {
  record: Record<string, unknown>
  onRecordChange: (next: Record<string, unknown>) => void
  keyPlaceholder: string
  valuePlaceholder: string
  addLabel: string
  removeLabel: string
}) {
  // 键还没起名的行只存在本地（blanks），不进 record——record 键唯一、序列化时丢空键
  const [blanks, setBlanks] = useState(0)
  const rows = [...kvRowsOf(record), ...Array.from({ length: blanks }, () => ({ key: '', value: '' }))]
  const setRows = (next: KvRow[]) => {
    const body: KvRow[] = []
    let trailing = 0
    for (const r of next) {
      if (r.key.trim() === '') trailing += 1
      else body.push(r)
    }
    setBlanks(trailing)
    onRecordChange(kvRecordOf(body))
  }
  return (
    <div className="flex flex-col gap-1.5">
      {rows.map((r, i) => (
        <div key={i} className="flex items-center gap-1.5">
          <Input
            aria-label={`${keyPlaceholder} ${i + 1}`}
            value={r.key}
            placeholder={keyPlaceholder}
            className="w-36 shrink-0 font-mono text-xs"
            onChange={e => setRows(rows.map((x, j) => (j === i ? { ...x, key: e.target.value } : x)))}
          />
          <Input
            aria-label={`${valuePlaceholder} ${i + 1}`}
            value={r.value}
            placeholder={valuePlaceholder}
            className="min-w-0 flex-1 font-mono text-xs"
            onChange={e => setRows(rows.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))}
          />
          <RemoveRowButton label={removeLabel} onClick={() => setRows(rows.filter((_, j) => j !== i))} />
        </div>
      ))}
      <Button type="button" variant="outline" className="w-full border-dashed" onClick={() => setBlanks(n => n + 1)}>
        <Plus />
        {addLabel}
      </Button>
    </div>
  )
}

/** 数字输入（运行上限）：空串/非整数＝不写；本地持有文本，避免中途输入被来回抹掉 */
function NumberField({ id, label, hint, num, min, max, onCommit }: {
  id: string
  label: string
  hint?: string
  num: number | undefined
  min?: number
  max?: number
  onCommit: (n: number | undefined) => void
}) {
  const [text, setText] = useState(() => (num != null ? String(num) : ''))
  const change = (v: string) => {
    setText(v)
    const s = v.trim()
    if (s === '') return onCommit(undefined)
    const n = Number(s)
    onCommit(Number.isSafeInteger(n) ? n : undefined)
  }
  return (
    <Field id={id} label={label} hint={hint}>
      <Input id={id} type="number" inputMode="numeric" min={min} max={max} step={1} value={text} onChange={e => change(e.target.value)} />
    </Field>
  )
}

function modelOf(id: string, effort: string | undefined, params: Record<string, unknown> | undefined): AgentModel {
  const out: AgentModel = { id, params: params ?? {} }
  if (effort) out.effort = effort
  return out
}

// —— 自定义工具（丙档，规格 03 §4）：模型发起结构化调用，人执行后把结果交回，会话继续 ——
// input_schema 编辑成 JSON 文本：解析合法（object 且带 properties，规则同后端 Zod 与 customToolProblems）
// 才提交进定义；非法就留在草稿里就地报错，绝不把写坏的 schema 塞进定义。
function parseCustomSchema(text: string): { ok: true; value: Record<string, unknown> } | { ok: false; msg?: string; rule?: boolean } {
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch (e) {
    return { ok: false, msg: e instanceof Error ? e.message : String(e) }
  }
  const properties = (v as { properties?: unknown } | null)?.properties
  if (!v || typeof v !== 'object' || Array.isArray(v) || !properties || typeof properties !== 'object' || Array.isArray(properties)) {
    return { ok: false, rule: true }
  }
  return { ok: true, value: v as Record<string, unknown> }
}

function CustomToolsEditor({ entries, onPatch, onRemove, onAdd, removeLabel }: {
  entries: CustomToolEntry[]
  onPatch: (i: number, patch: Partial<CustomToolEntry>) => void
  onRemove: (i: number) => void
  onAdd: () => void
  removeLabel: string
}) {
  const { t } = useTranslation()
  const f = (key: string) => t(`page.agents.fields.${key}`)
  // schema 文本草稿（按行存）：没动过＝按定义里的 schema 转成好读的缩进格式
  const [drafts, setDrafts] = useState<Record<number, string>>({})
  const setSchemaDraft = (i: number, text: string) => {
    setDrafts(d => ({ ...d, [i]: text }))
    const parsed = parseCustomSchema(text)
    if (parsed.ok) onPatch(i, { input_schema: parsed.value })
  }
  const removeRow = (i: number) => {
    // 草稿跟着行走：删掉第 i 行后，后面的草稿整体前移一位
    setDrafts(d => {
      const next: Record<number, string> = {}
      for (const [k, text] of Object.entries(d)) {
        const n = Number(k)
        if (n < i) next[n] = text
        else if (n > i) next[n - 1] = text
      }
      return next
    })
    onRemove(i)
  }
  // name/description 的行内提示（与后端同一套规则：长度、mcp__ 前缀、同一 Agent 内不重名）
  const nameProblemKey = (i: number) => {
    const name = entries[i]?.name ?? ''
    if (name.length < 1 || name.length > 128) return 'customToolNameRule'
    if (name.startsWith('mcp__')) return 'customToolNameMcp'
    if (entries.some((o, j) => j !== i && o.name === name)) return 'customToolNameDup'
    return ''
  }
  return (
    <div className="flex flex-col gap-1.5">
      {entries.map((e, i) => {
        const text = drafts[i] ?? JSON.stringify(e.input_schema, null, 2)
        const parsed = parseCustomSchema(text)
        const nameKey = nameProblemKey(i)
        const descBad = e.description.length < 1 || e.description.length > 4096
        return (
          <div key={i} className="rounded-lg border p-2.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <Input
                aria-label={f('customToolName')}
                value={e.name}
                placeholder={f('customToolNamePlaceholder')}
                maxLength={128}
                className="w-56 shrink-0 font-mono text-xs"
                onChange={ev => onPatch(i, { name: ev.target.value })}
              />
              <Input
                aria-label={f('customToolDescription')}
                value={e.description}
                placeholder={f('customToolDescriptionPlaceholder')}
                maxLength={4096}
                className="min-w-40 flex-1 text-xs"
                onChange={ev => onPatch(i, { description: ev.target.value })}
              />
              <RemoveRowButton label={removeLabel} onClick={() => removeRow(i)} />
            </div>
            <Textarea
              aria-label={f('customToolSchema')}
              value={text}
              rows={5}
              spellCheck={false}
              className="mt-1.5 font-mono text-xs"
              onChange={ev => setSchemaDraft(i, ev.target.value)}
            />
            {!parsed.ok && (
              <p className="mt-1 text-xs text-destructive">
                {parsed.rule
                  ? f('customToolSchemaRule')
                  : t('page.agents.fields.customToolSchemaInvalid', { msg: parsed.msg ?? '' })}
              </p>
            )}
            {nameKey && <p className="mt-1 text-xs text-destructive">{f(nameKey)}</p>}
            {descBad && <p className="mt-1 text-xs text-destructive">{f('customToolDescRule')}</p>}
          </div>
        )
      })}
      <Button type="button" variant="outline" className="w-full border-dashed" onClick={onAdd}>
        <Plus />
        {f('customToolAdd')}
      </Button>
    </div>
  )
}

/** 内置工具的逐工具状态：configs 里没写＝缺省（开 + 自动执行） */
function toolStateOf(entry: BuiltinEntry | undefined, name: string): { enabled: boolean; policy: PermissionPolicy } {
  const c = entry?.configs.find(x => x.name === name)
  return { enabled: c?.enabled ?? true, policy: c?.permission_policy?.type ?? 'always_allow' }
}

/** 逐工具写回：与缺省一致就不写条目（configs 只在要改缺省时写，同 03 章的继承规则） */
function configsOf(entry: BuiltinEntry | undefined, name: string, next: { enabled: boolean; policy: PermissionPolicy }): ToolConfig[] {
  const rest = (entry?.configs ?? []).filter(x => x.name !== name)
  if (next.enabled && next.policy === 'always_allow') return rest
  return [...rest, { name, enabled: next.enabled, permission_policy: { type: next.policy } }]
}

/** 第 i 个自定义工具条目在 tools 数组里的真下标：自定义条目可能混在数组中间（手改文件的定义），不能按位置数 */
function customIndexOf(tools: ToolEntry[], i: number): number {
  let seen = -1
  return tools.findIndex(e => {
    if (e.type !== 'custom') return false
    seen += 1
    return seen === i
  })
}

const MODE_META: Record<AgentMode, { label: 'modeAuto' | 'modePlan' | 'modeAsk' | 'modeImplement'; desc: 'modeAutoDesc' | 'modePlanDesc' | 'modeAskDesc' | 'modeImplementDesc' }> = {
  auto: { label: 'modeAuto', desc: 'modeAutoDesc' },
  plan: { label: 'modePlan', desc: 'modePlanDesc' },
  ask: { label: 'modeAsk', desc: 'modeAskDesc' },
  implement: { label: 'modeImplement', desc: 'modeImplementDesc' },
}

const SKILL_MODE_META: Record<SkillMode, 'skillModePinned' | 'skillModeAuto' | 'skillModeDisabled'> = {
  pinned: 'skillModePinned',
  auto: 'skillModeAuto',
  disabled: 'skillModeDisabled',
}

export function AgentFields({ value, onChange, idLocked, harnesses, skills, mcps, memoryStores, onAddMcp, nameOptional }: AgentFieldsProps) {
  const { t } = useTranslation()
  const f = (key: string) => t(`page.agents.fields.${key}`)
  const set = (patch: Partial<AgentDefinition>) => onChange({ ...value, ...patch })

  const harnessOption = harnesses.find(h => h.name === value.harness)
  const modelOption = harnessOption?.models.find(m => m.id === value.model.id)
  // 推理强度可选档＝该模型声明的；现值不在声明里（旧配置残留）就保着不让人看着空白
  const effortChoices = (() => {
    const declared = modelOption?.efforts ?? []
    const cur = value.model.effort
    if (!cur) return declared
    return declared.includes(cur) ? declared : [cur, ...declared]
  })()

  const setModelId = (id: string) => {
    const efforts = harnesses.find(h => h.name === value.harness)?.models.find(m => m.id === id)?.efforts ?? []
    const keep = value.model.effort != null && efforts.includes(value.model.effort)
    onChange({ ...value, model: modelOf(id, keep ? value.model.effort : undefined, value.model.params) })
  }
  const setEffort = (effort: string) =>
    onChange({ ...value, model: modelOf(value.model.id, effort || undefined, value.model.params) })
  const setHarness = (name: string) => {
    const efforts = harnesses.find(h => h.name === name)?.models.find(m => m.id === value.model.id)?.efforts ?? []
    const keep = value.model.effort != null && efforts.includes(value.model.effort)
    onChange({ ...value, harness: name as AgentHarness, model: modelOf(value.model.id, keep ? value.model.effort : undefined, value.model.params) })
  }

  // —— 工具区状态 ——
  const builtin = builtinEntryOf(value)
  const mcpEntries = value.tools.filter((e): e is McpEntry => e.type === 'mcp')
  const customEntries = value.tools.filter((e): e is CustomToolEntry => e.type === 'custom')
  const setTools = (tools: ToolEntry[]) => onChange({ ...value, tools })
  // 重建「内置 + MCP」时把自定义条目原样带到队尾——开关内置工具集不许丢掉自定义工具
  const toggleBuiltin = (on: boolean) =>
    setTools(on
      ? [{ type: 'builtin', configs: builtin?.configs ?? [] }, ...mcpEntries, ...customEntries]
      : [...mcpEntries, ...customEntries])
  const setTool = (name: string, patch: Partial<{ enabled: boolean; policy: PermissionPolicy }>) => {
    if (!builtin) return
    const cur = toolStateOf(builtin, name)
    const next = { enabled: patch.enabled ?? cur.enabled, policy: patch.policy ?? cur.policy }
    setTools([{ type: 'builtin', configs: configsOf(builtin, name, next) }, ...mcpEntries, ...customEntries])
  }
  const addMcpEntry = (server: string) => {
    if (!server || mcpEntries.some(e => e.server === server)) return
    setTools([...value.tools, { type: 'mcp', server, configs: [] }])
  }
  const removeMcpEntry = (server: string) =>
    setTools(value.tools.filter(e => !(e.type === 'mcp' && e.server === server)))
  // Hardesk 自带的工具（file_task / list_tasks，保留 id，见 shared/schemas/mcp.ts）不用登记、所有能编辑 Agent 的人都挂得上：
  // 固定排在清单最前；登记表里已启用的服务器跟在后面
  const mcpChoices: AgentMcpOption[] = [{ id: SELF_MCP_ID, name: f('mcpSelfName') }, ...mcps.filter(m => m.id !== SELF_MCP_ID)]
  const mcpNameOf = (id: string) => mcpChoices.find(m => m.id === id)?.name ?? id
  const mountableMcps = mcpChoices.filter(m => !mcpEntries.some(e => e.server === m.id))
  // —— 自定义工具行（丙档）——
  const addCustomTool = () =>
    setTools([...value.tools, { type: 'custom', name: '', description: '', input_schema: { type: 'object', properties: {} } }])
  const patchCustomTool = (i: number, patch: Partial<CustomToolEntry>) => {
    const at = customIndexOf(value.tools, i)
    if (at < 0) return
    setTools(value.tools.map((e, j) => (j === at && e.type === 'custom' ? { ...e, ...patch } : e)))
  }
  const removeCustomTool = (i: number) => {
    const at = customIndexOf(value.tools, i)
    if (at < 0) return
    setTools(value.tools.filter((_, j) => j !== at))
  }

  // —— 技能 / 记忆行 ——
  const setSkill = (i: number, patch: Partial<SkillMount>) =>
    set({ skills: value.skills.map((s, j) => (j === i ? { ...s, ...patch } : s)) })
  const setMemory = (i: number, patch: Partial<MemoryMount>) =>
    set({ memory: value.memory.map((m, j) => (j === i ? { ...m, ...patch } : m)) })

  const setLimit = (key: 'maxCredits' | 'maxRetries', n: number | undefined) => {
    const next = { ...value.limits }
    if (n === undefined) delete next[key]
    else next[key] = n
    set({ limits: next })
  }

  const idInput = (
    <Field id="agent-def-id" label={t('page.agents.edit.idLabel')} hint={<span className="font-mono">{`${value.id ? `agents/${value.id}.json` : 'agents/<id>.json'}`}</span>}>
      <Input id="agent-def-id" value={value.id} readOnly className="font-mono" />
    </Field>
  )

  return (
    <div className="flex flex-col gap-7">
      {idLocked && idInput}

      {/* ① 身份 */}
      <Section title={f('identityTitle')}>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            id="agent-def-name"
            label={nameOptional ? f('nameInlineLabel') : f('nameLabel')}
            hint={nameOptional ? <span className="text-xs leading-5 text-muted-foreground">{f('nameInlineHint')}</span> : undefined}
          >
            <Input
              id="agent-def-name"
              value={value.name}
              placeholder={nameOptional ? f('nameInlinePlaceholder') : f('namePlaceholder')}
              maxLength={256}
              onChange={e => set({ name: e.target.value })}
            />
          </Field>
          <Field id="agent-def-desc" label={f('descriptionLabel')}>
            <Input
              id="agent-def-desc"
              value={value.description}
              placeholder={f('descriptionPlaceholder')}
              maxLength={4000}
              onChange={e => set({ description: e.target.value })}
            />
          </Field>
        </div>
        <Label id="agent-def-metadata-label" className="mt-1">{f('metadataLabel')}</Label>
        <KeyValueRows
          record={value.metadata}
          onRecordChange={metadata => set({ metadata })}
          keyPlaceholder={f('metadataKeyPlaceholder')}
          valuePlaceholder={f('metadataValuePlaceholder')}
          addLabel={f('addMetadata')}
          removeLabel={f('remove')}
        />
      </Section>

      {/* ② 模型 */}
      <Section title={f('modelTitle')}>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            id="agent-def-model"
            label={f('modelLabel')}
            hint={harnessOption && harnessOption.models.length === 0 ? f('noModels') : undefined}
          >
            <Select
              items={Object.fromEntries(harnessOption?.models.map(m => [m.id, m.id]) ?? [])}
              value={value.model.id || null}
              onValueChange={v => setModelId(String(v ?? ''))}
            >
              <SelectTrigger id="agent-def-model" className="w-full">
                <SelectValue placeholder={f('modelPlaceholder')} />
              </SelectTrigger>
              <SelectContent>
                {(harnessOption?.models ?? []).map(m => (
                  <SelectItem key={m.id} value={m.id}>{m.id}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field id="agent-def-effort" label={f('effortLabel')}>
            <ThinkingSelect
              id="agent-def-effort"
              value={value.model.effort ?? ''}
              choices={effortChoices}
              onValueChange={setEffort}
            />
          </Field>
        </div>
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center gap-2">
            <Label id="agent-def-params-label">{f('paramsLabel')}</Label>
          </div>
          <KeyValueRows
            record={value.model.params ?? {}}
            onRecordChange={params => onChange({ ...value, model: modelOf(value.model.id, value.model.effort, params) })}
            keyPlaceholder={f('metadataKeyPlaceholder')}
            valuePlaceholder={f('metadataValuePlaceholder')}
            addLabel={f('paramsAdd')}
            removeLabel={f('remove')}
          />
          <p className="text-xs text-muted-foreground">{f('noteParams')}</p>
        </div>
      </Section>

      {/* ③ 执行器 */}
      <Section title={f('harnessTitle')} hint={f('harnessHint')}>
        <Field id="agent-def-harness" label={f('harnessTitle')}>
          <Select
            items={Object.fromEntries(harnesses.map(h => [h.name, h.displayName]))}
            value={value.harness}
            onValueChange={v => setHarness(String(v ?? ''))}
          >
            <SelectTrigger id="agent-def-harness" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {harnesses.map(h => (
                <SelectItem key={h.name} value={h.name}>{h.displayName}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
      </Section>

      {/* ④ 行为档 */}
      <Section title={f('modeTitle')} hint={f('modeHint')}>
        <div className="grid gap-2 sm:grid-cols-2">
          {AGENT_MODES.map(mode => {
            const meta = MODE_META[mode]
            const on = value.mode === mode
            return (
              <button
                key={mode}
                type="button"
                aria-pressed={on}
                onClick={() => set({ mode })}
                className={cn(
                  'rounded-lg border px-3 py-2 text-left transition-colors',
                  on ? 'border-primary/55 bg-primary/5' : 'hover:bg-accent/50',
                )}
              >
                <span className="block text-[13px] font-medium">{f(meta.label)}</span>
                <span className="mt-0.5 block text-xs text-muted-foreground">{f(meta.desc)}</span>
              </button>
            )
          })}
        </div>
        <p className="text-xs text-muted-foreground">
          {t('page.agents.fields.presetLine', { tools: presetBuiltinTools(value.mode).join(', ') })}
        </p>
      </Section>

      {/* ⑤ 工具 */}
      <Section title={f('toolsTitle')}>
        <div className="flex items-center gap-2">
          <Switch
            id="agent-def-builtin"
            checked={builtin !== undefined}
            onCheckedChange={toggleBuiltin}
          />
          <Label htmlFor="agent-def-builtin">{f('builtinToggle')}</Label>
        </div>
        {!builtin && <p className="text-xs text-muted-foreground">{f('builtinOffHint')}</p>}
        {builtin && (
          <div className="overflow-hidden rounded-lg border">
            <div className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-2 border-b bg-muted/40 px-3 py-1.5 text-[11px] font-medium text-muted-foreground">
              <span>{f('toolHeader')}</span>
              <span>{f('toolEnabled')}</span>
              <span className="pr-7">{f('toolPolicy')}</span>
            </div>
            {BUILTIN_TOOLS.map(name => {
              const st = toolStateOf(builtin, name)
              return (
                <div key={name} className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-2 px-3 py-1.5">
                  <span className="truncate font-mono text-xs">{name}</span>
                  <Switch
                    id={`agent-def-tool-${name}`}
                    checked={st.enabled}
                    onCheckedChange={v => setTool(name, { enabled: v })}
                    aria-label={`${f('toolEnabled')}: ${name}`}
                  />
                  <Select
                    items={{ always_allow: f('policyAlwaysAllow'), always_ask: f('policyAlwaysAsk') }}
                    value={st.policy}
                    onValueChange={v => setTool(name, { policy: String(v ?? 'always_allow') as PermissionPolicy })}
                  >
                    <SelectTrigger size="sm" className="w-[132px]" aria-label={`${f('toolPolicy')}: ${name}`}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="always_allow">{f('policyAlwaysAllow')}</SelectItem>
                      <SelectItem value="always_ask">{f('policyAlwaysAsk')}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              )
            })}
          </div>
        )}

        <div className="flex flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <Label id="agent-def-mcp-label">{f('mcpLabel')}</Label>
            {onAddMcp && (
              <Button type="button" size="sm" variant="outline" className="ml-auto" onClick={onAddMcp}>
                <Plus />
                {t('page.agents.mcp.add')}
              </Button>
            )}
          </div>
          {mcpEntries.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {mcpEntries.map(e => (
                <Badge key={e.server} variant="outline" className="gap-1 pr-1">
                  <span className="font-mono">{mcpNameOf(e.server)}</span>
                  <button
                    type="button"
                    className="rounded-full p-0.5 hover:bg-accent"
                    aria-label={t('page.agents.fields.mcpRemove', { name: mcpNameOf(e.server) })}
                    onClick={() => removeMcpEntry(e.server)}
                  >
                    <X className="size-3" />
                  </button>
                </Badge>
              ))}
            </div>
          )}
          {mcps.length === 0 && (
            <p className="text-xs text-muted-foreground">{f('mcpEmpty')}</p>
          )}
          {mountableMcps.length > 0 && (
            <Select
              items={Object.fromEntries(mountableMcps.map(m => [m.id, m.name]))}
              value={null}
              onValueChange={v => addMcpEntry(String(v ?? ''))}
            >
              <SelectTrigger size="sm" className="w-72 max-w-full" aria-labelledby="agent-def-mcp-label">
                <SelectValue placeholder={f('mcpPickPlaceholder')} />
              </SelectTrigger>
              <SelectContent>
                {mountableMcps.map(m => (
                  <SelectItem key={m.id} value={m.id}>{m.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </div>

        {/* 自定义工具（丙档）：模型发起调用、人执行后回传结果——规则与后端 Zod / customToolProblems 同一套 */}
        <div className="flex flex-col gap-1.5">
          <Label id="agent-def-custom-tools-label">{f('customToolsTitle')}</Label>
          <p className="text-xs text-muted-foreground">{f('customToolHint')}</p>
          <CustomToolsEditor
            entries={customEntries}
            onPatch={patchCustomTool}
            onRemove={removeCustomTool}
            onAdd={addCustomTool}
            removeLabel={f('remove')}
          />
        </div>
      </Section>

      {/* ⑥ 系统提示词 */}
      <Section title={f('systemTitle')}>
        <Textarea
          id="agent-def-system"
          rows={7}
          value={value.system}
          placeholder={f('systemPlaceholder')}
          maxLength={32000}
          onChange={e => set({ system: e.target.value })}
        />
      </Section>

      {/* ⑦ 技能 */}
      <Section title={f('skillsTitle')}>
        <div className="flex flex-col gap-1.5">
          {value.skills.map((s, i) => (
            <div key={i} className="flex flex-wrap items-center gap-1.5">
              <div className="min-w-40 flex-1">
                <Select
                  items={Object.fromEntries(skills.map(o => [o.id, o.label]))}
                  value={s.id || null}
                  onValueChange={v => setSkill(i, { id: String(v ?? '') })}
                >
                  <SelectTrigger size="sm" className="w-full">
                    <SelectValue placeholder={f('skillPickPlaceholder')} />
                  </SelectTrigger>
                  <SelectContent>
                    {skills.map(o => (
                      <SelectItem key={o.id} value={o.id}>{o.label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="flex items-center gap-1">
                <Input
                  aria-label={f('skillVersionLabel')}
                  value={s.version ?? ''}
                  placeholder={f('skillVersionLabel')}
                  className="w-24 font-mono text-xs"
                  onChange={e => setSkill(i, { version: e.target.value.trim() || undefined })}
                />
              </div>
              <div className="w-44 shrink-0">
                <Select
                  items={Object.fromEntries(Object.entries(SKILL_MODE_META).map(([k, key]) => [k, f(key)]))}
                  value={s.mode ?? 'pinned'}
                  onValueChange={v => setSkill(i, { mode: String(v ?? 'pinned') as SkillMode })}
                >
                  <SelectTrigger size="sm" className="w-full" aria-label={f('skillModeLabel')}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {Object.entries(SKILL_MODE_META).map(([modeValue, key]) => (
                      <SelectItem key={modeValue} value={modeValue}>{f(key)}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <RemoveRowButton label={f('remove')} onClick={() => set({ skills: value.skills.filter((_, j) => j !== i) })} />
            </div>
          ))}
          <Button
            type="button"
            variant="outline"
            className="w-full border-dashed"
            onClick={() => set({ skills: [...value.skills, { id: '' }] })}
          >
            <Plus />
            {f('addSkill')}
          </Button>
        </div>
      </Section>

      {/* ⑧ 记忆挂载 */}
      <Section title={f('memoryTitle')}>
        <div className="flex flex-col gap-1.5">
          {value.memory.map((m, i) => (
            <div key={i} className="flex flex-wrap items-center gap-1.5">
              <div className="min-w-36 flex-1">
                <Select
                  items={Object.fromEntries([
                    ...memoryStores.map(o => [o.id, o.id]),
                    // 库被删了、定义里还挂着它：照实显示出来（保存时项目检查会点名）
                    ...(m.store && !memoryStores.some(o => o.id === m.store) ? [[m.store, t('page.agents.fields.memoryStoreMissing', { store: m.store })]] : []),
                  ])}
                  value={m.store || null}
                  onValueChange={v => setMemory(i, { store: String(v ?? '') })}
                >
                  <SelectTrigger size="sm" className="w-full font-mono text-xs" aria-label={f('memoryStoreLabel')}>
                    <SelectValue placeholder={f('memoryStorePickPlaceholder')} />
                  </SelectTrigger>
                  <SelectContent>
                    {memoryStores.map(o => (
                      <SelectItem key={o.id} value={o.id} className="font-mono text-xs">{o.id}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="w-28 shrink-0">
                <Select
                  items={{ read_only: f('memoryAccessReadOnly'), read_write: f('memoryAccessReadWrite') }}
                  value={m.access}
                  onValueChange={v => setMemory(i, { access: String(v ?? 'read_only') as MemoryMount['access'] })}
                >
                  <SelectTrigger size="sm" className="w-full" aria-label={f('memoryAccessLabel')}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="read_only">{f('memoryAccessReadOnly')}</SelectItem>
                    <SelectItem value="read_write">{f('memoryAccessReadWrite')}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <Input
                aria-label={f('memoryInstructionsLabel')}
                value={m.instructions ?? ''}
                placeholder={f('memoryInstructionsPlaceholder')}
                maxLength={4096}
                className="min-w-36 flex-[2] text-xs"
                onChange={e => setMemory(i, { instructions: e.target.value || undefined })}
              />
              <RemoveRowButton label={f('remove')} onClick={() => set({ memory: value.memory.filter((_, j) => j !== i) })} />
            </div>
          ))}
          {memoryStores.length === 0 && (
            <p className="text-xs text-muted-foreground">{f('memoryNoStores')}</p>
          )}
          <Button
            type="button"
            variant="outline"
            className="w-full border-dashed"
            onClick={() => set({ memory: [...value.memory, { store: '', access: 'read_only' }] })}
          >
            <Plus />
            {f('addMemory')}
          </Button>
        </div>
      </Section>

      {/* ⑨ 运行上限 */}
      <Section title={f('limitsTitle')}>
        <div className="grid gap-4 sm:grid-cols-2">
          <NumberField
            id="agent-def-credits"
            label={f('budgetLabel')}
            hint={f('budgetHint')}
            num={value.limits.maxCredits}
            min={1}
            onCommit={n => setLimit('maxCredits', n)}
          />
          <NumberField
            id="agent-def-retries"
            label={f('retryLabel')}
            hint={f('retryHint')}
            num={value.limits.maxRetries}
            min={0}
            max={10}
            onCommit={n => setLimit('maxRetries', n)}
          />
        </div>
      </Section>
    </div>
  )
}

// Agent 节点「引用／引用并覆盖」的三个小部件（批 2 UI）：库选择器、版本选择、只读摘要。
// 只被画布的 AgentNodeSection 用，放 components/agents/ 与库页的表单、选项钩子作伴。
// 归档的 Agent 在选择器里灰显不可选，摘要里亮红徽标；要看/改定义一律给去 Agent 库的链接。
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Link } from '@tanstack/react-router'
import { Badge } from '@/components/ui/badge'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { useTRPC } from '@/lib/trpc'
import { useVt } from '@/components/task-action-modal'
import type { AgentHarnessOption } from '@/components/agents/agent-fields'
import type { AgentLibraryEntry } from '@/components/agents/use-agent-options'
import type { AgentMode } from '@shared/schemas/agentDef'

/** 库引用选择器（引用／引用并覆盖共用）：归档的灰显不可选；清单里没有的 id（文件损坏）照样显示，好让人换掉它 */
export function AgentRefPicker({ agents, loading, value, onChange }: {
  agents: AgentLibraryEntry[]
  loading: boolean
  value: string
  onChange: (id: string) => void
}) {
  const { t } = useTranslation()
  const known = agents.some((a) => a.id === value)
  const items: Record<string, string> = Object.fromEntries([
    ...agents.map((a) => [a.id, a.name] as const),
    ...(value && !known ? ([[value, value]] as const) : []),
  ])
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor="agent-ref-pick">{t('page.flow.agentPickLabel')}</Label>
      <Select items={items} value={value || null} onValueChange={(v) => onChange(String(v ?? ''))}>
        <SelectTrigger id="agent-ref-pick" size="sm" className="w-full">
          <SelectValue placeholder={t('page.flow.agentPickPlaceholder')} />
        </SelectTrigger>
        <SelectContent>
          {agents.map((a) => (
            <SelectItem key={a.id} value={a.id} disabled={a.archived}>
              {a.name}
              {a.archived && <span className="text-xs text-muted-foreground">（{t('page.agents.card.archived')}）</span>}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {loading && <p className="text-xs text-muted-foreground">{t('page.flow.agentPickLoading')}</p>}
      {!loading && agents.length === 0 && <p className="text-xs leading-5 text-muted-foreground">{t('page.flow.agentPickEmpty')}</p>}
    </div>
  )
}

/** 版本选择（引用／引用并覆盖共用）：跟随最新＝不写 version；钉住＝写死第 N 版 */
export function AgentVersionPicker({ agentId, version, onChange }: {
  agentId: string
  version: number | undefined
  onChange: (version: number | undefined) => void
}) {
  const { t } = useTranslation()
  const vt = useVt()
  const api = useTRPC()
  const versionsRes = useQuery(api.agentsVersions.queryOptions({ id: agentId }, { enabled: agentId !== '', retry: 0 }))
  const versions = [...(versionsRes.data?.versions ?? [])].sort((a, b) => a.version - b.version)
  const items: { value: string; label: string }[] = [
    { value: 'latest', label: t('page.flow.agentVersionFollow') },
    ...versions.map((v) => ({ value: String(v.version), label: vt('page.flow.agentVersionPin', { n: v.version }) })),
  ]
  if (version !== undefined && !versions.some((v) => v.version === version)) {
    items.push({ value: String(version), label: vt('page.flow.agentVersionPin', { n: version }) })
  }
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor="agent-ref-version">{t('page.flow.agentVersionLabel')}</Label>
      <Select
        items={Object.fromEntries(items.map((i) => [i.value, i.label]))}
        value={version === undefined ? 'latest' : String(version)}
        onValueChange={(v) => onChange(v === 'latest' || typeof v !== 'string' ? undefined : Number(v))}
      >
        <SelectTrigger id="agent-ref-version" size="sm" className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {items.map((i) => (
            <SelectItem key={i.value} value={i.value}>{i.label}</SelectItem>
          ))}
        </SelectContent>
      </Select>
      <p className="text-xs leading-5 text-muted-foreground">{t('page.flow.agentVersionHint')}</p>
      {versionsRes.isError && <p role="alert" className="text-xs text-destructive">{t('page.flow.agentVersionsLoadFailed')}</p>}
    </div>
  )
}

/** 引用摘要（只读）：库里那份是谁、跑什么——归档亮红徽标；要看或要改定义去 Agent 库 */
export function AgentRefSummary({ agentId, pinned, agents, harnesses }: {
  agentId: string
  pinned: number | undefined
  agents: AgentLibraryEntry[]
  harnesses: AgentHarnessOption[]
}) {
  const { t } = useTranslation()
  const vt = useVt()
  const a = agents.find((x) => x.id === agentId)
  if (!a) {
    return (
      <div className="rounded-md border border-destructive/40 bg-destructive/5 p-2.5">
        <p className="text-xs leading-5 text-destructive">{t('page.flow.agentRefMissing')}</p>
        <Link to="/agents" className="mt-1 inline-block text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground">
          {t('page.flow.agentSummaryLink')}
        </Link>
      </div>
    )
  }
  const modeLabels: Record<AgentMode, string> = {
    auto: t('page.agents.card.modeAuto'),
    plan: t('page.agents.card.modePlan'),
    ask: t('page.agents.card.modeAsk'),
    implement: t('page.agents.card.modeImplement'),
  }
  const harnessName = harnesses.find((h) => h.name === a.harness)?.displayName ?? a.harness
  return (
    <div className="flex flex-col gap-1.5 rounded-md border bg-muted/40 p-2.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-[13px] font-medium">{a.name}</span>
        <Badge variant="secondary" className="font-mono text-[10px] font-normal">{a.id}</Badge>
        {a.archived && <Badge variant="destructive" className="text-[10px]">{t('page.agents.card.archived')}</Badge>}
      </div>
      <div className="flex flex-wrap items-center gap-1">
        <Badge variant="secondary" className="text-[10px]">
          {a.model.id}
          {a.model.effort ? ` · ${a.model.effort}` : ''}
        </Badge>
        <Badge variant="outline" className="text-[10px]">{harnessName}</Badge>
        <Badge variant="outline" className="border-amber-500/40 bg-amber-500/10 text-[10px] text-amber-700 dark:text-amber-400">
          {modeLabels[a.mode] ?? a.mode}
        </Badge>
        <Badge variant="outline" className="text-[10px] text-muted-foreground">
          {pinned !== undefined ? vt('page.flow.agentPinnedBadge', { n: pinned }) : t('page.agents.card.version', { n: a.version })}
        </Badge>
      </div>
      <p className="m-0 line-clamp-2 text-[11px] leading-snug text-muted-foreground">{a.description || t('page.agents.card.noDesc')}</p>
      <Link to="/agents" className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground">
        {t('page.flow.agentSummaryLink')}
      </Link>
    </div>
  )
}

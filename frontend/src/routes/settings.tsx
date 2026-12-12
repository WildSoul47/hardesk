// 平台设置页（批 6 实装，对照 Vue 版 settings/index.vue）：左侧分组导航 + 右侧内容区。
// 八分区：常规 / 模型设置（master-detail）/ 平台参数 / 技能 / MCP / 命令 / Harness / 使用统计。
// 内容区一律「hairline 行 + 留白」分隔（SettingRow 模式——A rule, not a box）。
import { useState } from 'react'
import { createFileRoute } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import { useQuery } from '@tanstack/react-query'
import { Bot, ChartColumn, Cog, HeartPulse, Plug, Puzzle, Search, Terminal, Wrench, type LucideIcon } from 'lucide-react'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { Toaster } from '@/components/ui/sonner'
import { j, mcpRegistryQuery } from '@/lib/api'
import { useAuth } from '@/lib/auth'
import { cn } from 'cn'
import { GeneralSection } from '@/components/settings/general-section'
import { ModelsSection } from '@/components/settings/models-section'
import { PlatformSection } from '@/components/settings/platform-section'
import { SkillsSection } from '@/components/settings/skills-section'
import { McpSection } from '@/components/settings/mcp-section'
import { CommandsSection, readCommands } from '@/components/settings/commands-section'
import { HarnessSection } from '@/components/settings/harness-section'
import { UsageSection } from '@/components/settings/usage-section'
import type {
  AgentHarnessRef, ConfigResponse, HarnessListResponse, InsightsResponse, SkillsResponse, StatsInfo,
} from '@/components/settings/types'

export const Route = createFileRoute('/settings')({
  component: () => <SettingsPage />,
})

type SectionKey = 'general' | 'models' | 'platform' | 'skills' | 'mcp' | 'commands' | 'harness' | 'usage'

interface NavItem {
  key: SectionKey
  icon: LucideIcon
  titleKey: string
  keywords: string
  badge?: 'skills' | 'mcp' | 'commands' | 'harness'
}

function SettingsPage() {
  const { t } = useTranslation()
  const { isAdmin } = useAuth()
  const [active, setActive] = useState<SectionKey>('general')
  const [navQuery, setNavQuery] = useState('')

  // 数据面（本地轻量 GET，与 Vue 版一致并行全量；react-query 缓存 + 失效复用）
  const harnessList = useQuery({ queryKey: ['harness-list'], queryFn: () => j<HarnessListResponse>('/api/harness/list') })
  const skillsRes = useQuery({ queryKey: ['skills'], queryFn: () => j<SkillsResponse>('/api/skills') })
  const mcpRes = useQuery({ ...mcpRegistryQuery, enabled: isAdmin })
  const statsRes = useQuery({ queryKey: ['stats'], queryFn: () => j<StatsInfo>('/api/stats') })
  const insightsRes = useQuery({ queryKey: ['insights'], queryFn: () => j<InsightsResponse>('/api/ops/insights') })
  const agentsRes = useQuery({ queryKey: ['agents'], queryFn: () => j<AgentHarnessRef[]>('/api/agents') })
  const configRes = useQuery({ queryKey: ['config'], queryFn: () => j<ConfigResponse>('/api/config') })

  const navGroups: { titleKey: string; items: NavItem[] }[] = [
    {
      titleKey: 'page.settings.nav.groupBasic',
      items: [
        { key: 'general', icon: Cog, titleKey: 'page.settings.nav.general', keywords: 'general 常规 通用 automerge 合并 diff checkdir 检查目录' },
        { key: 'models', icon: Bot, titleKey: 'page.settings.nav.models', keywords: 'models provider 供应商 api key 密钥 llm glm deepseek zhipu 模型 端点' },
        { key: 'platform', icon: HeartPulse, titleKey: 'page.settings.nav.platform', keywords: 'platform 引擎 诊断 心跳 项目 工作流' },
      ],
    },
    {
      titleKey: 'page.settings.nav.groupAgent',
      items: [
        { key: 'skills', icon: Puzzle, titleKey: 'page.settings.nav.skills', keywords: 'skills 技能库 绑定 bind', badge: 'skills' },
        ...(isAdmin ? [{ key: 'mcp', icon: Plug, titleKey: 'page.settings.nav.mcp', keywords: 'mcp 登记 服务器 registry server', badge: 'mcp' } as const] : []),
        ...(isAdmin ? [{ key: 'commands', icon: Terminal, titleKey: 'page.settings.nav.commands', keywords: 'commands 命令 脚本 script cwd 工作目录', badge: 'commands' } as const] : []),
        { key: 'harness', icon: Wrench, titleKey: 'page.settings.nav.harness', keywords: 'harness pi dsh cli 运行时 执行器 runtime', badge: 'harness' },
      ],
    },
    {
      titleKey: 'page.settings.nav.groupData',
      items: [{ key: 'usage', icon: ChartColumn, titleKey: 'page.settings.nav.usage', keywords: 'usage credits tokens 成本 用量 台账 stats' }],
    },
  ]

  const badges: Record<string, number> = {
    skills: skillsRes.data?.skills.length ?? 0,
    mcp: mcpRes.data?.servers.length ?? 0,
    commands: readCommands(configRes.data?.config).length,
    harness: harnessList.data?.harnesses.length ?? 0,
  }

  const q = navQuery.trim().toLowerCase()
  const filteredGroups = navGroups
    .map(g => ({
      title: t(g.titleKey),
      items: q
        ? g.items.filter(it => t(it.titleKey).toLowerCase().includes(q) || it.keywords.includes(q))
        : g.items,
    }))
    .filter(g => g.items.length > 0)

  const loading =
    harnessList.isPending || skillsRes.isPending ||
    statsRes.isPending || insightsRes.isPending || agentsRes.isPending || configRes.isPending

  const harnesses = harnessList.data?.harnesses ?? []

  return (
    <div className="flex h-full gap-5">
      <Toaster position="top-center" />
      {/* ===== 左侧：分组导航（搜索 + 组名 + 项 + 计数徽章）===== */}
      <aside className="flex w-[212px] shrink-0 flex-col border-r pr-2 pt-3.5">
        <div className="relative mb-2.5 mx-1.5">
          <Search className="absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            className="h-8 rounded-full pl-8 text-[13px]"
            placeholder={t('page.settings.nav.searchPlaceholder')}
            value={navQuery}
            onChange={e => setNavQuery(e.target.value)}
          />
        </div>
        <nav className="flex-1 overflow-y-auto pb-4">
          {filteredGroups.map(g => (
            <div key={g.title} className="mb-1">
              <p className="px-3 pt-2 pb-1 text-xs font-medium text-muted-foreground">{g.title}</p>
              {g.items.map(it => {
                const count = it.badge ? badges[it.badge] : 0
                return (
                  <button
                    key={it.key}
                    type="button"
                    onClick={() => setActive(it.key)}
                    className={cn(
                      'flex w-full items-center gap-2 rounded-md px-3 py-1.5 text-[13px] transition-colors',
                      active === it.key ? 'bg-primary/10 font-medium text-primary' : 'text-foreground/80 hover:bg-accent',
                    )}
                  >
                    <it.icon className="size-4 shrink-0" />
                    <span className="min-w-0 flex-1 truncate text-left">{t(it.titleKey)}</span>
                    {count > 0 && (
                      <span className="min-w-4 rounded-full bg-primary/12 px-1.5 text-center text-[11px] leading-4 text-primary tabular-nums">
                        {count}
                      </span>
                    )}
                  </button>
                )
              })}
            </div>
          ))}
          {q && filteredGroups.length === 0 && (
            <p className="mt-2 px-3 text-[13px] text-muted-foreground">{t('page.settings.nav.noMatch', { q: navQuery.trim() })}</p>
          )}
        </nav>
      </aside>

      {/* ===== 右侧：内容区 ===== */}
      <main className="min-w-0 flex-1 overflow-y-auto pr-1.5">
        {active === 'mcp' ? (
          isAdmin && (
            <McpSection
              servers={mcpRes.data?.servers ?? []}
              loading={mcpRes.isPending}
              failed={mcpRes.isError}
              onRetry={() => void mcpRes.refetch()}
            />
          )
        ) : loading ? (
          <div className="space-y-3 pt-2">
            <Skeleton className="h-5 w-40" />
            <Skeleton className="h-4 w-96 max-w-full" />
            <Skeleton className="mt-4 h-14 w-full" />
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-14 w-full" />
          </div>
        ) : (
          <>
            {active === 'general' && <GeneralSection config={configRes.data?.config} />}
            {active === 'models' && <ModelsSection harnesses={harnesses} />}
            {active === 'platform' && <PlatformSection stats={statsRes.data} />}
            {active === 'skills' && (
              <SkillsSection skills={skillsRes.data?.skills ?? []} bindings={skillsRes.data?.bindings ?? []} />
            )}
            {active === 'commands' && <CommandsSection config={configRes.data?.config} />}
            {active === 'harness' && <HarnessSection harnesses={harnesses} agents={agentsRes.data ?? []} />}
            {active === 'usage' && <UsageSection stats={statsRes.data} insightRows={insightsRes.data?.rows ?? []} />}
          </>
        )}
      </main>
    </div>
  )
}

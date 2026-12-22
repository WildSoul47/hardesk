// 平台设置页（批 6 实装，对照 Vue 版 settings/index.vue）：左侧分组导航 + 右侧内容区。
// 分区：常规 / 模型设置（master-detail）/ 平台参数 / 技能 / 记忆库 / MCP / 凭据组 / 命令 / Harness / 使用统计；
// 丁档（2026-12-22）：定时任务 / Webhook 通知 / 渠道连接。
// 内容区一律「hairline 行 + 留白」分隔（SettingRow 模式——A rule, not a box）。
import { useState } from 'react'
import { createFileRoute } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import { useQuery } from '@tanstack/react-query'
import { Bot, Brain, ChartColumn, Clock, Cog, HeartPulse, KeyRound, MessagesSquare, Plug, Puzzle, Search, Terminal, Webhook, Wrench, type LucideIcon } from 'lucide-react'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { Toaster } from '@/components/ui/sonner'
import { useTRPC } from '@/lib/trpc'
import { useAuth } from '@/lib/auth'
import { cn } from 'cn'
import { GeneralSection } from '@/components/settings/general-section'
import { ModelsSection } from '@/components/settings/models-section'
import { PlatformSection } from '@/components/settings/platform-section'
import { SkillsSection } from '@/components/settings/skills-section'
import { MemorySection } from '@/components/settings/memory-section'
import { McpSection } from '@/components/settings/mcp-section'
import { VaultGroupsSection } from '@/components/settings/vault-groups-section'
import { CommandsSection, readCommands } from '@/components/settings/commands-section'
import { HarnessSection } from '@/components/settings/harness-section'
import { UsageSection } from '@/components/settings/usage-section'
import { SchedulesSection } from '@/components/settings/schedules-section'
import { WebhooksSection } from '@/components/settings/webhooks-section'
import { ChannelsSection } from '@/components/settings/channels-section'

export const Route = createFileRoute('/settings')({
  component: () => <SettingsPage />,
})

type SectionKey = 'general' | 'models' | 'platform' | 'skills' | 'memory' | 'mcp' | 'vault' | 'commands' | 'harness' | 'usage' | 'schedules' | 'webhooks' | 'channels'

interface NavItem {
  key: SectionKey
  icon: LucideIcon
  titleKey: string
  keywords: string
  badge?: 'skills' | 'memory' | 'mcp' | 'vault' | 'commands' | 'harness'
}

function SettingsPage() {
  const { t } = useTranslation()
  const { isAdmin } = useAuth()
  const api = useTRPC()
  const [active, setActive] = useState<SectionKey>('general')
  const [navQuery, setNavQuery] = useState('')

  // 数据面（与 Vue 版一致并行全量；react-query 缓存 + 失效复用）
  // MCP 登记是本项目一份（服务端闸=项目 manage，与工作流写入口同级卡）；界面闸沿用 isAdmin，与服务端 manage 判定一致
  const harnessList = useQuery(api.harnessList.queryOptions())
  const skillsRes = useQuery(api.skills.queryOptions())
  // 记忆库读=项目成员（read）：全员可看；建删/脱敏在分区里沿用 isAdmin 界面闸
  const memoryRes = useQuery(api.memoryStores.queryOptions())
  const mcpRes = useQuery(api.mcp.queryOptions(undefined, { enabled: isAdmin }))
  const vaultRes = useQuery(api.vaultGroupsList.queryOptions({}, { enabled: isAdmin }))
  const statsRes = useQuery(api.stats.queryOptions())
  const insightsRes = useQuery(api.opsInsights.queryOptions())
  // Agent 库清单：Harness 分区的「使用者」统计按在役（未归档）Agent 聚合
  const agentsRes = useQuery(api.agentsList.queryOptions())
  const configRes = useQuery(api.config.queryOptions())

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
        { key: 'memory', icon: Brain, titleKey: 'page.settings.nav.memory', keywords: 'memory store 记忆 库 mount 挂载 版本 version 脱敏 redact', badge: 'memory' },
        ...(isAdmin ? [{ key: 'mcp', icon: Plug, titleKey: 'page.settings.nav.mcp', keywords: 'mcp 登记 服务器 registry server 项目 project', badge: 'mcp' } as const] : []),
        ...(isAdmin ? [{ key: 'vault', icon: KeyRound, titleKey: 'page.mcpAuth.navTitle', keywords: 'vault 凭据 组 credential group oauth key 密钥 令牌 授权 token', badge: 'vault' } as const] : []),
        ...(isAdmin ? [{ key: 'commands', icon: Terminal, titleKey: 'page.settings.nav.commands', keywords: 'commands 命令 脚本 script cwd 工作目录', badge: 'commands' } as const] : []),
        { key: 'harness', icon: Wrench, titleKey: 'page.settings.nav.harness', keywords: 'harness pi dsh cli 运行时 执行器 runtime', badge: 'harness' },
      ],
    },
    {
      titleKey: 'page.settings.nav.groupData',
      items: [{ key: 'usage', icon: ChartColumn, titleKey: 'page.settings.nav.usage', keywords: 'usage credits tokens 成本 用量 台账 stats' }],
    },
    // 丁档（2026-12-22）：质量与自动化——三样都是管理权（定时任务会起运行、Webhook 往外发、渠道对外接入口）
    {
      titleKey: 'page.settings.nav.groupAutomation',
      items: [
        { key: 'schedules', icon: Clock, titleKey: 'page.settings.nav.schedules', keywords: 'schedules cron 定时 任务 deployment 触发 trigger 调度' },
        { key: 'webhooks', icon: Webhook, titleKey: 'page.settings.nav.webhooks', keywords: 'webhook 通知 回调 签名 signature 投递 deliver' },
        { key: 'channels', icon: MessagesSquare, titleKey: 'page.settings.nav.channels', keywords: 'channels 渠道 飞书 feishu lark 企微 wecom 钉钉 dingtalk http 聊天' },
      ],
    },
  ]

  const badges: Record<string, number> = {
    skills: skillsRes.data?.skills.length ?? 0,
    memory: memoryRes.data?.stores.length ?? 0,
    mcp: mcpRes.data?.servers.length ?? 0,
    vault: vaultRes.data?.groups.length ?? 0,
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
    harnessList.isPending || skillsRes.isPending || memoryRes.isPending ||
    statsRes.isPending || insightsRes.isPending || agentsRes.isPending || configRes.isPending || vaultRes.isPending

  const harnesses = harnessList.data?.harnesses ?? []
  // 在役（未归档）Agent：Harness 分区「使用者」的统计口径——归档的不算在用
  const activeAgents = (agentsRes.data?.agents ?? []).filter((a) => !a.archived)

  return (
    // 手机宽度（<md）：导航收到上面、变成一行可横滑的分区按钮，内容区独占整行；宽屏：左侧分组导航＋右侧内容区。
    // 2026-12-21 之前两栏在手机上也并排：内容区只剩一百来像素、整页横向溢出到 548px，哪个分区都没法看。
    <div className="flex h-full flex-col gap-3 md:flex-row md:gap-5">
      <Toaster position="top-center" />
      {/* ===== 左侧：分组导航（搜索 + 组名 + 项 + 计数徽章）===== */}
      <aside className="flex shrink-0 flex-col border-b pb-2 md:w-[212px] md:border-r md:border-b-0 md:pr-2 md:pt-3.5">
        <div className="relative mx-1.5 mt-3 mb-2.5 md:mt-0">
          <Search className="absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            className="h-8 rounded-full pl-8 text-[13px]"
            placeholder={t('page.settings.nav.searchPlaceholder')}
            value={navQuery}
            onChange={e => setNavQuery(e.target.value)}
          />
        </div>
        <nav className="flex gap-1 overflow-x-auto pb-2 md:flex-1 md:flex-col md:overflow-y-auto md:pb-4">
          {filteredGroups.map(g => (
            <div key={g.title} className="flex gap-1 md:mb-1 md:block">
              <p className="hidden px-3 pt-2 pb-1 text-xs font-medium text-muted-foreground md:block">{g.title}</p>
              {g.items.map(it => {
                const count = it.badge ? badges[it.badge] : 0
                return (
                  <button
                    key={it.key}
                    type="button"
                    onClick={() => setActive(it.key)}
                    className={cn(
                      'flex shrink-0 items-center gap-1.5 rounded-full border px-3 py-1 text-[13px] whitespace-nowrap transition-colors md:w-full md:gap-2 md:rounded-md md:border-0 md:px-3 md:py-1.5 md:whitespace-normal',
                      active === it.key ? 'bg-primary/10 font-medium text-primary' : 'text-foreground/80 hover:bg-accent',
                    )}
                  >
                    <it.icon className="size-4 shrink-0" />
                    <span className="min-w-0 flex-1 truncate text-left md:flex-none">{t(it.titleKey)}</span>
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
        ) : active === 'vault' ? (
          isAdmin && <VaultGroupsSection />
        ) : active === 'schedules' ? (
          isAdmin && <SchedulesSection />
        ) : active === 'webhooks' ? (
          isAdmin && <WebhooksSection />
        ) : active === 'channels' ? (
          isAdmin && <ChannelsSection />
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
            {active === 'skills' && <SkillsSection skills={skillsRes.data?.skills ?? []} />}
            {active === 'memory' && (
              <MemorySection
                stores={memoryRes.data?.stores ?? []}
                loading={memoryRes.isPending}
                failed={memoryRes.isError}
                onRetry={() => void memoryRes.refetch()}
              />
            )}
            {active === 'commands' && <CommandsSection config={configRes.data?.config} />}
            {active === 'harness' && <HarnessSection harnesses={harnesses} agents={activeAgents} />}
            {active === 'usage' && <UsageSection stats={statsRes.data} insightRows={insightsRes.data?.rows ?? []} />}
          </>
        )}
      </main>
    </div>
  )
}

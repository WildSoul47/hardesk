// 应用导航（原生认证批接线）：菜单词条走 route.*（langs 平移资产）。
// - 顶部当前项目选择（/me 的 projects 键=路由别名；选择持久化 localStorage）；
// - 管理类入口（项目成员/平台设置）仅实例管理员可见——能力感知导航（canApprove 只影响签字，不开管理面）。
import { useTranslation } from 'react-i18next'
import { Link, useLocation } from '@tanstack/react-router'
import {
  LayoutDashboard, GitMerge, Newspaper, ChartColumn, Users, Settings,
  MessageSquare, RefreshCcw, BookOpen, Network, Workflow, UserCog,
} from 'lucide-react'
import {
  Sidebar, SidebarContent, SidebarGroup, SidebarGroupLabel,
  SidebarMenu, SidebarMenuButton, SidebarMenuItem, SidebarHeader,
} from '@/components/ui/sidebar'
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from '@/components/ui/select'
import { useAuth } from '@/lib/auth'

const NAV = [
  { to: '/', key: 'home', icon: LayoutDashboard },
  { to: '/flow', key: 'flow', icon: Workflow },
  { to: '/graph', key: 'graph', icon: Network },
  { to: '/daily', key: 'daily', icon: Newspaper },
  { to: '/insights', key: 'insights', icon: ChartColumn },
  { to: '/legion', key: 'legion', icon: Users },
  { to: '/ask', key: 'ask', icon: MessageSquare },
  { to: '/auto', key: 'auto', icon: RefreshCcw },
  { to: '/knowledge', key: 'knowledge', icon: BookOpen },
  { to: '/ports', key: 'ports', icon: GitMerge },
  { to: '/members', key: 'members', icon: UserCog, adminOnly: true },
  { to: '/settings', key: 'settings', icon: Settings, adminOnly: true },
] as const

export function AppSidebar() {
  const { t } = useTranslation()
  const location = useLocation()
  const auth = useAuth()
  const items = NAV.filter((item) => !('adminOnly' in item && item.adminOnly) || auth.isAdmin)
  const projectItems = Object.fromEntries(auth.aliases.map((a) => [a, a]))

  return (
    <Sidebar>
      <SidebarHeader className="px-4 py-3">
        <p className="text-sm font-semibold tracking-tight">hardesk · Legion</p>
        {auth.aliases.length > 0 && auth.current && (
          <div className="mt-1 grid gap-1">
            <span className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
              {t('page.auth.shell.currentProject')}
            </span>
            <Select
              value={auth.current}
              items={projectItems}
              onValueChange={(v) => { if (typeof v === 'string' && v) auth.setCurrent(v) }}
              aria-label={t('page.auth.shell.currentProject')}
            >
              <SelectTrigger size="sm" className="w-full font-mono text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {auth.aliases.map((alias) => (
                  <SelectItem key={alias} value={alias} className="font-mono text-xs">
                    {alias}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
      </SidebarHeader>
      <SidebarContent>
        <SidebarGroup>
          <SidebarGroupLabel>{t('route.home')} / Workspace</SidebarGroupLabel>
          <SidebarMenu>
            {items.map(({ to, key, icon: Icon }) => (
              <SidebarMenuItem key={to}>
                <SidebarMenuButton render={<Link to={to} />} isActive={location.pathname === to} tooltip={t(`route.${key}`)}>
                  <Icon />
                  <span>{t(`route.${key}`)}</span>
                </SidebarMenuButton>
              </SidebarMenuItem>
            ))}
          </SidebarMenu>
        </SidebarGroup>
      </SidebarContent>
    </Sidebar>
  )
}

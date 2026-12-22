// 根布局（原生认证批在 Slice 8 批 5 手搓 shell 上接线）：
// - /login 与 /invite 是站内独立门面（无壳、不进会话闸——邀请链接打开的就是它）；
// - 其余路由过会话闸：me 加载中=全屏骨架；401=带 redirect 去 /login；异常=人话重试面板；
// - 通过后渲染原 shell（左侧导航 + 顶栏），顶栏追加身份徽章/用户名/退出登录。
import { useLayoutEffect, useState } from 'react'
import {
  createRootRouteWithContext, Navigate, Outlet, useLocation, useNavigate,
} from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import type { QueryClient } from '@tanstack/react-query'
import { LogOut, RefreshCcw } from 'lucide-react'
import { SidebarProvider, SidebarInset, SidebarTrigger } from '@/components/ui/sidebar'
import { AppSidebar } from '@/components/app-sidebar'
import { ThemeToggle } from '@/components/theme-toggle'
import { LangSwitch } from '@/components/lang-switch'
import { Separator } from '@/components/ui/separator'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { AuthProvider, useAuth, useSignOut } from '@/lib/auth'
import { setTrpcProject } from '@/lib/trpc'
import { setSessionBase } from '@/lib/session-events'

export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  component: RootLayout,
})

/** 无壳独立页（登录/邀请接受——自有门面，不套 shell 不进闸） */
function isStandalone(pathname: string): boolean {
  return pathname === '/login' || pathname.startsWith('/login/') ||
    pathname === '/invite' || pathname.startsWith('/invite/')
}

function RootLayout() {
  const pathname = useLocation().pathname
  return <AuthProvider>{isStandalone(pathname) ? <Outlet /> : <AuthGate />}</AuthProvider>
}

/** 会话闸：viewer 加载/未登录/异常三分流；通过后进 shell */
function AuthGate() {
  const { t } = useTranslation()
  const auth = useAuth()
  const location = useLocation()
  const navigate = useNavigate()

  if (auth.isPending) {
    return (
      <div className="grid min-h-svh place-items-center p-6" aria-busy="true">
        <div className="flex flex-col items-center gap-3">
          <span className="text-sm font-semibold tracking-tight">hardesk</span>
          <Skeleton className="h-4 w-44" />
          <p className="text-xs text-muted-foreground">{t('page.auth.shell.loading')}</p>
        </div>
      </div>
    )
  }
  if (auth.isUnauthorized) {
    // 兜底：正常 401 已被 toApiError 硬跳拦截，这里防「闸内才发现」的漏网（如 me 缓存被逐出后重取）
    return <Navigate to="/login" search={{ redirect: location.pathname }} />
  }
  if (auth.isError || !auth.me) {
    return (
      <div className="grid min-h-svh place-items-center p-6">
        <div className="max-w-sm space-y-3 text-center">
          <p className="text-sm font-medium">{t('page.auth.shell.loadFailed')}</p>
          <p className="break-words text-xs text-muted-foreground">
            {auth.error instanceof Error ? auth.error.message : ''}
          </p>
          <div className="flex justify-center gap-2">
            <Button variant="outline" size="sm" onClick={auth.refetch}>
              <RefreshCcw />
              {t('common.refresh')}
            </Button>
            <Button size="sm" onClick={() => void navigate({ to: '/login' })}>
              {t('page.auth.shell.toLogin')}
            </Button>
          </div>
        </div>
      </div>
    )
  }
  return <AppShell />
}

function AppShell() {
  const { t } = useTranslation()
  const auth = useAuth()
  const navigate = useNavigate()
  const { pathname } = useLocation()
  const signOut = useSignOut()
  const [busy, setBusy] = useState(false)
  const [readyProject, setReadyProject] = useState<string | null>(null)
  const user = auth.me!.user
  const multi = auth.me!.multi
  const current = auth.current
  const projectKey = JSON.stringify([multi, current])
  useLayoutEffect(() => {
    setTrpcProject(current, multi)
    setSessionBase(current, multi)
    setReadyProject(projectKey)
  }, [current, multi, projectKey])
  const roleLabel = user.isAdmin
    ? t('page.auth.shell.roleAdmin')
    : auth.canApprove
      ? t('page.auth.shell.roleApprover')
      : t('page.auth.shell.roleMember')

  const onLogout = async () => {
    if (busy) return
    setBusy(true)
    await signOut()
    void navigate({ to: '/login' })
  }

  return (
    <SidebarProvider>
      <AppSidebar />
      <SidebarInset>
        <header className="flex h-14 shrink-0 items-center gap-2 border-b px-4">
          <SidebarTrigger className="-ml-1" />
          <Separator orientation="vertical" className="mr-2 !h-4" />
          <span className="text-sm font-medium tracking-tight">hardesk</span>
          {/* 手机上只留操作按钮：角色徽章与用户名把顶栏撑到五百多像素、整页跟着横向溢出（2026-12-21 手机走查抓到） */}
          <div className="ml-auto flex min-w-0 items-center gap-2">
            <Badge variant="outline" className="hidden max-w-[150px] truncate sm:inline-flex">{roleLabel}</Badge>
            <span className="hidden max-w-[160px] truncate text-sm font-medium sm:inline" title={user.email}>
              {user.name}
            </span>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={t('page.auth.shell.logout')}
              disabled={busy}
              onClick={() => void onLogout()}
            >
              <LogOut />
            </Button>
            <LangSwitch />
            <ThemeToggle />
          </div>
        </header>
        <main className="flex-1 overflow-auto p-4">
          {readyProject === projectKey && (
            pathname === '/members' || (auth.isAdmin && ['/settings', '/ports'].includes(pathname)) || auth.caps()?.read
              ? <Outlet />
              : <p className="text-sm text-muted-foreground">{t('page.auth.shell.noProjectAccess')}</p>
          )}
        </main>
      </SidebarInset>
    </SidebarProvider>
  )
}

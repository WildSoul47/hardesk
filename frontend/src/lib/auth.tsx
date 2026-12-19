// 会话与项目上下文（原生认证批）：tRPC identityMe 是唯一真相源——
// - 401 由 lib/api 的 toApiError 全局硬跳 /login（带 redirect），这里暴露 isUnauthorized 供根闸兜底 <Navigate>；
// - 当前项目（路由别名）持久化 localStorage；键失效/缺失回退 default → 首个别名；
// - 能力判定只认 /me：projects[alias].approve=签字权（签字/打回族操作闸），user.isAdmin=管理权（成员/设置闸）。
//   服务端是真相源，前端不做「管理员默认可签」之类的推断。
import {
  createContext, useCallback, useContext, useMemo, useState, type ReactNode,
} from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { getMe, signOut, type Me, type ProjectCaps } from './identity'
import { ApiError } from './api'

const PROJECT_KEY = 'hardesk.project'

interface AuthContextValue {
  me: Me | undefined
  isPending: boolean
  isError: boolean
  error: unknown
  /** 401=未登录（正常流已被 toApiError 硬跳 /login 拦截，此处供根闸兜底） */
  isUnauthorized: boolean
  refetch: () => void
  /** 可选项目别名（me 到位后非空数组） */
  aliases: string[]
  /** 当前项目别名；无任何项目（如未入组的实例管理员）时为 null */
  current: string | null
  setCurrent: (alias: string) => void
  /** 取某项目（默认当前项目）的能力位 */
  caps: (alias?: string) => ProjectCaps | undefined
  /** 当前项目可签（签字/打回/重试合并族操作的闸） */
  canApprove: boolean
  /** 实例管理员（成员管理/平台设置的闸） */
  isAdmin: boolean
}

const AuthContext = createContext<AuthContextValue | null>(null)

export function AuthProvider({ children }: { children: ReactNode }) {
  const { data: me, isPending, isError, error, refetch } = useQuery({
    queryKey: ['me'],
    queryFn: getMe,
    retry: false, // 401/网络错误不重试——尽快交给闸面
    staleTime: 30_000,
  })
  const aliases = useMemo(() => (me ? Object.keys(me.projects) : []), [me])

  const [picked] = useState<string | null>(() => {
    try {
      return localStorage.getItem(PROJECT_KEY)
    } catch {
      return null // 隐私模式等：仅内存态
    }
  })
  const current = useMemo(() => {
    if (!me) return null
    if (picked && aliases.includes(picked)) return picked
    return aliases.includes('default') ? 'default' : (aliases[0] ?? null)
  }, [me, picked, aliases])
  const setCurrent = useCallback((alias: string) => {
    if (alias === current || !aliases.includes(alias)) return
    try {
      localStorage.setItem(PROJECT_KEY, alias)
    } catch {
      return
    }
    // 旧页面的请求与缓存均按原项目收口，避免换项目后沿用旧任务或脏表单。
    window.location.assign(window.location.pathname === '/members' ? '/members' : '/')
  }, [aliases, current])

  const caps = useCallback(
    (alias?: string) => {
      if (!me) return undefined
      const key = alias ?? current
      return key ? me.projects[key] : undefined
    },
    [me, current],
  )

  const isAdmin = me?.user.isAdmin ?? false
  const canApprove = caps()?.approve === true

  const value = useMemo<AuthContextValue>(
    () => ({
      me,
      isPending,
      isError,
      error,
      isUnauthorized: error instanceof ApiError && error.status === 401,
      refetch: () => void refetch(),
      aliases,
      current,
      setCurrent,
      caps,
      canApprove,
      isAdmin,
    }),
    [me, isPending, isError, error, refetch, aliases, current, setCurrent, caps, canApprove, isAdmin],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth 必须在 <AuthProvider> 内使用')
  return ctx
}

/** 退出登录：Better Auth 登出（会话已失效也吞掉）+ 清空查询缓存，导航回 /login 由调用方落地 */
export function useSignOut() {
  const queryClient = useQueryClient()
  return useCallback(async () => {
    try {
      await signOut()
    } catch {
      /* 已 401 也照常回登录页 */
    }
    queryClient.clear()
  }, [queryClient])
}

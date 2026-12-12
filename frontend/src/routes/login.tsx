// 登录页（原生认证批）：独立门面（无壳）。Better Auth 邮箱密码登录——
// 错误内联人话（服务端 message 优先，缺省回退本地词条）；成功清 me 缓存后回 redirect（仅同源路径）或首页。
// 本站不开放注册：账号由实例管理员经一次性邀请链接（/invite）激活。
import { useState, type FormEvent } from 'react'
import { createFileRoute, useSearch } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import { useQueryClient } from '@tanstack/react-query'
import { ArrowRight, Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { AuthBrand } from '@/components/auth-brand'
import { signIn } from '@/lib/identity'

export const Route = createFileRoute('/login')({
  validateSearch: (s: Record<string, unknown>): { redirect?: string } => ({
    redirect: typeof s.redirect === 'string' ? s.redirect : undefined,
  }),
  component: () => <LoginPage />,
})

/** 只认同源相对路径（/ 开头且非协议相对 //）——redirect 参数防外站跳转 */
function safeRedirect(raw: string | undefined): string | null {
  if (!raw || !raw.startsWith('/') || raw.startsWith('//')) return null
  return raw
}

function LoginPage() {
  const { t } = useTranslation()
  const { redirect } = useSearch({ from: '/login' })
  const queryClient = useQueryClient()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await signIn(email.trim(), password)
      // 换了会话：旧 me 不可复用，必须重取（门闸 staleTime 内也不会吃缓存）
      queryClient.removeQueries({ queryKey: ['me'] })
      const target = safeRedirect(redirect)
      // 硬导航有意为之：以全新应用状态装载已登录会话，与 401 出口对称
      window.location.assign(target ?? '/')
    } catch (err) {
      const message = err instanceof Error ? err.message : ''
      setError(message && message !== '401' ? message : t('page.auth.login.failed'))
      setBusy(false)
    }
  }

  return (
    <main className="mx-auto mt-[clamp(35px,8vh,88px)] mb-12 w-[min(100%-32px,390px)]">
      <div className="mb-7">
        <AuthBrand />
      </div>
      <h1 className="text-2xl font-semibold tracking-tight">{t('page.auth.login.title')}</h1>
      <p className="mt-2 mb-5 text-sm text-muted-foreground">{t('page.auth.login.intro')}</p>
      <form onSubmit={onSubmit} className="grid gap-4 rounded-xl border p-5" noValidate>
        {error && (
          <p role="alert" className="text-[13px] leading-snug text-destructive">{error}</p>
        )}
        <div className="grid gap-1.5">
          <Label htmlFor="email">{t('page.auth.login.email')}</Label>
          <Input
            id="email"
            type="email"
            autoComplete="username"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="password">{t('page.auth.login.password')}</Label>
          <Input
            id="password"
            type="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </div>
        <Button type="submit" disabled={busy} className="w-full">
          {busy ? <Loader2 className="animate-spin" /> : null}
          {t('page.auth.login.submit')}
          {!busy && <ArrowRight />}
        </Button>
        <p className="text-xs leading-relaxed text-muted-foreground">
          {t('page.auth.login.noRegister')}
        </p>
      </form>
    </main>
  )
}

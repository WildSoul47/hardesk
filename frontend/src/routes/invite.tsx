// 邀请接受页（原生认证批）：独立门面（无壳）。/invite?token=… 一次性激活——
// 设显示名称 + 密码（≥8 位，二次确认）后经 tRPC identityAccept 提交（无需登录）。
// 契约不带「凭邀请查详情」端点：邮箱/项目由服务端在 accept 时校验，页面只收 token。
// 接受成功不自动登录（后端 autoSignIn=false）——引导去 /login 用新密码进站。
import { useState, type FormEvent } from 'react'
import { createFileRoute, Link, useSearch } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import { ArrowRight, Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { AuthBrand } from '@/components/auth-brand'
import { acceptInvite } from '@/lib/identity'

export const Route = createFileRoute('/invite')({
  validateSearch: (s: Record<string, unknown>): { token?: string } => ({
    token: typeof s.token === 'string' ? s.token : undefined,
  }),
  component: () => <InvitePage />,
})

function InvitePage() {
  const { t } = useTranslation()
  const { token } = useSearch({ from: '/invite' })
  const [name, setName] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState(false)

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy || !token) return
    if (password.length < 8) {
      setError(t('page.auth.invite.passwordShort'))
      return
    }
    if (password !== confirm) {
      setError(t('page.auth.invite.mismatch'))
      return
    }
    if (!name.trim()) {
      setError(t('page.auth.invite.nameRequired'))
      return
    }
    setBusy(true)
    setError('')
    try {
      await acceptInvite(token, name.trim(), password)
      setDone(true)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
    setBusy(false)
  }

  const brandBlock = (
    <div className="mb-7">
      <AuthBrand />
    </div>
  )

  if (!token) {
    return (
      <main className="mx-auto mt-[clamp(35px,8vh,88px)] mb-12 w-[min(100%-32px,390px)]">
        {brandBlock}
        <h1 className="text-2xl font-semibold tracking-tight">{t('page.auth.invite.title')}</h1>
        <p className="mt-2 mb-5 text-sm text-muted-foreground">{t('page.auth.invite.missingToken')}</p>
        <Button nativeButton={false} render={<Link to="/login" />}>{t('page.auth.invite.backLogin')} <ArrowRight /></Button>
      </main>
    )
  }

  if (done) {
    return (
      <main className="mx-auto mt-[clamp(35px,8vh,88px)] mb-12 w-[min(100%-32px,390px)]">
        {brandBlock}
        <h1 className="text-2xl font-semibold tracking-tight">{t('page.auth.invite.successTitle')}</h1>
        <p className="mt-2 mb-5 text-sm leading-relaxed text-muted-foreground">
          {t('page.auth.invite.successBody')}
        </p>
        <Button nativeButton={false} render={<Link to="/login" />}>{t('page.auth.invite.toLogin')} <ArrowRight /></Button>
      </main>
    )
  }

  return (
    <main className="mx-auto mt-[clamp(35px,8vh,88px)] mb-12 w-[min(100%-32px,390px)]">
      {brandBlock}
      <h1 className="text-2xl font-semibold tracking-tight">{t('page.auth.invite.title')}</h1>
      <p className="mt-2 mb-5 text-sm text-muted-foreground">{t('page.auth.invite.intro')}</p>
      <form onSubmit={onSubmit} className="grid gap-4 rounded-xl border p-5" noValidate>
        {error && (
          <p role="alert" className="text-[13px] leading-snug text-destructive">{error}</p>
        )}
        <div className="grid gap-1.5">
          <Label htmlFor="person-name">{t('page.auth.invite.name')}</Label>
          <Input
            id="person-name"
            maxLength={100}
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="pw">{t('page.auth.invite.password')}</Label>
          <Input
            id="pw"
            type="password"
            autoComplete="new-password"
            required
            minLength={8}
            aria-describedby="pw-help"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          <p id="pw-help" className="text-xs text-muted-foreground">
            {t('page.auth.invite.passwordHint')}
          </p>
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="pw-confirm">{t('page.auth.invite.confirm')}</Label>
          <Input
            id="pw-confirm"
            type="password"
            autoComplete="new-password"
            required
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
          />
        </div>
        <Button type="submit" disabled={busy} className="w-full">
          {busy ? <Loader2 className="animate-spin" /> : null}
          {t('page.auth.invite.submit')}
          {!busy && <ArrowRight />}
        </Button>
      </form>
    </main>
  )
}

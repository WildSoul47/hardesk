// 邀请弹窗（原生认证批）：两步式——表单（邮箱+项目角色）→ 生成结果（一次性链接，可复制）。
// 链接同源 /invite?token=…；token 只在生成时下发一次，24h 内有效、使用一次即失效（服务端约束）。
// 生成记录经 onIssued 回吐给成员页的「本次生成的邀请」区，供关窗后再次复制。
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { Copy, Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { createInvite, inviteLink, type IssuedInvite, type ProjectRole } from '@/lib/identity'

interface InviteDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  project: string
  onIssued: (invite: IssuedInvite) => void
}

/** 剪贴板写失败（非安全上下文/权限拒绝）回退：聚焦全选，提示手动复制 */
async function copyText(text: string, input: HTMLInputElement | null): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    input?.focus()
    input?.select()
    return false
  }
}

export function InviteDialog({ open, onOpenChange, project, onIssued }: InviteDialogProps) {
  const { t } = useTranslation()
  const [email, setEmail] = useState('')
  const [role, setRole] = useState<ProjectRole>('member')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [issued, setIssued] = useState<IssuedInvite | null>(null)
  const linkInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (open) {
      setEmail('')
      setRole('member')
      setBusy(false)
      setError('')
      setIssued(null)
    }
  }, [open])

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const r = await createInvite(project, email.trim(), role)
      const invite: IssuedInvite = { email: email.trim(), role, link: inviteLink(r.token), at: Date.now() }
      setIssued(invite)
      onIssued(invite)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
    setBusy(false)
  }

  const onCopy = async () => {
    if (!issued) return
    const ok = await copyText(issued.link, linkInputRef.current)
    if (ok) toast.success(t('page.auth.members.copied'))
    else toast.warning(t('page.auth.members.copyFailed'))
  }

  const roleItems: Record<string, string> = {
    member: t('page.auth.members.roleMember'),
    approver: t('page.auth.members.roleApprover'),
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[440px]">
        <DialogHeader>
          <DialogTitle>
            {issued ? t('page.auth.members.linkTitle') : t('page.auth.members.inviteTitle')}
          </DialogTitle>
          <DialogDescription className="sr-only">
            {issued ? t('page.auth.members.linkTitle') : t('page.auth.members.inviteTitle')}
          </DialogDescription>
        </DialogHeader>

        {issued ? (
          <div className="grid gap-4">
            <div className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-sm font-medium">{issued.email}</span>
              <Badge variant="secondary">{roleItems[issued.role]}</Badge>
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="share-link">{t('page.auth.members.linkLabel')}</Label>
              <Input
                id="share-link"
                ref={linkInputRef}
                value={issued.link}
                readOnly
                className="font-mono text-xs"
                onFocus={(e) => e.currentTarget.select()}
              />
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t('page.auth.members.linkNote')}
            </p>
          </div>
        ) : (
          <form id="invite-form" onSubmit={onSubmit} className="grid gap-4" noValidate>
            {error && (
              <p role="alert" className="text-[13px] leading-snug text-destructive">{error}</p>
            )}
            <div className="grid gap-1.5">
              <Label htmlFor="invite-email">{t('page.auth.members.inviteEmail')}</Label>
              <Input
                id="invite-email"
                type="email"
                placeholder={t('page.auth.members.inviteEmailPh')}
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="invite-role">{t('page.auth.members.inviteRole')}</Label>
              <Select
                value={role}
                items={roleItems}
                onValueChange={(v) => { if (v === 'member' || v === 'approver') setRole(v) }}
              >
                <SelectTrigger id="invite-role" className="w-full" size="sm">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="member">{t('page.auth.members.inviteRoleMember')}</SelectItem>
                  <SelectItem value="approver">{t('page.auth.members.inviteRoleApprover')}</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t('page.auth.members.inviteNote')}
            </p>
          </form>
        )}

        <DialogFooter>
          {issued ? (
            <>
              <Button variant="outline" size="sm" onClick={() => void onCopy()}>
                <Copy />
                {t('page.auth.members.copy')}
              </Button>
              <Button size="sm" onClick={() => onOpenChange(false)}>
                {t('common.confirm')}
              </Button>
            </>
          ) : (
            <>
              <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
                {t('common.cancel')}
              </Button>
              <Button type="submit" form="invite-form" size="sm" disabled={busy}>
                {busy ? <Loader2 className="animate-spin" /> : null}
                {t('page.auth.members.inviteSubmit')}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// 项目成员页（原生认证批）：实例管理员专用——当前项目的成员花名册与项目角色管理。
// - 角色：成员/可审批；「移除」= role null（只退本项目，不动账号）——契约 PUT /api/identity/members；
// - 邀请：一次性链接（弹窗生成即复制；服务端 24h 过期、一次使用）；
// - 契约无待接受邀请列表端点：本会话生成的链接留在页内可重复复制（token 仅生成时可见）。
import { useRef, useState } from 'react'
import { createFileRoute } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Copy, Loader2, Lock, UserPlus } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Toaster } from '@/components/ui/sonner'
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from '@/components/ui/select'
import { InviteDialog } from '@/components/invite-dialog'
import { useAuth } from '@/lib/auth'
import { useTRPC } from '@/lib/trpc'
import { setMemberRole, type IssuedInvite, type Member, type ProjectRole } from '@/lib/identity'

export const Route = createFileRoute('/members')({
  component: () => <MembersPage />,
})

function MembersPage() {
  const { t } = useTranslation()
  const auth = useAuth()
  const project = auth.current
  const queryClient = useQueryClient()
  const api = useTRPC()
  const [inviteOpen, setInviteOpen] = useState(false)
  const [issued, setIssued] = useState<IssuedInvite[]>([])
  const issuedInputRef = useRef<HTMLDivElement>(null)

  const membersQuery = useQuery(api.identityMembers.queryOptions(
    { project: project ?? '' },
    { enabled: auth.isAdmin && !!project },
  ))

  const roleMutation = useMutation({
    mutationFn: (v: { userId: string; role: ProjectRole | null }) =>
      setMemberRole(project!, v.userId, v.role),
    onSuccess: (_data, v) => {
      const who = membersQuery.data?.users.find((u) => u.id === v.userId)?.name ?? v.userId
      toast.success(
        v.role === null
          ? t('page.auth.members.removedToast', { name: who })
          : t('page.auth.members.roleUpdated', { name: who }),
      )
      void queryClient.invalidateQueries(api.identityMembers.pathFilter())
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : String(e)),
  })

  // 非管理员兜底（导航已隐藏；直敲 URL 也拦）
  if (!auth.isAdmin) {
    return (
      <div className="grid min-h-[50vh] place-items-center p-6">
        <div className="max-w-sm space-y-2 text-center">
          <Lock className="mx-auto size-5 text-muted-foreground" />
          <h1 className="text-base font-semibold">{t('page.auth.members.denyTitle')}</h1>
          <p className="text-sm text-muted-foreground">{t('page.auth.members.denyBody')}</p>
        </div>
      </div>
    )
  }

  const users = membersQuery.data?.users ?? []
  const roleItems: Record<string, string> = {
    member: t('page.auth.members.roleMember'),
    approver: t('page.auth.members.roleApprover'),
    none: t('page.auth.members.roleNone'),
  }

  const copyLink = async (link: string) => {
    try {
      await navigator.clipboard.writeText(link)
      toast.success(t('page.auth.members.copied'))
    } catch {
      toast.warning(t('page.auth.members.copyFailed'))
      // 回退：把链接带进 prompt 太吵——直接选中失败时提示手动复制（链接文本可见可选中）
      const range = document.createRange()
      const node = issuedInputRef.current?.querySelector('[data-link]')
      if (node) {
        range.selectNodeContents(node)
        const sel = window.getSelection()
        sel?.removeAllRanges()
        sel?.addRange(range)
      }
    }
  }

  return (
    <div className="mx-auto max-w-[880px] space-y-4">
      <Toaster position="top-center" />

      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{t('page.auth.members.title')}</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {t('page.auth.members.lead', { project: project ?? '' })}
          </p>
        </div>
        <Button size="sm" disabled={!project} onClick={() => setInviteOpen(true)}>
          <UserPlus />
          {t('page.auth.members.inviteBtn')}
        </Button>
      </div>

      <p className="flex items-start gap-2 rounded-lg bg-muted px-3 py-2.5 text-[13px] leading-relaxed text-muted-foreground">
        <Lock className="mt-0.5 size-4 shrink-0" />
        {t('page.auth.members.hint')}
      </p>

      <section className="overflow-hidden rounded-xl border" aria-label={t('page.auth.members.current')}>
        <header className="flex items-center gap-2 border-b px-4 py-3">
          <h2 className="text-sm font-semibold">{t('page.auth.members.current')}</h2>
          <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground tabular-nums">
            {users.length}
          </span>
          {project && (
            <span className="ml-auto font-mono text-xs text-muted-foreground">{project}</span>
          )}
        </header>
        {!project && (
          <p className="px-4 py-6 text-center text-sm text-muted-foreground">
            {t('page.auth.members.noProject')}
          </p>
        )}
        {project && membersQuery.isPending && (
          <div className="space-y-2 p-4">
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-12 w-full" />
          </div>
        )}
        {membersQuery.isError && (
          <p className="px-4 py-6 text-center text-sm text-destructive">
            {membersQuery.error instanceof Error
              ? membersQuery.error.message
              : String(membersQuery.error)}
          </p>
        )}
        {membersQuery.isSuccess && users.length === 0 && (
          <p className="px-4 py-6 text-center text-sm text-muted-foreground">
            {t('page.auth.members.empty')}
          </p>
        )}
        {users.map((u) => (
          <MemberRow
            key={u.id}
            user={u}
            selfId={auth.me?.user.id}
            roleItems={roleItems}
            disabled={roleMutation.isPending}
            onRole={(role) => roleMutation.mutate({ userId: u.id, role })}
          />
        ))}
      </section>

      {issued.length > 0 && (
        <section className="overflow-hidden rounded-xl border" aria-label={t('page.auth.members.sessionInvites')}>
          <header className="flex items-center gap-2 border-b px-4 py-3">
            <h2 className="text-sm font-semibold">{t('page.auth.members.sessionInvites')}</h2>
            <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground tabular-nums">
              {issued.length}
            </span>
          </header>
          <div ref={issuedInputRef}>
            {issued.map((inv) => (
              <div key={inv.at} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b px-4 py-3 last:border-b-0">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">{inv.email}</p>
                  <p
                    data-link
                    className="cursor-text truncate font-mono text-xs text-muted-foreground"
                    title={inv.link}
                  >
                    {inv.link}
                  </p>
                </div>
                <Badge variant="secondary">
                  {inv.role === 'approver'
                    ? t('page.auth.members.roleApprover')
                    : t('page.auth.members.roleMember')}
                </Badge>
                <Button variant="outline" size="xs" onClick={() => void copyLink(inv.link)}>
                  <Copy />
                  {t('page.auth.members.copy')}
                </Button>
              </div>
            ))}
          </div>
          <p className="border-t px-4 py-2.5 text-xs leading-relaxed text-muted-foreground">
            {t('page.auth.members.sessionNote')}
          </p>
        </section>
      )}

      {project && (
        <InviteDialog
          open={inviteOpen}
          onOpenChange={setInviteOpen}
          project={project}
          onIssued={(inv) => setIssued((prev) => [inv, ...prev])}
        />
      )}
    </div>
  )
}

function MemberRow({
  user, selfId, roleItems, disabled, onRole,
}: {
  user: Member
  selfId: string | undefined
  roleItems: Record<string, string>
  disabled: boolean
  onRole: (role: ProjectRole | null) => void
}) {
  const { t } = useTranslation()
  return (
    <div className="flex items-center gap-3 border-b px-4 py-3 last:border-b-0">
      <span
        aria-hidden
        className="grid size-8 shrink-0 place-items-center rounded-full bg-muted text-xs font-semibold uppercase"
      >
        {user.name.trim().charAt(0) || '?'}
      </span>
      <div className="min-w-0 flex-1">
        <p className="flex items-center gap-2 truncate text-sm font-medium">
          {user.name}
          {user.id === selfId && <Badge variant="outline">{t('page.auth.members.you')}</Badge>}
        </p>
        <p className="truncate text-xs text-muted-foreground">{user.email}</p>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {disabled && <Loader2 className="size-3.5 animate-spin text-muted-foreground" />}
        <Select
          value={user.role ?? 'none'}
          items={roleItems}
          disabled={disabled}
          aria-label={t('page.auth.members.roleOf', { name: user.name })}
          onValueChange={(v) => {
            if (v === 'member' || v === 'approver') onRole(v)
            else if (v === 'none') onRole(null)
          }}
        >
          <SelectTrigger size="sm" className="w-[130px]">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="member">{roleItems.member}</SelectItem>
            <SelectItem value="approver">{roleItems.approver}</SelectItem>
            <SelectItem value="none" className="text-destructive">{roleItems.none}</SelectItem>
          </SelectContent>
        </Select>
      </div>
    </div>
  )
}

// MCP 凭据（2026-12-21 丙档）：授权对话框 + auth 选择器。
// - McpAuthDialog：「授权」动作的实现——调 mcpOAuthStart（服务端立好 OAuth 条目/凭据组并把登记的 auth 指过去），
//   新标签打开授权页（用户在自己的浏览器里完成授权），然后轮询 mcpOAuthStatus 显示结果。授权页被弹窗拦截时
//   提供手动打开的链接兜底。
// - McpAuthPicker：凭据选择（不带凭据 / 凭据组 / OAuth 凭据组）——MCP 编辑表单与「添加 MCP」对话框共用。
//   OAuth 凭据组＝组里含 OAuth 条目（绑定服务器地址）；与当前地址不匹配时给提示。
// 本分区全部文案在 page.mcpAuth.*（locales/langs/*/pages/mcpAuth.ts）。
import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { ExternalLink, Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from '@/components/ui/select'
import { toApiError } from '@/lib/api'
import { trpc, useTRPC } from '@/lib/trpc'
import { oauthEntryOf, type McpAuthValue, type VaultGroupMasked } from './types'

function fmtExpiry(v: string | null, locale: string): string {
  if (!v) return ''
  const d = new Date(v)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(locale, { hour12: false })
}

export function McpAuthPicker({ groups, url, value, onChange, disabled, id }: {
  groups: VaultGroupMasked[]
  /** 当前表单里的服务器地址（OAuth 绑定匹配的提示用） */
  url: string
  value: McpAuthValue
  onChange: (value: McpAuthValue) => void
  disabled?: boolean
  id?: string
}) {
  const { t } = useTranslation()
  const oauthGroups = groups.filter(g => oauthEntryOf(g) !== undefined)
  const plainGroups = groups.filter(g => oauthEntryOf(g) === undefined)
  const selectedGroup = value.type === 'group' ? groups.find(g => g.id === value.group) : undefined
  const oauthEntry = selectedGroup ? oauthEntryOf(selectedGroup) : undefined
  const selected = value.type === 'group' ? value.group : 'none'
  const handle = (next: string | null) => {
    if (!next || next === 'none') onChange({ type: 'none' })
    else onChange({ type: 'group', group: next })
  }
  const hint = value.type === 'none'
    ? t('page.mcpAuth.auth.noneHint')
    : oauthEntry
      ? oauthEntry.serverUrl === url ? t('page.mcpAuth.auth.groupHint') : t('page.mcpAuth.auth.oauthMismatchHint')
      : selectedGroup ? t('page.mcpAuth.auth.groupHint') : t('page.mcpAuth.auth.groupHint')
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{t('page.mcpAuth.auth.label')}</Label>
      <Select value={selected} onValueChange={handle} disabled={disabled}>
        <SelectTrigger id={id} size="sm" className="w-full max-w-[320px]"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="none">{t('page.mcpAuth.auth.none')}</SelectItem>
          {plainGroups.length > 0 && (
            <SelectGroup>
              <SelectLabel>{t('page.mcpAuth.auth.group')}</SelectLabel>
              {plainGroups.map(g => (
                <SelectItem key={g.id} value={g.id}>{g.name}</SelectItem>
              ))}
            </SelectGroup>
          )}
          {oauthGroups.length > 0 && (
            <SelectGroup>
              <SelectLabel>{t('page.mcpAuth.auth.oauthGroup')}</SelectLabel>
              {oauthGroups.map(g => (
                <SelectItem key={g.id} value={g.id}>{g.name}</SelectItem>
              ))}
            </SelectGroup>
          )}
        </SelectContent>
      </Select>
      {value.type === 'none' && oauthGroups.length === 0 && (
        <p className="text-xs text-muted-foreground">{t('page.mcpAuth.auth.oauthEmptyHint')}</p>
      )}
      <p className="text-xs text-muted-foreground">{hint}</p>
    </div>
  )
}

/** MCP 分区的「授权」对话框：发起 → 浏览器授权 → 轮询状态。open 时自动发起（同一服务器重开＝重新授权）。 */
export function McpAuthDialog({ server, open, onOpenChange }: {
  server: { id: string; name: string } | null
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t, i18n } = useTranslation()
  const api = useTRPC()
  const qc = useQueryClient()
  const [authUrl, setAuthUrl] = useState<string | null>(null)
  const [blocked, setBlocked] = useState(false)
  const celebrated = useRef(false)
  const start = useMutation({
    mutationFn: (serverId: string) => trpc.mcpOAuthStart.mutate({ serverId }),
    onSuccess: ({ url }) => {
      setAuthUrl(url)
      const win = window.open(url, '_blank', 'noopener')
      setBlocked(win === null)
    },
    onError: e => toast.error(t('page.mcpAuth.server.authorizeFailedToast', { msg: toApiError(e).message })),
  })
  const status = useQuery({
    ...api.mcpOAuthStatus.queryOptions({ serverId: server?.id ?? '' }, { enabled: open && server !== null, refetchInterval: 2000 }),
  })
  const connected = status.data?.connected === true

  useEffect(() => {
    if (open && server && !start.isPending && !authUrl) start.mutate(server.id)
    if (!open) { setAuthUrl(null); setBlocked(false); celebrated.current = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, server?.id])

  useEffect(() => {
    if (open && connected && server && !celebrated.current) {
      celebrated.current = true
      toast.success(t('page.mcpAuth.server.authorizeDoneToast', { name: server.name }))
      void qc.invalidateQueries(api.mcp.pathFilter())
      void qc.invalidateQueries(api.vaultGroupsList.pathFilter())
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, connected, server?.id])

  const expires = fmtExpiry(status.data?.expiresAt ?? null, i18n.language)
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[480px]">
        <DialogHeader>
          <DialogTitle>{t('page.mcpAuth.dialog.title')}</DialogTitle>
          <DialogDescription>{t('page.mcpAuth.dialog.desc')}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-2 text-sm">
          {connected ? (
            <div className="flex flex-col gap-1" role="status">
              <p className="font-medium text-primary">{t('page.mcpAuth.dialog.connected')}</p>
              {expires && <p className="text-xs text-muted-foreground">{t('page.mcpAuth.dialog.expires', { time: expires })}</p>}
            </div>
          ) : start.isPending || !authUrl ? (
            <p className="flex items-center gap-2 text-muted-foreground" role="status">
              <Loader2 className="size-4 animate-spin" />{t('page.mcpAuth.dialog.waiting')}
            </p>
          ) : (
            <div className="flex flex-col gap-2">
              <p className="text-muted-foreground">{t('page.mcpAuth.dialog.opened')}</p>
              {blocked && (
                <p className="flex flex-wrap items-center gap-2">
                  <a className="inline-flex items-center gap-1 text-sm text-primary underline underline-offset-2"
                    href={authUrl} target="_blank" rel="noopener noreferrer">
                    <ExternalLink className="size-3.5" />{t('page.mcpAuth.dialog.openAgain')}
                  </a>
                </p>
              )}
              <p className="flex items-center gap-2 text-xs text-muted-foreground" role="status">
                <Loader2 className="size-3.5 animate-spin" />{t('page.mcpAuth.dialog.waiting')}
              </p>
            </div>
          )}
          {!connected && authUrl && !blocked && (
            <a className="inline-flex items-center gap-1 self-start text-xs text-muted-foreground underline underline-offset-2"
              href={authUrl} target="_blank" rel="noopener noreferrer">
              <ExternalLink className="size-3" />{t('page.mcpAuth.dialog.openAgain')}
            </a>
          )}
        </div>
        <DialogFooter>
          <Button size="sm" variant="ghost" onClick={() => onOpenChange(false)}>{t('page.mcpAuth.dialog.close')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** 授权状态徽章（MCP 分区行内展示）：组里 OAuth 条目的连接情况 */
export function OAuthStateBadges({ entry }: { entry: Extract<VaultGroupMasked['entries'][number], { kind: 'oauth' }> }) {
  const { t, i18n } = useTranslation()
  if (!entry.connected) return <Badge variant="outline">{t('page.mcpAuth.server.oauthPending')}</Badge>
  const time = fmtExpiry(entry.expiresAt, i18n.language) || t('page.mcpAuth.groups.oauthNoExpiry')
  return <Badge variant="secondary">{t('page.mcpAuth.groups.oauthConnected')} · {time}</Badge>
}

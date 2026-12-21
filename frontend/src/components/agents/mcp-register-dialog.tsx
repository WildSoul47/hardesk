// 「添加 MCP」当场登记（批 1 在 Agent 库页、批 2 在画布节点浮层共用同一张小表单）：
// 登记成功即回调 onCreated(新服务器 id)——挂到哪份草稿、要不要当场选中由宿面决定。
// 表单本体只在 open 时挂载（McpRegisterFields）：每次打开都是全新草稿，不用 effect 去重置。
// 凭据（2026-12-21 丙档）：表单带 auth 选择（不带凭据 / 凭据组 / OAuth 凭据组）；新地址还没有自己的
// OAuth 授权时给提示——保存后到 MCP 分区点「授权」。
import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { toApiError } from '@/lib/api'
import { trpc, useTRPC } from '@/lib/trpc'
import { McpAuthPicker } from '@/components/settings/mcp-auth-dialog'
import type { McpAuthValue } from '@/components/settings/types'

function McpRegisterFields({ close, onCreated }: {
  close: () => void
  /** 登记成功后回调（新服务器的登记 id） */
  onCreated: (serverId: string) => void
}) {
  const { t } = useTranslation()
  const api = useTRPC()
  const qc = useQueryClient()
  const [draft, setDraft] = useState<{ id: string; name: string; url: string; enabled: boolean; auth: McpAuthValue }>({
    id: '', name: '', url: '', enabled: true, auth: { type: 'none' },
  })
  const groupsRes = useQuery(api.vaultGroupsList.queryOptions({}))
  const groups = groupsRes.data?.groups ?? []
  const create = useMutation({
    mutationFn: () =>
      trpc.mcpCreate.mutate({ body: { id: draft.id.trim(), name: draft.name.trim(), url: draft.url.trim(), enabled: draft.enabled, auth: draft.auth } }),
    onSuccess: async (res) => {
      toast.success(t('page.agents.mcp.createdToast', { id: res.server.id }))
      close()
      await qc.invalidateQueries(api.mcp.pathFilter())
      onCreated(res.server.id)
    },
    onError: (e) => toast.error(t('page.agents.mcp.saveFailed', { msg: toApiError(e).message })),
  })
  const filled = draft.id.trim() && draft.name.trim() && draft.url.trim()
  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="agent-mcp-id">{t('page.agents.mcp.id')}</Label>
          <Input id="agent-mcp-id" value={draft.id} onChange={(e) => setDraft({ ...draft, id: e.target.value })} />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="agent-mcp-name">{t('page.agents.mcp.name')}</Label>
          <Input id="agent-mcp-name" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
        </div>
        <div className="flex flex-col gap-1.5 sm:col-span-2">
          <Label htmlFor="agent-mcp-url">{t('page.agents.mcp.url')}</Label>
          <Input id="agent-mcp-url" type="url" value={draft.url} onChange={(e) => setDraft({ ...draft, url: e.target.value })} />
        </div>
        <div className="flex items-center gap-2">
          <Switch id="agent-mcp-enabled" checked={draft.enabled} onCheckedChange={(enabled) => setDraft({ ...draft, enabled })} />
          <Label htmlFor="agent-mcp-enabled">{t('page.agents.mcp.enabled')}</Label>
        </div>
        <div className="sm:col-span-2">
          <McpAuthPicker
            id="agent-mcp-auth"
            groups={groups}
            url={draft.url.trim()}
            value={draft.auth}
            onChange={(auth) => setDraft({ ...draft, auth })}
          />
        </div>
      </div>
      <DialogFooter>
        <Button size="sm" variant="ghost" disabled={create.isPending} onClick={close}>
          {t('page.agents.mcp.cancel')}
        </Button>
        <Button size="sm" disabled={create.isPending || !filled} onClick={() => create.mutate()}>
          {create.isPending ? <Loader2 className="animate-spin" /> : null}
          {t('page.agents.mcp.save')}
        </Button>
      </DialogFooter>
    </>
  )
}

export function McpRegisterDialog({ open, onOpenChange, onCreated }: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** 登记成功后回调（新服务器的登记 id） */
  onCreated: (serverId: string) => void
}) {
  const { t } = useTranslation()
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[520px]">
        <DialogHeader>
          <DialogTitle>{t('page.agents.mcp.dialogTitle')}</DialogTitle>
          <DialogDescription className="sr-only">{t('page.agents.mcp.dialogTitle')}</DialogDescription>
        </DialogHeader>
        {open && <McpRegisterFields close={() => onOpenChange(false)} onCreated={onCreated} />}
      </DialogContent>
    </Dialog>
  )
}

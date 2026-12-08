import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Loader2, Plus } from 'lucide-react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { j, mcpRegistryQuery, type McpServer } from '@/lib/api'
import { Rows, SectionHeader, SettingRow } from './setting-row'

type McpDraft = Pick<McpServer, 'id' | 'name' | 'url' | 'enabled'>
type McpUpdate = { create: boolean; server: McpDraft }
type DiscoveredTool = { name: string; description?: string; inputSchema: object; fingerprint: string; approved: boolean }
type McpAction = { id: string; action: 'discover' | 'emergency-disable' } | { id: string; action: 'approve'; tool: DiscoveredTool }

export function McpSection({ servers, loading, failed, onRetry }: {
  servers: McpServer[]
  loading: boolean
  failed: boolean
  onRetry: () => void
}) {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const [draft, setDraft] = useState<McpUpdate | null>(null)
  const [discovered, setDiscovered] = useState<{ id: string; tools: DiscoveredTool[] } | null>(null)
  const [confirm, setConfirm] = useState<McpAction | null>(null)
  const toolAction = useMutation({
    mutationFn: async (request: McpAction) => {
      const base = `/api/mcp/${encodeURIComponent(request.id)}`
      if (request.action === 'discover') return j<{ tools: DiscoveredTool[] }>(`${base}/discover`, { method: 'POST' })
      await j(`${base}/${request.action}`, { method: 'POST', ...(request.action === 'approve' ? {
        body: JSON.stringify({ name: request.tool.name, fingerprint: request.tool.fingerprint, verifiedReadOnly: true }),
      } : {}) })
      return null
    },
    onSuccess: async (result, request) => {
      setConfirm(null)
      if (result) setDiscovered({ id: request.id, tools: result.tools })
      else if (request.action === 'approve') {
        setDiscovered(current => current?.id === request.id ? { ...current, tools: current.tools.map(tool =>
          tool.fingerprint === request.tool.fingerprint ? { ...tool, approved: true } : tool) } : current)
        toast.success(t('page.settings.mcp.toolApproved'))
      } else {
        setDiscovered(current => current?.id === request.id ? null : current)
        await qc.invalidateQueries({ queryKey: mcpRegistryQuery.queryKey })
        toast.success(t('page.settings.mcp.emergencyDone'))
      }
    },
    onError: e => toast.error(t('page.settings.mcp.saveFailed', { msg: e.message })),
  })
  const update = useMutation({
    mutationFn: ({ create, server }: McpUpdate) => {
      const { id, name, url, enabled } = server
      const fields = { name: name.trim(), url: url.trim(), enabled }
      return create
        ? j('/api/mcp', { method: 'POST', body: JSON.stringify({ id: id.trim(), ...fields }) })
        : j(`/api/mcp/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(fields) })
    },
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: mcpRegistryQuery.queryKey })
      setDraft(null)
      toast.success(t('page.settings.mcp.saved'))
    },
    onError: e => toast.error(t('page.settings.mcp.saveFailed', { msg: e.message })),
  })

  return (
    <section className="flex max-w-[860px] flex-col">
      <div className="flex items-start justify-between gap-4">
        <SectionHeader title={t('page.settings.mcp.title')} desc={t('page.settings.mcp.desc')} />
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={loading || failed || update.isPending || draft !== null}
          onClick={() => setDraft({ create: true, server: { id: '', name: '', url: '', enabled: true } })}
        >
          <Plus />
          {t('page.settings.mcp.add')}
        </Button>
      </div>
      <p className="text-[13px] text-muted-foreground">{t('page.settings.mcp.enabledHint')}</p>
      {!loading && !failed && draft && (
        <form
          className="mt-3 flex flex-col gap-3 border-t py-3"
          onSubmit={e => {
            e.preventDefault()
            if (!update.isPending && draft.server.id.trim() && draft.server.name.trim() && draft.server.url.trim()) {
              update.mutate(draft)
            }
          }}
        >
          <h3 className="text-sm font-medium">{t(draft.create ? 'page.settings.mcp.add' : 'page.settings.mcp.editTitle')}</h3>
          <fieldset disabled={update.isPending} className="grid gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="mcp-id">{t('page.settings.mcp.id')}</Label>
              <Input id="mcp-id" required readOnly={!draft.create} value={draft.server.id}
                onChange={e => setDraft({ ...draft, server: { ...draft.server, id: e.target.value } })} />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="mcp-name">{t('page.settings.mcp.name')}</Label>
              <Input id="mcp-name" required value={draft.server.name}
                onChange={e => setDraft({ ...draft, server: { ...draft.server, name: e.target.value } })} />
            </div>
            <div className="flex flex-col gap-1.5 sm:col-span-2">
              <Label htmlFor="mcp-url">{t('page.settings.mcp.url')}</Label>
              <Input id="mcp-url" required type="url" value={draft.server.url}
                onChange={e => setDraft({ ...draft, server: { ...draft.server, url: e.target.value } })} />
            </div>
            <div className="flex items-center gap-2">
              <Switch id="mcp-enabled" checked={draft.server.enabled}
                onCheckedChange={enabled => setDraft({ ...draft, server: { ...draft.server, enabled } })} />
              <Label htmlFor="mcp-enabled">{t('page.settings.mcp.enabled')}</Label>
            </div>
          </fieldset>
          <div className="flex gap-2">
            <Button type="submit" size="sm" disabled={update.isPending || !draft.server.id.trim() || !draft.server.name.trim() || !draft.server.url.trim()}>
              {update.isPending && <Loader2 className="animate-spin" />}
              {t('page.settings.mcp.save')}
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={update.isPending} onClick={() => setDraft(null)}>
              {t('page.settings.mcp.cancel')}
            </Button>
          </div>
        </form>
      )}
      <Rows>
        {loading ? (
          <p role="status" className="py-6 text-center text-[13px] text-muted-foreground">{t('page.settings.mcp.loading')}</p>
        ) : failed ? (
          <div className="flex items-center justify-center gap-2 py-6 text-[13px]">
            <p role="alert" className="text-destructive">{t('page.settings.mcp.loadFailed')}</p>
            <Button type="button" size="sm" variant="outline" onClick={onRetry}>{t('page.settings.mcp.retry')}</Button>
          </div>
        ) : servers.length === 0 ? (
          <p className="py-6 text-center text-[13px] text-muted-foreground">{t('page.settings.mcp.empty')}</p>
        ) : servers.map(server => (
          <div key={server.id}>
          <SettingRow title={server.name} desc={<span className="break-all">{server.id} · {server.url}</span>}>
            <div className="flex flex-wrap items-center justify-end gap-1.5">
              <Badge variant="outline">{t(server.enabled ? 'page.settings.mcp.enabled' : 'page.settings.mcp.disabled')}</Badge>
              <Badge variant="secondary">{server.transport}</Badge>
              <Button type="button" size="sm" variant="ghost" disabled={update.isPending || draft !== null}
                onClick={() => setDraft({ create: false, server })}>
                {t('page.settings.mcp.edit')}
              </Button>
              {server.enabled && <>
                <Button type="button" size="sm" variant="outline" disabled={toolAction.isPending || update.isPending || draft !== null}
                  onClick={() => { setConfirm(null); setDiscovered(null); toolAction.mutate({ id: server.id, action: 'discover' }) }}>
                  {toolAction.isPending && toolAction.variables?.id === server.id && toolAction.variables.action === 'discover' && <Loader2 className="animate-spin" />}
                  {t('page.settings.mcp.discover')}
                </Button>
                <Button type="button" size="sm" variant="destructive" disabled={toolAction.isPending || update.isPending}
                  onClick={() => setConfirm({ id: server.id, action: 'emergency-disable' })}>
                  {t('page.settings.mcp.emergencyDisable')}
                </Button>
              </>}
            </div>
          </SettingRow>
          {server.enabled && discovered?.id === server.id && (
            <div className="space-y-2 pb-3 text-sm">
              {discovered.tools.length === 0 && <p className="text-muted-foreground">{t('page.settings.mcp.noTools')}</p>}
              {discovered.tools.map(tool => (
                <div key={tool.name} className="flex flex-wrap items-start justify-between gap-2 rounded-md border p-2">
                  <div className="min-w-0 flex-1 break-words">
                    <p className="font-mono text-xs">{tool.name}</p>
                    {tool.description && <p className="text-xs text-muted-foreground">{tool.description}</p>}
                    <details className="mt-1 text-xs"><summary>{t('page.settings.mcp.inputSchema')}</summary>
                      <pre className="max-h-32 overflow-auto whitespace-pre-wrap">{JSON.stringify(tool.inputSchema, null, 2)}</pre>
                    </details>
                  </div>
                  {tool.approved ? <Badge variant="secondary">{t('page.settings.mcp.approved')}</Badge> :
                    <Button type="button" size="sm" variant="outline" disabled={toolAction.isPending}
                      onClick={() => setConfirm({ id: server.id, action: 'approve', tool })}>{t('page.settings.mcp.approve')}</Button>}
                </div>
              ))}
            </div>
          )}
          {confirm?.id === server.id && (
            <div className="flex flex-wrap items-center gap-2 pb-3 text-xs" role="status">
              <p>{confirm.action === 'approve'
                ? `${confirm.tool.name} · ${t('page.settings.mcp.approveHint')}` : t('page.settings.mcp.emergencyHint')}</p>
              <Button type="button" size="sm" variant={confirm.action === 'emergency-disable' ? 'destructive' : 'default'}
                disabled={toolAction.isPending} onClick={() => toolAction.mutate(confirm)}>{t('common.confirm')}</Button>
              <Button type="button" size="sm" variant="ghost" disabled={toolAction.isPending} onClick={() => setConfirm(null)}>{t('common.cancel')}</Button>
            </div>
          )}
          </div>
        ))}
      </Rows>
    </section>
  )
}

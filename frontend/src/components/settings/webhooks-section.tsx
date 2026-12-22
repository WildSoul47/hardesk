// Webhooks 分区（丁档，2026-12-22，规格 08「Webhook 通知」）：接收地址清单 + 新建/编辑 + 启停/测试/轮换/删除 +
// 投递记录表（重投、看请求体）。服务端闸全部 manage（设置面）；界面沿用 isAdmin（设置页惯例）。
// 密钥原文任何清单/回包都不回显：服务端只在创建与轮换的回包里给一次，前端用一次性弹窗展示（复制后即走）。
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Loader2, Plus } from 'lucide-react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { toApiError } from '@/lib/api'
import { trpc, useTRPC, type Outputs } from '@/lib/trpc'
import { useAuth } from '@/lib/auth'
import { Rows, SectionHeader, SettingRow } from './setting-row'
import { WEBHOOK_EVENTS, type WebhookEvent } from '@shared/schemas/webhooks'

/** 服务端回包形状一律从 tRPC 推导，不手抄 */
type WebhookInfo = Outputs['webhooksList']['webhooks'][number]
type DeliveryInfo = Outputs['webhookDeliveries']['deliveries'][number]
type DeliveryStatus = DeliveryInfo['status']

/** 新建/编辑的表单态：events 始终送数组（空数组＝全部）；secret 留空＝新建自动生成、编辑沿用原密钥 */
interface Draft { id?: string; url: string; events: WebhookEvent[]; secret: string }

/** 投递状态 → 徽标色（待发灰、已送达实、失败红、放弃描边） */
const STATUS_VARIANT: Record<DeliveryStatus, 'default' | 'secondary' | 'destructive' | 'outline'> = {
  delivered: 'default',
  pending: 'secondary',
  failed: 'destructive',
  dropped: 'outline',
}

export function WebhooksSection() {
  const { t, i18n } = useTranslation()
  const { isAdmin } = useAuth()
  const api = useTRPC()
  const qc = useQueryClient()
  const listRes = useQuery(api.webhooksList.queryOptions({}, { enabled: isAdmin }))
  const webhooks = listRes.data?.webhooks ?? []

  const [draft, setDraft] = useState<Draft | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<WebhookInfo | null>(null)
  const [confirmRotate, setConfirmRotate] = useState<string | null>(null)
  const [secretOnce, setSecretOnce] = useState<string | null>(null) // 一次性密钥弹窗（创建/轮换共用）
  const [expanded, setExpanded] = useState<string | null>(null) // 展开投递记录的 webhook id
  const [payloadView, setPayloadView] = useState<DeliveryInfo | null>(null)

  const invalidateList = () => qc.invalidateQueries(api.webhooksList.pathFilter())

  const save = useMutation({
    mutationFn: (d: Draft) => trpc.webhookSave.mutate({
      ...(d.id ? { id: d.id } : {}),
      url: d.url.trim(),
      events: d.events,
      ...(d.secret.trim() ? { secret: d.secret.trim() } : {}),
    }),
    onSuccess: async res => {
      setDraft(null)
      await invalidateList()
      if (res.secret) setSecretOnce(res.secret) // 只在这次回包里有原文：立刻展示，错过不再有
      toast.success(t('page.webhooks.savedToast'))
    },
    onError: e => toast.error(t('page.webhooks.saveFailed', { msg: toApiError(e).message })),
  })
  const setStatus = useMutation({
    mutationFn: (input: { id: string; status: 'active' | 'disabled' }) => trpc.webhookSetStatus.mutate(input),
    onSuccess: () => invalidateList(),
    onError: e => toast.error(t('page.webhooks.saveFailed', { msg: toApiError(e).message })),
  })
  const remove = useMutation({
    mutationFn: (id: string) => trpc.webhookDelete.mutate({ id }),
    onSuccess: async () => {
      setConfirmDelete(null)
      if (expanded === confirmDelete?.id) setExpanded(null)
      await invalidateList()
      toast.success(t('page.webhooks.deletedToast'))
    },
    onError: e => { setConfirmDelete(null); toast.error(t('page.webhooks.saveFailed', { msg: toApiError(e).message })) },
  })
  const rotate = useMutation({
    mutationFn: (id: string) => trpc.webhookRotateSecret.mutate({ id }),
    onSuccess: async res => {
      setConfirmRotate(null)
      setSecretOnce(res.secret)
      await invalidateList()
    },
    onError: e => { setConfirmRotate(null); toast.error(t('page.webhooks.saveFailed', { msg: toApiError(e).message })) },
  })
  const test = useMutation({
    mutationFn: (id: string) => trpc.webhookTest.mutate({ id }),
    onSuccess: async () => {
      await invalidateList()
      toast.success(t('page.webhooks.testQueued'))
    },
    onError: e => toast.error(t('page.webhooks.saveFailed', { msg: toApiError(e).message })),
  })
  const redeliver = useMutation({
    mutationFn: (deliveryId: string) => trpc.webhookRedeliver.mutate({ deliveryId }),
    onSuccess: async () => {
      await qc.invalidateQueries(api.webhookDeliveries.pathFilter())
      toast.success(t('page.webhooks.redeliverQueued'))
    },
    onError: e => toast.error(t('page.webhooks.saveFailed', { msg: toApiError(e).message })),
  })
  const busy = save.isPending || setStatus.isPending || remove.isPending || rotate.isPending || test.isPending || redeliver.isPending

  // 投递记录随展开懒取（点开才查，一次 100 条）
  const deliveriesRes = useQuery(api.webhookDeliveries.queryOptions(
    { id: expanded ?? '' },
    { enabled: isAdmin && expanded !== null },
  ))

  const openCreate = () => setDraft({ url: '', events: [], secret: '' })
  const openEdit = (hook: WebhookInfo) => setDraft({
    id: hook.id,
    url: hook.url,
    // 服务端回包是 string[]；过滤到清单内（保存时服务端已验过，这里只是收窄类型）
    events: hook.events.filter((e): e is WebhookEvent => (WEBHOOK_EVENTS as readonly string[]).includes(e)),
    secret: '',
  })
  const toggleEvent = (ev: WebhookEvent, checked: boolean) => setDraft(d => d && {
    ...d,
    events: checked ? [...d.events, ev] : d.events.filter(e => e !== ev),
  })
  const copySecret = async () => {
    if (!secretOnce) return
    await navigator.clipboard.writeText(secretOnce)
    toast.success(t('page.webhooks.copied'))
  }
  const fmtTime = (v: string) => {
    const d = new Date(v)
    return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString(i18n.language, { hour12: false })
  }
  const statusLabel = (s: DeliveryStatus) => t(`page.webhooks.status${s.charAt(0).toUpperCase()}${s.slice(1)}`)

  return (
    <section className="flex max-w-[860px] flex-col">
      <div className="flex items-start justify-between gap-4">
        <SectionHeader title={t('page.webhooks.title')} desc={t('page.webhooks.desc')} />
        {isAdmin && (
          <Button type="button" size="sm" variant="outline" disabled={busy || draft !== null || listRes.isPending}
            onClick={openCreate}>
            <Plus />
            {t('page.webhooks.add')}
          </Button>
        )}
      </div>
      {!isAdmin && <p className="text-[13px] text-muted-foreground">{t('page.webhooks.loadFailed')}</p>}
      {isAdmin && draft && (
        <form
          className="mt-3 flex flex-col gap-3 border-t py-3"
          onSubmit={e => {
            e.preventDefault()
            if (!save.isPending && draft.url.trim()) save.mutate(draft)
          }}
        >
          <h3 className="text-sm font-medium">{t(draft.id ? 'page.webhooks.editTitle' : 'page.webhooks.createTitle')}</h3>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="webhook-url">{t('page.webhooks.url')}</Label>
            <Input id="webhook-url" required value={draft.url} placeholder={t('page.webhooks.urlPlaceholder')}
              onChange={e => setDraft({ ...draft, url: e.target.value })} />
            <p className="text-xs text-muted-foreground">{t('page.webhooks.urlHint')}</p>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label>{t('page.webhooks.events')}</Label>
            <div className="grid gap-1.5 sm:grid-cols-2">
              {WEBHOOK_EVENTS.map(ev => (
                <label key={ev} className="flex items-start gap-2 text-[13px]">
                  <input type="checkbox" className="mt-0.5 size-4 accent-[var(--ring)]"
                    checked={draft.events.includes(ev)} disabled={busy}
                    onChange={e => toggleEvent(ev, e.target.checked)} />
                  <span className="min-w-0">
                    <code className="font-mono text-xs">{ev}</code>
                    <span className="block text-xs text-muted-foreground">{t(`page.webhooks.event_${ev.replaceAll('.', '_')}`)}</span>
                  </span>
                </label>
              ))}
            </div>
            <p className="text-xs text-muted-foreground">{t('page.webhooks.eventsHint')}</p>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="webhook-secret">{t('page.webhooks.secret')}</Label>
            <Input id="webhook-secret" value={draft.secret} placeholder={t('page.webhooks.secretPlaceholder')}
              onChange={e => setDraft({ ...draft, secret: e.target.value })} autoComplete="off" />
            <p className="text-xs text-muted-foreground">{t('page.webhooks.secretHint')}</p>
          </div>
          <div className="flex gap-2">
            <Button type="submit" size="sm" disabled={busy || !draft.url.trim()}>
              {save.isPending && <Loader2 className="animate-spin" />}
              {t('page.webhooks.save')}
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setDraft(null)}>
              {t('page.webhooks.cancel')}
            </Button>
          </div>
        </form>
      )}
      <Rows>
        {listRes.isPending ? (
          <p role="status" className="py-6 text-center text-[13px] text-muted-foreground">{t('page.webhooks.loading')}</p>
        ) : listRes.isError ? (
          <div className="flex items-center justify-center gap-2 py-6 text-[13px]">
            <p role="alert" className="text-destructive">{t('page.webhooks.loadFailed')}</p>
            <Button type="button" size="sm" variant="outline" onClick={() => void listRes.refetch()}>
              {t('page.webhooks.retry')}
            </Button>
          </div>
        ) : webhooks.length === 0 ? (
          <p className="py-6 text-center text-[13px] text-muted-foreground">{t('page.webhooks.empty')}</p>
        ) : webhooks.map(hook => (
          <div key={hook.id}>
            <SettingRow
              title={<code className="font-mono text-[13px] break-all">{hook.url}</code>}
              desc={
                <span className="flex flex-wrap items-center gap-1">
                  {hook.status === 'active'
                    ? <Badge variant="secondary">{t('page.webhooks.statusActive')}</Badge>
                    : <Badge variant="outline">{t('page.webhooks.statusDisabled')}</Badge>}
                  {(hook.events.length === 0
                    ? [t('page.webhooks.allEvents')]
                    : hook.events
                  ).map(ev => <Badge key={ev} variant="outline" className="font-mono text-[11px]">{ev}</Badge>)}
                  {hook.recent.length > 0 && (
                    <span className="ml-1 flex flex-wrap items-center gap-1">
                      <span className="text-xs text-muted-foreground">{t('page.webhooks.recent')}</span>
                      {hook.recent.map(r => (
                        <Badge key={r.id} variant={STATUS_VARIANT[r.status]} title={r.event}>{statusLabel(r.status)}</Badge>
                      ))}
                    </span>
                  )}
                </span>
              }
            >
              <div className="flex flex-wrap items-center justify-end gap-1.5">
                <Button type="button" size="sm" variant="ghost" disabled={busy || draft !== null}
                  onClick={() => setStatus.mutate({ id: hook.id, status: hook.status === 'active' ? 'disabled' : 'active' })}>
                  {t(hook.status === 'active' ? 'page.webhooks.disable' : 'page.webhooks.enable')}
                </Button>
                <Button type="button" size="sm" variant="ghost" disabled={busy || draft !== null || hook.status !== 'active'}
                  onClick={() => test.mutate(hook.id)}>
                  {t('page.webhooks.test')}
                </Button>
                <Button type="button" size="sm" variant="ghost" disabled={busy || draft !== null}
                  onClick={() => setExpanded(cur => (cur === hook.id ? null : hook.id))}>
                  {t('page.webhooks.deliveries')}
                </Button>
                <Button type="button" size="sm" variant="ghost" disabled={busy || draft !== null} onClick={() => openEdit(hook)}>
                  {t('page.webhooks.edit')}
                </Button>
                <Button type="button" size="sm" variant="ghost" disabled={busy || draft !== null}
                  onClick={() => setConfirmRotate(confirmRotate === hook.id ? null : hook.id)}>
                  {t('page.webhooks.rotate')}
                </Button>
                <Button type="button" size="sm" variant="destructive" disabled={busy || draft !== null}
                  onClick={() => setConfirmDelete(hook)}>
                  {t('page.webhooks.delete')}
                </Button>
              </div>
            </SettingRow>
            {confirmRotate === hook.id && (
              <div className="flex flex-wrap items-center gap-2 pb-3 text-xs" role="status">
                <p>{t('page.webhooks.rotateConfirm')}</p>
                <Button type="button" size="sm" variant="destructive" disabled={rotate.isPending}
                  onClick={() => rotate.mutate(hook.id)}>{t('page.webhooks.confirm')}</Button>
                <Button type="button" size="sm" variant="ghost" disabled={rotate.isPending}
                  onClick={() => setConfirmRotate(null)}>{t('page.webhooks.cancel')}</Button>
              </div>
            )}
            {confirmDelete?.id === hook.id && (
              <div className="flex flex-wrap items-center gap-2 pb-3 text-xs" role="status">
                <p>{t('page.webhooks.deleteHint', { url: hook.url })}</p>
                <Button type="button" size="sm" variant="destructive" disabled={remove.isPending}
                  onClick={() => remove.mutate(hook.id)}>{t('page.webhooks.confirm')}</Button>
                <Button type="button" size="sm" variant="ghost" disabled={remove.isPending}
                  onClick={() => setConfirmDelete(null)}>{t('page.webhooks.cancel')}</Button>
              </div>
            )}
            {expanded === hook.id && (
              <div className="pb-4">
                <div className="overflow-hidden rounded-md border">
                  <Table>
                    <TableHeader>
                      <TableRow className="bg-muted/50 hover:bg-muted/50">
                        <TableHead>{t('page.webhooks.deliveryTime')}</TableHead>
                        <TableHead>{t('page.webhooks.deliveryEvent')}</TableHead>
                        <TableHead>{t('page.webhooks.deliveryStatus')}</TableHead>
                        <TableHead>{t('page.webhooks.deliveryAttempts')}</TableHead>
                        <TableHead className="min-w-[180px]">{t('page.webhooks.deliveryError')}</TableHead>
                        <TableHead className="text-right">{t('page.webhooks.deliveryActions')}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {deliveriesRes.isPending ? (
                        <TableRow><TableCell colSpan={6} className="py-4 text-center text-[13px] text-muted-foreground">{t('page.webhooks.loading')}</TableCell></TableRow>
                      ) : (deliveriesRes.data?.deliveries ?? []).length === 0 ? (
                        <TableRow><TableCell colSpan={6} className="py-4 text-center text-[13px] text-muted-foreground">{t('page.webhooks.deliveriesEmpty')}</TableCell></TableRow>
                      ) : deliveriesRes.data!.deliveries.map(d => (
                        <TableRow key={d.id}>
                          <TableCell className="whitespace-nowrap text-xs tabular-nums">{fmtTime(d.createdAt)}</TableCell>
                          <TableCell><Badge variant="outline" className="font-mono text-[11px]">{d.event}</Badge></TableCell>
                          <TableCell>
                            <span className="flex flex-col items-start gap-0.5">
                              <Badge variant={STATUS_VARIANT[d.status]}>{statusLabel(d.status)}</Badge>
                              {d.status === 'pending' && d.nextAttemptAt && (
                                <span className="text-[11px] text-muted-foreground">{t('page.webhooks.nextAttempt', { time: fmtTime(d.nextAttemptAt) })}</span>
                              )}
                            </span>
                          </TableCell>
                          <TableCell className="tabular-nums">{d.attempts}</TableCell>
                          <TableCell className="max-w-[220px] truncate text-xs text-muted-foreground" title={d.lastError ?? undefined}>
                            {d.lastError ?? '—'}
                          </TableCell>
                          <TableCell>
                            <div className="flex justify-end gap-1">
                              <Button type="button" size="sm" variant="ghost" disabled={busy}
                                onClick={() => setPayloadView(d)}>
                                {t('page.webhooks.viewBody')}
                              </Button>
                              <Button type="button" size="sm" variant="ghost" disabled={busy}
                                onClick={() => redeliver.mutate(d.id)}>
                                {t('page.webhooks.redeliver')}
                              </Button>
                            </div>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
                <p className="mt-1.5 text-xs text-muted-foreground">{t('page.webhooks.deliveriesHint')}</p>
              </div>
            )}
          </div>
        ))}
      </Rows>

      {/* 一次性密钥弹窗：创建（自动生成或显式指定）与轮换共用——原文只在这一个回包里出现过 */}
      <Dialog open={secretOnce !== null} onOpenChange={open => { if (!open) setSecretOnce(null) }}>
        <DialogContent className="sm:max-w-[520px]">
          <DialogHeader>
            <DialogTitle>{t('page.webhooks.secretOnceTitle')}</DialogTitle>
            <DialogDescription>{t('page.webhooks.secretOnceDesc')}</DialogDescription>
          </DialogHeader>
          <div className="flex items-center gap-2">
            <code className="min-w-0 flex-1 break-all rounded bg-muted px-2 py-1.5 font-mono text-xs select-all">{secretOnce}</code>
            <Button type="button" size="sm" variant="outline" onClick={() => void copySecret()}>
              {t('page.webhooks.copy')}
            </Button>
          </div>
          <DialogFooter>
            <Button type="button" size="sm" onClick={() => setSecretOnce(null)}>{t('page.webhooks.confirm')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 投递请求体：id ＋ 摘要（不含完整资源）；签名说明就地给出 */}
      <Dialog open={payloadView !== null} onOpenChange={open => { if (!open) setPayloadView(null) }}>
        <DialogContent className="sm:max-w-[640px]">
          <DialogHeader>
            <DialogTitle>{t('page.webhooks.payloadTitle')}</DialogTitle>
            <DialogDescription>{t('page.webhooks.payloadHint')}</DialogDescription>
          </DialogHeader>
          {payloadView && (
            <>
              <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
                <span>webhook-id: <code className="font-mono">{payloadView.id}</code></span>
                <span>{t('page.webhooks.deliveryAttempts')}: {payloadView.attempts}</span>
              </div>
              <pre className="max-h-[320px] overflow-auto rounded bg-muted px-3 py-2 font-mono text-xs">
                {JSON.stringify(payloadView.payload, null, 2)}
              </pre>
            </>
          )}
          <DialogFooter>
            <Button type="button" size="sm" onClick={() => setPayloadView(null)}>{t('page.webhooks.confirm')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  )
}

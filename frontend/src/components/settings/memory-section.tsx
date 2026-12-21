// 记忆库分区（2026-12-21 丙档）：库清单 + 建库/删库 + 每库的文件与版本历史（单条版本可脱敏）。
// 服务端闸：读=项目成员（read），写（建库/删库/脱敏）=manage——界面沿用 isAdmin 同款约定（与 MCP 分区一致）。
// 文件本身不在界面上编辑：库即项目根 memory/<库名>/ 文件夹，直接在仓库里放/改 markdown；
// Agent 写回的每个文件自动记一条不可变版本，删除不回传（记忆只增改）。
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronDown, ChevronRight, Loader2, Plus, ShieldOff } from 'lucide-react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { toApiError } from '@/lib/api'
import { trpc, useTRPC } from '@/lib/trpc'
import { useAuth } from '@/lib/auth'
import { Rows, SectionHeader, SettingRow } from './setting-row'
import type { MemoryStoreInfo, MemoryVersionInfo } from './types'

function fmtTime(v: string, locale: string): string {
  const d = new Date(v)
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString(locale, { hour12: false })
}

export function MemorySection({ stores, loading, failed, onRetry }: {
  stores: MemoryStoreInfo[]
  loading: boolean
  failed: boolean
  onRetry: () => void
}) {
  const { t, i18n } = useTranslation()
  const { isAdmin } = useAuth()
  const api = useTRPC()
  const qc = useQueryClient()
  const [draft, setDraft] = useState<string | null>(null)
  const [expanded, setExpanded] = useState<string | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null)
  const [confirmRedact, setConfirmRedact] = useState<MemoryVersionInfo | null>(null)

  // 展开哪个库就看哪个库的版本历史（read 闸：成员都看得见）
  const versionsRes = useQuery(api.memoryVersions.queryOptions({ store: expanded ?? '' }, { enabled: expanded !== null }))
  const versions = versionsRes.data?.versions ?? []

  const create = useMutation({
    mutationFn: (store: string) => trpc.memoryStoreCreate.mutate({ store: store.trim() }),
    onSuccess: async (_r, store) => {
      setDraft(null)
      await qc.invalidateQueries(api.memoryStores.pathFilter())
      toast.success(t('page.settings.memory.createdToast', { store }))
    },
    onError: e => toast.error(t('page.settings.memory.saveFailed', { msg: toApiError(e).message })),
  })
  const remove = useMutation({
    mutationFn: (store: string) => trpc.memoryStoreDelete.mutate({ store }),
    onSuccess: async (_r, store) => {
      setConfirmDelete(null)
      if (expanded === store) setExpanded(null)
      await qc.invalidateQueries(api.memoryStores.pathFilter())
      toast.success(t('page.settings.memory.deletedToast', { store }))
    },
    onError: e => {
      setConfirmDelete(null)
      toast.error(t('page.settings.memory.saveFailed', { msg: toApiError(e).message }))
    },
  })
  const redact = useMutation({
    mutationFn: (id: number) => trpc.memoryVersionRedact.mutate({ id }),
    onSuccess: async () => {
      setConfirmRedact(null)
      await qc.invalidateQueries(api.memoryVersions.pathFilter())
      toast.success(t('page.settings.memory.redactedToast'))
    },
    onError: e => {
      setConfirmRedact(null)
      toast.error(t('page.settings.memory.saveFailed', { msg: toApiError(e).message }))
    },
  })
  const busy = create.isPending || remove.isPending || redact.isPending

  return (
    <section className="flex max-w-[860px] flex-col">
      <div className="flex items-start justify-between gap-4">
        <SectionHeader title={t('page.settings.memory.title')} desc={t('page.settings.memory.desc')} />
        {isAdmin && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={loading || failed || busy || draft !== null}
            onClick={() => setDraft('')}
          >
            <Plus />
            {t('page.settings.memory.add')}
          </Button>
        )}
      </div>
      {!loading && !failed && draft !== null && (
        <form
          className="mt-3 flex flex-col gap-3 border-t py-3"
          onSubmit={e => {
            e.preventDefault()
            if (!create.isPending && draft.trim()) create.mutate(draft)
          }}
        >
          <h3 className="text-sm font-medium">{t('page.settings.memory.createTitle')}</h3>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="memory-store">{t('page.settings.memory.storeId')}</Label>
            <Input
              id="memory-store"
              required
              value={draft}
              placeholder={t('page.settings.memory.storeIdPlaceholder')}
              onChange={e => setDraft(e.target.value)}
            />
            <p className="text-xs text-muted-foreground">{t('page.settings.memory.storeIdHint')}</p>
          </div>
          <div className="flex gap-2">
            <Button type="submit" size="sm" disabled={create.isPending || !draft.trim()}>
              {create.isPending && <Loader2 className="animate-spin" />}
              {t('page.settings.memory.save')}
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={create.isPending} onClick={() => setDraft(null)}>
              {t('page.settings.memory.cancel')}
            </Button>
          </div>
        </form>
      )}
      <Rows>
        {loading ? (
          <p role="status" className="py-6 text-center text-[13px] text-muted-foreground">{t('page.settings.memory.loading')}</p>
        ) : failed ? (
          <div className="flex items-center justify-center gap-2 py-6 text-[13px]">
            <p role="alert" className="text-destructive">{t('page.settings.memory.loadFailed')}</p>
            <Button type="button" size="sm" variant="outline" onClick={onRetry}>{t('page.settings.memory.retry')}</Button>
          </div>
        ) : stores.length === 0 ? (
          <p className="py-6 text-center text-[13px] text-muted-foreground">{t('page.settings.memory.empty')}</p>
        ) : stores.map(store => (
          <div key={store.store}>
            <SettingRow
              title={<span className="font-mono">{store.store}</span>}
              desc={store.files > 0 ? t('page.settings.memory.filesCount', { n: store.files }) : t('page.settings.memory.noFiles')}
            >
              <div className="flex flex-wrap items-center justify-end gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => setExpanded(current => (current === store.store ? null : store.store))}
                >
                  {expanded === store.store ? <ChevronDown /> : <ChevronRight />}
                  {t('page.settings.memory.history')}
                </Button>
                {isAdmin && (
                  <Button type="button" size="sm" variant="destructive" disabled={busy}
                    onClick={() => setConfirmDelete(store.store)}>
                    {t('page.settings.memory.delete')}
                  </Button>
                )}
              </div>
            </SettingRow>
            {confirmDelete === store.store && (
              <div className="flex flex-wrap items-center gap-2 pb-3 text-xs" role="status">
                <p>{t('page.settings.memory.deleteHint', { store: store.store })}</p>
                <Button type="button" size="sm" variant="destructive" disabled={remove.isPending}
                  onClick={() => remove.mutate(store.store)}>{t('common.confirm')}</Button>
                <Button type="button" size="sm" variant="ghost" disabled={remove.isPending}
                  onClick={() => setConfirmDelete(null)}>{t('common.cancel')}</Button>
              </div>
            )}
            {expanded === store.store && (
              <div className="space-y-3 pb-4 pl-1 text-sm">
                <div className="flex flex-wrap gap-1.5">
                  {store.paths.length === 0 ? (
                    <p className="text-[13px] text-muted-foreground">{t('page.settings.memory.noFiles')}</p>
                  ) : store.paths.map(p => (
                    <code key={p} className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">{p}</code>
                  ))}
                </div>
                <div>
                  <p className="text-[13px] font-medium text-muted-foreground">{t('page.settings.memory.versionsTitle')}</p>
                  {versionsRes.isError ? (
                    <p role="alert" className="mt-1.5 text-[13px] text-destructive">{t('page.settings.memory.loadFailed')}</p>
                  ) : versionsRes.isPending ? (
                    <p className="mt-1.5 text-[13px] text-muted-foreground">{t('page.settings.memory.versionsLoading')}</p>
                  ) : versions.length === 0 ? (
                    <p className="mt-1.5 text-[13px] text-muted-foreground">{t('page.settings.memory.versionsEmpty')}</p>
                  ) : (
                    <div className="mt-1.5">
                      {versions.map(v => (
                        <div key={v.id} className="border-b py-2 last:border-b-0">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="min-w-0">
                              <p className="text-[13px]">
                                <span className="font-mono">{v.redacted ? t('page.settings.memory.pathErased') : v.path}</span>
                                <span className="ml-2 text-muted-foreground">{t('page.settings.memory.version', { n: v.version })}</span>
                                {v.redacted && <Badge variant="secondary" className="ml-2">{t('page.settings.memory.redacted')}</Badge>}
                              </p>
                              <p className="mt-0.5 text-xs text-muted-foreground">
                                {fmtTime(v.createdAt, i18n.language)}
                                {v.actor ? ` · ${v.actor}` : ''}
                                {/* 任务号与看板同一个写法：只显示前 8 位 */}
                                {v.taskId ? ` · #${v.taskId.slice(0, 8)}` : ''}
                              </p>
                              {!v.redacted && v.content && (
                                <p className="mt-1 max-w-[560px] truncate text-xs text-muted-foreground/80">{v.content.slice(0, 120)}</p>
                              )}
                            </div>
                            {isAdmin && !v.redacted && (
                              <Button type="button" size="sm" variant="outline" disabled={busy}
                                onClick={() => setConfirmRedact(v)}>
                                <ShieldOff />
                                {t('page.settings.memory.redact')}
                              </Button>
                            )}
                          </div>
                          {confirmRedact?.id === v.id && (
                            <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs" role="status">
                              <p>{t('page.settings.memory.redactHint')}</p>
                              <Button type="button" size="sm" variant="destructive" disabled={redact.isPending}
                                onClick={() => redact.mutate(v.id)}>{t('common.confirm')}</Button>
                              <Button type="button" size="sm" variant="ghost" disabled={redact.isPending}
                                onClick={() => setConfirmRedact(null)}>{t('common.cancel')}</Button>
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        ))}
      </Rows>
    </section>
  )
}

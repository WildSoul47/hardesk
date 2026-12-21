// 凭据组分区（2026-12-21 丙档）：保险箱里的凭据组清单 + 新建/编辑（组名 + 条目）+ 删除。
// 服务端闸：清单=read（成员可看掩码），保存/删除=manage（与 MCP 登记同级卡）；界面沿用 isAdmin（设置页惯例）。
// 数据自取（api.vaultGroupsList / api.harnessList——key 名候选来自已配供应商的 apiKeyEnv）；
// 令牌原文任何界面都不回显：清单是掩码形状（keyName/header/scheme、OAuth 的 serverUrl/到期/connected）。
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { KeyRound, Link2, Loader2, Plus, ShieldCheck, X } from 'lucide-react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { toApiError } from '@/lib/api'
import { trpc, useTRPC } from '@/lib/trpc'
import { useAuth } from '@/lib/auth'
import { Rows, SectionHeader, SettingRow } from './setting-row'
import { oauthEntryOf, type VaultGroupMasked } from './types'

/** 条目的表单态：key 条目可编辑；OAuth 条目只显示（引用保留/移除，令牌由 MCP 授权流程产出） */
type KeyDraft = { kind: 'key'; keyName: string; header: string; scheme: string }
type OAuthDraft = { kind: 'oauth'; id: string; serverUrl: string; expiresAt: string | null; connected: boolean }
type EntryDraft = KeyDraft | OAuthDraft
interface GroupDraft { id?: string; name: string; entries: EntryDraft[] }

const DEFAULT_HEADER = 'Authorization'
const DEFAULT_SCHEME = 'Bearer'

export function VaultGroupsSection() {
  const { t, i18n } = useTranslation()
  const { isAdmin } = useAuth()
  const api = useTRPC()
  const qc = useQueryClient()
  const groupsRes = useQuery(api.vaultGroupsList.queryOptions({}, { enabled: isAdmin }))
  const harnessRes = useQuery(api.harnessList.queryOptions(undefined, { enabled: isAdmin }))
  const groups = groupsRes.data?.groups ?? []
  // key 名候选：harnessList 里各供应商引用过的 apiKeyEnv（去重排序）——用户也可直接手填
  const keyNames = [...new Set((harnessRes.data?.harnesses ?? []).flatMap(h => h.providers.map(p => p.apiKeyEnv)))].sort()

  const [draft, setDraft] = useState<GroupDraft | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<VaultGroupMasked | null>(null)

  const invalidate = async () => {
    await qc.invalidateQueries(api.vaultGroupsList.pathFilter())
    await qc.invalidateQueries(api.mcp.pathFilter())
  }
  const save = useMutation({
    mutationFn: (d: GroupDraft) => trpc.vaultGroupSave.mutate({
      ...(d.id ? { id: d.id } : {}),
      name: d.name.trim(),
      entries: d.entries.map(e => e.kind === 'key'
        ? { kind: 'key' as const, keyName: e.keyName.trim(), header: e.header.trim(), scheme: e.scheme }
        : { kind: 'oauth' as const, id: e.id }),
    }),
    onSuccess: async () => {
      setDraft(null)
      await invalidate()
      toast.success(t('page.mcpAuth.groups.savedToast'))
    },
    onError: e => toast.error(t('page.mcpAuth.groups.saveFailed', { msg: toApiError(e).message })),
  })
  const remove = useMutation({
    mutationFn: (id: string) => trpc.vaultGroupDelete.mutate({ id }),
    onSuccess: async () => {
      setConfirmDelete(null)
      await invalidate()
      toast.success(t('page.mcpAuth.groups.deletedToast'))
    },
    onError: e => { setConfirmDelete(null); toast.error(t('page.mcpAuth.groups.saveFailed', { msg: toApiError(e).message })) },
  })
  const busy = save.isPending || remove.isPending

  const openCreate = () => setDraft({ name: '', entries: [] })
  const openEdit = (group: VaultGroupMasked) => setDraft({
    id: group.id,
    name: group.name,
    entries: group.entries.map(e => e.kind === 'key'
      ? { kind: 'key' as const, keyName: e.keyName, header: e.header, scheme: e.scheme }
      : { kind: 'oauth' as const, id: e.id, serverUrl: e.serverUrl, expiresAt: e.expiresAt, connected: e.connected }),
  })
  const addKeyEntry = () => setDraft(d => d && d.entries.length < 20
    ? { ...d, entries: [...d.entries, { kind: 'key', keyName: '', header: DEFAULT_HEADER, scheme: DEFAULT_SCHEME }] }
    : d)

  const fmtExpiry = (v: string | null) => {
    if (!v) return t('page.mcpAuth.groups.oauthNoExpiry')
    const d = new Date(v)
    return Number.isNaN(d.getTime()) ? t('page.mcpAuth.groups.oauthNoExpiry') : d.toLocaleString(i18n.language, { hour12: false })
  }

  return (
    <section className="flex max-w-[860px] flex-col">
      <div className="flex items-start justify-between gap-4">
        <SectionHeader title={t('page.mcpAuth.groups.title')} desc={t('page.mcpAuth.groups.desc')} />
        {isAdmin && (
          <Button type="button" size="sm" variant="outline" disabled={busy || draft !== null || groupsRes.isPending}
            onClick={openCreate}>
            <Plus />
            {t('page.mcpAuth.groups.add')}
          </Button>
        )}
      </div>
      {!isAdmin && <p className="text-[13px] text-muted-foreground">{t('page.mcpAuth.groups.loadFailed')}</p>}
      {isAdmin && draft && (
        <form
          className="mt-3 flex flex-col gap-3 border-t py-3"
          onSubmit={e => {
            e.preventDefault()
            if (!save.isPending && draft.name.trim()) save.mutate(draft)
          }}
        >
          <h3 className="text-sm font-medium">{t(draft.id ? 'page.mcpAuth.groups.editTitle' : 'page.mcpAuth.groups.createTitle')}</h3>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="vault-group-name">{t('page.mcpAuth.groups.name')}</Label>
            <Input id="vault-group-name" required value={draft.name} placeholder={t('page.mcpAuth.groups.namePlaceholder')}
              onChange={e => setDraft({ ...draft, name: e.target.value })} />
          </div>
          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Label>{t('page.mcpAuth.groups.entries', { n: draft.entries.length })}</Label>
              <Button type="button" size="sm" variant="outline" disabled={busy || draft.entries.length >= 20} onClick={addKeyEntry}>
                <KeyRound />
                {t('page.mcpAuth.groups.entryAddKey')}
              </Button>
            </div>
            {draft.entries.length === 0 && (
              <p className="text-[13px] text-muted-foreground">{t('page.mcpAuth.groups.noEntries')}</p>
            )}
            {draft.entries.map((entry, index) => (
              <div key={entry.kind === 'key' ? `new-${index}` : entry.id}
                className="grid gap-2 rounded-md border p-2 sm:grid-cols-[auto_1fr_1fr_auto] sm:items-end">
                {entry.kind === 'key' ? (
                  <>
                    <Badge variant="outline" className="h-6 self-center">{t('page.mcpAuth.groups.keyEntry')}</Badge>
                    <div className="flex flex-col gap-1">
                      <Label htmlFor={`entry-key-${index}`} className="text-xs">{t('page.mcpAuth.groups.keyName')}</Label>
                      <Input id={`entry-key-${index}`} required list="vault-key-names" value={entry.keyName}
                        placeholder={t('page.mcpAuth.groups.keyNamePlaceholder')}
                        onChange={e => setDraft(updateEntry(draft, index, { keyName: e.target.value }))} />
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <div className="flex flex-col gap-1">
                        <Label htmlFor={`entry-header-${index}`} className="text-xs">{t('page.mcpAuth.groups.header')}</Label>
                        <Input id={`entry-header-${index}`} value={entry.header}
                          onChange={e => setDraft(updateEntry(draft, index, { header: e.target.value }))} />
                      </div>
                      <div className="flex flex-col gap-1">
                        <Label htmlFor={`entry-scheme-${index}`} className="text-xs">{t('page.mcpAuth.groups.scheme')}</Label>
                        <Input id={`entry-scheme-${index}`} value={entry.scheme}
                          onChange={e => setDraft(updateEntry(draft, index, { scheme: e.target.value }))} />
                      </div>
                    </div>
                  </>
                ) : (
                  <>
                    <Badge variant="secondary" className="h-6 self-center">
                      <ShieldCheck className="size-3" />
                      {t('page.mcpAuth.groups.oauthEntry')}
                    </Badge>
                    <div className="flex min-w-0 flex-col gap-1 sm:col-span-2">
                      <p className="flex items-center gap-1 break-all font-mono text-xs"><Link2 className="size-3 shrink-0" />{entry.serverUrl}</p>
                      <p className="text-xs text-muted-foreground">
                        {entry.connected
                          ? t('page.mcpAuth.groups.oauthExpiry', { time: fmtExpiry(entry.expiresAt) })
                          : t('page.mcpAuth.groups.oauthNotConnected')}
                      </p>
                    </div>
                  </>
                )}
                <Button type="button" size="icon" variant="ghost" aria-label={t('page.mcpAuth.groups.entryRemove')}
                  disabled={busy} onClick={() => setDraft(removeEntry(draft, index))}>
                  <X />
                </Button>
              </div>
            ))}
            <datalist id="vault-key-names">
              {keyNames.map(name => <option key={name} value={name} />)}
            </datalist>
            <p className="text-xs text-muted-foreground">
              {t('page.mcpAuth.groups.headerHint')}；{t('page.mcpAuth.groups.schemeHint')}。
              {t('page.mcpAuth.groups.oauthManagedHint')}
            </p>
            {draft.entries.length >= 20 && <p className="text-xs text-destructive">{t('page.mcpAuth.groups.entriesCap')}</p>}
          </div>
          <div className="flex gap-2">
            <Button type="submit" size="sm" disabled={busy || !draft.name.trim()}>
              {save.isPending && <Loader2 className="animate-spin" />}
              {t('page.mcpAuth.groups.save')}
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setDraft(null)}>
              {t('page.mcpAuth.groups.cancel')}
            </Button>
          </div>
        </form>
      )}
      <Rows>
        {groupsRes.isPending ? (
          <p role="status" className="py-6 text-center text-[13px] text-muted-foreground">{t('page.mcpAuth.groups.loading')}</p>
        ) : groupsRes.isError ? (
          <div className="flex items-center justify-center gap-2 py-6 text-[13px]">
            <p role="alert" className="text-destructive">{t('page.mcpAuth.groups.loadFailed')}</p>
            <Button type="button" size="sm" variant="outline" onClick={() => void groupsRes.refetch()}>
              {t('page.mcpAuth.groups.retry')}
            </Button>
          </div>
        ) : groups.length === 0 ? (
          <p className="py-6 text-center text-[13px] text-muted-foreground">{t('page.mcpAuth.groups.empty')}</p>
        ) : groups.map(group => {
          const oauth = oauthEntryOf(group)
          return (
            <div key={group.id}>
              <SettingRow
                title={group.name}
                desc={
                  <span className="flex flex-wrap gap-1">
                    {group.entries.length === 0 && t('page.mcpAuth.groups.noEntries')}
                    {group.entries.map(entry => entry.kind === 'key' ? (
                      <code key={entry.id} className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">
                        {entry.header}: {entry.scheme === '' ? '∗' : entry.scheme} ← {entry.keyName}
                      </code>
                    ) : (
                      <code key={entry.id} className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">
                        {t('page.mcpAuth.groups.oauthEntry')} ← {entry.serverUrl}
                      </code>
                    ))}
                  </span>
                }
              >
                <div className="flex flex-wrap items-center justify-end gap-1.5">
                  {oauth && (oauth.connected
                    ? <Badge variant="secondary">{t('page.mcpAuth.groups.oauthConnected')}</Badge>
                    : <Badge variant="outline">{t('page.mcpAuth.groups.oauthNotConnected')}</Badge>)}
                  <Button type="button" size="sm" variant="ghost" disabled={busy || draft !== null} onClick={() => openEdit(group)}>
                    {t('page.mcpAuth.groups.edit')}
                  </Button>
                  <Button type="button" size="sm" variant="destructive" disabled={busy || draft !== null}
                    onClick={() => setConfirmDelete(group)}>
                    {t('page.mcpAuth.groups.delete')}
                  </Button>
                </div>
              </SettingRow>
              {confirmDelete?.id === group.id && (
                <div className="flex flex-wrap items-center gap-2 pb-3 text-xs" role="status">
                  <p>{t('page.mcpAuth.groups.deleteHint', { name: group.name })}</p>
                  <Button type="button" size="sm" variant="destructive" disabled={remove.isPending}
                    onClick={() => remove.mutate(group.id)}>{t('page.mcpAuth.groups.confirm')}</Button>
                  <Button type="button" size="sm" variant="ghost" disabled={remove.isPending}
                    onClick={() => setConfirmDelete(null)}>{t('page.mcpAuth.groups.cancel')}</Button>
                </div>
              )}
            </div>
          )
        })}
      </Rows>
    </section>
  )
}

function updateEntry(draft: GroupDraft, index: number, patch: Partial<KeyDraft>): GroupDraft {
  return { ...draft, entries: draft.entries.map((e, i) => i === index && e.kind === 'key' ? { ...e, ...patch } : e) }
}

function removeEntry(draft: GroupDraft, index: number): GroupDraft {
  return { ...draft, entries: draft.entries.filter((_, i) => i !== index) }
}

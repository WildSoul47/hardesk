// Channels 分区（丁档，2026-12-22）：渠道清单（类型徽标/Agent@版本/状态/入站地址＋复制/启停/测试/删除/看会话）
// ＋ 新建与编辑对话框（类型、名字、Agent 可钉版本、按类型的配置与机密；机密留空＝不改）
// ＋ 新建成功后的一次性令牌框（http 的 token 只显示这一次）。类型与入参一律从 tRPC 推导。
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Copy, Loader2, Plus } from 'lucide-react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { toApiError } from '@/lib/api'
import { trpc, useTRPC, type Outputs } from '@/lib/trpc'
import { useAuth } from '@/lib/auth'
import { Rows, SectionHeader, SettingRow } from './setting-row'

type Channel = Outputs['channelsList']['channels'][number]
type ChannelKind = Channel['kind']
type ChannelSession = Outputs['channelSessions']['sessions'][number]

const KINDS: ChannelKind[] = ['http', 'feishu', 'wecom', 'dingtalk']

/** 按 kind 的非机密配置字段（labelKey 是 i18n 键） */
const CONFIG_FIELDS: Record<ChannelKind, ReadonlyArray<{ key: string; labelKey: string }>> = {
  http: [{ key: 'outboundUrl', labelKey: 'page.channels.fields.outboundUrl' }],
  feishu: [{ key: 'appId', labelKey: 'page.channels.fields.appId' }],
  wecom: [
    { key: 'corpId', labelKey: 'page.channels.fields.corpId' },
    { key: 'agentId', labelKey: 'page.channels.fields.agentId' },
  ],
  dingtalk: [
    { key: 'appKey', labelKey: 'page.channels.fields.appKey' },
    { key: 'robotCode', labelKey: 'page.channels.fields.robotCode' },
  ],
}
/** 按 kind 的机密字段（密码框；编辑留空＝不改） */
const SECRET_FIELDS: Record<ChannelKind, ReadonlyArray<{ key: string; labelKey: string }>> = {
  http: [{ key: 'token', labelKey: 'page.channels.fields.token' }],
  feishu: [
    { key: 'appSecret', labelKey: 'page.channels.fields.appSecret' },
    { key: 'verificationToken', labelKey: 'page.channels.fields.verificationToken' },
    { key: 'encryptKey', labelKey: 'page.channels.fields.encryptKey' },
  ],
  wecom: [
    { key: 'token', labelKey: 'page.channels.fields.token' },
    { key: 'encodingAesKey', labelKey: 'page.channels.fields.encodingAesKey' },
    { key: 'corpSecret', labelKey: 'page.channels.fields.corpSecret' },
  ],
  dingtalk: [{ key: 'appSecret', labelKey: 'page.channels.fields.appSecret' }],
}

/** 新建/编辑的草稿：config 全量替换；secrets 只交填了的键（留空＝保留原值）；agentVersion null＝跟随最新 */
interface Draft {
  id?: string
  kind: ChannelKind
  name: string
  agentId: string
  agentVersion: number | null
  config: Record<string, string>
  secrets: Record<string, string>
}

export function ChannelsSection() {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const api = useTRPC()
  const { me, current } = useAuth()
  const multi = me?.multi ?? false
  const list = useQuery(api.channelsList.queryOptions({}))
  const agentsRes = useQuery(api.agentsList.queryOptions({}))
  const [draft, setDraft] = useState<Draft | null>(null)
  const [tokenOnce, setTokenOnce] = useState<string | null>(null)
  const [testing, setTesting] = useState<Channel | null>(null)
  const [viewing, setViewing] = useState<Channel | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<Channel | null>(null)

  const channels = list.data?.channels ?? []
  // 入站地址：单仓 /api/channels/<id>/…；多项目 /api/p/<项目别名>/channels/<id>/…（别名与是否多项目从 useAuth 拿，
  // 与 lib/session-events.ts 里 setSessionBase 的算法同一份）
  const inboundUrlOf = (ch: Channel) => {
    const base = multi && current ? `/api/p/${encodeURIComponent(current)}/channels` : '/api/channels'
    return `${window.location.origin}${base}/${ch.id}${ch.inboundPaths[ch.kind] ?? ''}`
  }

  const save = useMutation({
    mutationFn: (d: Draft) => trpc.channelSave.mutate({
      ...(d.id ? { id: d.id } : {}),
      kind: d.kind,
      name: d.name.trim(),
      agent: { id: d.agentId, ...(d.agentVersion !== null ? { version: d.agentVersion } : {}) },
      config: d.config,
      secrets: d.secrets,
    }),
    onSuccess: async (res) => {
      await qc.invalidateQueries(api.channelsList.pathFilter())
      setDraft(null)
      if (res.secrets?.token) setTokenOnce(res.secrets.token) // 一次性令牌框：只显示这一次
    },
    onError: e => toast.error(t('page.channels.saveFailed', { msg: toApiError(e).message })),
  })
  const status = useMutation({
    mutationFn: (input: { id: string; to: boolean }) => trpc.channelSetStatus.mutate({ id: input.id, status: input.to ? 'active' : 'disabled' }),
    onSuccess: async () => { await qc.invalidateQueries(api.channelsList.pathFilter()) },
    onError: e => toast.error(t('page.channels.actionFailed', { msg: toApiError(e).message })),
  })
  const del = useMutation({
    mutationFn: (id: string) => trpc.channelDelete.mutate({ id }),
    onSuccess: async () => {
      setConfirmDelete(null)
      await qc.invalidateQueries(api.channelsList.pathFilter())
    },
    onError: e => toast.error(t('page.channels.actionFailed', { msg: toApiError(e).message })),
  })

  return (
    <section className="flex max-w-[860px] flex-col">
      <div className="flex items-start justify-between gap-4">
        <SectionHeader title={t('page.channels.title')} desc={t('page.channels.desc')} />
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={list.isPending || save.isPending || draft !== null}
          onClick={() => setDraft({ kind: 'http', name: '', agentId: '', agentVersion: null, config: {}, secrets: {} })}
        >
          <Plus />
          {t('page.channels.add')}
        </Button>
      </div>
      <p className="text-[13px] text-muted-foreground">{t('page.channels.note')}</p>
      <Rows>
        {list.isPending ? (
          <p role="status" className="py-6 text-center text-[13px] text-muted-foreground">{t('page.channels.loading')}</p>
        ) : list.isError ? (
          <div className="flex items-center justify-center gap-2 py-6 text-[13px]">
            <p role="alert" className="text-destructive">{t('page.channels.loadFailed')}</p>
            <Button type="button" size="sm" variant="outline" onClick={() => list.refetch()}>{t('page.channels.retry')}</Button>
          </div>
        ) : channels.length === 0 ? (
          <p className="py-6 text-center text-[13px] text-muted-foreground">{t('page.channels.empty')}</p>
        ) : channels.map(ch => (
          <div key={ch.id}>
            <SettingRow
              title={ch.name}
              desc={
                <span className="break-all">
                  {t(`page.channels.kind.${ch.kind}`)} · {ch.agent.name} @{ch.agent.version} · {t('page.channels.inboundUrl')}：{inboundUrlOf(ch)}
                </span>
              }
            >
              <div className="flex flex-wrap items-center justify-end gap-1.5">
                {ch.hasSecrets ? <Badge variant="secondary">{t('page.channels.hasSecrets')}</Badge> : <Badge variant="destructive">{t('page.channels.secretMissing')}</Badge>}
                <Badge variant="outline">{t(ch.status === 'active' ? 'page.channels.statusActive' : 'page.channels.statusDisabled')}</Badge>
                <Button type="button" size="sm" variant="ghost" disabled={status.isPending}
                  onClick={() => status.mutate({ id: ch.id, to: ch.status !== 'active' })}>
                  {t(ch.status === 'active' ? 'page.channels.disable' : 'page.channels.enable')}
                </Button>
                <Button type="button" size="sm" variant="outline" disabled={testing !== null} onClick={() => setTesting(ch)}>
                  {t('page.channels.test')}
                </Button>
                <Button type="button" size="sm" variant="outline" disabled={viewing !== null} onClick={() => setViewing(ch)}>
                  {t('page.channels.sessions')}
                </Button>
                <Button type="button" size="sm" variant="ghost" disabled={save.isPending || draft !== null} onClick={() => setDraft({
                  id: ch.id,
                  kind: ch.kind,
                  name: ch.name,
                  agentId: ch.agent.id,
                  agentVersion: ch.agent.version,
                  config: Object.fromEntries(Object.entries(ch.config).filter(([, v]) => typeof v === 'string').map(([k, v]) => [k, String(v)])),
                  secrets: {},
                })}>
                  {t('page.channels.edit')}
                </Button>
                <Button type="button" size="sm" variant="ghost" onClick={() => { void navigator.clipboard.writeText(inboundUrlOf(ch)); toast.success(t('page.channels.copied')) }}>
                  <Copy />
                  {t('page.channels.copy')}
                </Button>
                {ch.status === 'active' && (
                  <Button type="button" size="sm" variant="destructive" disabled={del.isPending} onClick={() => setConfirmDelete(ch)}>
                    {t('page.channels.delete')}
                  </Button>
                )}
              </div>
            </SettingRow>
            {confirmDelete?.id === ch.id && (
              <div className="flex flex-wrap items-center gap-2 pb-3 text-xs" role="status">
                <p>{t('page.channels.deleteConfirm', { name: ch.name })}</p>
                <Button type="button" size="sm" variant="destructive" disabled={del.isPending} onClick={() => del.mutate(ch.id)}>{t('page.channels.confirm')}</Button>
                <Button type="button" size="sm" variant="ghost" disabled={del.isPending} onClick={() => setConfirmDelete(null)}>{t('page.channels.cancel')}</Button>
              </div>
            )}
          </div>
        ))}
      </Rows>

      {draft && (
        <DraftDialog
          draft={draft}
          onChange={setDraft}
          agents={(agentsRes.data?.agents ?? []).filter(a => !a.archived)}
          pending={save.isPending}
          onClose={() => setDraft(null)}
          onSave={d => save.mutate(d)}
        />
      )}
      {testing && <TestDialog channel={testing} onClose={() => setTesting(null)} />}
      {viewing && <SessionsDialog channelId={viewing.id} onClose={() => setViewing(null)} />}
      {tokenOnce && <TokenOnceDialog token={tokenOnce} onClose={() => setTokenOnce(null)} />}
    </section>
  )
}

/** 新建/编辑对话框：类型（编辑不可换）、名称、Agent（可钉版本）、按类型的配置与机密（密码框） */
function DraftDialog({ draft, onChange, agents, pending, onClose, onSave }: {
  draft: Draft
  onChange: (d: Draft) => void
  agents: Outputs['agentsList']['agents']
  pending: boolean
  onClose: () => void
  onSave: (d: Draft) => void
}) {
  const { t } = useTranslation()
  const api = useTRPC()
  // 版本列表只在选中了 Agent 时取（agentsVersions）
  const versions = useQuery({ ...api.agentsVersions.queryOptions({ id: draft.agentId }), enabled: draft.agentId !== '' })
  const setField = (record: 'config' | 'secrets', key: string, value: string) =>
    onChange({ ...draft, [record]: { ...draft[record], [key]: value } })
  const versionOptions = versions.data?.versions ?? []
  const fieldInput = (record: 'config' | 'secrets', fields: ReadonlyArray<{ key: string; labelKey: string }>, secret: boolean) => fields.map(f => (
    <div key={f.key} className="flex flex-col gap-1.5 sm:col-span-2">
      <Label htmlFor={`ch-${record}-${f.key}`}>{t(f.labelKey)}</Label>
      <Input
        id={`ch-${record}-${f.key}`}
        type={secret ? 'password' : 'text'}
        autoComplete="off"
        value={draft[record][f.key] ?? ''}
        onChange={e => setField(record, f.key, e.target.value)}
      />
    </div>
  ))
  return (
    <Dialog open onOpenChange={o => { if (!o && !pending) onClose() }}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{t(draft.id ? 'page.channels.editTitle' : 'page.channels.createTitle')}</DialogTitle>
          <DialogDescription>{t('page.channels.secretHint')}</DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-3"
          onSubmit={e => {
            e.preventDefault()
            if (pending || !draft.name.trim() || !draft.agentId) return
            const config: Record<string, string> = {}
            for (const f of CONFIG_FIELDS[draft.kind]) if (draft.config[f.key]?.trim()) config[f.key] = draft.config[f.key]!.trim()
            const secrets: Record<string, string> = {}
            for (const f of SECRET_FIELDS[draft.kind]) if (draft.secrets[f.key]?.trim()) secrets[f.key] = draft.secrets[f.key]!.trim()
            onSave({ ...draft, config, secrets })
          }}
        >
          <fieldset disabled={pending} className="grid gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="ch-kind">{t('page.channels.kindLabel')}</Label>
              {/* 编辑不换类型（后端同样拦）：新建时可换，换了清掉按类型带出来的配置/机密 */}
              <Select value={draft.kind} onValueChange={v => { if (v !== null && draft.id === undefined) onChange({ ...draft, kind: v as ChannelKind, agentId: '', agentVersion: null, config: {}, secrets: {} }) }}>
                <SelectTrigger id="ch-kind" size="sm" className="w-full" disabled={draft.id !== undefined}><SelectValue /></SelectTrigger>
                <SelectContent>
                  {KINDS.map(k => <SelectItem key={k} value={k}>{t(`page.channels.kind.${k}`)}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="ch-name">{t('page.channels.nameLabel')}</Label>
              <Input id="ch-name" required maxLength={120} placeholder={t('page.channels.namePlaceholder')} value={draft.name}
                onChange={e => onChange({ ...draft, name: e.target.value })} />
            </div>
            <div className="flex flex-col gap-1.5 sm:col-span-2">
              <Label htmlFor="ch-agent">{t('page.channels.agentLabel')}</Label>
              <Select value={draft.agentId} onValueChange={v => { if (v !== null) onChange({ ...draft, agentId: v, agentVersion: null }) }}>
                <SelectTrigger id="ch-agent" size="sm" className="w-full"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {agents.map(a => <SelectItem key={a.id} value={a.id}>{a.name || a.id}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-col gap-1.5 sm:col-span-2">
              <Label htmlFor="ch-version">{t('page.channels.agentVersionLabel')}</Label>
              <Select value={draft.agentVersion === null ? 'latest' : String(draft.agentVersion)}
                onValueChange={v => { if (v !== null) onChange({ ...draft, agentVersion: v === 'latest' ? null : Number(v) }) }}>
                <SelectTrigger id="ch-version" size="sm" className="w-full" disabled={draft.agentId === ''}><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="latest">{t('page.channels.agentPinLatest')}</SelectItem>
                  {versionOptions.map(v => <SelectItem key={v.version} value={String(v.version)}>{v.version}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            {fieldInput('config', CONFIG_FIELDS[draft.kind], false)}
            {fieldInput('secrets', SECRET_FIELDS[draft.kind], true)}
          </fieldset>
          <DialogFooter>
            <Button type="submit" size="sm" disabled={pending || !draft.name.trim() || !draft.agentId}>
              {pending && <Loader2 className="animate-spin" />}
              {t('page.channels.save')}
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={onClose}>{t('page.channels.cancel')}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

/** 发测试消息：走该渠道的出口，把内容推到指定会话范围 */
function TestDialog({ channel, onClose }: { channel: Channel; onClose: () => void }) {
  const { t } = useTranslation()
  const [conversation, setConversation] = useState('')
  const [group, setGroup] = useState(false)
  const [text, setText] = useState('')
  const send = useMutation({
    mutationFn: () => trpc.channelTest.mutate({ id: channel.id, conversation: conversation.trim(), group, text }),
    onSuccess: () => { toast.success(t('page.channels.testSent')); onClose() },
    onError: e => toast.error(t('page.channels.testFailed', { msg: toApiError(e).message })),
  })
  return (
    <Dialog open onOpenChange={o => { if (!o && !send.isPending) onClose() }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t('page.channels.testTitle')} · {channel.name}</DialogTitle>
          <DialogDescription>{t('page.channels.testDesc')}</DialogDescription>
        </DialogHeader>
        <form className="flex flex-col gap-3" onSubmit={e => { e.preventDefault(); if (!send.isPending && conversation.trim() && text.trim()) send.mutate() }}>
          <fieldset disabled={send.isPending} className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="ch-test-conversation">{t('page.channels.testConversation')}</Label>
              <Input id="ch-test-conversation" required value={conversation} onChange={e => setConversation(e.target.value)} />
            </div>
            <div className="flex items-center gap-2">
              <Switch id="ch-test-group" checked={group} onCheckedChange={g => setGroup(g)} />
              <Label htmlFor="ch-test-group">{t('page.channels.testGroup')}</Label>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="ch-test-text">{t('page.channels.testText')}</Label>
              <Textarea id="ch-test-text" required value={text} onChange={e => setText(e.target.value)} />
            </div>
          </fieldset>
          <DialogFooter>
            <Button type="submit" size="sm" disabled={send.isPending || !conversation.trim() || !text.trim()}>
              {send.isPending && <Loader2 className="animate-spin" />}
              {t('page.channels.test')}
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={send.isPending} onClick={onClose}>{t('page.channels.cancel')}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

/** 渠道会话清单：会话范围、状态、最后一条完整回复、时间 */
function SessionsDialog({ channelId, onClose }: { channelId: string; onClose: () => void }) {
  const { t } = useTranslation()
  const api = useTRPC()
  const sessions = useQuery(api.channelSessions.queryOptions({ id: channelId }))
  const rows: ChannelSession[] = sessions.data?.sessions ?? []
  return (
    <Dialog open onOpenChange={o => { if (!o) onClose() }}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{t('page.channels.sessionsTitle')}</DialogTitle>
          <DialogDescription>{t('page.channels.sessionsDesc')}</DialogDescription>
        </DialogHeader>
        {sessions.isPending ? (
          <p role="status" className="py-4 text-center text-[13px] text-muted-foreground">{t('page.channels.loading')}</p>
        ) : rows.length === 0 ? (
          <p className="py-4 text-center text-[13px] text-muted-foreground">{t('page.channels.sessionsEmpty')}</p>
        ) : (
          <div className="flex flex-col divide-y">
            {rows.map(s => (
              <div key={s.id} className="flex flex-col gap-1 py-2.5 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{t('page.channels.scopeLabel')}: {s.scope}</span>
                  {s.group && <Badge variant="secondary">{t('page.channels.groupBadge')}</Badge>}
                  <Badge variant="outline">{s.status}</Badge>
                </div>
                <p className="text-[13px] text-muted-foreground">
                  {t('page.channels.lastReplyLabel')}：{s.lastReply ?? t('page.channels.noReply')}
                </p>
                <p className="text-xs text-muted-foreground">
                  {t('page.channels.createdAtLabel')}：{new Date(s.createdAt).toLocaleString()}
                  {s.stopReason ? ` · ${s.stopReason}` : ''}
                </p>
              </div>
            ))}
          </div>
        )}
        <DialogFooter>
          <Button type="button" size="sm" variant="ghost" onClick={onClose}>{t('page.channels.cancel')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** 一次性令牌框（http 新建生成的那一个）：复制按钮＋只显示一次的说明 */
function TokenOnceDialog({ token, onClose }: { token: string; onClose: () => void }) {
  const { t } = useTranslation()
  return (
    <Dialog open onOpenChange={o => { if (!o) onClose() }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t('page.channels.tokenTitle')}</DialogTitle>
          <DialogDescription>{t('page.channels.tokenHint')}</DialogDescription>
        </DialogHeader>
        <div className="flex items-center gap-2">
          <code className="min-w-0 flex-1 break-all rounded bg-muted p-2 font-mono text-xs">{token}</code>
          <Button type="button" size="sm" variant="outline" onClick={() => { void navigator.clipboard.writeText(token); toast.success(t('page.channels.copied')) }}>
            <Copy />
            {t('page.channels.copy')}
          </Button>
        </div>
        <DialogFooter>
          <Button type="button" size="sm" onClick={onClose}>{t('page.channels.confirm')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

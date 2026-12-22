// 定时任务分区（2026-12-22 丁档）：清单（名字、Agent@版本、调度、下次/上次触发、状态徽标）+
// 新建/编辑对话框（Agent 钉版、cron＋「接下来 5 次」预览、时区、初始指令、可选流程）+ 每条的运行记录折叠区
// （时间、触发方式、状态、实际用的 Agent 版本、错误；点名流程的给看板链接；建了会话的显示最后一条完整回复）。
// 权限与后端一致：这块只在管理员可见（settings.tsx 的 isAdmin && <SchedulesSection />），保存/动作走 manage，
// 读走 read；出错的口径就是后端的人话（toApiError）。
import { useState } from 'react'
import { Link } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronDown, ChevronRight, Loader2, Plus } from 'lucide-react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { toApiError } from '@/lib/api'
import { trpc, useTRPC, type Outputs } from '@/lib/trpc'
import { useSessionEvents } from '@/lib/session-events'
import { Rows, SectionHeader, SettingRow } from './setting-row'

type ScheduleRow = Outputs['schedulesList']['schedules'][number]
type RunRow = Outputs['scheduleGet']['runs'][number]

const DEFAULT_TZ = 'Asia/Shanghai'

function fmtTime(v: string | null, locale: string): string {
  if (!v) return ''
  const d = new Date(v)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(locale, { hour12: false })
}

function StatusBadge({ status }: { status: ScheduleRow['status'] }) {
  const { t } = useTranslation()
  const label = status === 'active' ? t('page.schedules.statusActive')
    : status === 'paused' ? t('page.schedules.statusPaused') : t('page.schedules.statusArchived')
  return <Badge variant={status === 'active' ? 'default' : status === 'paused' ? 'secondary' : 'outline'}>{label}</Badge>
}

function RunStatusBadge({ status }: { status: RunRow['status'] }) {
  const { t } = useTranslation()
  const label = status === 'started' ? t('page.schedules.runStarted')
    : status === 'finished' ? t('page.schedules.runFinished') : t('page.schedules.runFailed')
  return <Badge variant={status === 'started' ? 'secondary' : status === 'finished' ? 'default' : 'destructive'}>{label}</Badge>
}

/** 会话里最后一条完整回复（agent.message 且 delta === false 的最后一条）；没有＝「还没有回复」 */
function SessionReply({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation()
  const { events } = useSessionEvents(sessionId, { names: ['agent.message'] })
  const last = [...events].reverse().find(e => {
    const p = e.payload as { delta?: unknown; text?: unknown }
    return p.delta !== true && typeof p.text === 'string' && p.text.trim() !== ''
  })
  return (
    <p className="mt-1 max-w-[560px] text-xs text-muted-foreground">
      <span className="font-medium">{t('page.schedules.lastReply')}：</span>
      {last ? String((last.payload as { text: unknown }).text).slice(0, 200) : t('page.schedules.noReply')}
    </p>
  )
}

/** 一条运行记录：时间、触发方式、状态、实际用的 Agent 版本、错误；看板链接（提了单的）/最后回复（建了会话的） */
function RunItem({ run }: { run: RunRow }) {
  const { t, i18n } = useTranslation()
  return (
    <div className="border-b py-2 last:border-b-0">
      <p className="text-[13px]">
        {fmtTime(run.createdAt, i18n.language)}
        <span className="ml-2 text-muted-foreground">{run.trigger === 'cron' ? t('page.schedules.runTriggerCron') : t('page.schedules.runTriggerManual')}</span>
        <span className="ml-2"><RunStatusBadge status={run.status} /></span>
        <span className="ml-2 text-muted-foreground">{t('page.schedules.runAgentVersion', { v: run.agentVersion })}</span>
        {run.taskId && (
          <span className="ml-2">
            <Link to="/" className="text-foreground underline underline-offset-2">{t('page.schedules.openBoard')}</Link>
            <span className="ml-1 text-muted-foreground">#{run.taskId.slice(0, 8)}</span>
          </span>
        )}
      </p>
      {run.error && <p role="alert" className="mt-0.5 text-xs text-destructive">{run.error}</p>}
      {run.sessionId && <SessionReply sessionId={run.sessionId} />}
    </div>
  )
}

/** 运行记录折叠区（最近 50 条，服务端截好） */
function RunsPanel({ scheduleId }: { scheduleId: string }) {
  const { t } = useTranslation()
  const api = useTRPC()
  const res = useQuery(api.scheduleGet.queryOptions({ id: scheduleId }))
  const runs = res.data?.runs ?? []
  return (
    <div className="space-y-2 pb-4 pl-1 text-sm">
      {res.isError ? (
        <p role="alert" className="text-[13px] text-destructive">{t('page.schedules.loadFailed')}</p>
      ) : res.isPending ? (
        <p className="text-[13px] text-muted-foreground">{t('page.schedules.loading')}</p>
      ) : runs.length === 0 ? (
        <p className="text-[13px] text-muted-foreground">{t('page.schedules.runsEmpty')}</p>
      ) : (
        runs.map(run => <RunItem key={run.id} run={run} />)
      )}
    </div>
  )
}

type DialogState = { mode: 'create' } | { mode: 'edit'; schedule: ScheduleRow }

/** 新建/编辑对话框：钉版 Agent（agentsVersions 选版本）、cron＋接下来 5 次预览、时区、初始指令、可选流程 */
function ScheduleDialog({ state, onClose }: { state: DialogState; onClose: () => void }) {
  const { t, i18n } = useTranslation()
  const api = useTRPC()
  const qc = useQueryClient()
  const initial = state.mode === 'edit' ? state.schedule : null
  const [name, setName] = useState(initial?.name ?? '')
  const [agentId, setAgentId] = useState(initial?.agentId ?? '')
  const [version, setVersion] = useState(initial ? String(initial.agentVersion) : 'latest') // latest＝钉保存那一刻的最新
  const [cron, setCron] = useState(initial?.schedule ?? '')
  const [timezone, setTimezone] = useState(initial?.timezone || DEFAULT_TZ)
  const [instruction, setInstruction] = useState(initial?.instruction ?? '')
  const [workflow, setWorkflow] = useState(initial?.workflow ?? 'none')

  const agents = useQuery(api.agentsList.queryOptions({}))
  const versions = useQuery(api.agentsVersions.queryOptions({ id: agentId }, { enabled: agentId !== '' }))
  const flows = useQuery(api.workflows.queryOptions({}))
  const cronTrimmed = cron.trim()
  const preview = useQuery(api.schedulePreview.queryOptions(
    { ...(cronTrimmed ? { schedule: cronTrimmed } : {}), ...(timezone.trim() ? { timezone: timezone.trim() } : {}) },
    { enabled: cronTrimmed !== '' },
  ))

  const save = useMutation({
    mutationFn: () => trpc.scheduleSave.mutate({
      ...(initial ? { id: initial.id } : {}),
      name: name.trim(),
      agent: { id: agentId, ...(version !== 'latest' ? { version: Number(version) } : {}) },
      ...(cronTrimmed ? { schedule: cronTrimmed } : {}),
      ...(timezone.trim() ? { timezone: timezone.trim() } : {}),
      instruction: instruction.trim(),
      ...(workflow !== 'none' ? { workflow } : {}),
    }),
    onSuccess: async r => {
      await qc.invalidateQueries(api.schedulesList.pathFilter())
      await qc.invalidateQueries(api.scheduleGet.pathFilter())
      toast.success(t('page.schedules.savedToast', { name: r.schedule.name }))
      onClose()
    },
    onError: e => toast.error(t('page.schedules.saveFailed', { msg: toApiError(e).message })),
  })
  const usableAgents = (agents.data?.agents ?? []).filter(a => !a.archived)
  const usableFlows = (flows.data?.workflows ?? []).filter(w => !w.broken)
  const canSave = name.trim() !== '' && agentId !== '' && instruction.trim() !== '' && !save.isPending
  const latestVersion = initial && initial.agentId === agentId ? initial.agentVersion : versions.data?.versions[0]?.version

  return (
    <Dialog open onOpenChange={next => { if (!next) onClose() }}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-[560px]">
        <DialogHeader>
          <DialogTitle>{initial ? t('page.schedules.dialogEdit') : t('page.schedules.dialogCreate')}</DialogTitle>
        </DialogHeader>
        <form
          className="flex flex-col gap-3"
          onSubmit={e => { e.preventDefault(); if (canSave) save.mutate() }}
        >
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="schedule-name">{t('page.schedules.nameLabel')}</Label>
            <Input id="schedule-name" required value={name} placeholder={t('page.schedules.namePlaceholder')} onChange={e => setName(e.target.value)} />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="schedule-agent">{t('page.schedules.agentLabel')}</Label>
            <Select
              value={agentId}
              onValueChange={v => { setAgentId(v ?? ''); setVersion('latest') }}
            >
              <SelectTrigger id="schedule-agent" className="w-full" aria-label={t('page.schedules.agentLabel')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {usableAgents.map(a => (
                  <SelectItem key={a.id} value={a.id}>{a.name || a.id}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">{t('page.schedules.agentHint')}</p>
          </div>
          {agentId !== '' && (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="schedule-version">{t('page.schedules.versionLabel')}</Label>
              <Select value={version} onValueChange={v => { if (v) setVersion(v) }}>
                <SelectTrigger id="schedule-version" size="sm" className="w-full" aria-label={t('page.schedules.versionLabel')}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="latest">{t('page.schedules.versionLatest', { v: latestVersion ?? '?' })}</SelectItem>
                  {(versions.data?.versions ?? []).map(v => (
                    <SelectItem key={v.version} value={String(v.version)}>{t('page.schedules.runAgentVersion', { v: v.version })}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="schedule-cron">{t('page.schedules.cronLabel')}</Label>
            <Input id="schedule-cron" value={cron} placeholder="30 9 * * *" className="font-mono" onChange={e => setCron(e.target.value)} />
            <p className="text-xs text-muted-foreground">{t('page.schedules.cronHint')}</p>
            {cronTrimmed !== '' && (
              preview.isError ? (
                <p role="alert" className="text-xs text-destructive">{toApiError(preview.error).message}</p>
              ) : preview.data?.problem ? (
                <p role="alert" className="text-xs text-destructive">{preview.data.problem}</p>
              ) : preview.data && preview.data.fires.length > 0 ? (
                <p className="text-xs text-muted-foreground">
                  {t('page.schedules.cronPreview')}：
                  {preview.data.fires.map(f => fmtTime(f, i18n.language)).join('；')}
                </p>
              ) : null
            )}
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="schedule-tz">{t('page.schedules.timezoneLabel')}</Label>
            <Input id="schedule-tz" value={timezone} placeholder={DEFAULT_TZ} className="font-mono" onChange={e => setTimezone(e.target.value)} />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="schedule-instruction">{t('page.schedules.instructionLabel')}</Label>
            <Textarea id="schedule-instruction" rows={4} required value={instruction} onChange={e => setInstruction(e.target.value)} />
            <p className="text-xs text-muted-foreground">{t('page.schedules.instructionHint')}</p>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="schedule-workflow">{t('page.schedules.workflowLabel')}</Label>
            <Select value={workflow} onValueChange={v => { if (v) setWorkflow(v) }}>
              <SelectTrigger id="schedule-workflow" className="w-full" aria-label={t('page.schedules.workflowLabel')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="none">{t('page.schedules.workflowNone')}</SelectItem>
                {usableFlows.map(w => (
                  <SelectItem key={w.file} value={w.file}>{w.name || w.file}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            {workflow !== 'none' && <p className="text-xs text-muted-foreground">{t('page.schedules.workflowHint')}</p>}
          </div>
          <DialogFooter>
            <Button type="button" size="sm" variant="ghost" disabled={save.isPending} onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" size="sm" disabled={!canSave}>
              {save.isPending && <Loader2 className="animate-spin" />}
              {t('page.schedules.save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

/** 设置页「定时任务」分区（管理员可见，由 settings.tsx 挂载） */
export function SchedulesSection() {
  const { t, i18n } = useTranslation()
  const api = useTRPC()
  const qc = useQueryClient()
  const [dialog, setDialog] = useState<DialogState | null>(null)
  const [expanded, setExpanded] = useState<string | null>(null)

  const list = useQuery(api.schedulesList.queryOptions({}))
  const rows = list.data?.schedules ?? []

  const refresh = async () => {
    await qc.invalidateQueries(api.schedulesList.pathFilter())
    await qc.invalidateQueries(api.scheduleGet.pathFilter())
  }
  const action = useMutation({
    mutationFn: (a: { id: string; action: 'pause' | 'resume' | 'archive' | 'trigger' }) => trpc.scheduleAction.mutate(a),
    onSuccess: async (_r, a) => {
      await refresh()
      if (a.action === 'pause') toast.success(t('page.schedules.pausedToast'))
      else if (a.action === 'resume') toast.success(t('page.schedules.resumedToast'))
      else if (a.action === 'archive') toast.success(t('page.schedules.archivedToast'))
      else toast.success(t('page.schedules.triggeredToast'))
    },
    onError: e => toast.error(t('page.schedules.actionFailed', { msg: toApiError(e).message })),
  })
  const busy = action.isPending

  return (
    <section className="flex max-w-[860px] flex-col">
      <div className="flex items-start justify-between gap-4">
        <SectionHeader title={t('page.schedules.title')} desc={t('page.schedules.desc')} />
        <Button type="button" size="sm" variant="outline" disabled={list.isPending || dialog !== null} onClick={() => setDialog({ mode: 'create' })}>
          <Plus />
          {t('page.schedules.add')}
        </Button>
      </div>
      <p className="mt-1 text-[13px] leading-relaxed text-muted-foreground">{t('page.schedules.note')}</p>
      {dialog && <ScheduleDialog state={dialog} onClose={() => setDialog(null)} />}
      <Rows>
        {list.isPending ? (
          <p role="status" className="py-6 text-center text-[13px] text-muted-foreground">{t('page.schedules.loading')}</p>
        ) : list.isError ? (
          <div className="flex items-center justify-center gap-2 py-6 text-[13px]">
            <p role="alert" className="text-destructive">{t('page.schedules.loadFailed')}</p>
            <Button type="button" size="sm" variant="outline" onClick={() => void list.refetch()}>{t('page.schedules.retry')}</Button>
          </div>
        ) : rows.length === 0 ? (
          <p className="py-6 text-center text-[13px] text-muted-foreground">{t('page.schedules.empty')}</p>
        ) : rows.map(row => (
          <div key={row.id}>
            <SettingRow
              title={
                <span className="flex flex-wrap items-center gap-2">
                  {row.name}
                  <StatusBadge status={row.status} />
                </span>
              }
              desc={
                <span className="block">
                  <span>{row.agentName} <span className="font-mono">@v{row.agentVersion}</span> · {row.schedule ?? t('page.schedules.manualOnly')}</span>
                  <span className="block text-xs">
                    {t('page.schedules.nextRun')}：{fmtTime(row.nextRunAt, i18n.language) || t('page.schedules.never')}
                    {' · '}{t('page.schedules.lastRun')}：{fmtTime(row.lastTriggeredAt, i18n.language) || t('page.schedules.never')}
                  </span>
                </span>
              }
            >
              <div className="flex flex-wrap items-center justify-end gap-1.5">
                {row.status !== 'archived' && (
                  <Button type="button" size="sm" variant="ghost" disabled={busy}
                    onClick={() => setDialog({ mode: 'edit', schedule: row })}>
                    {t('page.schedules.edit')}
                  </Button>
                )}
                {row.status === 'active' && (
                  <Button type="button" size="sm" variant="ghost" disabled={busy}
                    onClick={() => action.mutate({ id: row.id, action: 'pause' })}>
                    {t('page.schedules.pause')}
                  </Button>
                )}
                {row.status === 'paused' && (
                  <Button type="button" size="sm" variant="ghost" disabled={busy}
                    onClick={() => action.mutate({ id: row.id, action: 'resume' })}>
                    {t('page.schedules.resume')}
                  </Button>
                )}
                <Button type="button" size="sm" variant="ghost" disabled={busy}
                  onClick={() => action.mutate({ id: row.id, action: 'trigger' })}>
                  {t('page.schedules.triggerNow')}
                </Button>
                {row.status !== 'archived' && (
                  <Button type="button" size="sm" variant="destructive" disabled={busy}
                    onClick={() => action.mutate({ id: row.id, action: 'archive' })}>
                    {t('page.schedules.archive')}
                  </Button>
                )}
                <Button type="button" size="sm" variant="ghost"
                  onClick={() => setExpanded(current => (current === row.id ? null : row.id))}>
                  {expanded === row.id ? <ChevronDown /> : <ChevronRight />}
                  {expanded === row.id ? t('page.schedules.runsHide') : t('page.schedules.runsShow')}
                </Button>
              </div>
            </SettingRow>
            {expanded === row.id && <RunsPanel scheduleId={row.id} />}
          </div>
        ))}
      </Rows>
    </section>
  )
}

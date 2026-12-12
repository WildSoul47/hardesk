// 命令分区：登记脚本节点可用的命令（hardesk.json 的 commands 数组）。
// 保存 = GET 全量 config → 改 commands → PUT（后端全链校验：名称必填唯一、命令必填、cwd 须为仓库内相对目录；
// 400 的人话错误直接上 toast——与 general-section 同链）。
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Loader2, Plus } from 'lucide-react'
import { toast } from 'sonner'
import { j } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Rows, SectionHeader, SettingRow } from './setting-row'
import type { ConfigResponse, RegisteredCommand } from './types'

/** config.commands 的安全读取（旧配置没有该键 → []） */
export function readCommands(config: ConfigResponse['config'] | undefined): RegisteredCommand[] {
  const raw = config?.commands
  return Array.isArray(raw) ? raw : []
}

/** 编辑草稿：index=null=新增，否则为 commands 数组下标 */
interface CommandDraft {
  index: number | null
  name: string
  command: string
  cwd: string
}

export function CommandsSection({ config }: { config: ConfigResponse['config'] | undefined }) {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const commands = readCommands(config)
  const [draft, setDraft] = useState<CommandDraft | null>(null)

  // 新增/编辑一条命令（名称重复等校验在后端，400 → toast 报 error 原文）
  const saveMutation = useMutation({
    mutationFn: async () => {
      if (!draft) throw new Error('no draft')
      const { config: conf } = await j<ConfigResponse>('/api/config')
      const row: RegisteredCommand = {
        name: draft.name.trim(),
        command: draft.command.trim(),
        ...(draft.cwd.trim() ? { cwd: draft.cwd.trim() } : {}),
      }
      const next = readCommands(conf)
      if (draft.index != null && draft.index < next.length) next[draft.index] = row
      else next.push(row)
      conf.commands = next
      return j<{ saved: boolean; warnings: string[] }>('/api/config', { method: 'PUT', body: JSON.stringify(conf) })
    },
    onSuccess: () => {
      setDraft(null)
      toast.success(t('page.settings.commands.savedToast'))
      void qc.invalidateQueries({ queryKey: ['config'] })
    },
    onError: e => toast.error(t('page.settings.commands.saveFailed', { msg: e instanceof Error ? e.message : String(e) })),
  })

  const deleteMutation = useMutation({
    mutationFn: async (index: number) => {
      const { config: conf } = await j<ConfigResponse>('/api/config')
      conf.commands = readCommands(conf).filter((_, i) => i !== index)
      return j<{ saved: boolean; warnings: string[] }>('/api/config', { method: 'PUT', body: JSON.stringify(conf) })
    },
    onSuccess: () => {
      toast.success(t('page.settings.commands.deletedToast'))
      void qc.invalidateQueries({ queryKey: ['config'] })
    },
    onError: e => toast.error(t('page.settings.commands.saveFailed', { msg: e instanceof Error ? e.message : String(e) })),
  })

  const busy = saveMutation.isPending || deleteMutation.isPending

  return (
    <section className="flex max-w-[860px] flex-col">
      <div className="flex items-start justify-between gap-4">
        <SectionHeader title={t('page.settings.commands.title')} desc={t('page.settings.commands.desc')} />
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy || draft !== null}
          onClick={() => setDraft({ index: null, name: '', command: '', cwd: '' })}
        >
          <Plus />
          {t('page.settings.commands.add')}
        </Button>
      </div>
      {draft && (
        <form
          className="mt-3 flex flex-col gap-3 border-t py-3"
          onSubmit={e => {
            e.preventDefault()
            if (!busy && draft.name.trim() && draft.command.trim()) saveMutation.mutate()
          }}
        >
          <h3 className="text-sm font-medium">
            {t(draft.index == null ? 'page.settings.commands.add' : 'page.settings.commands.editTitle')}
          </h3>
          <fieldset disabled={saveMutation.isPending} className="grid gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="cmd-name">{t('page.settings.commands.name')}</Label>
              <Input
                id="cmd-name"
                required
                value={draft.name}
                onChange={e => setDraft({ ...draft, name: e.target.value })}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="cmd-cwd">{t('page.settings.commands.cwd')}</Label>
              <Input
                id="cmd-cwd"
                value={draft.cwd}
                placeholder={t('page.settings.commands.cwdPlaceholder')}
                onChange={e => setDraft({ ...draft, cwd: e.target.value })}
              />
            </div>
            <div className="flex flex-col gap-1.5 sm:col-span-2">
              <Label htmlFor="cmd-line">{t('page.settings.commands.command')}</Label>
              <Input
                id="cmd-line"
                required
                className="font-mono"
                value={draft.command}
                onChange={e => setDraft({ ...draft, command: e.target.value })}
              />
            </div>
            <p className="text-[13px] text-muted-foreground sm:col-span-2">{t('page.settings.commands.cwdHint')}</p>
          </fieldset>
          <div className="flex gap-2">
            <Button
              type="submit"
              size="sm"
              disabled={saveMutation.isPending || !draft.name.trim() || !draft.command.trim()}
            >
              {saveMutation.isPending && <Loader2 className="animate-spin" />}
              {t('page.settings.commands.save')}
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={saveMutation.isPending} onClick={() => setDraft(null)}>
              {t('page.settings.commands.cancel')}
            </Button>
          </div>
        </form>
      )}
      <Rows>
        {commands.length === 0 ? (
          <p className="py-6 text-center text-[13px] text-muted-foreground">{t('page.settings.commands.empty')}</p>
        ) : (
          commands.map((c, i) => (
            <SettingRow
              key={`${c.name}-${i}`}
              title={c.name}
              desc={
                <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 break-all">
                  <code className="font-mono text-xs">{c.command}</code>
                  <span className="text-xs text-muted-foreground">
                    {c.cwd ? c.cwd : t('page.settings.commands.repoRoot')}
                  </span>
                </span>
              }
            >
              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={busy || draft !== null}
                  onClick={() => setDraft({ index: i, name: c.name, command: c.command, cwd: c.cwd ?? '' })}
                >
                  {t('page.settings.commands.edit')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy || draft !== null}
                  onClick={() => deleteMutation.mutate(i)}
                >
                  {t('page.settings.commands.delete')}
                </Button>
              </div>
            </SettingRow>
          ))
        )}
      </Rows>
    </section>
  )
}

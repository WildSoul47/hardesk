// 常规分区：hardesk.json 顶层参数（autoMerge / maxAutoDiffChars / checkDir）+ 界面语言。
// 保存 = GET 全量 config → 改顶层字段 → PUT（全链校验，坏配置自动回滚）。
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import { j } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Rows, SectionHeader, SettingRow } from './setting-row'
import type { ConfigResponse } from './types'

interface GeneralForm {
  autoMerge: boolean
  maxAutoDiffChars: number | null
  checkDir: string
}

function readGeneral(config: Record<string, unknown> | undefined): GeneralForm {
  return {
    autoMerge: Boolean(config?.autoMerge),
    maxAutoDiffChars: typeof config?.maxAutoDiffChars === 'number' ? (config.maxAutoDiffChars as number) : null,
    checkDir: String(config?.checkDir ?? ''),
  }
}

export function GeneralSection({ config }: { config: Record<string, unknown> | undefined }) {
  const { t, i18n } = useTranslation()
  const qc = useQueryClient()

  const origin = JSON.stringify(readGeneral(config))
  const [form, setForm] = useState<GeneralForm>(() => readGeneral(config))
  const [diffInput, setDiffInput] = useState<string>(form.maxAutoDiffChars == null ? '' : String(form.maxAutoDiffChars))

  // 服务器数据变化（首载/失效后重拉）→ 重置表单
  useEffect(() => {
    const g = readGeneral(config)
    setForm(g)
    setDiffInput(g.maxAutoDiffChars == null ? '' : String(g.maxAutoDiffChars))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [origin])

  const dirty = JSON.stringify(form) !== origin

  const saveMutation = useMutation({
    mutationFn: async () => {
      const { config: conf } = await j<ConfigResponse>('/api/config')
      conf.autoMerge = form.autoMerge
      if (form.maxAutoDiffChars == null) delete conf.maxAutoDiffChars
      else conf.maxAutoDiffChars = form.maxAutoDiffChars
      if (form.checkDir.trim()) conf.checkDir = form.checkDir.trim()
      else delete conf.checkDir
      return j<{ saved: boolean; warnings: string[] }>('/api/config', { method: 'PUT', body: JSON.stringify(conf) })
    },
    onSuccess: () => {
      toast.success(t('page.settings.general.savedToast'))
      void qc.invalidateQueries({ queryKey: ['config'] })
    },
    onError: e => toast.error(t('page.settings.general.saveFailed', { msg: e instanceof Error ? e.message : String(e) })),
  })

  const discard = () => {
    const g = readGeneral(config)
    setForm(g)
    setDiffInput(g.maxAutoDiffChars == null ? '' : String(g.maxAutoDiffChars))
  }

  return (
    <section className="flex max-w-[860px] flex-col">
      <SectionHeader title={t('page.settings.general.title')} desc={t('page.settings.general.desc')} />
      <Rows>
        <SettingRow title={t('page.settings.general.languageTitle')} desc={t('page.settings.general.languageDesc')}>
          <Select
            value={i18n.language}
            onValueChange={v => {
              if (v) void i18n.changeLanguage(v)
            }}
          >
            <SelectTrigger size="sm" className="w-[170px]" aria-label={t('page.settings.general.languageTitle')}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="zh-CN">中文</SelectItem>
              <SelectItem value="en-US">English</SelectItem>
            </SelectContent>
          </Select>
        </SettingRow>
        <SettingRow title={t('page.settings.general.autoMergeTitle')} desc={t('page.settings.general.autoMergeDesc')}>
          <Switch
            checked={form.autoMerge}
            onCheckedChange={v => setForm(f => ({ ...f, autoMerge: v === true }))}
            aria-label={t('page.settings.general.autoMergeTitle')}
          />
        </SettingRow>
        <SettingRow title={t('page.settings.general.diffLimitTitle')} desc={t('page.settings.general.diffLimitDesc')}>
          <Label htmlFor="diff-limit" className="sr-only">
            {t('page.settings.general.diffLimitTitle')}
          </Label>
          <Input
            id="diff-limit"
            type="number"
            min={0}
            step={1000}
            placeholder="20000"
            className="w-[170px]"
            value={diffInput}
            onChange={e => {
              setDiffInput(e.target.value)
              const n = e.target.value.trim() === '' ? null : Number(e.target.value)
              setForm(f => ({ ...f, maxAutoDiffChars: n != null && Number.isFinite(n) ? n : null }))
            }}
          />
        </SettingRow>
        <SettingRow title={t('page.settings.general.checkDirTitle')} desc={t('page.settings.general.checkDirDesc')}>
          <Label htmlFor="check-dir" className="sr-only">
            {t('page.settings.general.checkDirTitle')}
          </Label>
          <Input
            id="check-dir"
            className="w-[220px]"
            placeholder={t('page.settings.general.checkDirPlaceholder')}
            value={form.checkDir}
            onChange={e => setForm(f => ({ ...f, checkDir: e.target.value }))}
          />
        </SettingRow>
      </Rows>
      <div className="flex gap-2 pt-3.5">
        <Button size="sm" disabled={!dirty || saveMutation.isPending} onClick={() => saveMutation.mutate()}>
          {saveMutation.isPending ? <Loader2 className="animate-spin" /> : null}
          {t('page.settings.general.save')}
        </Button>
        {dirty && (
          <Button size="sm" variant="ghost" onClick={discard}>
            {t('page.settings.general.discard')}
          </Button>
        )}
      </div>
    </section>
  )
}

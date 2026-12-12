// 平台参数分区（只读诊断）：hairline 行 + mono 值。
import { useTranslation } from 'react-i18next'
import { Rows, SectionHeader, SettingRow } from './setting-row'
import { cn } from 'cn'
import type { StatsInfo } from './types'

function fmtTime(v: string | null | undefined, locale: string): string {
  if (!v) return '—'
  const d = new Date(v)
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString(locale, { hour12: false })
}

function MonoValue({ children, warn }: { children: React.ReactNode; warn?: boolean }) {
  return <div className={cn('font-mono text-[13px]', warn && 'font-medium text-destructive')}>{children}</div>
}

export function PlatformSection({ stats }: { stats: StatsInfo | undefined }) {
  const { t, i18n } = useTranslation()
  const locale = i18n.language
  return (
    <section className="flex max-w-[860px] flex-col">
      <SectionHeader title={t('page.settings.platform.title')} desc={t('page.settings.platform.desc')} />
      <Rows>
        <SettingRow title={t('page.settings.platform.project')}>
          <MonoValue>{stats?.projectName ?? '—'}</MonoValue>
        </SettingRow>
        <SettingRow title={t('page.settings.platform.agentCards')}>
          <MonoValue>{stats?.agentCards ?? '—'}</MonoValue>
        </SettingRow>
        <SettingRow title={t('page.settings.platform.workflow')}>
          <MonoValue>{stats?.workflow ?? '—'}</MonoValue>
        </SettingRow>
        <SettingRow title={t('page.settings.platform.heartbeat')}>
          <MonoValue>{fmtTime(stats?.heartbeat, locale)}</MonoValue>
        </SettingRow>
        <SettingRow title={t('page.settings.platform.lastOp')}>
          <MonoValue>{fmtTime(stats?.lastOpAt, locale)}</MonoValue>
        </SettingRow>
        <SettingRow title={t('page.settings.platform.openUrgent')}>
          <MonoValue warn={(stats?.openUrgent ?? 0) > 0}>{stats?.openUrgent ?? 0}</MonoValue>
        </SettingRow>
        <SettingRow title={t('page.settings.platform.fuse')}>
          <MonoValue warn={Boolean(stats?.autoOff)}>
            {stats?.autoOff ? t('page.settings.platform.fuseOff') : t('page.settings.platform.fuseOn')}
          </MonoValue>
        </SettingRow>
      </Rows>
    </section>
  )
}

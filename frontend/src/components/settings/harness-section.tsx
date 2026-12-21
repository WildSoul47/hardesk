// Harness 工具分区：安装状态 + 使用者（tRPC agentsList 聚合 harness → Agent id）。
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { Rows, SectionHeader, SettingRow } from './setting-row'
import type { AgentHarnessRef, HarnessInfo } from './types'

export function HarnessSection({ harnesses, agents }: { harnesses: HarnessInfo[]; agents: AgentHarnessRef[] }) {
  const { t, i18n } = useTranslation()
  const use: Record<string, string[]> = {}
  for (const a of agents) {
    const h = a.harness ?? 'pi'
    ;(use[h] ??= []).push(a.id)
  }
  const sep = i18n.language === 'zh-CN' ? '、' : ', '

  return (
    <section className="flex max-w-[860px] flex-col">
      <SectionHeader title={t('page.settings.harness.title')} desc={t('page.settings.harness.desc')} />
      <Rows>
        {harnesses.map(h => (
          <SettingRow
            key={h.name}
            title={
              <>
                {h.displayName} <span className="font-mono text-xs font-normal text-muted-foreground/70">{h.name}</span>
              </>
            }
            desc={
              <>
                <span className="font-mono text-xs">{h.installCmd}</span>
                {use[h.name]?.length ? ` ${t('page.settings.harness.users', { list: use[h.name].join(sep) })}` : null}
              </>
            }
          >
            {h.installed ? (
              <Badge variant="outline" className="border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400">
                {t('page.settings.harness.installed')}
              </Badge>
            ) : (
              <Badge variant="outline" className="border-destructive/40 bg-destructive/10 text-destructive">
                {t('page.settings.harness.notInstalled')}
              </Badge>
            )}
          </SettingRow>
        ))}
      </Rows>
    </section>
  )
}

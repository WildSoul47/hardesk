// 技能分区：搜索行 + 技能行（绑定 chips）+ 导入脚注。
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import { Rows, RowChips, SectionHeader, SettingRow } from './setting-row'
import type { SkillBinding, SkillInfo } from './types'

export function SkillsSection({ skills, bindings }: { skills: SkillInfo[]; bindings: SkillBinding[] }) {
  const { t } = useTranslation()
  const [query, setQuery] = useState('')

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return skills
    return skills.filter(
      s =>
        s.name.toLowerCase().includes(q) ||
        s.identifier.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q),
    )
  }, [skills, query])

  return (
    <section className="flex max-w-[860px] flex-col">
      <SectionHeader title={t('page.settings.skills.title')} desc={t('page.settings.skills.desc')} />
      <Rows>
        <SettingRow title={t('page.settings.skills.searchLabel')}>
          <Input
            className="w-[240px]"
            placeholder={t('page.settings.skills.searchPlaceholder')}
            value={query}
            onChange={e => setQuery(e.target.value)}
          />
        </SettingRow>
        {filtered.map(s => {
          const bound = bindings.filter(b => b.identifier === s.identifier)
          return (
            <SettingRow
              key={s.identifier}
              title={
                <>
                  {s.name} <span className="font-mono text-xs font-normal text-muted-foreground/70">{s.identifier}</span>
                </>
              }
              desc={s.description}
            >
              <RowChips>
                {bound.length > 0 ? (
                  bound.map(b => (
                    <Badge key={b.card} variant="outline" className="border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400">
                      {b.card}·{b.mode}
                    </Badge>
                  ))
                ) : (
                  <Badge variant="secondary">{t('page.settings.skills.unbound')}</Badge>
                )}
              </RowChips>
            </SettingRow>
          )
        })}
      </Rows>
      <p className="mt-2.5 text-xs text-muted-foreground/70">
        {t('page.settings.skills.importHead')}
        <code className="rounded bg-muted px-1 py-0.5 font-mono">git clone https://github.com/anthropics/skills &amp;&amp; cp -r skills/&lt;name&gt; SKILLS/</code>
        {t('page.settings.skills.importTail')}
      </p>
    </section>
  )
}

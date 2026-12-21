// 技能分区：搜索行 + 技能行 + 导入脚注。卡绑定随后端退役（Agent 库里的 Agent 直接点名技能）——这里只看库里有什么。
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Input } from '@/components/ui/input'
import { Rows, SectionHeader, SettingRow } from './setting-row'
import type { SkillInfo } from './types'

export function SkillsSection({ skills }: { skills: SkillInfo[] }) {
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
        {filtered.map(s => (
          <SettingRow
            key={s.identifier}
            title={
              <>
                {s.name} <span className="font-mono text-xs font-normal text-muted-foreground/70">{s.identifier}</span>
              </>
            }
            desc={s.description}
          />
        ))}
      </Rows>
      <p className="mt-2.5 text-xs text-muted-foreground/70">
        {t('page.settings.skills.importHead')}
        <code className="rounded bg-muted px-1 py-0.5 font-mono">git clone https://github.com/anthropics/skills &amp;&amp; cp -r skills/&lt;name&gt; SKILLS/</code>
        {t('page.settings.skills.importTail')}
      </p>
    </section>
  )
}

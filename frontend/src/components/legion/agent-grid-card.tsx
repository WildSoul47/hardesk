// 军团卡（网格单元）：点击进全维度编辑。展示 name/slug/mode + 描述 + role/model/harness + 技能/MCP 徽章。
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { cn } from 'cn'
import type { AgentCard } from './types'

function skillTagClass(mode?: string): string {
  if (!mode || mode === 'pinned') return 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
  if (mode === 'auto') return 'border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-400'
  return ''
}

export function AgentGridCard({ card, onEdit }: { card: AgentCard; onEdit: () => void }) {
  const { t } = useTranslation()
  const modeLabels: Record<string, string> = {
    auto: t('page.legion.modeAuto'),
    plan: t('page.legion.modePlan'),
    ask: t('page.legion.modeAsk'),
    implement: t('page.legion.modeImplement'),
  }
  const modelShort = card.model_ref.replace('glm-', '').replace('deepseek-', 'ds-')

  return (
    <Card
      size="sm"
      role="button"
      tabIndex={0}
      aria-label={card.name}
      onClick={onEdit}
      onKeyDown={e => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onEdit()
        }
      }}
      className="cursor-pointer border-l-[3px] border-l-primary py-0 transition-shadow hover:shadow-md focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
    >
      <CardHeader className="border-b! py-3">
        <CardTitle className="flex min-w-0 flex-wrap items-center gap-1.5 text-sm font-semibold">
          <span className="truncate">{card.name}</span>
          <Badge variant="secondary" className="font-mono text-[10px] font-normal">
            {card.slug}
          </Badge>
          {card.mode && card.mode !== 'auto' && (
            <Badge variant="outline" className="border-amber-500/40 bg-amber-500/10 text-[10px] text-amber-700 dark:text-amber-400">
              {modeLabels[card.mode] ?? card.mode}
            </Badge>
          )}
        </CardTitle>
      </CardHeader>
      <CardContent className="grid gap-1.5 py-3">
        <p className="m-0 line-clamp-2 text-[11px] leading-snug text-muted-foreground">
          {card.description ?? t('page.legion.noDesc')}
        </p>
        <div className="flex flex-wrap gap-1">
          <Badge variant="outline" className="border-sky-500/40 bg-sky-500/10 text-[10px] text-sky-700 dark:text-sky-400">
            {card.role}
          </Badge>
          <Badge variant="secondary" className="text-[10px]">
            {modelShort}
          </Badge>
          <Badge
            variant="outline"
            className={cn(
              'text-[10px]',
              card.harness === 'pi'
                ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                : 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400',
            )}
          >
            {card.harness}
          </Badge>
        </div>
        {(card.skills ?? []).length > 0 && (
          <div className="flex flex-wrap gap-0.5">
            {(card.skills ?? []).map(s => {
              const id = typeof s === 'string' ? s : s.identifier
              const mode = typeof s === 'string' ? undefined : s.mode
              return (
                <Badge key={id} variant="outline" className={cn('text-[10px]', skillTagClass(mode))}>
                  {id}
                </Badge>
              )
            })}
          </div>
        )}
        {(card.mcps ?? []).length > 0 && (
          <div className="flex flex-wrap gap-0.5">
            {(card.mcps ?? []).map(m => (
              <Badge key={m} variant="outline" className="border-destructive/40 bg-destructive/10 text-[10px] text-destructive">
                MCP:{m}
              </Badge>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  )
}

// HR 提案卡（军团架构师的人审面）：分析结论 + 提案清单 + 采纳/否决（popconfirm 二次确认）。
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { PopConfirm } from './pop-confirm'
import type { HrProposal } from './types'

export interface HrProposalsProps {
  entries: HrProposal[]
  resolving: boolean
  onResolve: (eventId: number, action: 'approve' | 'reject') => void
}

export function HrProposals({ entries, resolving, onResolve }: HrProposalsProps) {
  const { t } = useTranslation()
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{t('page.legion.proposals.title')}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {entries.map(p => (
          <div key={p.eventId} className="rounded-lg border p-3">
            <p className="m-0 font-mono text-[11px] text-muted-foreground">{p.createdAt.slice(0, 16).replace('T', ' ')}</p>
            <div className="my-1.5 text-[13px] whitespace-pre-wrap">{p.analysis}</div>
            {p.proposals.map((prop, i) => (
              <div key={i} className="mt-1.5 rounded-md bg-muted/60 px-2.5 py-2">
                {prop.action === 'create' ? (
                  <Badge variant="outline" className="border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400">
                    {t('page.legion.proposals.create')}
                  </Badge>
                ) : (
                  <Badge variant="outline" className="border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400">
                    {t('page.legion.proposals.modify')}
                  </Badge>
                )}
                <b className="ml-1.5 font-mono text-[13px]">{String(prop.card.slug ?? '')}</b>
                <span className="ml-2 text-[11px] text-muted-foreground">{prop.reason}</span>
              </div>
            ))}
            <div className="mt-2.5 flex justify-end gap-2">
              <PopConfirm
                variant="destructive"
                label={t('page.legion.proposals.reject')}
                hint={t('page.legion.proposals.rejectHint')}
                confirmLabel={t('page.legion.proposals.reject')}
                cancelLabel={t('page.legion.cancel')}
                onConfirm={() => onResolve(p.eventId, 'reject')}
              />
              <PopConfirm
                label={t('page.legion.proposals.approve')}
                hint={t('page.legion.proposals.approveHint')}
                confirmLabel={t('page.legion.proposals.approve')}
                cancelLabel={t('page.legion.cancel')}
                onConfirm={() => onResolve(p.eventId, 'approve')}
              />
            </div>
          </div>
        ))}
        {resolving && <p className="m-0 text-xs text-muted-foreground">…</p>}
      </CardContent>
    </Card>
  )
}

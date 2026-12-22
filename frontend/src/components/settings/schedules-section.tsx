// Schedules 分区（丁档，2026-12-22）：骨架占位——实现在批 4 施工里填（后端在 backend/trpc/routers/schedules.ts）。
import { useTranslation } from 'react-i18next'

export function SchedulesSection() {
  const { t } = useTranslation()
  return (
    <div className="space-y-2 pt-2">
      <h2 className="text-base font-semibold">{t('page.schedules.title')}</h2>
      <p className="text-sm text-muted-foreground">{t('page.schedules.placeholder')}</p>
    </div>
  )
}

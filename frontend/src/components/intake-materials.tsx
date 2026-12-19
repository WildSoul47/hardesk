// 进件材料编辑器（2026-12-11）：提单时附带的文本材料，每份「名称＋正文」，各成一份产物。
// 聊天页「进件」、画布「提单到此流程」、任务台「补交材料」共用。校验口径与后端 parseIntakeMaterials 一致
// （空名、重名、叫「任务单」、空正文都拦下并就地说明），提交前先在前端拦一遍省一次 400。
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Plus, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { cn } from 'cn'
import { INTAKE_MATERIALS_MAX, TASK_SHEET_ARTIFACT } from '@shared/schemas/intake'

export interface IntakeMaterial { name: string; content: string }

/** 上限与「任务单」这个名字在 shared（后端 parseIntakeMaterials 用同一份）；这里原样转出，调用方的导入路径不变 */
export { INTAKE_MATERIALS_MAX, TASK_SHEET_ARTIFACT }

/** 逐行校验：返回每行的问题（索引对齐，无问题的行是空串） */
export function intakeMaterialRowProblems(materials: IntakeMaterial[], messages: { unnamed: string; sheetName: string; dup: (n: number) => string; empty: string }): string[] {
  const names = materials.map(m => m.name.trim())
  return materials.map((m, i) => {
    const name = names[i]
    if (!name) return messages.unnamed
    if (name === TASK_SHEET_ARTIFACT) return messages.sheetName
    const first = names.indexOf(name)
    if (first !== i) return messages.dup(first + 1)
    if (!m.content.trim()) return messages.empty
    return ''
  })
}

/** 只交填了内容的行；整个材料区一个字没填时等于没附 */
export function filledMaterials(materials: IntakeMaterial[]): IntakeMaterial[] {
  return materials.filter(m => m.name.trim() || m.content.trim()).map(m => ({ name: m.name.trim(), content: m.content }))
}

export function emptyMaterial(): IntakeMaterial {
  return { name: '', content: '' }
}

/** 材料区：行列表＋「添加一份材料」；标题行右侧显示份数。`changed` 时把有问题的行标红并说明原因 */
export function MaterialsEditor({ materials, onChange, disabled = false, testId = 'materials' }: {
  materials: IntakeMaterial[]
  onChange: (next: IntakeMaterial[]) => void
  disabled?: boolean
  testId?: string
}) {
  const { t } = useTranslation()
  const messages = {
    unnamed: t('page.components.intake.rowUnnamed'),
    sheetName: t('page.components.intake.rowSheetName'),
    dup: (n: number) => t('page.components.intake.rowDup', { n }),
    empty: t('page.components.intake.rowEmpty'),
  }
  const problems = intakeMaterialRowProblems(materials, messages)
  const patch = (i: number, p: Partial<IntakeMaterial>) => onChange(materials.map((m, k) => (k === i ? { ...m, ...p } : m)))
  return (
    <div className="rounded-xl border p-3.5" data-testid={testId}>
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-[13px] font-medium">
          {t('page.components.intake.materialsLabel')}
          <span className="font-normal text-muted-foreground"> {t('page.components.intake.materialsOptional')}</span>
        </span>
        <span className="text-xs tabular-nums text-muted-foreground" data-testid={`${testId}-count`}>
          {t('page.components.intake.materialsCount', { n: materials.length, max: INTAKE_MATERIALS_MAX })}
        </span>
      </div>
      <p className="mb-1 mt-0.5 text-xs text-muted-foreground">{t('page.components.intake.materialsHelp')}</p>
      {materials.map((m, i) => (
        <div key={i} className="mt-2.5 grid grid-cols-[168px_1fr_28px] items-start gap-2" data-testid={`${testId}-row`}>
          <div className="min-w-0">
            <Input
              value={m.name}
              disabled={disabled}
              aria-label={t('page.components.intake.nameLabel')}
              placeholder={t('page.components.intake.namePh')}
              className={cn(problems[i] && 'border-destructive')}
              onChange={e => patch(i, { name: e.target.value })}
            />
          </div>
          <div className="min-w-0">
            <Textarea
              value={m.content}
              disabled={disabled}
              rows={2}
              aria-label={t('page.components.intake.contentLabel')}
              placeholder={t('page.components.intake.contentPh')}
              onChange={e => patch(i, { content: e.target.value })}
            />
          </div>
          <Button type="button" variant="ghost" size="icon" disabled={disabled} className="-mt-0.5 text-muted-foreground hover:text-destructive" aria-label={t('page.components.intake.remove')} onClick={() => onChange(materials.filter((_, k) => k !== i))} data-testid={`${testId}-remove`}>
            <X />
          </Button>
          {problems[i] && <p className="col-span-3 text-xs text-destructive" data-testid={`${testId}-problem`}>{problems[i]}</p>}
        </div>
      ))}
      <Button type="button" variant="ghost" size="sm" disabled={disabled || materials.length >= INTAKE_MATERIALS_MAX} className="mt-2" onClick={() => onChange([...materials, emptyMaterial()])} data-testid={`${testId}-add`}>
        <Plus className="size-3.5" />
        {t('page.components.intake.add')}
      </Button>
    </div>
  )
}

/** 任务台「补交材料」：为每份缺的材料出一行（名称固定），经 tRPC addMaterials 提交 */
export function SubmitMaterials({ required, busy, onSubmit, onCancel }: {
  required: string[]
  busy: boolean
  onSubmit: (materials: IntakeMaterial[]) => void
  onCancel: () => void
}) {
  const { t } = useTranslation()
  const [rows, setRows] = useState<IntakeMaterial[]>(() => required.map(name => ({ name, content: '' })))
  useEffect(() => { setRows(required.map(name => ({ name, content: '' }))) }, [required.join('|')])
  const problems = intakeMaterialRowProblems(rows, {
    unnamed: t('page.components.intake.rowUnnamed'), sheetName: t('page.components.intake.rowSheetName'),
    dup: n => t('page.components.intake.rowDup', { n }), empty: t('page.components.intake.rowEmpty'),
  })
  return (
    <div className="space-y-2.5" data-testid="submit-materials">
      <p className="text-xs text-muted-foreground">{t('page.components.intake.submitHelp')}</p>
      {rows.map((m, i) => (
        <div key={m.name} className="grid grid-cols-[168px_1fr] items-start gap-2">
          <Input value={m.name} disabled aria-label={t('page.components.intake.nameLabel')} className="text-muted-foreground" />
          <div className="min-w-0">
            <Textarea value={m.content} rows={2} disabled={busy} aria-label={t('page.components.intake.contentLabel')} placeholder={t('page.components.intake.contentPh')} onChange={e => setRows(rows.map((r, k) => (k === i ? { ...r, content: e.target.value } : r)))} />
            {problems[i] && <p className="mt-1 text-xs text-destructive">{problems[i]}</p>}
          </div>
        </div>
      ))}
      <div className="flex justify-end gap-2">
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onCancel}>{t('page.components.intake.cancel')}</Button>
        <Button type="button" size="sm" disabled={busy || problems.some(Boolean)} data-testid="submit-materials-confirm" onClick={() => onSubmit(rows)}>{t('page.components.intake.submitConfirm')}</Button>
      </div>
    </div>
  )
}

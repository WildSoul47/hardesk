// 进件材料编辑器（2026-11-11 建；2026-12-21 丙档起材料二形）：提单时附带的材料，每份「名称＋正文/文件」，各成一份产物。
// 材料是粘贴的文本（content，原路径不变）或一个真文件（fileId——POST /api/files 上传后的文件资源 id，
// 提单时挂到任务上、引擎挂载进工作树给 Agent 读）。聊天页「进件」、画布「提单到此流程」、任务台「补交材料」共用。
// 形状与上限来自 shared 的 schema（后端 parseIntakeMaterials 用同一份）；文件上传/下载走 REST 文件合同
// （二进制流不进 tRPC）。下面逐行预检的提示走 i18n 文案，提交前先在前端拦一遍省一次 400。
// 上传进度用 XHR（fetch 拿不到 upload 进度事件）；同一个登录会话、同源 cookie 自动带上。
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { FileUp, Paperclip, Plus, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { cn } from 'cn'
import { FILE_LIMITS } from '@shared/schemas/files'
import { INTAKE_MATERIALS_MAX, TASK_SHEET_ARTIFACT, type IntakeMaterial } from '@shared/schemas/intake'

export type { IntakeMaterial }

/** 上限与「任务单」这个名字在 shared；这里原样转出，调用方的导入路径不变 */
export { INTAKE_MATERIALS_MAX, TASK_SHEET_ARTIFACT }

/** 逐行校验：返回每行的问题（索引对齐，无问题的行是空串）。文件行（fileId）免正文检查 */
export function intakeMaterialRowProblems(materials: IntakeMaterial[], messages: { unnamed: string; sheetName: string; dup: (n: number) => string; empty: string }): string[] {
  const names = materials.map(m => m.name.trim())
  return materials.map((m, i) => {
    const name = names[i]
    if (!name) return messages.unnamed
    if (name === TASK_SHEET_ARTIFACT) return messages.sheetName
    const first = names.indexOf(name)
    if (first !== i) return messages.dup(first + 1)
    if (m.fileId) return ''
    if (!m.content?.trim()) return messages.empty
    return ''
  })
}

/** 只交填了内容的行；整个材料区一个字没填时等于没附。文件行只带 name+fileId（正文清掉），文本行带 name+content */
export function filledMaterials(materials: IntakeMaterial[]): IntakeMaterial[] {
  return materials
    .filter(m => m.name.trim() || m.content?.trim() || m.fileId)
    .map(m => (m.fileId ? { name: m.name.trim(), fileId: m.fileId } : { name: m.name.trim(), content: m.content }))
}

export function emptyMaterial(): IntakeMaterial {
  return { name: '', content: '' }
}

/** 字节数的人话（B/KB/MB/GB 各语言通用；「0 MB」也照实给） */
export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

interface UploadedChip { filename: string; sizeBytes: number }

/** XHR 上传（带 upload.onprogress 真进度；fetch 给不了）：同源同会话，cookie 自动带，Origin 自动同站 */
function uploadFile(file: File, onProgress: (pct: number) => void): Promise<{ id: string; filename: string; sizeBytes: number }> {
  return new Promise((resolve, reject) => {
    const form = new FormData()
    form.append('file', file, file.name)
    const xhr = new XMLHttpRequest()
    xhr.open('POST', '/api/files')
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100)) }
    xhr.onload = () => {
      let body: { id?: string; filename?: string; sizeBytes?: number; error?: string } = {}
      try { body = JSON.parse(xhr.responseText) as typeof body } catch { /* 非 JSON 回包：落通用错误 */ }
      if (xhr.status >= 200 && xhr.status < 300 && body.id) resolve({ id: body.id, filename: body.filename ?? file.name, sizeBytes: body.sizeBytes ?? file.size })
      else reject(new Error(body.error ?? `${xhr.status} ${xhr.statusText}`))
    }
    xhr.onerror = () => reject(new Error('network error'))
    xhr.send(form)
  })
}

/** 「附上真文件」的共用状态与动作（MaterialsEditor 与 SubmitMaterials 共用）：选文件→上传→芯片信息；
 *  一次表单同时只传一份（busy 带行号，行内显示「上传中 n%」）；失败落 error 文案由调用方渲染。 */
function useFileAttach() {
  const { t } = useTranslation()
  const [chips, setChips] = useState<Record<string, UploadedChip>>({})
  const [busy, setBusy] = useState<{ row: number; pct: number } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const pick = async (row: number, file: File | undefined, onDone: (fileId: string) => void) => {
    setError(null)
    if (!file) return
    if (file.size > FILE_LIMITS.maxFileBytes) {
      setError(t('page.files.tooLarge', { max: formatBytes(FILE_LIMITS.maxFileBytes) }))
      return
    }
    setBusy({ row, pct: 0 })
    try {
      const uploaded = await uploadFile(file, pct => setBusy({ row, pct }))
      setChips(prev => ({ ...prev, [uploaded.id]: { filename: uploaded.filename, sizeBytes: uploaded.sizeBytes } }))
      onDone(uploaded.id)
    } catch (err) {
      setError(t('page.files.uploadFailed', { message: err instanceof Error ? err.message : String(err) }))
    } finally {
      setBusy(null)
    }
  }
  return { chips, busy, error, setError, pick }
}

interface FileAttachProps {
  fileId: string
  chip?: UploadedChip
  disabled: boolean
  uploading: boolean
  uploadingPct: number
  testId: string
  onPick: () => void
  onDetach: () => void
}

/** 一行的文件路径渲染：文本框下方「附加文件」按钮＋进度，或已附加的文件芯片（× 退回文本）。
 *  手机宽度靠 flex-wrap 折行。 */
function FileAttach({ fileId, chip, disabled, uploading, uploadingPct, testId, onPick, onDetach }: FileAttachProps) {
  const { t } = useTranslation()
  if (fileId) {
    return (
      <span className="mt-1 flex max-w-full flex-wrap items-center gap-1.5 rounded-md border bg-muted/40 px-2.5 py-1.5 text-[13px]" data-testid={`${testId}-file`}>
        <Paperclip className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 flex-1 truncate">{chip?.filename ?? t('page.files.attachedFile')}</span>
        <span className="text-xs tabular-nums text-muted-foreground">{chip ? formatBytes(chip.sizeBytes) : ''}</span>
        <Button type="button" variant="ghost" size="icon" disabled={disabled || uploading} className="size-6 text-muted-foreground hover:text-destructive" aria-label={t('page.files.detach')} data-testid={`${testId}-detach`} onClick={onDetach}>
          <X />
        </Button>
      </span>
    )
  }
  return (
    <div className="mt-1 flex flex-wrap items-center gap-2">
      <Button type="button" variant="ghost" size="sm" disabled={disabled || uploading} className="h-7 text-xs text-muted-foreground" data-testid={`${testId}-pick`} onClick={onPick}>
        <FileUp className="size-3.5" />
        {t('page.files.attach')}
      </Button>
      {uploading && (
        <span className="text-xs tabular-nums text-muted-foreground" data-testid={`${testId}-progress`}>
          {t('page.files.uploading', { n: uploadingPct })}
        </span>
      )}
    </div>
  )
}

/** 材料区：行列表＋「添加一份材料」；标题行右侧显示份数。`changed` 时把有问题的行标红并说明原因。
 *  每行二形：粘贴文本（原样）或附加的真文件（选文件→上传→文件芯片；点芯片上的 × 回到文本）。 */
export function MaterialsEditor({ materials, onChange, disabled = false, testId = 'materials' }: {
  materials: IntakeMaterial[]
  onChange: (next: IntakeMaterial[]) => void
  disabled?: boolean
  testId?: string
}) {
  const { t } = useTranslation()
  const attach = useFileAttach()
  const pickers = useRef<(HTMLInputElement | null)[]>([])
  const messages = {
    unnamed: t('page.components.intake.rowUnnamed'),
    sheetName: t('page.components.intake.rowSheetName'),
    dup: (n: number) => t('page.components.intake.rowDup', { n }),
    empty: t('page.components.intake.rowEmpty'),
  }
  // 一行字都没填的新行不标红（「给这份材料起个名字」等填了再提醒）：提交那一侧本来就只看填了内容的行（filledMaterials）
  const problems = intakeMaterialRowProblems(materials, messages)
    .map((p, i) => (p && !materials[i].name.trim() && !materials[i].content?.trim() && !materials[i].fileId ? '' : p))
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
      {materials.map((m, i) => {
        const uploading = attach.busy?.row === i
        return (
          <div key={i} className="mt-2.5 grid grid-cols-1 gap-2 min-[420px]:grid-cols-[168px_1fr_28px] min-[420px]:items-start" data-testid={`${testId}-row`}>
            <div className="min-w-0">
              <Input
                value={m.name}
                disabled={disabled || uploading}
                aria-label={t('page.components.intake.nameLabel')}
                placeholder={t('page.components.intake.namePh')}
                className={cn(problems[i] && 'border-destructive')}
                onChange={e => patch(i, { name: e.target.value })}
              />
            </div>
            <div className="min-w-0">
              {m.fileId ? (
                <FileAttach
                  fileId={m.fileId}
                  chip={attach.chips[m.fileId]}
                  disabled={disabled}
                  uploading={uploading}
                  uploadingPct={attach.busy?.pct ?? 0}
                  testId={testId}
                  onDetach={() => { patch(i, { fileId: undefined, content: '' }); if (pickers.current[i]) pickers.current[i]!.value = '' }}
                  onPick={() => pickers.current[i]?.click()}
                />
              ) : (
                <>
                  <Textarea
                    value={m.content}
                    disabled={disabled || uploading}
                    rows={2}
                    aria-label={t('page.components.intake.contentLabel')}
                    placeholder={t('page.components.intake.contentPh')}
                    onChange={e => patch(i, { content: e.target.value })}
                  />
                  <FileAttach
                    fileId=""
                    disabled={disabled}
                    uploading={uploading}
                    uploadingPct={attach.busy?.pct ?? 0}
                    testId={testId}
                    onPick={() => pickers.current[i]?.click()}
                    onDetach={() => { /* 未附加态没有芯片 */ }}
                  />
                  <input
                    ref={el => { pickers.current[i] = el }}
                    type="file"
                    className="hidden"
                    aria-hidden
                    onChange={e => { void attach.pick(i, e.target.files?.[0], fileId => patch(i, { fileId, content: '' })); e.target.value = '' }}
                  />
                </>
              )}
              {problems[i] && <p className="mt-1 text-xs text-destructive" data-testid={`${testId}-problem`}>{problems[i]}</p>}
            </div>
            <Button type="button" variant="ghost" size="icon" disabled={disabled || uploading} className="-mt-0.5 text-muted-foreground hover:text-destructive" aria-label={t('page.components.intake.remove')} onClick={() => onChange(materials.filter((_, k) => k !== i))} data-testid={`${testId}-remove`}>
              <X />
            </Button>
          </div>
        )
      })}
      {attach.error && <p className="mt-2 text-xs text-destructive" data-testid={`${testId}-upload-error`}>{attach.error}</p>}
      <Button type="button" variant="ghost" size="sm" disabled={disabled || materials.length >= INTAKE_MATERIALS_MAX} className="mt-2" onClick={() => onChange([...materials, emptyMaterial()])} data-testid={`${testId}-add`}>
        <Plus className="size-3.5" />
        {t('page.components.intake.add')}
      </Button>
    </div>
  )
}

/** 任务台「补交材料」：为每份缺的材料出一行（名称固定），经 tRPC addMaterials 提交。
 *  每行同样二形：粘贴正文，或「附加文件」上传成真文件（fileId）——后端 addMaterials 认 fileId，
 *  材料落成产物后节点照常拿到；testid 沿 `submit-materials-*` 的规律。 */
export function SubmitMaterials({ required, busy, onSubmit, onCancel }: {
  required: string[]
  busy: boolean
  onSubmit: (materials: IntakeMaterial[]) => void
  onCancel: () => void
}) {
  const { t } = useTranslation()
  const attach = useFileAttach()
  const pickers = useRef<(HTMLInputElement | null)[]>([])
  const [rows, setRows] = useState<IntakeMaterial[]>(() => required.map(name => ({ name, content: '' })))
  useEffect(() => { setRows(required.map(name => ({ name, content: '' }))) }, [required.join('|')])
  const problems = intakeMaterialRowProblems(rows, {
    unnamed: t('page.components.intake.rowUnnamed'), sheetName: t('page.components.intake.rowSheetName'),
    dup: n => t('page.components.intake.rowDup', { n }), empty: t('page.components.intake.rowEmpty'),
  })
  const patch = (i: number, p: Partial<IntakeMaterial>) => setRows(rows.map((r, k) => (k === i ? { ...r, ...p } : r)))
  const testId = 'submit-materials'
  return (
    <div className="space-y-2.5" data-testid={testId}>
      <p className="text-xs text-muted-foreground">{t('page.components.intake.submitHelp')}</p>
      {rows.map((m, i) => {
        const uploading = attach.busy?.row === i
        return (
          <div key={m.name} className="grid grid-cols-1 gap-2 min-[420px]:grid-cols-[168px_1fr] min-[420px]:items-start">
            <Input value={m.name} disabled aria-label={t('page.components.intake.nameLabel')} className="text-muted-foreground" />
            <div className="min-w-0">
              {m.fileId ? (
                <FileAttach
                  fileId={m.fileId}
                  chip={attach.chips[m.fileId]}
                  disabled={busy}
                  uploading={uploading}
                  uploadingPct={attach.busy?.pct ?? 0}
                  testId={testId}
                  onDetach={() => patch(i, { fileId: undefined, content: '' })}
                  onPick={() => pickers.current[i]?.click()}
                />
              ) : (
                <>
                  <Textarea value={m.content} rows={2} disabled={busy || uploading} aria-label={t('page.components.intake.contentLabel')} placeholder={t('page.components.intake.contentPh')} onChange={e => patch(i, { content: e.target.value })} />
                  <FileAttach
                    fileId=""
                    disabled={busy}
                    uploading={uploading}
                    uploadingPct={attach.busy?.pct ?? 0}
                    testId={testId}
                    onPick={() => pickers.current[i]?.click()}
                    onDetach={() => { /* 未附加态没有芯片 */ }}
                  />
                  <input
                    ref={el => { pickers.current[i] = el }}
                    type="file"
                    className="hidden"
                    aria-hidden
                    onChange={e => { void attach.pick(i, e.target.files?.[0], fileId => patch(i, { fileId, content: '' })); e.target.value = '' }}
                  />
                </>
              )}
              {problems[i] && <p className="mt-1 text-xs text-destructive">{problems[i]}</p>}
            </div>
          </div>
        )
      })}
      {attach.error && <p className="text-xs text-destructive" data-testid={`${testId}-upload-error`}>{attach.error}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onCancel}>{t('page.components.intake.cancel')}</Button>
        <Button type="button" size="sm" disabled={busy || problems.some(Boolean)} data-testid="submit-materials-confirm" onClick={() => onSubmit(rows)}>{t('page.components.intake.submitConfirm')}</Button>
      </div>
    </div>
  )
}

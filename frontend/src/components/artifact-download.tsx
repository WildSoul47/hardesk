// 产物下载按钮（2026-12-21 丙档）：编目后的产物文件（downloadable=true）点一下就下载。
// 走 REST 文件合同 GET /api/files/:id/content（二进制流不进 tRPC）：同源 fetch → blob → objectURL → a[download]。
// 任务台把 ArtifactDownloadButton({ fileId, filename }) 放在文件类产物的清单行上。
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Download } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'

/** 下载一个文件资源：回包失败时把人话抛出来（ContractError 的 { error }） */
async function downloadFile(fileId: string, filename: string): Promise<void> {
  const res = await fetch(`/api/files/${encodeURIComponent(fileId)}/content`)
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`
    try { message = (await res.json() as { error?: string }).error ?? message } catch { /* 非 JSON 回包：落状态码 */ }
    throw new Error(message)
  }
  const url = URL.createObjectURL(await res.blob())
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  URL.revokeObjectURL(url)
}

export function ArtifactDownloadButton({ fileId, filename }: { fileId: string; filename?: string }) {
  const { t } = useTranslation()
  const [busy, setBusy] = useState(false)
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      disabled={busy}
      className="h-7 gap-1.5 text-xs"
      data-testid="artifact-download"
      onClick={async () => {
        setBusy(true)
        try {
          await downloadFile(fileId, filename || 'file')
        } catch (err) {
          toast.error(t('page.files.downloadFailed', { message: err instanceof Error ? err.message : String(err) }))
        } finally {
          setBusy(false)
        }
      }}
    >
      <Download className="size-3.5" />
      {t('page.files.download')}
    </Button>
  )
}

// 轻量 popconfirm（naive-ui NPopconfirm 的等价物）：触发钮 + 浮层确认——
// 外点/Esc 关闭；确认钮走 onConfirm（支持 async，进行中禁用）。
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'

export interface PopConfirmProps {
  label: ReactNode
  variant?: 'default' | 'destructive' | 'outline' | 'ghost'
  hint: string
  confirmLabel: string
  cancelLabel: string
  onConfirm: () => void | Promise<void>
}

export function PopConfirm({ label, variant = 'default', hint, confirmLabel, cancelLabel, onConfirm }: PopConfirmProps) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const confirm = async () => {
    setBusy(true)
    try {
      await onConfirm()
      setOpen(false)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div ref={rootRef} className="relative inline-flex">
      <Button size="sm" variant={variant} disabled={busy} onClick={() => setOpen(v => !v)}>
        {label}
      </Button>
      {open && (
        <div className="absolute top-full right-0 z-50 mt-1.5 w-max max-w-[260px] rounded-lg border bg-popover p-3 text-popover-foreground shadow-md">
          <p className="text-[13px] leading-snug">{hint}</p>
          <div className="mt-2.5 flex justify-end gap-2">
            <Button size="xs" variant="ghost" onClick={() => setOpen(false)}>
              {cancelLabel}
            </Button>
            <Button size="xs" variant={variant === 'destructive' ? 'destructive' : 'default'} disabled={busy} onClick={() => void confirm()}>
              {busy ? <Loader2 className="animate-spin" /> : null}
              {confirmLabel}
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}

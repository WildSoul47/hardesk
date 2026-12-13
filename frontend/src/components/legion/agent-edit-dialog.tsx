// 军团卡全维度编辑弹窗（对照 Vue 版 NModal 五页签）：基础 / Prompt / 技能三态 / MCP / 高级。
// 批 D 起表单本体抽到 agent-editor.tsx 共用（画布工位抽屉嵌同一份）；这里只保留弹窗外壳与动作区，
// 提交仍打平成 AgentEditPayload 交给 route 层走 saveAgentCard 同一条保存产道。
import { useTranslation } from 'react-i18next'
import { Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import { AgentEditorForm } from './agent-editor'
import type { AgentCard, AgentEditPayload } from './types'
import type { ModelThinking } from '@/lib/thinking'

export interface AgentEditDialogProps {
  card: AgentCard | null
  open: boolean
  onOpenChange: (open: boolean) => void
  modelOptions: string[]
  skillOptions: { label: string; value: string }[]
  /** harness 下拉选项（route 层拉 /api/harness/list 生成，含加载兑底） */
  harnessOptions: { label: string; value: string }[]
  modelThinking?: ModelThinking
  saving: boolean
  onSave: (payload: AgentEditPayload) => void
}

export function AgentEditDialog(p: AgentEditDialogProps) {
  const { t } = useTranslation()

  return (
    <Dialog open={p.open} onOpenChange={v => p.onOpenChange(v)}>
      <DialogContent className="max-h-[85vh] gap-4 overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{t('page.legion.editTitle', { slug: p.card?.slug ?? '' })}</DialogTitle>
          <DialogDescription className="sr-only">{t('page.legion.clickHint')}</DialogDescription>
        </DialogHeader>

        <AgentEditorForm
          card={p.card}
          modelOptions={p.modelOptions}
          skillOptions={p.skillOptions}
          harnessOptions={p.harnessOptions}
          modelThinking={p.modelThinking}
          saving={p.saving}
          onSave={p.onSave}
          actions={
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => p.onOpenChange(false)}>
                {t('page.legion.cancel')}
              </Button>
              <Button type="submit" disabled={p.saving}>
                {p.saving ? <Loader2 className="animate-spin" /> : null}
                {t('page.legion.saveBtn')}
              </Button>
            </DialogFooter>
          }
        />
      </DialogContent>
    </Dialog>
  )
}

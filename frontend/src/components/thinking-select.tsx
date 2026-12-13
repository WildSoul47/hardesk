// 思考强度下拉（卡片编辑器、管线节点参数区、AR 配置弹窗共用）：
// 第一项「跟随缺省」＝不传档位；其余是这个模型可选的档位，照模型设置里的声明。
import { useTranslation } from 'react-i18next'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { THINKING_INHERIT } from '@/lib/thinking'

export interface ThinkingSelectProps {
  id: string
  /** ''＝跟随缺省 */
  value: string
  /** 可选档位（thinkingChoices 算好的） */
  choices: string[]
  disabled?: boolean
  /** 回 ''＝跟随缺省 */
  onValueChange: (value: string) => void
  className?: string
}

export function ThinkingSelect(p: ThinkingSelectProps) {
  const { t } = useTranslation()
  const inheritLabel = t('common.thinking.inherit')
  const items = [{ value: THINKING_INHERIT, label: inheritLabel }, ...p.choices.map(level => ({ value: level, label: level }))]
  return (
    <Select
      items={items}
      value={p.value || THINKING_INHERIT}
      disabled={p.disabled}
      onValueChange={(v) => p.onValueChange(!v || v === THINKING_INHERIT ? '' : String(v))}
    >
      <SelectTrigger id={p.id} size="sm" className={p.className ?? 'w-full'} data-testid={`${p.id}-trigger`}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {items.map(item => (
          <SelectItem key={item.value} value={item.value}>
            {item.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

// 语言切换（langs/ 词条平移资产消费；localStorage 持久化由 i18next detector 管）
import { useTranslation } from 'react-i18next'
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from '@/components/ui/select'
import { Languages } from 'lucide-react'

export function LangSwitch() {
  const { i18n } = useTranslation()
  return (
    <Select value={i18n.language ?? undefined} onValueChange={v => { if (v) void i18n.changeLanguage(v) }}>
      <SelectTrigger size="sm" className="w-[110px]" aria-label="Language">
        <Languages className="size-4" />
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="zh-CN">中文</SelectItem>
        <SelectItem value="en-US">English</SelectItem>
      </SelectContent>
    </Select>
  )
}

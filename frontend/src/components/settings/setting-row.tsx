// 设置内容区通用件：hairline 行 + 留白（Vue 版 SettingRow 模式的 React 平移——
// 「A rule, not a box」：分隔靠 border，不套卡片盒子）。
import type { ReactNode } from 'react'
import { cn } from 'cn'

/** 分区头：小标 + 描述 */
export function SectionHeader({ title, desc, className }: { title: string; desc?: string; className?: string }) {
  return (
    <header className={cn('mb-2', className)}>
      <h2 className="mt-1.5 text-[15px] font-semibold tracking-tight">{title}</h2>
      {desc && <p className="m-0 text-[13px] leading-relaxed text-muted-foreground">{desc}</p>}
    </header>
  )
}

/** hairline 行：标题/描述左、控件右（顶行 border-t 由 Rows 容器承担） */
export function SettingRow({
  title,
  desc,
  children,
  className,
}: {
  title: ReactNode
  desc?: ReactNode
  children?: ReactNode
  className?: string
}) {
  return (
    // 窄屏（<sm）：标题与右侧控件放不下一行时，控件换到下一行（以前不换行也不收缩，整页被撑出横向滚动）；
    // ≥sm 起照旧一行：左标题、右控件。
    <div className={cn('flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-b py-3.5 sm:flex-nowrap', className)}>
      <div className="min-w-0 flex-1 basis-40">
        <div className="text-sm font-medium">{title}</div>
        {desc != null && desc !== '' && (
          <p className="mt-0.5 text-[13px] leading-normal text-muted-foreground">{desc}</p>
        )}
      </div>
      {children != null && <div className="max-w-full shrink-0">{children}</div>}
    </div>
  )
}

/** 行容器：顶 hairline（行自带底 hairline） */
export function Rows({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn('mt-2 border-t', className)}>{children}</div>
}

/** 行右侧 chips 容器（技能绑定/MCP 标签用） */
export function RowChips({ children }: { children: ReactNode }) {
  return <div className="flex max-w-[340px] flex-wrap justify-end gap-1.5">{children}</div>
}

// 门面品牌位（原生认证批）：登录/邀请接受两页共用的 hardesk 标记 + 字标。
// 图形取自已批准原型（i-mark：双轨+核心方块），描边随主题前景色。
export function AuthBrand() {
  return (
    <div className="flex items-center gap-2.5 text-[17px] font-bold tracking-tight">
      <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-primary text-primary-foreground">
        <svg viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M4 4v16m16-16v16M4 12h5m6 0h5" />
          <rect x="9" y="9" width="6" height="6" rx="1" />
        </svg>
      </span>
      hardesk
    </div>
  )
}

// 暗色模式（Tailwind v4 class 策略）：index.css 里 @custom-variant dark 已声明；此处管 <html class>。
// localStorage 记忆 + 跟随系统缺省（不闪白：index.html 内联脚本先行）。
export type Theme = 'light' | 'dark';

export function getTheme(): Theme {
  const saved = localStorage.getItem('hardesk-theme');
  if (saved === 'light' || saved === 'dark') return saved;
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function setTheme(t: Theme): void {
  document.documentElement.classList.toggle('dark', t === 'dark');
  localStorage.setItem('hardesk-theme', t);
}

export function initTheme(): void {
  setTheme(getTheme());
}

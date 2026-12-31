// 来源 Issue 的链接（2027-01-01，Issue 当门）：任务的 externalRef 是 GitHub Issue 时，显示一个指向它的「#号」；
// 不是（手工提的单、旧 Plane 桥的行）就什么都不显示。板面行与任务台共用。
import { githubIssueOf, githubIssueUrl } from '@shared/schemas/tasks'
import { cn } from 'cn'

export function IssueLink({ externalRef, className }: { externalRef?: string | null; className?: string }) {
  const issue = githubIssueOf(externalRef)
  if (!issue) return null
  return (
    <a
      href={githubIssueUrl(issue)}
      target="_blank"
      rel="noreferrer"
      title={externalRef ?? undefined}
      className={cn('shrink-0 font-mono text-xs text-primary underline-offset-2 hover:underline', className)}
    >
      #{issue.number}
    </a>
  )
}

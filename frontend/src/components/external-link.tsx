// 来源链接（2027-01-01，Issue 当门）：任务从外部来（Issue、工单……）时带一个 http(s) 链接，这里显示成可点的一小段——
// 字取网址路径的最后一段（GitHub／GitLab 是 Issue 号，Jira 是单号）。Hardesk 不知道那是哪个平台，链接是提单的人或 Agent 给的。
import { externalLinkLabel } from '@shared/schemas/tasks'
import { cn } from 'cn'

export function ExternalLink({ url, className }: { url?: string | null; className?: string }) {
  if (!url) return null
  return (
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      title={url}
      className={cn('shrink-0 font-mono text-xs text-primary underline-offset-2 hover:underline', className)}
    >
      {externalLinkLabel(url)}
    </a>
  )
}

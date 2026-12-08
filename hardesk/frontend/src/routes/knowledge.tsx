// 知识库页（React 版）：拍板记录/坑与解法/工程约定三分栏 + 标题正文多词全命中搜索（?q= 走服务端）。
import { useEffect, useState } from 'react'
import { createFileRoute } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { ChevronRightIcon } from 'lucide-react'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { useVt } from '@/components/task-action-modal'
import { j } from '@/lib/api'

export const Route = createFileRoute('/knowledge')({
  component: () => <KnowledgePage />,
})

interface KnowledgeEntry {
  id: string
  file: 'decisions' | 'pitfalls' | 'conventions'
  date: string
  title: string
  body: string
}

const TABS: { key: KnowledgeEntry['file']; variant: 'secondary' | 'outline' | 'default' }[] = [
  { key: 'decisions', variant: 'secondary' },
  { key: 'pitfalls', variant: 'outline' },
  { key: 'conventions', variant: 'default' },
]

function KnowledgePage() {
  const { t } = useTranslation()
  const vt = useVt()
  const [q, setQ] = useState('')
  // 输入防抖 250ms 再打服务端（?q=）
  const [dq, setDq] = useState('')
  useEffect(() => {
    const timer = setTimeout(() => setDq(q.trim()), 250)
    return () => clearTimeout(timer)
  }, [q])

  const knowledge = useQuery({
    queryKey: ['knowledge', dq],
    queryFn: () =>
      j<{ entries: KnowledgeEntry[] }>(
        dq ? `/api/knowledge?q=${encodeURIComponent(dq)}` : '/api/knowledge',
      ),
  })

  const entries = knowledge.data?.entries ?? []
  const of = (file: KnowledgeEntry['file']) => entries.filter((e) => e.file === file)

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{t('page.knowledge.title')}</CardTitle>
        <Input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder={t('page.knowledge.searchPh')}
          className="col-start-2 w-full max-w-[260px]"
        />
      </CardHeader>
      <CardContent>
        {knowledge.isError && (
          <Badge variant="destructive">
            {knowledge.error instanceof Error ? knowledge.error.message : String(knowledge.error)}
          </Badge>
        )}
        {knowledge.isPending && <Skeleton className="h-40 w-full" />}
        {knowledge.isSuccess && (
          <Tabs defaultValue="decisions">
            <TabsList>
              {TABS.map(({ key }) => (
                <TabsTrigger key={key} value={key}>
                  {vt(`page.knowledge.tab${key.charAt(0).toUpperCase()}${key.slice(1)}`, {
                    n: of(key).length,
                  })}
                </TabsTrigger>
              ))}
            </TabsList>
            {TABS.map(({ key, variant }) => (
              <TabsContent key={key} value={key} className="mt-3 space-y-1">
                {of(key).length === 0 && (
                  <p className="py-6 text-center text-sm text-muted-foreground">
                    {t('page.knowledge.empty')}
                  </p>
                )}
                {of(key).map((e) => (
                  <details key={e.id} className="group rounded-md border px-3 py-2">
                    <summary className="flex cursor-pointer list-none items-center gap-2 text-sm [&::-webkit-details-marker]:hidden">
                      <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground transition-transform group-open:rotate-90" />
                      <span className="font-mono text-xs text-muted-foreground">{e.id}</span>
                      <span className="min-w-0 flex-1 truncate">{e.title}</span>
                      <Badge variant={variant}>{e.date}</Badge>
                    </summary>
                    <div className="mt-2 border-t pt-2 text-[13px] leading-relaxed whitespace-pre-wrap">
                      {e.body}
                    </div>
                  </details>
                ))}
              </TabsContent>
            ))}
          </Tabs>
        )}
      </CardContent>
    </Card>
  )
}

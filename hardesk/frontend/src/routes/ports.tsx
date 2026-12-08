// 端口页（React 版）：本机监听端口实时分类（hardesk/占用/系统/其他）+ 端口登记表（占用声明+禁占名单）。
import { createFileRoute } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { useVt } from '@/components/task-action-modal'
import { j } from '@/lib/api'

export const Route = createFileRoute('/ports')({
  component: () => <PortsPage />,
})

interface PortListener {
  port: number
  pid: number
  process: string
  cmdline: string
  cls: string
  owner?: string
  note?: string
}
interface PortData {
  listeners: PortListener[]
  claims: { project: string; ports: number[] }[]
  forbidden: { port: number; process: string; note: string }[]
  warning?: string
}

// 分类标签（naive-ui tag type → shadcn badge 近似映射）
function useClsTag(): Record<
  string,
  { variant: 'default' | 'destructive' | 'outline' | 'secondary'; label: string }
> {
  const { t } = useTranslation()
  return {
    hardesk: { variant: 'default', label: t('page.ports.clsHardesk') },
    claimed: { variant: 'destructive', label: t('page.ports.clsClaimed') },
    forbidden: { variant: 'destructive', label: t('page.ports.clsForbidden') },
    system: { variant: 'outline', label: t('page.ports.clsSystem') },
    other: { variant: 'secondary', label: t('page.ports.clsOther') },
  }
}

function PortsPage() {
  const { t } = useTranslation()
  const vt = useVt()
  const clsTag = useClsTag()
  const ports = useQuery({
    queryKey: ['ports'],
    queryFn: () => j<PortData>('/api/ports'),
  })

  const listeners = ports.data?.listeners ?? []
  const countOf = (cls: string) => listeners.filter((l) => l.cls === cls).length

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('page.ports.title')}</CardTitle>
          <div className="col-start-2 flex flex-wrap items-center justify-end gap-2">
            <Badge>{vt('page.ports.headHardesk', { n: countOf('hardesk') })}</Badge>
            <Badge variant="destructive">
              {vt('page.ports.headClaimed', { n: countOf('claimed') })}
            </Badge>
            <Badge variant="secondary">
              {vt('page.ports.headOther', { n: countOf('other') })}
            </Badge>
            <Button size="sm" variant="outline" onClick={() => void ports.refetch()}>
              {t('page.ports.refresh')}
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-2">
          {ports.data?.warning && <Badge variant="destructive">{ports.data.warning}</Badge>}
          {ports.isError && (
            <Badge variant="destructive">
              {ports.error instanceof Error ? ports.error.message : String(ports.error)}
            </Badge>
          )}
          {ports.isPending && <Skeleton className="h-48 w-full" />}
          {ports.isSuccess && (
            <div className="max-h-[480px] overflow-y-auto rounded-md border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('page.ports.colPort')}</TableHead>
                    <TableHead>{t('page.ports.colCls')}</TableHead>
                    <TableHead>{t('page.ports.colOwner')}</TableHead>
                    <TableHead>{t('page.ports.colPid')}</TableHead>
                    <TableHead>{t('page.ports.colProcess')}</TableHead>
                    <TableHead>{t('page.ports.colCmd')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {listeners.length === 0 && (
                    <TableRow>
                      <TableCell colSpan={6} className="py-6 text-center text-muted-foreground">
                        {t('common.noData')}
                      </TableCell>
                    </TableRow>
                  )}
                  {listeners.map((l) => {
                    const tag = clsTag[l.cls] ?? clsTag.other
                    return (
                      <TableRow key={`${l.port}-${l.pid}`}>
                        <TableCell className="tabular-nums">{l.port}</TableCell>
                        <TableCell>
                          <Badge variant={tag.variant}>{tag.label}</Badge>
                        </TableCell>
                        <TableCell className="max-w-[180px] truncate" title={l.owner ?? ''}>
                          {l.owner ?? ''}
                        </TableCell>
                        <TableCell className="tabular-nums">{l.pid}</TableCell>
                        <TableCell className="max-w-[150px] truncate" title={l.process}>
                          {l.process}
                        </TableCell>
                        <TableCell className="max-w-[360px] truncate" title={l.cmdline}>
                          {l.cmdline}
                        </TableCell>
                      </TableRow>
                    )
                  })}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      {ports.data && (
        <Card size="sm">
          <CardHeader>
            <CardTitle className="text-sm">{t('page.ports.registryTitle')}</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="flex flex-wrap gap-2">
              {ports.data.claims.map((c) => (
                <Badge key={c.project} variant="destructive" className="rounded-full">
                  {`${c.project}：${c.ports.join(' ')}`}
                </Badge>
              ))}
              {ports.data.forbidden.map((f) => (
                <Badge key={f.port} variant="outline" className="rounded-full">
                  ⛔ {f.port} {f.process}
                </Badge>
              ))}
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  )
}

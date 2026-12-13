// 军团页（批 6 实装，对照 Vue 版 legion/index.vue）：Agent 卡网格（点击进全维度编辑弹窗）
// + HR 巡检/提案人审。保存 = PUT /api/config（全链校验后生效）。
import { useMemo, useState } from 'react'
import { createFileRoute } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Loader2, ScanSearch } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Card, CardAction, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { Toaster } from '@/components/ui/sonner'
import { j } from '@/lib/api'
import { modelThinkingOf } from '@/lib/thinking'
import { AgentGridCard } from '@/components/legion/agent-grid-card'
import { AgentEditDialog } from '@/components/legion/agent-edit-dialog'
import { HrProposals } from '@/components/legion/hr-proposals'
import { saveAgentCard } from '@/components/legion/save-agent'
import type {
  AgentCard, AgentEditPayload, ConfigResponse, HrAnalyzeResponse,
  HrProposalsResponse, SkillsResponse,
} from '@/components/legion/types'
import type { HarnessListResponse } from '@/components/settings/types'

export const Route = createFileRoute('/legion')({
  component: () => <LegionPage />,
})

function LegionPage() {
  const { t } = useTranslation()
  const qc = useQueryClient()

  const agentsRes = useQuery({ queryKey: ['agents'], queryFn: () => j<AgentCard[]>('/api/agents') })
  const skillsRes = useQuery({ queryKey: ['skills'], queryFn: () => j<SkillsResponse>('/api/skills') })
  const configRes = useQuery({ queryKey: ['config'], queryFn: () => j<ConfigResponse>('/api/config') })
  const hrRes = useQuery({ queryKey: ['hr-proposals'], queryFn: () => j<HrProposalsResponse>('/api/hr/proposals') })
  const harnessRes = useQuery({ queryKey: ['harness-list'], queryFn: () => j<HarnessListResponse>('/api/harness/list') })

  const cards = agentsRes.data ?? []
  const loading = agentsRes.isPending

  // 模型选项：harness 配置声明的模型 ∪ 现有卡片的 modelRef（兜底）
  const modelOptions = useMemo(() => {
    const models = new Set<string>()
    const harnesses = configRes.data?.config?.harnesses
    if (harnesses) {
      for (const h of Object.values(harnesses)) {
        for (const p of Object.values(h?.providers ?? {})) {
          for (const m of p?.models ?? []) models.add(m)
        }
      }
    }
    for (const c of cards) models.add(c.model_ref)
    return [...models].sort()
  }, [configRes.data, cards])

  const skillOptions = useMemo(
    () => (skillsRes.data?.skills ?? []).map(s => ({ label: `${s.name}（${s.identifier}）`, value: s.identifier })),
    [skillsRes.data],
  )

  // harness 选项：拉注册表清单（含安装态，防拼错键被写后校验拒绝）；加载中/失败时兑底两默认轨
  const harnessOptions = useMemo(() => {
    const list = harnessRes.data?.harnesses?.map(h => ({ label: h.displayName, value: h.name })) ?? []
    return list.length ? list : [{ label: 'Pi Coding Agent', value: 'pi' }, { label: 'DeepSeek Harness', value: 'deepseek-harness' }]
  }, [harnessRes.data])
  // 各模型声明的思考档位（卡片「思考强度」下拉的选项来源）
  const modelThinking = useMemo(() => modelThinkingOf(harnessRes.data?.harnesses), [harnessRes.data])

  // ===== 编辑弹窗 =====
  const [editing, setEditing] = useState<AgentCard | null>(null)
  const [editOpen, setEditOpen] = useState(false)
  const openEdit = (card: AgentCard) => {
    setEditing(card)
    setEditOpen(true)
  }

  const saveMutation = useMutation({
    // 批 D 起与画布抽屉共用同一条保存产道（GET /api/config → 改 agents[slug] → PUT /api/config）
    mutationFn: (payload: AgentEditPayload) =>
      saveAgentCard(payload, t('page.legion.toast.notFound', { slug: payload.slug })),
    onSuccess: res => {
      if (Array.isArray(res.warnings) && res.warnings.length) toast.warning(res.warnings.join('；'))
      // 生效语义双轨：卡级字段（harness/modelRef/mode/skills）免重启已生效；触及启动快照段则明示需重启
      if (res.restartRequired) toast.warning(t('page.legion.toast.savedRestart', { slug: editing?.slug ?? '' }))
      else toast.success(t('page.legion.toast.savedNoRestart', { slug: editing?.slug ?? '' }))
      setEditOpen(false)
      void qc.invalidateQueries({ queryKey: ['agents'] })
      void qc.invalidateQueries({ queryKey: ['config'] })
      void qc.invalidateQueries({ queryKey: ['skills'] })
    },
    onError: e => toast.error(e instanceof Error ? e.message : String(e)),
  })

  // ===== HR =====
  const analyzeMutation = useMutation({
    mutationFn: () => j<HrAnalyzeResponse>('/api/hr/analyze', { method: 'POST' }),
    onSuccess: r => {
      if (r.eventId) toast.success(t('page.legion.toast.analyzeDone', { n: r.proposalCount }))
      else toast.info(r.analysis.slice(0, 200))
      void qc.invalidateQueries({ queryKey: ['hr-proposals'] })
      void qc.invalidateQueries({ queryKey: ['agents'] })
      void qc.invalidateQueries({ queryKey: ['config'] })
    },
    onError: e => toast.error(e instanceof Error ? e.message : String(e)),
  })

  const resolveMutation = useMutation({
    mutationFn: (v: { eventId: number; action: 'approve' | 'reject' }) =>
      j<{ resolved: number; applied: number; restartRequired: boolean }>(`/api/hr/proposal/${v.eventId}/resolve`, {
        method: 'POST',
        body: JSON.stringify({ action: v.action }),
      }),
    onSuccess: (r, v) => {
      toast.success(v.action === 'approve' ? t('page.legion.toast.approved') : t('page.legion.toast.rejected'))
      if (v.action === 'approve' && r.restartRequired) toast.warning(t('page.legion.toast.savedRestart', { slug: '' }))
      void qc.invalidateQueries({ queryKey: ['hr-proposals'] })
      void qc.invalidateQueries({ queryKey: ['agents'] })
      void qc.invalidateQueries({ queryKey: ['config'] })
    },
    onError: e => toast.error(e instanceof Error ? e.message : String(e)),
  })

  const hrEntries = hrRes.data?.entries ?? []

  return (
    <div className="flex flex-col gap-4">
      <Toaster position="top-center" />

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('page.legion.title')}</CardTitle>
          <CardAction className="flex items-center gap-2">
            <span className="text-xs text-muted-foreground">{t('page.legion.clickHint')}</span>
            <Button size="sm" disabled={analyzeMutation.isPending} onClick={() => analyzeMutation.mutate()}>
              {analyzeMutation.isPending ? <Loader2 className="animate-spin" /> : <ScanSearch />}
              {t('page.legion.hrInspect')}
            </Button>
          </CardAction>
        </CardHeader>
        <CardContent>
          {loading ? (
            <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
              {Array.from({ length: 6 }, (_, i) => (
                <Skeleton key={i} className="h-32" />
              ))}
            </div>
          ) : cards.length === 0 ? (
            <p className="py-10 text-center text-sm text-muted-foreground">{t('page.legion.empty')}</p>
          ) : (
            <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
              {cards.map(c => (
                <AgentGridCard key={c.slug} card={c} onEdit={() => openEdit(c)} />
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {hrEntries.length > 0 && (
        <HrProposals
          entries={hrEntries}
          resolving={resolveMutation.isPending}
          onResolve={(eventId, action) => resolveMutation.mutate({ eventId, action })}
        />
      )}

      <AgentEditDialog
        card={editing}
        open={editOpen}
        onOpenChange={setEditOpen}
        modelOptions={modelOptions}
        skillOptions={skillOptions}
        harnessOptions={harnessOptions}
        modelThinking={modelThinking}
        saving={saveMutation.isPending}
        onSave={payload => saveMutation.mutate(payload)}
      />
    </div>
  )
}

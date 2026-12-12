import { j } from '@/lib/api'

export interface WorkflowNodeDoc {
  name: string
  type: string
  typeVersion: number
  position: [number, number]
  parameters: Record<string, unknown>
  resolvedCard?: { slug: string; model_ref: string } | null
}

export type EdgeKind = 'flow' | 'reject' | 'approve' | 'trigger'

export interface WorkflowDoc {
  name: string
  description?: string
  nodes: WorkflowNodeDoc[]
  connections: Record<string, Record<string, ({ node: string; type?: string; index?: number }[] | null)[]>>
  settings?: Record<string, unknown>
  // Derived by the workflow GET endpoint; not persisted in either document.
  edgeKinds?: Record<string, Record<string, { kind: EdgeKind; label: string | null }>>
  issues?: string[]
}

type ArPillar = 'arbp' | 'coe' | 'services'
type ArRole = ArPillar | 'human' | 'system'
type ArNote = { role: ArRole; text: string }

export interface ArSession {
  id: string
  goal: string
  name: string
  /** 这一轮用的三支柱配置版本（每轮开始时取当前启用的版本） */
  configVersion: number
  revision: number
  version: number
  confirmedVersion: number | null
  status: 'idle' | 'running' | 'waiting' | 'ready' | 'failed' | 'opened'
  round: number
  doc: WorkflowDoc
  messages: ArNote[]
  /** raisedBy：哪几根支柱都提过这个问题（第一个是提出者）；旧会话没有这个字段 */
  questions: { id: string; text: string; recommendation: string; impact: string; role: ArPillar; dependsOn: string[]; raisedBy?: ArPillar[] }[]
  decisions: { id: string; text: string; answer: string; role: ArRole; round: number }[]
  issues: string[]
  designIssues?: string[]
  diagnosis: ArNote[]
  opened: string | null
}

/** 开一场建线讨论只说目标：三支柱用实例里已启用的配置，不再由会话选模型 */
export type ArCreate = Pick<ArSession, 'goal' | 'name'>
export type ArAction =
  | { action: 'round' | 'diagnose' | 'confirm' | 'open' }
  | { action: 'answer'; answers: Record<string, string> }
  | { action: 'save'; doc: WorkflowDoc }
  | { action: 'reopen'; questionId: string }

export const getArSessions = (signal?: AbortSignal) => j<{ sessions: ArSession[] }>('/api/ar', { signal })

export const createArSession = (input: ArCreate) => j<{ session: ArSession }>('/api/ar', {
  method: 'POST',
  body: JSON.stringify(input),
})

export const actOnArSession = (session: ArSession, payload: ArAction) => j<{ session: ArSession }>(`/api/ar/${encodeURIComponent(session.id)}`, {
  method: 'POST',
  body: JSON.stringify({ ...payload, revision: session.revision }),
})

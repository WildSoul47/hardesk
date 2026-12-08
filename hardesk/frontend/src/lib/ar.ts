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
  modelRef: string
  revision: number
  version: number
  confirmedVersion: number | null
  status: 'idle' | 'running' | 'waiting' | 'ready' | 'failed' | 'opened'
  round: number
  doc: WorkflowDoc
  messages: ArNote[]
  questions: { id: string; text: string; recommendation: string; impact: string; role: ArPillar; dependsOn: string[] }[]
  decisions: { id: string; text: string; answer: string; role: ArRole; round: number }[]
  issues: string[]
  designIssues?: string[]
  diagnosis: ArNote[]
  opened: string | null
}

export type ArCreate = Pick<ArSession, 'goal' | 'name' | 'modelRef'>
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

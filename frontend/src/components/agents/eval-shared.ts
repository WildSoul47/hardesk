// 评测面板的类型与纯助手（丁档，2026-12-22）。
// jsonb 里的运行结果/汇总/评分者结论，tRPC 推不出来（列是 unknown[]）：这里的视图类型与 backend/evals.ts 的
// EvalCaseResult/EvalSummary/EvalJudgeResult 同一形状（同一仓库产出，漂移会在界面上肉眼暴露；主会话集成后可把
// project-schema 的列 $type 收紧，让 Outputs 直接带上形状）。纯函数，无组件——组件在 eval-view.tsx。
import type { AgentDefinition } from '@shared/schemas/agentDef'
import type { AgentPatchInput } from '@shared/schemas/agentDefinition'
import type { Outputs } from '@/lib/trpc'

export type EvalSetView = Outputs['evalSets']['sets'][number]
export type EvalRunView = Outputs['evalRunGet']['run']
export type EvalRunListRow = Outputs['evalRunList']['runs'][number]

/** 一条用例的逐条结果（backend/evals.ts 的 EvalCaseResult 存在 results jsonb 里） */
export interface EvalCaseResultView {
  caseId: string
  query: string
  expectedAnswer?: string
  response: string
  toolTrace: string[]
  checks: { answer?: boolean; trace?: boolean }
  judge?: {
    rules: Array<{ rule: string; passed: boolean; note?: string }>
    score: number
    dimensions: Record<string, number>
    note?: string
    error?: string
  }
  passed: boolean | null
  score: number | null
  sessionId: string
  usage: { input: number; output: number }
  error?: string
}

/** 一轮运行的汇总（summary jsonb；自迭代并进 iteration 键） */
export interface EvalSummaryView {
  n: number
  passed: number
  failed: number
  unjudged: number
  passRate: number
  meanScore: number
  dimensions: Record<string, number>
  usage: { input: number; output: number }
  iteration?: { proposal?: { rationale: string; system: string }; compare?: unknown; skipped?: string }
}

export const resultsOf = (run: { results: unknown[] }): EvalCaseResultView[] => run.results as EvalCaseResultView[]
export const summaryOf = (run: { summary: unknown }): EvalSummaryView | null => (run.summary ?? null) as EvalSummaryView | null

export function fmtPct(v: number): string {
  return `${Math.round(v * 100)}%`
}

/** 候选/草稿定义 → agentsSave 的补丁（与 Agent 页同款：id/version 不进补丁——version 是库管的，id 另传）。
 *  应用候选=以候选定义全量替换（system 之外的字段本来就是基线的），expectedVersion 由调用方带候选基于的那一版。 */
export function patchOfAgent(d: AgentDefinition): AgentPatchInput {
  const { version: _version, id, ...rest } = d
  return {
    ...rest,
    id,
    metadata: rest.metadata as AgentPatchInput['metadata'],
    tools: rest.tools as AgentPatchInput['tools'],
    model: {
      id: rest.model.id,
      ...(rest.model.effort !== undefined ? { effort: rest.model.effort } : {}),
      params: rest.model.params as NonNullable<AgentPatchInput['model']>['params'],
    },
  }
}

export function fmtScore(v: number): string {
  return v.toFixed(2)
}

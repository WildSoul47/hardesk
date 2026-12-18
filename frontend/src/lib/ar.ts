// AR 三支柱会话的数据面（tRPC：arList / arCreate / arAct）。错误经 toApiError 转成 ApiError（保留 code/status）。
import { toApiError } from '@/lib/api'
import { trpc, type Outputs } from '@/lib/trpc'

/** 连线目标（本地草稿允许缺 type/index——引擎与校验器按 main/0 补齐） */
export type ConnTarget = { node: string; type?: string; index?: number }

type WorkflowApi = Outputs['workflow']
/** 工作流文档（GET 派生字段 edgeKinds/issues 不在文件里——新建草稿没有，故为可选；connections 用宽松的 ConnTarget） */
export type WorkflowDoc = Omit<WorkflowApi, 'edgeKinds' | 'issues' | 'connections'> & {
  connections: Record<string, Record<string, (ConnTarget[] | null)[]>>
  edgeKinds?: WorkflowApi['edgeKinds']
  issues?: string[]
}
export type WorkflowNodeDoc = WorkflowDoc['nodes'][number]

/** 前端只认已接线的四种边类型（escalate/delegate 未接线；后端派生表已把未接线/未知类型按传递回退） */
export type EdgeKind = 'flow' | 'reject' | 'approve' | 'trigger'

export type ArSession = Outputs['arList']['sessions'][number]

/** 开一场建线讨论只说目标：三支柱用实例里已启用的配置，不再由会话选模型 */
export type ArCreate = Pick<ArSession, 'goal' | 'name'>
export type ArAction =
  | { action: 'round' | 'diagnose' | 'confirm' | 'open' }
  | { action: 'answer'; answers: Record<string, string> }
  | { action: 'save'; doc: WorkflowDoc }
  | { action: 'reopen'; questionId: string }

export const getArSessions = async (signal?: AbortSignal) => {
  try {
    return await trpc.arList.query(undefined, { signal })
  } catch (e) {
    throw toApiError(e)
  }
}

export const createArSession = async (input: ArCreate) => {
  try {
    return await trpc.arCreate.mutate({ input })
  } catch (e) {
    throw toApiError(e)
  }
}

export const actOnArSession = async (session: ArSession, payload: ArAction) => {
  try {
    return await trpc.arAct.mutate({ id: session.id, input: { ...payload, revision: session.revision } })
  } catch (e) {
    throw toApiError(e)
  }
}

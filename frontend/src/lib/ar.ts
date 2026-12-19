// AR 三支柱会话的数据面（tRPC：arList / arCreate / arAct）。错误经 toApiError 转成 ApiError（保留 code/status）。
import { WIRED_KINDS, type EdgeKinds, type WorkflowConnection, type WorkflowDoc as WorkflowFile, type WorkflowNode } from '@shared/schemas/workflow'
import { toApiError } from '@/lib/api'
import { trpc, type Inputs, type Outputs } from '@/lib/trpc'

/** 连线目标（本地草稿允许缺 type/index——引擎与校验器按 main/0 补齐） */
export type ConnTarget = Omit<WorkflowConnection, 'type' | 'index'> & Partial<Pick<WorkflowConnection, 'type' | 'index'>>

/** GET 视图在每个节点上附带的派生字段（解析好的挂卡），文件里没有——所以可选 */
type WorkflowApi = Outputs['workflow']
export type WorkflowNodeDoc = WorkflowNode & { resolvedCard?: WorkflowApi['nodes'][number]['resolvedCard'] }

/** 工作流文档：文件形状以 shared 的合同为准。GET 派生字段 edgeKinds/issues 不在文件里——新建草稿没有，故为可选；
 *  connections 用宽松的 ConnTarget */
export type WorkflowDoc = Omit<WorkflowFile, 'connections' | 'nodes'> & {
  nodes: WorkflowNodeDoc[]
  connections: Record<string, Record<string, (ConnTarget[] | null)[]>>
  edgeKinds?: EdgeKinds
  issues?: string[]
}

/** 画布只认已接线的四种边类型（与引擎同一份常量；派生表已把未接线/未知类型按传递回退） */
export type EdgeKind = (typeof WIRED_KINDS)[number]

export type ArSession = Outputs['arList']['sessions'][number]

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

/** 开一场建线讨论只说目标：三支柱用实例里已启用的配置，不再由会话选模型。
 *  形状经 tRPC 入参推导（规则在 shared/schemas/ar.ts），不再手抄。 */
export type ArCreate = Inputs['arCreate']['input']

/** 建线讨论里的一步动作。revision 不在这里：发送时由 actOnArSession 并入（服务端拿它判过期） */
export type ArAction = DistributiveOmit<Inputs['arAct']['input'], 'revision'>
/** 「保存草稿」动作里的整份文档（连线目标是补齐了 type / index 的完整形状，见画布的 toBody） */
export type ArDocument = Extract<ArAction, { action: 'save' }>['doc']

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

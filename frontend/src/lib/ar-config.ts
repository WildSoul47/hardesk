// AR 三支柱的项目级配置（tRPC：arConfig / arConfigDraft / arConfigCheck / arConfigEnable）。
// 形状从路由器推导（Outputs），不再手抄后端接口；错误经 toApiError 转 ApiError（保留 status/code）。
// 支柱模型从本项目自己的供应商清单里选（模型设置页维护），实例级供应商登记已随项目化删除。
import { toApiError } from '@/lib/api'
import { trpc, type Outputs } from '@/lib/trpc'

type ArConfigApi = Outputs['arConfig']
/** 三根支柱的名字：从配置状态的 checks 推导（它的键就是角色名），不再手抄一份 */
export type ArConfigRole = keyof ArConfigApi['state']['checks']
/** 界面上的固定顺序 */
export const AR_CONFIG_ROLES: ArConfigRole[] = ['arbp', 'coe', 'services']
export type ArConfigResponse = ArConfigApi
export type ArConfigState = ArConfigApi['state']
export type ArPillarSet = NonNullable<ArConfigState['draft']>
export type ArPillarConfig = ArPillarSet[ArConfigRole]
export type ArEnabled = NonNullable<ArConfigState['enabled']>
export type ArPillarCheck = NonNullable<ArConfigState['checks'][ArConfigRole]>
export type ArReadiness = ArConfigApi['readiness']
export type ArProblem = Extract<ArReadiness, { ready: false }>['problems'][number]
/** 模型下拉的一项：值=模型名，标签=「模型 (供应商)」（本项目供应商清单去重后的结果） */
export type ArModelOption = { value: string; label: string }

export const saveArDraft = async (config: ArPillarSet, revision: number) => {
  try {
    return await trpc.arConfigDraft.mutate({ config, revision })
  } catch (e) {
    throw toApiError(e)
  }
}

export const checkArPillar = async (role: ArConfigRole) => {
  try {
    return await trpc.arConfigCheck.mutate({ role })
  } catch (e) {
    throw toApiError(e)
  }
}

export const enableArConfig = async (revision: number) => {
  try {
    return await trpc.arConfigEnable.mutate({ revision })
  } catch (e) {
    throw toApiError(e)
  }
}

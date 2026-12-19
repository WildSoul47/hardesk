// AR 三支柱的实例级配置（tRPC：arConfig / arConfigDraft / arConfigCheck / arConfigEnable / arProvider*）。
// 形状从路由器推导（Outputs），不再手抄后端接口；错误经 toApiError 转 ApiError（保留 status/code）。
import type { z } from 'zod'
import { toApiError } from '@/lib/api'
import { trpc, type Outputs } from '@/lib/trpc'
import type { providerInputSchema, providerModelsSchema } from '@shared/schemas/provider'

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
export type ArProviderView = ArConfigApi['providers'][number]
export type ArReadiness = ArConfigApi['readiness']
export type ArProblem = Extract<ArReadiness, { ready: false }>['problems'][number]
export type ArProbeResult = Outputs['arProviderProbe']
/** 提交的供应商入参：形状取自 shared 的 schema（后端校验用同一份）；apiKey 只在本次请求里带着 */
export type ArProviderInput = z.infer<typeof providerInputSchema> & { models: z.infer<typeof providerModelsSchema>; apiKey?: string }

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

export const saveArProvider = async (input: ArProviderInput) => {
  try {
    return await trpc.arProviderUpsert.mutate({ body: input })
  } catch (e) {
    throw toApiError(e)
  }
}

export const deleteArProvider = async (name: string) => {
  try {
    return await trpc.arProviderDelete.mutate({ name })
  } catch (e) {
    throw toApiError(e)
  }
}

/** 先测后存：未保存的供应商须同时给地址与明文 key；已存的只给名字=用已存的 key 测已存的地址 */
export const probeArProvider = async (input: { name?: string; baseURL?: string; apiKey?: string }) => {
  try {
    return await trpc.arProviderProbe.mutate({ body: input })
  } catch (e) {
    throw toApiError(e)
  }
}

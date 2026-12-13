// AR 三支柱的实例级配置：整个 Hardesk 实例一套，所有项目共用（后端 backend/ar-config.ts 的前端形状）。
import { j } from '@/lib/api'

export type ArConfigRole = 'arbp' | 'coe' | 'services'
export const AR_CONFIG_ROLES: ArConfigRole[] = ['arbp', 'coe', 'services']

/** 每根支柱：执行器（首版只有 Pi）+ 模型 + 可选的职责说明（缺省用内置文案） */
export interface ArPillarConfig {
  harness: 'pi'
  modelRef: string
  responsibility?: string
  /** 思考档位（如 'low'）：这根支柱自己选的；没有＝执行器缺省 */
  thinking?: string
}
export type ArPillarSet = Record<ArConfigRole, ArPillarConfig>
export interface ArEnabled {
  version: number
  pillars: ArPillarSet
  verifiedAt: string
  verifiedBy: string
}
/** 一次验证的结果；hash 绑定被验证的那份草稿 */
export interface ArPillarCheck {
  hash: string
  at: string
  by: string
  ok: boolean
  message: string
}
export interface ArConfigState {
  revision: number
  draft: ArPillarSet | null
  enabled: ArEnabled | null
  checks: Partial<Record<ArConfigRole, ArPillarCheck>>
}
export interface ArProviderView {
  name: string
  baseURL: string
  models: string[]
  apiKeyEnv: string
  keyConfigured: boolean
  keySource: 'file' | 'env' | 'none'
  keyMasked: string | null
}
export interface ArProblem {
  role?: ArConfigRole
  text: string
}
export type ArReadiness = { ready: true; version: number } | { ready: false; problems: ArProblem[] }
export interface ArConfigResponse {
  state: ArConfigState
  providers: ArProviderView[]
  /** 内置的职责说明：界面据此预填，并提供「恢复默认」 */
  responsibilities: Record<ArConfigRole, string>
  readiness: ArReadiness
}
export interface ArProbeResult {
  status: 'connected' | 'auth_error' | 'unreachable'
  models?: string[]
  detail?: string
}
export type ArProviderInput = { name: string; baseURL: string; models: string[]; apiKey?: string }

export const arConfigQuery = {
  queryKey: ['ar-config'] as const,
  queryFn: ({ signal }: { signal: AbortSignal }) => j<ArConfigResponse>('/api/ar-config', { signal }),
}

export const saveArDraft = (config: ArPillarSet, revision: number) =>
  j<{ state: ArConfigState }>('/api/ar-config/draft', { method: 'PUT', body: JSON.stringify({ config, revision }) })

export const checkArPillar = (role: ArConfigRole) =>
  j<{ ok: boolean; message: string; revision: number }>('/api/ar-config/check', { method: 'POST', body: JSON.stringify({ role }) })

export const enableArConfig = (revision: number) =>
  j<{ state: ArConfigState; readiness: ArReadiness }>('/api/ar-config/enable', { method: 'POST', body: JSON.stringify({ revision }) })

export const saveArProvider = (input: ArProviderInput) =>
  j<{ provider: ArProviderView }>('/api/ar-providers', { method: 'POST', body: JSON.stringify(input) })

export const deleteArProvider = (name: string) =>
  j<{ ok: true }>(`/api/ar-providers/${encodeURIComponent(name)}`, { method: 'DELETE' })

/** 先测后存：未保存的供应商须同时给地址与明文 key；已存的只给名字=用已存的 key 测已存的地址 */
export const probeArProvider = (input: { name?: string; baseURL?: string; apiKey?: string }) =>
  j<ArProbeResult>('/api/ar-providers/probe', { method: 'POST', body: JSON.stringify(input) })

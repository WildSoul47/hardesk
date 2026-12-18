// 军团卡片的唯一保存产道（批 D 起军团弹窗与画布抽屉共用）：读 config →
// 改 agents[slug] 那一项 → putConfig 全链校验后生效。不另开第二条写路径。
import { trpc } from '@/lib/trpc'
import type {
  AgentCardDecl, AgentEditPayload, AgentProps, SaveConfigResponse,
} from './types'

export async function saveAgentCard(payload: AgentEditPayload, notFoundMessage: string): Promise<SaveConfigResponse> {
  const { config } = await trpc.config.query()
  const agents = [...(config.agents ?? [])] as AgentCardDecl[]
  const idx = agents.findIndex(a => a.slug === payload.slug)
  if (idx === -1) throw new Error(notFoundMessage)

  // 构建 props（空=不写，保持缺省）
  const props: AgentProps = {}
  if (payload.systemPrompt.trim()) props.systemPrompt = payload.systemPrompt.trim()
  if (payload.thinking) props.thinking = payload.thinking
  if (payload.params.trim() && payload.params.trim() !== '{}') {
    try {
      props.params = JSON.parse(payload.params) as Record<string, unknown>
    } catch {
      /* 忽略坏 JSON */
    }
  }
  if (payload.maxCredits !== null) props.maxCredits = payload.maxCredits
  if (payload.maxRetries !== null) props.maxRetries = payload.maxRetries

  agents[idx] = {
    ...agents[idx],
    name: payload.name,
    role: payload.role,
    modelRef: payload.modelRef,
    harness: payload.harness,
    mode: payload.mode === 'auto' ? undefined : (payload.mode as AgentCardDecl['mode']),
    description: payload.description || undefined,
    skills: payload.skills
      .filter(s => s.identifier)
      .map(s => (s.mode === 'pinned' ? s.identifier : { identifier: s.identifier, mode: s.mode })),
    mcps: payload.mcps.length ? payload.mcps : undefined,
    props: Object.keys(props).length ? props : undefined,
  }
  config.agents = agents
  return trpc.putConfig.mutate({ config })
}

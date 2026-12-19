// 军团卡片的唯一保存产道（批 D 起军团弹窗与画布抽屉共用）：读 config →
// 改 agents[slug] 那一项 → putConfig 全链校验后生效。不另开第二条写路径。
import { trpc } from '@/lib/trpc'
import type {
  AgentCardDecl, AgentEditPayload, AgentProps, SaveConfigResponse,
} from './types'

export async function saveAgentCard(payload: AgentEditPayload, notFoundMessage: string): Promise<SaveConfigResponse> {
  const { config } = await trpc.config.query()
  const agents = [...(config.agents ?? [])]
  const idx = agents.findIndex(a => a.slug === payload.slug)
  if (idx === -1) throw new Error(notFoundMessage)

  // 构建 props（空=不写，保持缺省）。运行上限聚成一项 limits；这份表单早期写的平铺 maxCredits / maxRetries 不再写出去
  const props: AgentProps = {}
  if (payload.systemPrompt.trim()) props.systemPrompt = payload.systemPrompt.trim()
  if (payload.thinking) props.thinking = payload.thinking
  if (payload.params.trim() && payload.params.trim() !== '{}') {
    try {
      props.params = JSON.parse(payload.params) as AgentProps['params']
    } catch {
      /* 忽略坏 JSON */
    }
  }
  if (payload.maxCredits !== null || payload.maxRetries !== null) {
    props.limits = {
      ...(payload.maxCredits !== null ? { maxCredits: payload.maxCredits } : {}),
      ...(payload.maxRetries !== null ? { maxRetries: payload.maxRetries } : {}),
    }
  }

  // 表单管的那几项先从旧卡上摘掉再按表单重写：切回「自主」要删掉 mode，清空的描述/MCP/props 也不留键。
  // 不写 undefined——配置是 JSON，没有这个值；带了 undefined 的键过不了配置 schema。
  const kept = { ...agents[idx] }
  delete kept.mode
  delete kept.description
  delete kept.mcps
  delete kept.props
  agents[idx] = {
    ...kept,
    slug: agents[idx].slug,
    name: payload.name,
    role: payload.role,
    modelRef: payload.modelRef,
    harness: payload.harness,
    ...(payload.mode !== 'auto' ? { mode: payload.mode as Extract<AgentCardDecl['mode'], string> } : {}),
    ...(payload.description ? { description: payload.description } : {}),
    skills: payload.skills
      .filter(s => s.identifier)
      .map(s => (s.mode === 'pinned' ? s.identifier : { identifier: s.identifier, mode: s.mode })),
    ...(payload.mcps.length ? { mcps: payload.mcps } : {}),
    ...(Object.keys(props).length ? { props } : {}),
  }
  config.agents = agents
  return trpc.putConfig.mutate({ config })
}

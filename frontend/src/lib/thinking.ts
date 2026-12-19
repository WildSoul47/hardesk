// 思考强度：档位在模型设置里按模型声明，每个 Agent（卡片／管线节点／AR 支柱）自己选。
// 档位常量与类型取自 shared/schemas/thinking（后端校验用同一份），前端不再抄一遍。
import { THINKING_LEVELS, type ModelThinking, type ThinkingLevel } from '@shared/schemas/thinking'

export { THINKING_LEVELS, type ModelThinking, type ThinkingLevel }

/** 下拉里「没选档位」那一项的值（空串不能当 SelectItem 的 value） */
export const THINKING_INHERIT = '__inherit__'

/** Pi 各供应商声明的档位摊平成「模型 → 档位」；没声明的模型不出现在结果里 */
export function modelThinkingOf(
  harnesses: { name: string; providers?: { models?: string[]; thinking?: ModelThinking }[] }[] | undefined,
): ModelThinking {
  const out: ModelThinking = {}
  for (const h of harnesses ?? []) {
    if (h.name !== 'pi') continue
    for (const p of h.providers ?? []) {
      for (const m of p.models ?? []) {
        const levels = p.thinking?.[m]
        if (levels?.length) out[m] = levels
      }
    }
  }
  return out
}

/** 一个模型可选的档位：声明了的照声明；没声明的放开 Pi 的全部档位。卡上现选的那个值永远保留在选项里，不让人看着空白 */
export function thinkingChoices(declared: ModelThinking, model: string, current?: string): string[] {
  // 现选的值可能是旧配置里留下的、不在档位表里的字符串：选项按字符串数组算，原样保留它
  const base: string[] = declared[model]?.length ? [...declared[model]] : [...THINKING_LEVELS]
  return current && !base.includes(current) ? [current, ...base] : base
}

// 思考强度（2026-12-13）：档位在模型设置里按模型声明，每个 Agent（卡片／管线节点／AR 支柱）自己选。
// 批 8 起档位定义与「模型／供应商声明档位」的 Zod schema 在仓库根 shared/schemas/thinking.ts（前端用同一份）；
// 本模块只留解析的出口与围绕配置的判定，不依赖任何其它模块——模型设置、卡片编辑、运行器、AR 都从这里取。
import { formatZodError } from '../shared/schemas/format.js';
import { THINKING_LEVELS, isThinkingLevel, modelLevelsSchema, providerThinkingSchema, type ModelThinking, type ThinkingLevel } from '../shared/schemas/thinking.js';

export { THINKING_LEVELS, isThinkingLevel, type ModelThinking, type ThinkingLevel };

/** 一个模型声明的思考档位（规则在 shared 的 schema）；不通过=人话，一次列全 */
export function parseModelLevels(raw: unknown, at: string): { ok: true; levels: ThinkingLevel[] } | { ok: false; error: string } {
  const parsed = modelLevelsSchema.safeParse(raw);
  return parsed.success ? { ok: true, levels: parsed.data } : { ok: false, error: formatZodError(parsed.error, { root: at }).error };
}

/** 供应商配置里的 thinking 段：{ "<模型 id>": ["low","high","max"] }。键必须是该供应商已列出的模型。 */
export function parseProviderThinking(raw: unknown, models: string[]): { ok: true; thinking: ModelThinking } | { ok: false; error: string } {
  const parsed = providerThinkingSchema(models).safeParse(raw);
  return parsed.success ? { ok: true, thinking: parsed.data } : { ok: false, error: formatZodError(parsed.error, { root: 'thinking' }).error };
}

/** 在一组供应商里找拥有这个模型的供应商，返回它声明的档位；没声明或找不到供应商＝null */
export function declaredLevels(providers: Record<string, { models: string[]; thinking?: ModelThinking }>, model: string): ThinkingLevel[] | null {
  for (const pc of Object.values(providers)) {
    if (pc.models.includes(model)) return pc.thinking?.[model] ?? null;
  }
  return null;
}

/** 某个 Agent 选的档位合不合法：必须是 Pi 认的档位；模型声明了档位时还必须在其中。
 *  模型找不到供应商时不加限制（各入口另有「模型要绑供应商」的检查）。 */
export function checkAgentThinking(thinking: unknown, providers: Record<string, { models: string[]; thinking?: ModelThinking }>, model: string, at: string): string | null {
  if (thinking === undefined || thinking === null || thinking === '') return null; // 没选＝沿用 Pi 的缺省
  if (!isThinkingLevel(thinking)) return `${at}「${String(thinking)}」不是思考档位（可选：${THINKING_LEVELS.join('、')}）`;
  const levels = declaredLevels(providers, model);
  if (levels && !levels.includes(thinking)) return `${at}「${thinking}」不在模型「${model}」声明的档位里（${levels.join('、')}）`;
  return null;
}

/** 给 Pi 的每轮模型配置用：Pi 的档位 → 供应商收到的值（OpenAI 兼容接口即 reasoning_effort）。
 *  GLM 这类 1:1 认 low／high／max；关思考按 OpenAI 惯例发 none。模型没声明时全档位 1:1。 */
export function thinkingLevelMap(levels: ThinkingLevel[] | null): Record<string, string> {
  const source = levels ?? [...THINKING_LEVELS];
  return Object.fromEntries(source.map((l) => [l, l === 'off' ? 'none' : l]));
}

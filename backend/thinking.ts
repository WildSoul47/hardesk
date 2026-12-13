// 思考强度（2026-12-13）：档位在模型设置里按模型声明，每个 Agent（卡片／管线节点／AR 支柱）自己选。
// 本模块只放档位的定义和校验，不依赖任何其它模块——模型设置、卡片编辑、运行器、AR 都从这里取。

/** Pi 公开命令行 `--thinking` 的取值，由低到高。不同模型支持的子集不同，由管理员在模型设置里声明。 */
export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === 'string' && (THINKING_LEVELS as readonly string[]).includes(value);
}

/** 一个模型声明的思考档位：非空、不重复；数组是有序的，第一个是该模型的缺省档 */
export function parseModelLevels(raw: unknown, at: string): { ok: true; levels: ThinkingLevel[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) return { ok: false, error: `${at} 须为档位数组，如 ["low","high","max"]` };
  if (raw.length === 0) return { ok: false, error: `${at} 至少声明一个档位` };
  const levels: ThinkingLevel[] = [];
  for (const [i, x] of raw.entries()) {
    if (!isThinkingLevel(x)) return { ok: false, error: `${at}[${i}]「${String(x)}」不是思考档位（可选：${THINKING_LEVELS.join('、')}）` };
    if (levels.includes(x)) return { ok: false, error: `${at}[${i}]「${x}」重复了` };
    levels.push(x);
  }
  return { ok: true, levels };
}

/** 供应商配置里的 thinking 段：{ "<模型 id>": ["low","high","max"] }。键必须是该供应商已列出的模型。 */
export type ModelThinking = Record<string, ThinkingLevel[]>;

export function parseProviderThinking(raw: unknown, models: string[]): { ok: true; thinking: ModelThinking } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, thinking: {} };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'thinking 须为对象：{ "<模型 id>": ["low","high"] }' };
  const thinking: ModelThinking = {};
  for (const [model, levels] of Object.entries(raw as Record<string, unknown>)) {
    if (!models.includes(model)) return { ok: false, error: `thinking 里的「${model}」不在该供应商的模型列表中` };
    const parsed = parseModelLevels(levels, `thinking.${model}`);
    if (!parsed.ok) return parsed;
    thinking[model] = parsed.levels;
  }
  return { ok: true, thinking };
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

// 思考强度（2026-12-13；批 8 起放仓库根 shared/，前后端共用）：档位定义，以及模型／供应商声明档位的 Zod schema。
// 档位在模型设置里按模型声明，每个 Agent（卡片／管线节点／AR 支柱）自己选。
// 约束同 shared/schemas/common.ts：只依赖 zod 与 shared/ 内部的相对路径，不碰 Node 与浏览器 API。
import { z } from 'zod';

/** Pi 公开命令行 `--thinking` 的取值，由低到高。不同模型支持的子集不同，由管理员在模型设置里声明。 */
export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === 'string' && (THINKING_LEVELS as readonly string[]).includes(value);
}

const notALevel = (value: unknown): string => `「${String(value)}」不是思考档位（可选：${THINKING_LEVELS.join('、')}）`;

/** 一个模型声明的思考档位：非空、不重复；数组是有序的，第一个是该模型的缺省档 */
export const modelLevelsSchema = z.array(
  z.enum(THINKING_LEVELS, { error: (issue) => notALevel(issue.input) }),
  { error: '须为档位数组，如 ["low","high","max"]' },
).min(1, '至少声明一个档位').superRefine((levels, ctx) => {
  const seen = new Set<string>();
  levels.forEach((level, i) => {
    if (!isThinkingLevel(level)) return; // 不是档位的另有指路，这里不把它报成重复
    if (seen.has(level)) ctx.addIssue({ code: 'custom', path: [i], message: `「${level}」重复了` });
    seen.add(level);
  });
});

/** 供应商配置里的 thinking 段：{ "<模型 id>": ["low","high","max"] }。键必须是该供应商已列出的模型；没给＝空 */
export type ModelThinking = Record<string, ThinkingLevel[]>;
export function providerThinkingSchema(models: readonly string[]): z.ZodType<ModelThinking> {
  return z.preprocess(
    (value) => (value === undefined || value === null ? {} : value),
    z.record(z.string(), modelLevelsSchema, { error: 'thinking 须为对象：{ "<模型 id>": ["low","high"] }' })
      .superRefine((thinking, ctx) => {
        for (const model of Object.keys(thinking)) {
          if (!models.includes(model)) ctx.addIssue({ code: 'custom', path: [model], message: '不在该供应商的模型列表中' });
        }
      }),
  );
}

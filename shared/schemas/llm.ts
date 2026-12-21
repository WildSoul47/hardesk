// LLM 与子进程输出的形状（Zod schema）：这些输出不可靠，schema 只管「认出来」——
// 字段类型不对的当没给（可选字符串、可选数组），条目由调用方逐条过 schema 后丢弃不合规范的。
// 文本本身（围栏代码块、括号配平的 JSON 对象、NDJSON 逐行）仍由调用方解析，这里只管解析出来的对象。
// 约束同 shared/schemas/common.ts：只依赖 zod 与 shared/ 内部的相对路径，不碰 Node 与浏览器 API。
import { z } from 'zod';

/** 字段是字符串才要，否则当没给。必须标 optional：键缺失时 schema 拿到的是 undefined，转换结果也是
 *  undefined——对象里的必填键不允许值是 undefined，不标 optional 整份会被判不合格（Zod 4 实测） */
const optionalString = z.unknown().transform((value) => (typeof value === 'string' ? value : undefined)).optional();

/** 用量：pi 两代字段名（input/output 与 inputTokens/outputTokens）取第一个给了的，驼峰的是 zcode 的 */
const usageSchema = z.object({
  input: z.unknown().optional(), inputTokens: z.unknown().optional(),
  output: z.unknown().optional(), outputTokens: z.unknown().optional(),
}).passthrough().nullish();

/** 用量的一个数：取第一个给了的（null 与 undefined 都算没给）；都没给=0 */
export function tokenCount(...values: unknown[]): number {
  return Number(values.find((value) => value !== undefined && value !== null) ?? 0);
}

// —— pi 的 NDJSON 事件流（--mode json）——
const textBlockSchema = z.object({ type: z.literal('text'), text: z.string() }).passthrough();

/** 一段回复里的文本块拼成的正文（非文本块跳过，块与块之间换行） */
export function textOf(blocks: readonly unknown[] | null | undefined): string {
  return (blocks ?? []).flatMap((block) => {
    const parsed = textBlockSchema.safeParse(block);
    return parsed.success ? [parsed.data.text] : [];
  }).join('\n').trim();
}

/** pi 事件里带最终回复的两种：message_end / turn_end，且 message.role 是 assistant */
export const piAssistantMessageSchema = z.object({
  role: z.literal('assistant'),
  content: z.array(z.unknown()).nullish(),
  usage: usageSchema,
}).passthrough();
export const piAssistantEventSchema = z.object({
  type: z.enum(['message_end', 'turn_end']),
  message: piAssistantMessageSchema,
}).passthrough();

/** 兜底：输出被截断成多行 JSON 时，最后一段里直接的文本（text / content / response 三选一） */
export const piTailDocSchema = z.object({
  text: optionalString, content: optionalString, response: optionalString, usage: usageSchema,
}).passthrough();

// —— Agent 的交付块（```hardesk-deliver 或等价的裸 JSON 对象）——
/** 交付的一份产物：名称必填；正文可选；文件清单里只留字符串项 */
export const deliveredArtifactSchema = z.object({
  name: z.string().trim().min(1),
  content: z.string().optional(),
  files: z.array(z.unknown()).transform((files) => files.filter((file): file is string => typeof file === 'string')).optional(),
});
export type DeliveredArtifact = z.infer<typeof deliveredArtifactSchema>;

/** 交付对象：{"outlet","summary","artifacts":[…]} 或 {"ask":"要问人的问题"}，或 {"ask_tool":"工具名","reason":"为什么需要"}
 *  （申请使用一个没放行的工具——人批准后这一步重跑），或 {"custom_tool":"工具名","input":{…}}
 *  （发起一次自定义工具调用——人执行后把结果回传，这一步带着结果重跑）。容错：类型不对的字段当没给。 */
export const deliverDocSchema = z.object({
  ask: optionalString,
  ask_tool: optionalString,
  reason: optionalString,
  custom_tool: optionalString,
  input: z.unknown().transform((value) => (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined)).optional(),
  outlet: optionalString,
  summary: optionalString,
  artifacts: z.unknown().transform((value) => (Array.isArray(value) ? value : undefined)).optional(),
}).passthrough();

// —— 评审与整合的判定书 ——
/** 评审判定：passed 必须是布尔，否则不出业务判定；comments 与 score 可选（score 夹到 1–5） */
export const reviewVerdictDocSchema = z.object({
  passed: z.boolean(),
  comments: optionalString,
  score: z.unknown().optional(),
}).passthrough();

/** 整合判定书：降级语义由调用方掌握（union/pick 缺论证即 escalate），这里只把字段读成形 */
export const integrationVerdictDocSchema = z.object({
  strategy: optionalString,
  intents: z.object({ base: optionalString, branch: optionalString }).nullish().catch(null), // 不是对象就当没给
  safety: optionalString,
  verification: optionalString,
  resolution: optionalString,
}).passthrough();

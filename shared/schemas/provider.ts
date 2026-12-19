// 模型供应商的入参（OpenAI 兼容轨）：provider id、baseURL、模型列表的 Zod schema 与相关常量。
// 项目级供应商（harness/provider-config.ts）与实例级供应商（ar-config.ts）共用同一套规则。
// 约束同 shared/schemas/common.ts：只依赖 zod 与 shared/ 内部的相对路径，不碰 Node 与浏览器 API。
import { z } from 'zod';

/** provider id：字母/数字开头的字母、数字、.、-、_，至多 64 字符。Pi 只把 provider id 当 Map 键（点号无碍） */
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const RESERVED_NAMES = new Set(['__proto__', 'prototype', 'constructor']);
/** Bearer token 形状：可见 ASCII、无空白/控制字符（换行会砸 authorization 头） */
export const API_KEY_RE = /^[\x21-\x7e]+$/;
export const MAX_KEY_LEN = 4096;
export const MAX_MODELS = 200;

// Zod 4 的自定义报错函数收到的是「问题对象」，字段值在 issue.input 上（不是函数的第一个参数就是值）。
export const providerNameSchema = z.string({ error: 'body 缺 name（provider id）' }).trim().min(1, 'body 缺 name（provider id）')
  .refine((name) => NAME_RE.test(name) && !RESERVED_NAMES.has(name),
    { error: (issue) => `provider name 只认字母/数字开头的字母、数字、.、-、_（≤64 字符，收到 ${JSON.stringify(issue.input)}）` });

/** 只收 OpenAI 兼容轨的 API 根地址：runner 以 baseURL 含 /anthropic 判走 anthropic-messages——那种地址走模型设置页原有流程 */
export const providerBaseURLSchema = z.string({ error: 'body 缺 baseURL' }).trim().min(1, 'body 缺 baseURL').max(2048, 'baseURL 过长（≤2048 字符）')
  .superRefine((baseURL, ctx) => {
    const reject = (message: string) => ctx.addIssue({ code: 'custom', message });
    let url: URL;
    try { url = new URL(baseURL); } catch { return reject(`baseURL 须为完整 http(s) 地址（收到 ${JSON.stringify(baseURL)}）`); }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return reject(`baseURL 只认 http/https（收到 ${url.protocol}//）`);
    if (url.username || url.password) return reject('baseURL 不得内嵌账号密码（key 只走 apiKey 进 vault，不进配置文件）');
    if (url.search || url.hash) return reject('baseURL 不得带查询串或 #（只填 API 根地址）');
    if (baseURL.includes('/anthropic')) return reject('baseURL 含 /anthropic（Anthropic 兼容轨）——本入口只收 OpenAI 兼容地址');
    return undefined;
  });

/** 模型 id 列表：非空字符串数组；每项去首尾空白、不含空白、≤200 字符；重复的去掉（保序）；至多 MAX_MODELS 个 */
export const providerModelsSchema = z.array(
  z.string({ error: 'models 每项须为字符串（模型 id）' }).trim().min(1, 'models 含空模型 id')
    .refine((id) => !/\s/.test(id), { error: (issue) => `模型 id 不能含空白（收到 ${JSON.stringify(issue.input)}）` })
    .max(200, '模型 id 过长（≤200 字符）'),
  { error: 'models 须为数组（模型 id 列表，如 ["relay-model"]）' },
).min(1, 'models 不能为空——至少一个模型 id').max(MAX_MODELS, `models 过多（≤${MAX_MODELS}）`)
  .transform((models) => [...new Set(models)]);

/** provider id + baseURL（tRPC harnessProvidersSave 与未保存 provider 的探针共用——测什么=存什么） */
export const providerInputSchema = z.object({ name: providerNameSchema, baseURL: providerBaseURLSchema });

/** 模型供应商一步落库的 body（tRPC harnessProvidersSave 与 savePiProvider 用同一份）：
 *  provider id + baseURL + 模型列表，外加可选的明文 key（只进 vault，永不进配置文件；空串＝沿用已存的 key）
 *  与各模型的思考档位声明。档位的键须是自己的模型——这条跨字段，在 savePiProvider 里查。
 *  这一组消息自带字段名（「body 缺 name」），所以 tRPC 入参只取类型、由服务层用它校验，位置不会被带两遍。 */
export const providerSaveBodySchema = z.object({
  name: providerNameSchema,
  baseURL: providerBaseURLSchema,
  models: providerModelsSchema,
  apiKey: z.string()
    .refine((key) => key.trim() === '' || (API_KEY_RE.test(key.trim()) && key.trim().length <= MAX_KEY_LEN), { error: `apiKey 形状不合法（可见 ASCII、无空白/换行，≤${MAX_KEY_LEN} 字符）` })
    .optional(),
  thinking: z.record(z.string(), z.array(z.string())).nullish(),
}, { error: () => 'body 须为 JSON 对象 {name, baseURL, models, apiKey}' });
export type ProviderSaveBody = z.input<typeof providerSaveBodySchema>;

/** OpenAI 兼容的 /models 响应：{ data: [{ id }] }。没有字符串 id 的条目跳过 */
export const modelListSchema = z.object({
  data: z.array(z.object({ id: z.string().min(1).optional() }).nullish()),
});

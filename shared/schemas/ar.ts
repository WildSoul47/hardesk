// AR 三支柱与会话入参（routers/ar.ts 用）：会话请求体与草稿文档、三支柱配置、实例级供应商的探测体。
// 规则本体在这里——前端经 tRPC 入参推导类型，服务层用同一份 schema 校验。
// 入口是真校验还是只取类型，逐项注明：服务层已有既定整句文案的（建线、三支柱、供应商落库、MCP 核实），入口只取类型，
// 由服务层用它校验，文案不变；其余的在入口直接校验。
// 约束同 shared/schemas/common.ts：只依赖 zod 与 shared/ 内部的相对路径，不碰 Node 与浏览器 API。
import { z } from 'zod';
import { P } from './common.js';
import { isThinkingLevel } from './thinking.js';
import type { ProviderSaveBody } from './provider.js';

export const AR_ROLES = ['arbp', 'coe', 'services'] as const;
export type ArRole = (typeof AR_ROLES)[number];

// —— 会话请求体（backend/ar.ts 的校验器，从这里导入） ——

/** 一句话到一小段文字：目标、问题、决定、阻塞项 */
export const arStatementSchema = z.string().trim().min(1).max(2000);
const short = z.string().trim().min(1).max(120);
/** 节点名、连线类型名：不许撞 JavaScript 的保留属性名 */
export const arKeySchema = short.refine((s) => !['__proto__', 'constructor', 'prototype'].includes(s));
const parameters = z.record(arKeySchema, z.unknown());
/** 草稿里的一个节点（参数原样：具体的键由工作流合同在发布时校验） */
export const arNodeSchema = z.strictObject({
  name: arKeySchema, type: short, typeVersion: z.number().finite(),
  position: z.tuple([z.number().finite(), z.number().finite()]),
  parameters,
});
const outlet = z.object({ node: arKeySchema, type: short, index: z.number().int() });
const branch = z.array(z.array(outlet).max(1).nullable()).max(20);
/** 建线讨论里的整份草稿 */
export const arDocumentSchema = z.object({
  name: short, description: z.string().max(8000).optional(), nodes: z.array(arNodeSchema).max(80),
  connections: z.record(arKeySchema, z.record(arKeySchema, branch)), settings: parameters.optional(),
});
/** 模型给出的一处连线改动：from 的第 index 个出口连到 to（null＝断开） */
export const arWireSchema = z.strictObject({ from: arKeySchema, index: z.number().int().min(0).max(19), to: arKeySchema.nullable() });
/** 模型给出的一处改动：加/改一个节点，或改一条连线 */
export const arChangeSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('node'), value: arNodeSchema }),
  z.strictObject({ op: z.literal('wire'), ...arWireSchema.shape }),
]);

/** 流程文件名：字母、数字、下划线、短横线、中文；不用 Windows 设备名 */
const filename = z.string().trim().min(1).max(64).regex(/^[\w\-\u4e00-\u9fa5]+$/i)
  .refine((s) => !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(s));
/** 开一场建线讨论：只说目标，草稿存成哪个文件 */
export const arCreateBodySchema = z.strictObject({ goal: arStatementSchema, name: filename });
const revision = z.number().int().positive();
/** 建线讨论里的一步动作（revision＝调用方看到的会话版本，过期即拒） */
export const arActBodySchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('round'), revision }),
  z.strictObject({ action: z.literal('diagnose'), revision }),
  z.strictObject({ action: z.literal('confirm'), revision }),
  z.strictObject({ action: z.literal('open'), revision }),
  z.strictObject({ action: z.literal('answer'), revision, answers: z.record(z.string().max(60), arStatementSchema) }),
  z.strictObject({ action: z.literal('save'), revision, doc: arDocumentSchema }),
  z.strictObject({ action: z.literal('reopen'), revision, questionId: z.string().max(60) }),
]);
export type ArCreateBody = z.input<typeof arCreateBodySchema>;
export type ArActBody = z.input<typeof arActBodySchema>;
export type ArDocument = z.input<typeof arDocumentSchema>;

// —— 三支柱配置 ——

/** 每根支柱：执行器（首版只有 Pi 支持只读建线）、模型、可选的职责说明（缺省用内置文案）、可选的思考档位。
 *  实例级供应商不声明档位，所以这里只认档位的名字（Pi 的七档）；没选＝执行器缺省 */
export const arPillarSchema = z.strictObject({
  harness: z.literal('pi'), modelRef: z.string().trim().min(1).max(200),
  responsibility: z.string().trim().min(1).max(2000).optional(),
  thinking: z.string().refine(isThinkingLevel, { message: '不是思考档位' }).optional(),
});
export const arPillarSetSchema = z.strictObject({ arbp: arPillarSchema, coe: arPillarSchema, services: arPillarSchema });
export type ArPillarConfig = z.output<typeof arPillarSchema>;
export type ArPillarSet = z.output<typeof arPillarSetSchema>;

// —— 实例级供应商的探测体：三项都可省。省了地址＝测已保存的那一家（按名字找）；给了地址就先过与保存同一道地址校验 ——
export const arProviderProbeBodySchema = z.object({
  name: z.string().optional(),
  baseURL: z.string().optional(),
  apiKey: z.string().optional(),
});

// —— tRPC 入参 ——

/** 会话请求体：入口只取类型；ar.ts 用同一份 schema 校验，整句文案不变（「请填写目标和有效的流程名」「建线操作的数据无效」）。
 *  1 MiB 上限在 procedure 里守，要先于这一切。 */
export const arCreateInput = z.object({ ...P, input: z.custom<ArCreateBody>(() => true) });
export const arActInput = z.object({ ...P, id: z.string().min(1), input: z.custom<ArActBody>(() => true) });
/** 三支柱配置：入口只取类型，saveDraft 用同一份 schema 校验（整句文案不变） */
export const arConfigDraftInput = z.object({ ...P, config: z.custom<ArPillarSet>(() => true), revision: z.number() });
/** 支柱名：入口只取类型，checkArPillar 校验并给出带三个名字的那句话 */
export const arConfigCheckInput = z.object({ ...P, role: z.custom<ArRole>(() => true) });
export const arConfigEnableInput = z.object({ ...P, revision: z.number() });
/** 供应商落库：入口只取类型；与项目级供应商是同一份 providerSaveBodySchema，服务层校验（那组消息自带字段名） */
export const arProviderUpsertInput = z.object({ ...P, body: z.custom<ProviderSaveBody>(() => true) });
export const arProviderDeleteInput = z.object({ ...P, name: z.string().min(1) });
export const arProviderProbeInput = z.object({ ...P, body: arProviderProbeBodySchema });

// 看板与查询面入参（routers/board.ts 用）
import { z } from 'zod';
import { P } from './common.js';

export const boardInput = z.object({ ...P, archived: z.boolean().optional() }).default({});
export const knowledgeInput = z.object({ ...P, q: z.string().optional() }).default({});
export const gitgraphInput = z.object({ ...P, limit: z.number().int().optional() }).default({});
export const briefsInput = z.object({
  ...P,
  status: z.enum(['open', 'resolved', 'all'], { message: 'status 只认 open/resolved/all' }).optional(),
}).default({});
/** 流程读取的内层形状（name=流程文件名，缺省 dev）。REST GET /workflow 的 query 校验取其 name 字段共用（批 5）。 */
export const workflowShape = z.object({ ...P, name: z.string().optional() });
export const workflowInput = workflowShape.default({});
export const artifactIdInput = z.object({ ...P, id: z.number().int().positive() });

// 看板与查询面入参（routers/board.ts 用）
import { z } from 'zod';
import { P } from '../base.js';

export const boardInput = z.object({ ...P, archived: z.boolean().optional() }).default({});
export const knowledgeInput = z.object({ ...P, q: z.string().optional() }).default({});
export const gitgraphInput = z.object({ ...P, limit: z.number().int().optional() }).default({});
export const briefsInput = z.object({
  ...P,
  status: z.enum(['open', 'resolved', 'all'], { message: 'status 只认 open/resolved/all' }).optional(),
}).default({});
export const workflowInput = z.object({ ...P, name: z.string().optional() }).default({});
export const artifactIdInput = z.object({ ...P, id: z.number().int().positive() });

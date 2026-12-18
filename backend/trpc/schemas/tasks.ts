// 任务动作面入参（routers/tasks.ts 用）
import { z } from 'zod';
import { P } from '../base.js';

export const askInput = z.object({ ...P, q: z.string(), slug: z.string().optional() });
export const fileTaskInput = z.object({
  ...P,
  title: z.string(),
  acceptanceCriteria: z.string(),
  workflow: z.string().optional(),
  materials: z.array(z.object({ name: z.string(), content: z.string() })).optional(),
});
/** 打回重做 / 废弃共用：短 ID + 可选意见 */
export const idNoteInput = z.object({ ...P, id: z.string().min(1), note: z.string().optional() });
export const signoffInput = z.object({
  ...P,
  id: z.string().min(1),
  action: z.enum(['approve', 'reject']),
  note: z.string().optional(),
});
export const resolveBriefInput = z.object({
  ...P,
  id: z.number().int().nonnegative(),
  action: z.enum(['ack', 'done'], { message: 'action 只认 ack（已知悉）/ done（已处理）' }).default('done'),
  note: z.string().optional(),
});
export const resolveDecomposeInput = z.object({
  ...P,
  id: z.string().min(1),
  action: z.enum(['approve', 'reject'], { message: "body 缺 action（'approve' | 'reject'）" }),
  subtasks: z.array(z.object({ title: z.string(), acceptanceCriteria: z.string() })).optional(),
});
export const resolveNovelInput = z.object({
  ...P,
  id: z.string().min(1),
  kind: z.enum(['route', 'assemble', 'discard'], { message: "body 缺 kind（'route'（带 workflow）| 'assemble' | 'discard'）" }),
  workflow: z.string().optional(),
});
/** 补交材料（批 2 新）：materials 原样交给 parseIntakeMaterials 校验（与 REST body.materials 同口径） */
export const addMaterialsInput = z.object({ ...P, id: z.string().min(1), materials: z.unknown() });

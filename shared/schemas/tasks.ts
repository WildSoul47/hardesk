// 任务动作面入参（routers/tasks.ts 用）
import { z } from 'zod';
import { P } from './common.js';
import type { IntakeMaterial } from './intake.js';
import { outcomeInputSchema } from './outcome.js';

/** 问一份库里的 Agent（2026-12-21）：agentId 必填（Agent 库的 id） */
export const askInput = z.object({ ...P, q: z.string(), agentId: z.string({ error: '要指定问哪份 Agent（agentId）' }).min(1, { error: '要指定问哪份 Agent（agentId）' }) });
export const fileTaskInput = z.object({
  ...P,
  title: z.string(),
  acceptanceCriteria: z.string(),
  workflow: z.string({ error: '提单要选一条流程（workflow）' }).min(1, { error: '提单要选一条流程（workflow）' }),
  materials: z.array(z.object({ name: z.string(), content: z.string().optional(), fileId: z.string().optional() })).optional(),
  // 验收目标（2026-12-22 丁档，规格 08）：可选——带了就冻结进任务，流程里必须有验收目标闸来检查它
  outcome: outcomeInputSchema.optional(),
});
/** 工具审批：Agent 申请用一个没放行的工具，人批准或拒绝（意见可选） */
export const toolApproveInput = z.object({
  ...P,
  id: z.string().min(1),
  action: z.enum(['approve', 'reject'], { message: "action 只认 approve/reject" }),
  note: z.string().optional(),
});
/** 回传自定义工具的执行结果：工具名要与这次等待回传的那一个一致；结果是一段文本（Agent 读得懂的任何文本） */
export const customToolResultInput = z.object({
  ...P,
  id: z.string().min(1),
  tool: z.string().trim().min(1, { message: 'tool 不能为空' }),
  result: z.string().trim().min(1, { message: 'result 不能为空' }),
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
/** 补交材料：入口只取类型；parseIntakeMaterials 用 shared/schemas/intake.ts 的 schema 校验，给出带材料名的人话 */
export const addMaterialsInput = z.object({ ...P, id: z.string().min(1), materials: z.custom<IntakeMaterial[]>(() => true) });

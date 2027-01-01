// 任务动作面入参（routers/tasks.ts 用）
import { z } from 'zod';
import { P } from './common.js';
import type { IntakeMaterial } from './intake.js';
import { outcomeInputSchema } from './outcome.js';

/** 问一份库里的 Agent（2026-12-21）：agentId 必填（Agent 库的 id） */
export const askInput = z.object({ ...P, q: z.string(), agentId: z.string({ error: '要指定问哪份 Agent（agentId）' }).min(1, { error: '要指定问哪份 Agent（agentId）' }) });
/** 任务的来源（2027-01-01，Issue 当门）：任务可以记住自己从哪儿来。三样都由提单的人或 Agent 填，Hardesk 不解释——
 *  它不知道那是 GitHub、Gitea 还是飞书，那是与之打交道的 Agent（经它自己的 MCP）才知道的事。
 *  ref：来源指针，任意短字符串，提单的拿它回查；url：来源链接，界面上显示成可点的链接；
 *  mergeNote：合并时写进提交正文的一句话——通常是让来源系统在改动落地时关单的那个关键字。
 *  旧 Plane 桥写过的 `plane:<id>` 行只供存量溯源，照旧读得到。 */
export const EXTERNAL_REF_RULE = '来源指针须为 1–200 个字符，不含控制字符';
const noControl = (s: string) => !/[\x00-\x1f\x7f]/.test(s);
export const externalRefSchema = z.string({ error: EXTERNAL_REF_RULE }).trim().min(1, { error: EXTERNAL_REF_RULE }).max(200, { error: EXTERNAL_REF_RULE }).refine(noControl, EXTERNAL_REF_RULE);
export const EXTERNAL_URL_RULE = '来源链接须是不含账号密码的 http(s) 地址，最长 2048 个字符';
function isHttpUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return (u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password && u.href.length <= 2048;
  } catch { return false; }
}
export const externalUrlSchema = z.string({ error: EXTERNAL_URL_RULE }).trim().max(2048, { error: EXTERNAL_URL_RULE }).refine(isHttpUrl, EXTERNAL_URL_RULE);
export const MERGE_NOTE_RULE = '合并附言最长 500 个字符，除换行和制表外不含控制字符';
export const mergeNoteSchema = z.string({ error: MERGE_NOTE_RULE }).trim().max(500, { error: MERGE_NOTE_RULE }).refine((s) => !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(s), MERGE_NOTE_RULE);
/** 三样至少给一样；都没有来源就不要带 external 这个对象 */
export const externalInput = z.object({ ref: externalRefSchema.optional(), url: externalUrlSchema.optional(), mergeNote: mergeNoteSchema.optional() })
  .refine((x) => [x.ref, x.url, x.mergeNote].some(v => v !== undefined && v !== ''), { error: '来源（指针、链接、合并附言）至少给一样；没有来源就不要带 external' });
export type ExternalInput = z.infer<typeof externalInput>;
/** 界面上链接显示的字：取网址路径的最后一段（GitHub／GitLab 是 Issue 号，Jira 是单号），路径是空的就显示主机名 */
export function externalLinkLabel(url: string): string {
  try {
    const u = new URL(url);
    const last = u.pathname.split('/').filter(Boolean).pop();
    return last ? decodeURIComponent(last).slice(0, 60) : u.hostname;
  } catch { return 'link'; }
}

export const fileTaskInput = z.object({
  ...P,
  title: z.string(),
  acceptanceCriteria: z.string(),
  workflow: z.string({ error: '提单要选一条流程（workflow）' }).min(1, { error: '提单要选一条流程（workflow）' }),
  materials: z.array(z.object({ name: z.string(), content: z.string().optional(), fileId: z.string().optional() })).optional(),
  // 来源（可选）：指针、链接、合并附言，带上就记在任务上
  external: externalInput.optional(),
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

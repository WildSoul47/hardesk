// 任务动作面入参（routers/tasks.ts 用）
import { z } from 'zod';
import { P } from './common.js';
import type { IntakeMaterial } from './intake.js';
import { outcomeInputSchema } from './outcome.js';

/** 问一份库里的 Agent（2026-12-21）：agentId 必填（Agent 库的 id） */
export const askInput = z.object({ ...P, q: z.string(), agentId: z.string({ error: '要指定问哪份 Agent（agentId）' }).min(1, { error: '要指定问哪份 Agent（agentId）' }) });
/** 来源指针（2027-01-01，Issue 当门）：`github:<owner>/<repo>#<Issue 号>`——任务记住自己来自哪个 GitHub Issue。
 *  合并提交据此带 `Closes <owner>/<repo>#<n>`（推上去 GitHub 自己关 Issue），界面据此显示链接。
 *  旧 Plane 桥写过的 `plane:<id>` 行只供存量溯源，不再产生。 */
export const EXTERNAL_REF_RULE = '来源须写成 github:<owner>/<repo>#<Issue 号>，例如 github:octocat/hello-world#12';
const GITHUB_REF = /^github:([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9._-]+)#(\d+)$/;
export const externalRefSchema = z.string({ error: EXTERNAL_REF_RULE }).trim().regex(GITHUB_REF, EXTERNAL_REF_RULE);
export type ExternalRef = z.infer<typeof externalRefSchema>;
export interface GithubIssue { owner: string; repo: string; number: number }
/** 来源指针是 GitHub Issue 时拆开返回，否则 null */
export function githubIssueOf(ref: string | null | undefined): GithubIssue | null {
  const m = ref ? GITHUB_REF.exec(ref) : null;
  return m ? { owner: m[1]!, repo: m[2]!, number: Number(m[3]) } : null;
}
export const githubIssueUrl = (issue: GithubIssue): string => `https://github.com/${issue.owner}/${issue.repo}/issues/${issue.number}`;
/** `owner/repo#n`（命令行 --issue 的简写）→ 来源指针；写法不对返回 undefined */
export function externalRefOfShorthand(value: string): string | undefined {
  const ref = `github:${value.trim()}`;
  return externalRefSchema.safeParse(ref).success ? ref : undefined;
}

export const fileTaskInput = z.object({
  ...P,
  title: z.string(),
  acceptanceCriteria: z.string(),
  workflow: z.string({ error: '提单要选一条流程（workflow）' }).min(1, { error: '提单要选一条流程（workflow）' }),
  materials: z.array(z.object({ name: z.string(), content: z.string().optional(), fileId: z.string().optional() })).optional(),
  // 来源 Issue（可选）：带上就记在任务上
  externalRef: externalRefSchema.optional(),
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

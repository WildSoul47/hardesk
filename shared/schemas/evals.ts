// 评测与自迭代（2026-12-22 丁档）的前后端共用 schema：评测集（用例＋评分规则）、运行、对比、自迭代、草稿的 tRPC 入参。
// 规格见 docs/agent-definition/08-roadmap.md「评测与自迭代」：三种方式（评测不改 Agent；自迭代产生候选版本、
// 人确认才应用；自然语言改草稿再对比）。行形状与运行结果的类型在 backend/evals.ts（运行结果存 jsonb，前端从 tRPC 推导）。
// 约束同 shared/schemas/common.ts：只依赖 zod 与 shared/ 内部的相对路径，不碰 Node 与浏览器 API。
import { z } from 'zod';
import { P } from './common.js';

/** 一份评测集里的用例数上限（规格：一个集 1–200 条） */
export const EVAL_CASES_MAX = 200;
/** query／评分规则／期望回答的长度上限（与消息正文同一量级） */
export const EVAL_TEXT_MAX = 20000;

/** 评测集里的一条用例：query 必含；期望回答与期望工具轨迹可选（都没有就只靠评分者或「无法判定」）。
 *  expectedToolTrace 是工具名序列（开跑后与会话事件 agent.tool_use／agent.mcp_tool_use 的 name 顺序比对）；
 *  空数组＝期望这条不调用任何工具。 */
export const evalCaseSchema = z.strictObject({
  id: z.string({ error: '用例 id 不能为空' }).trim().min(1, { error: '用例 id 不能为空' }).max(128, { error: '用例 id 最长 128 个字符' }),
  query: z.string({ error: 'query 须为文本' }).trim().min(1, { error: 'query 不能为空' }).max(EVAL_TEXT_MAX, { error: `query 最长 ${EVAL_TEXT_MAX} 个字符` }),
  expectedAnswer: z.string({ error: 'expectedAnswer 须为文本' }).trim().min(1, { error: 'expectedAnswer 不能为空' }).max(EVAL_TEXT_MAX, { error: `expectedAnswer 最长 ${EVAL_TEXT_MAX} 个字符` }).optional(),
  expectedToolTrace: z.array(z.string({ error: '工具名须为文本' }).trim().min(1, { error: '工具名不能为空' }).max(128, { error: '工具名最长 128 个字符' }), { error: 'expectedToolTrace 须为工具名数组' })
    .max(64, { error: 'expectedToolTrace 最多 64 个工具名' }).optional(),
});
export type EvalCase = z.infer<typeof evalCaseSchema>;

/** 同一份评测集里用例 id 不重名（逐条结果按 caseId 归位） */
function uniqueCaseIds(ctx: { value: z.output<typeof evalCaseSchema>[]; issues: z.core.$ZodRawIssue[] }): void {
  const seen = new Set<string>();
  for (const [i, c] of ctx.value.entries()) {
    if (seen.has(c.id)) ctx.issues.push({ code: 'custom', input: c, path: [i, 'id'], message: `用例 id「${c.id}」与同一份评测集里的另一条重名` });
    seen.add(c.id);
  }
}

export const casesSchema = z.array(evalCaseSchema, { error: 'cases 须为用例数组' })
  .min(1, { error: '一份评测集至少 1 条用例' })
  .max(EVAL_CASES_MAX, { error: `一份评测集最多 ${EVAL_CASES_MAX} 条用例` })
  .check(uniqueCaseIds);

/** 评分规则：可检查的规则文本。含「准确」「质量高」这类空话不拦（保存成功），服务层随回包给人话提醒 */
export const rubricSchema = z.string({ error: '评分规则须为文本' }).trim().min(1, { error: '评分规则不能为空' }).max(EVAL_TEXT_MAX, { error: `评分规则最长 ${EVAL_TEXT_MAX} 个字符` });

export const setById = z.object({ ...P, id: z.string({ error: 'id 不能为空' }).min(1, { error: 'id 不能为空' }) });

/** 保存评测集（id 省略＝新建）：内容（名字、描述、规则、用例）真变了版本才 +1 */
export const evalSetSaveInput = z.object({
  ...P,
  id: z.string({ error: 'id 须为字符串' }).min(1, { error: 'id 不能为空' }).optional(),
  name: z.string({ error: '名字不能为空' }).trim().min(1, { error: '名字不能为空' }).max(120, { error: '名字最长 120 个字符' }),
  description: z.string({ error: '描述须为文本' }).max(2000, { error: '描述最长 2000 个字符' }).optional(),
  rubric: rubricSchema,
  cases: casesSchema,
});

/** 评分者／分析师（库里一份 Agent 的钉版引用；version 省略＝当时的最新版） */
export const agentRefInput = z.strictObject({
  id: z.string({ error: 'Agent id 不能为空' }).min(1, { error: 'Agent id 不能为空' }),
  version: z.number({ error: 'version 须为正整数' }).int({ error: 'version 须为正整数' }).min(1, { error: 'version 须为正整数' }).optional(),
});

/** 起一次评测运行：被评的是 agentId（钉 version，缺省最新）；给了 candidateRunId 就改评那次运行里存的候选／草稿定义 */
export const evalRunStartInput = z.object({
  ...P,
  agentId: z.string({ error: 'agentId 不能为空' }).min(1, { error: 'agentId 不能为空' }),
  version: z.number({ error: 'version 须为正整数' }).int({ error: 'version 须为正整数' }).min(1, { error: 'version 须为正整数' }).optional(),
  setId: z.string({ error: 'setId 不能为空' }).min(1, { error: 'setId 不能为空' }),
  judge: agentRefInput.optional(),
  candidateRunId: z.string({ error: 'candidateRunId 不能为空' }).min(1, { error: 'candidateRunId 不能为空' }).optional(),
});

/** 对比评测：两次运行必须来自同一份评测集（set_id 相同且冻结的用例一致） */
export const evalCompareInput = z.object({
  ...P,
  runA: z.string({ error: 'runA 不能为空' }).min(1, { error: 'runA 不能为空' }),
  runB: z.string({ error: 'runB 不能为空' }).min(1, { error: 'runB 不能为空' }),
});

/** 自迭代：基线 → 分析 → 候选回测。analyst 省略＝用被评 Agent 自己的模型配置当分析师 */
export const iterateStartInput = z.object({
  ...P,
  agentId: z.string({ error: 'agentId 不能为空' }).min(1, { error: 'agentId 不能为空' }),
  version: z.number({ error: 'version 须为正整数' }).int({ error: 'version 须为正整数' }).min(1, { error: 'version 须为正整数' }).optional(),
  setId: z.string({ error: 'setId 不能为空' }).min(1, { error: 'setId 不能为空' }),
  judge: agentRefInput.optional(),
  analyst: agentRefInput.optional(),
});

export const iterateGetInput = z.object({ ...P, baselineRunId: z.string({ error: 'baselineRunId 不能为空' }).min(1, { error: 'baselineRunId 不能为空' }) });

/** 自然语言改草稿：编辑者只读，拿当前定义的 system 与指令产出候选；草稿不进 Agent 库 */
export const evalDraftInput = z.object({
  ...P,
  agentId: z.string({ error: 'agentId 不能为空' }).min(1, { error: 'agentId 不能为空' }),
  version: z.number({ error: 'version 须为正整数' }).int({ error: 'version 须为正整数' }).min(1, { error: 'version 须为正整数' }).optional(),
  instruction: z.string({ error: 'instruction 不能为空' }).trim().min(1, { error: 'instruction 不能为空' }).max(4000, { error: 'instruction 最长 4000 个字符' }),
});

/** 运行清单（新的在前，50 条）；agentId 省略＝全项目的运行 */
export const evalRunListInput = z.object({ ...P, agentId: z.string({ error: 'agentId 须为字符串' }).min(1, { error: 'agentId 不能为空' }).optional() });

export const evalRunByIdInput = z.object({ ...P, id: z.string({ error: 'id 不能为空' }).min(1, { error: 'id 不能为空' }) });

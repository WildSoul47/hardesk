// 验收目标（Outcome，2026-12-22 丁档）的前后端共用 schema：提单入参、冻结进任务（tasks.outcome）的形状、
// 五种评估结论。规格见 docs/agent-definition/08-roadmap.md「验收目标（Outcome）」。
// Hardesk 定案（本批）：验收目标挂在任务上（提单时给）；流程里由 hardesk.gate.outcome 闸决定在哪里检查；
// 评估者是库里一份 Agent（提单时选、钉版冻结），评估时强制只读。
// 约束同 shared/schemas/common.ts：只依赖 zod 与 shared/ 内部的相对路径，不碰 Node 与浏览器 API。
import { z } from 'zod';
import { P } from './common.js';
import type { AgentDefinition } from './agentDef.js';

/** 评估结论五种（规格 08；与 backend/db/project-schema.ts 的 OutcomeVerdict 逐字一致——后端不再各抄一份） */
export const OUTCOME_VERDICTS = ['needs_revision', 'satisfied', 'max_iterations_reached', 'failed', 'interrupted'] as const;
export type OutcomeVerdict = (typeof OUTCOME_VERDICTS)[number];

/** 修订上限：1–20，缺省 3，计数单位是评估次数（规格 08 的字段表） */
export const OUTCOME_ITERATION_BOUNDS = { min: 1, max: 20, default: 3 } as const;

/** 提单入参里的验收目标（fileTaskInput.outcome）：给执行者的交付要求、给评估者的评分标准、修订上限、评估者引用 */
export const outcomeInputSchema = z.object({
  description: z.string({ error: '交付要求（description）须为文本' })
    .trim()
    .min(1, { error: '交付要求（description）不能为空——执行者要知道交什么' })
    .max(4000, { error: '交付要求（description）最长 4000 个字符' }),
  rubric: z.string({ error: '评分标准（rubric）须为文本' })
    .trim()
    .min(1, { error: '评分标准（rubric）不能为空——评估者要照它逐项检查' })
    .max(8000, { error: '评分标准（rubric）最长 8000 个字符' }),
  maxIterations: z
    .number({ error: '修订上限（maxIterations）须为数字' })
    .int({ error: '修订上限（maxIterations）须为整数' })
    .min(OUTCOME_ITERATION_BOUNDS.min, { error: `修订上限最小 ${OUTCOME_ITERATION_BOUNDS.min} 次` })
    .max(OUTCOME_ITERATION_BOUNDS.max, { error: `修订上限最大 ${OUTCOME_ITERATION_BOUNDS.max} 次` })
    .optional(),
  evaluator: z.object({
    id: z.string({ error: '评估者须点名一份库里的 Agent（evaluator.id）' })
      .min(1, { error: '评估者须点名一份库里的 Agent（evaluator.id）' }),
    /** 钉住的具体版本；不传＝跟随最新（冻结发生在提单那一刻，之后改库不影响） */
    version: z.number({ error: '评估者版本须为数字' }).int({ error: '评估者版本须为整数' }).positive({ error: '评估者版本须为正整数' }).optional(),
  }),
});
export type OutcomeInput = z.infer<typeof outcomeInputSchema>;

/** 冻结形状（提单那一刻存进 tasks.outcome）：评估者的完整定义快照跟着冻结，之后改库、归档都不影响 */
export const frozenOutcomeSchema = z.object({
  description: z.string(),
  rubric: z.string(),
  maxIterations: z.number().int().min(OUTCOME_ITERATION_BOUNDS.min).max(OUTCOME_ITERATION_BOUNDS.max),
  evaluator: z.object({
    id: z.string(),
    version: z.number().int().positive(),
    /** AgentDefinition 快照（结构照 shared/schemas/agentDefinition.ts 校；这里只查形状，宽松些） */
    agent: z.record(z.string(), z.unknown()),
  }),
});
export type FrozenOutcome = z.infer<typeof frozenOutcomeSchema>;

/** 冻结时把入参定成存库形状：修订上限补缺省，评估者带版本与定义快照 */
export function freezeOutcome(input: OutcomeInput, evaluator: { id: string; version: number; agent: AgentDefinition }): FrozenOutcome {
  return {
    description: input.description,
    rubric: input.rubric,
    maxIterations: input.maxIterations ?? OUTCOME_ITERATION_BOUNDS.default,
    evaluator: { id: evaluator.id, version: evaluator.version, agent: evaluator.agent as unknown as Record<string, unknown> },
  };
}

/** 任务上读冻结的验收目标：没带（旧任务、没选验收目标）＝null，闸直接放行；
 *  形状坏了也当 null（冻结发生在提单那一刻且过了 zod，运行时损坏不该挡流程） */
export function outcomeOf(task: { outcome?: unknown } | null | undefined): FrozenOutcome | null {
  const raw = task?.outcome;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const parsed = frozenOutcomeSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** 评估会话里下发的目标（user.define_outcome 的载荷）：评估者要的两样——交付要求与评分标准 */
export const defineOutcomePayload = z.object({
  description: z.string(),
  rubric: z.string(),
});

/** outcomeGet 入参：按任务短 id 取冻结的验收目标与历次评估 */
export const outcomeGetInput = z.object({ ...P, id: z.string().min(1) });

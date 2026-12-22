// tRPC 验收目标（2026-12-22 丁档，规格 08「验收目标」）：outcomeGet——任务的冻结验收目标与历次评估档案。
// 入参 schema 在 shared/schemas/outcome.ts；读权限（看自己项目的验收目标与评估进度）。
import { t, bad, type TrpcCore } from '../base.js';
import { outcomeGetInput, outcomeOf } from '../../../shared/schemas/outcome.js';
import { getTask } from '../../db.js';
import { listOutcomeEvaluations } from '../../outcome.js';
import { fullId } from '../../serve.js';

export function outcomeProcedures(core: TrpcCore) {
  const { open } = core;
  return {
    /** 任务的验收目标与历次评估：outcome=提单那一刻冻结的形状（没带＝null）；evaluations 第几次在前，
     *  每条带当时的评估会话 id 与那份《验收结论》产物 id（任务台点开看逐项核对）。 */
    outcomeGet: t.procedure
      .input(outcomeGetInput)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        const id = await fullId(proj.db, input.id);
        if (!id) bad('找不到任务');
        const task = await getTask(proj.db, id);
        if (!task) bad(`找不到任务 ${input.id}`);
        return {
          outcome: outcomeOf(task),
          evaluations: await listOutcomeEvaluations(proj.db, id),
        };
      }),
  };
}

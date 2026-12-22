// tRPC 评测与自迭代（2026-12-22 丁档，规格 08「评测与自迭代」）：评测集、评测运行、对比、自迭代、草稿。
// 权限：评测集的增删改走项目 manage、读走 read（质量工具的配置面，与 Agent 库的保存同级）；
// 起/停运行（起评测、自迭代、草稿、取消）也走 manage——它们烧模型用量、还会建会话；读（运行详情/清单/对比）走 read。
// 起跑类 procedure 不等跑完：回包立刻返回，界面轮询 evalRunGet / iterateGet。
// 服务层在 backend/evals.ts（只抛 ContractError，经 contract() 折算成人话）；执行器在服务层注入（缺省会话运行器）。
import { t, contract, type TrpcCore } from '../base.js';
import { projectOnly } from '../../../shared/schemas/common.js';
import {
  evalSetSaveInput, setById, evalRunStartInput, evalRunByIdInput, evalRunListInput, evalCompareInput,
  iterateStartInput, iterateGetInput, evalDraftInput,
} from '../../../shared/schemas/evals.js';
import { evalSetList, evalSetGet, evalSetSave, evalSetDelete, evalRunStart, evalRunGet, evalRunList, evalRunAbort, evalCompareRuns, iterateStart, iterateGet, evalDraft, type EvalsIo } from '../../evals.js';
import type { ProjectCtx } from '../../serve.js';

export function evalsProcedures(core: TrpcCore) {
  const { open } = core;
  const ioOf = (proj: ProjectCtx): EvalsIo => ({ db: proj.db, repoRoot: proj.cfg.repoRoot, projectKey: proj.db.schema });
  return {
    evalSets: t.procedure
      .input(projectOnly)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        return contract(() => evalSetList(proj.db));
      }),
    evalSetGet: t.procedure
      .input(setById)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        return contract(() => evalSetGet(proj.db, input.id));
      }),
    evalSetSave: t.procedure
      .input(evalSetSaveInput)
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        return contract(() => evalSetSave(proj.db, { id: input.id, name: input.name, description: input.description, rubric: input.rubric, cases: input.cases }));
      }),
    evalSetDelete: t.procedure
      .input(setById)
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        return contract(() => evalSetDelete(proj.db, input.id));
      }),
    evalRunStart: t.procedure
      .input(evalRunStartInput)
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        return contract(() => evalRunStart(ioOf(proj), input));
      }),
    evalRunGet: t.procedure
      .input(evalRunByIdInput)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        return contract(() => evalRunGet(proj.db, input.id));
      }),
    evalRunList: t.procedure
      .input(evalRunListInput)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        return contract(() => evalRunList(proj.db, input.agentId));
      }),
    evalRunAbort: t.procedure
      .input(evalRunByIdInput)
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        return contract(() => evalRunAbort(proj.db, input.id));
      }),
    evalCompare: t.procedure
      .input(evalCompareInput)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        return contract(() => evalCompareRuns(proj.db, input.runA, input.runB));
      }),
    iterateStart: t.procedure
      .input(iterateStartInput)
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        return contract(() => iterateStart(ioOf(proj), input));
      }),
    iterateGet: t.procedure
      .input(iterateGetInput)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        return contract(() => iterateGet(proj.db, input.baselineRunId));
      }),
    evalDraft: t.procedure
      .input(evalDraftInput)
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        return contract(() => evalDraft(ioOf(proj), input));
      }),
  };
}

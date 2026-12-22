// tRPC 定时任务（2026-12-22 丁档，规格 08「定时任务（Deployment）」）：清单/详情/保存/状态动作/手动触发/cron 预览。
// 权限：保存与动作＝项目 manage（动的是项目的无人值守面），读＝项目 read。入参 schema 在 shared/schemas/schedules.ts，
// 服务层（校验、推算、触发）在 backend/schedules.ts——两个面共用，人话逐字一致（ContractError 经 contract() 折算）。
import { t, contract, type TrpcCore } from '../base.js';
import {
  scheduleSaveInput, scheduleGetInput, scheduleActionInput, schedulePreviewInput,
} from '../../../shared/schemas/schedules.js';
import { projectOnly } from '../../../shared/schemas/common.js';
import {
  archiveSchedule, getScheduleWithRuns, listSchedules, manualTrigger, pauseSchedule, previewCron,
  resumeSchedule, saveSchedule, toRunWire, toScheduleWire, type ScheduleRunWire, type ScheduleWire,
} from '../../schedules.js';

export function schedulesProcedures(core: TrpcCore) {
  const { open } = core;
  return {
    /** 清单：名字、Agent（名字 @版本）、调度、下次/上次触发、状态（界面列表用）。读=项目成员 */
    schedulesList: t.procedure
      .input(projectOnly)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        const rows = await listSchedules(proj.db);
        return { schedules: rows.map(toScheduleWire) };
      }),
    /** 详情：一份定时任务＋最近 50 条运行记录（运行记录抽屉用）。读=项目成员 */
    scheduleGet: t.procedure
      .input(scheduleGetInput)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        return contract(async () => {
          const { schedule, runs } = await getScheduleWithRuns(proj.db, input.id);
          return { schedule: toScheduleWire(schedule), runs: runs.map(toRunWire) };
        });
      }),
    /** 新建/编辑：钉 Agent 版本＋冻结完整定义快照；cron/时区/最小间隔/流程文件在这里逐项校验。
     *  新建恒 active；编辑不动状态（归档的不能改）。写=manage */
    scheduleSave: t.procedure
      .input(scheduleSaveInput)
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        return contract(async () => {
          const row = await saveSchedule({ db: proj.db, repoRoot: proj.cfg.repoRoot, input });
          return { schedule: toScheduleWire(row) };
        });
      }),
    /** 状态动作：pause（漏掉的不补）/ resume（从现在重算）/ archive（终态）/ trigger（立即手动触发一次，
     *  paused 也能、archived 不行）。回包 { run? }——trigger 给刚落的那条运行记录，其余动作给动作后的任务行
     *  （前端就地更新，不用重拉清单）。写=manage */
    scheduleAction: t.procedure
      .input(scheduleActionInput)
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        return contract(async (): Promise<{ schedule?: ScheduleWire; run?: ScheduleRunWire }> => {
          switch (input.action) {
            case 'pause':
              return { schedule: toScheduleWire(await pauseSchedule(proj.db, input.id)) };
            case 'resume':
              return { schedule: toScheduleWire(await resumeSchedule(proj.db, input.id)) };
            case 'archive':
              return { schedule: toScheduleWire(await archiveSchedule(proj.db, input.id)) };
            case 'trigger':
              return { run: toRunWire(await manualTrigger({ db: proj.db, repoRoot: proj.cfg.repoRoot, id: input.id })) };
          }
        });
      }),
    /** cron 预览（编辑对话框的「接下来 5 次」）：不合法不抛错——人话放在 problem 里就地显示。读=项目成员 */
    schedulePreview: t.procedure
      .input(schedulePreviewInput)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        return previewCron(input.schedule, input.timezone, new Date());
      }),
  };
}

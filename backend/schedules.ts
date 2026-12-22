// 定时任务（2026-12-22 丁档，规格 08「定时任务（Deployment）」）：把钉版的 Agent 绑上 cron 与初始指令，每次触发新建一个会话执行；
// Hardesk 独有——可再点名一条流程，触发时提一单进件。
// 骨架（批 4 施工前先立接缝）：调度挂在 `start` 的常驻循环里，每拍调一次 tickSchedules；实现见本文件后续与
// backend/trpc/routers/schedules.ts、shared/schemas/schedules.ts；表 schedules / schedule_runs 在 project-schema.ts。
import type { DbHandle } from './db/pg.js';

/** 每拍看一次有没有到点的定时任务（active、有 cron、next_run_at ≤ now）：触发并留运行记录。漏掉的触发不补跑。 */
export async function tickSchedules(_args: { db: DbHandle; repoRoot: string; now?: Date }): Promise<{ triggered: string[] }> {
  return { triggered: [] };
}

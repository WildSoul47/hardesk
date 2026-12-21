// hardesk tRPC 数据面（批 2 起按域拆分）：base 提供 t / 权限闸 / 抛错辅助；入参 Zod 在仓库根 shared/schemas/
// （批 7 起前后端共用）；routers/ 按域放 procedure（board 看板与查询、tasks 任务动作、settings 设置面、identity 身份面、ar 三支柱面）。
// 本文件只做组装：t.router 平铺 69 个 procedure（旧 45 个名字与行为逐字保留 + 批 2 新增 24 个）。
import { createCore, t, type TrpcDeps } from './base.js';
import { boardProcedures } from './routers/board.js';
import { tasksProcedures } from './routers/tasks.js';
import { settingsProcedures } from './routers/settings.js';
import { identityProcedures } from './routers/identity.js';
import { arProcedures } from './routers/ar.js';
import { agentsProcedures } from './routers/agents.js';

export type { TrpcDeps, JudgeActor, FailData } from './base.js';
export { FailCause, fail } from './base.js';

export function buildAppRouter(deps: TrpcDeps) {
  const core = createCore(deps);
  return t.router({
    ...boardProcedures(core),
    ...tasksProcedures(core),
    ...settingsProcedures(core),
    ...identityProcedures(core),
    ...arProcedures(core),
    ...agentsProcedures(core),
  });
}

export type AppRouter = ReturnType<typeof buildAppRouter>;

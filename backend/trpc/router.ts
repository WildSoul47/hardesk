// hardesk tRPC 数据面（批 2 起按域拆分）：base 提供 t / 权限闸 / 抛错辅助；入参 Zod 在仓库根 shared/schemas/
// （批 7 起前后端共用）；routers/ 按域放 procedure（board 看板与查询、tasks 任务动作、settings 设置面、identity 身份面、
// ar 三支柱面、agents Agent 库、memory 记忆库）。
// 本文件只做组装：t.router 平铺各域 procedure（旧 45 个名字与行为逐字保留）。
import { createCore, t, type TrpcDeps } from './base.js';
import { boardProcedures } from './routers/board.js';
import { tasksProcedures } from './routers/tasks.js';
import { settingsProcedures } from './routers/settings.js';
import { identityProcedures } from './routers/identity.js';
import { arProcedures } from './routers/ar.js';
import { agentsProcedures } from './routers/agents.js';
import { memoryProcedures } from './routers/memory.js';
import { filesProcedures } from './routers/files.js';
import { vaultProcedures } from './routers/vault.js';
import { mcpAuthProcedures } from './routers/mcp.js';
import { sessionsProcedures } from './routers/sessions.js';
import { outcomeProcedures } from './routers/outcome.js';
import { evalsProcedures } from './routers/evals.js';
import { schedulesProcedures } from './routers/schedules.js';
import { webhooksProcedures } from './routers/webhooks.js';
import { channelsProcedures } from './routers/channels.js';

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
    ...memoryProcedures(core),
    ...filesProcedures(core),
    ...vaultProcedures(core),
    ...mcpAuthProcedures(core),
    ...sessionsProcedures(core),
    // 丁档（2026-12-22）：验收目标、评测与自迭代、定时任务、Webhook 通知、渠道连接
    ...outcomeProcedures(core),
    ...evalsProcedures(core),
    ...schedulesProcedures(core),
    ...webhooksProcedures(core),
    ...channelsProcedures(core),
  });
}

export type AppRouter = ReturnType<typeof buildAppRouter>;

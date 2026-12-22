// tRPC 会话面（2026-12-21 乙档）：建会话、读会话、清单、改会话（标题/元数据随时、工具仅 idle）、列事件历史。
// 读（读会话、清单、事件历史）走项目域 read——会话是项目里的运行记录，成员都该看得见；
// 写（建会话、改会话）走 file——会话是运行期数据，与文件合同同级（比 manage 宽：成员即可建会话、发事件）。
// 发事件（批量 user.*）不走 tRPC：走 REST POST /api/sessions/:id/events（整批原子校验＋SSE 配套），见 sessions-routes.ts；
// 引擎侧直接调 backend/sessions.ts 服务层。id 一律 UUID——短 id 在会话面不认（服务层 404 人话）。
import { t, contract, type TrpcCore } from '../base.js';
import { desc, eq, and } from 'drizzle-orm';
import {
  sessionIdInput, sessionsCreateInput, sessionsEventsInput, sessionsListInput, sessionsUpdateInput, sessionsUsageInput,
} from '../../../shared/schemas/sessions.js';
import {
  createSession, getSession, listSessionEvents, sessionNotFoundMessage, updateSession, usageRollup,
} from '../../sessions.js';
import { ContractError } from '../../contract-error.js';

export function sessionsProcedures(core: TrpcCore) {
  const { open } = core;
  return {
    sessionsCreate: t.procedure
      .input(sessionsCreateInput)
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'file', input.project);
        return contract(async () => ({
          session: await createSession(proj.db, {
            kind: input.kind,
            taskId: input.taskId ?? null,
            nodeName: input.nodeName ?? null,
            title: input.title,
            snapshot: input.snapshot,
            metadata: input.metadata,
          }),
        }));
      }),
    sessionsGet: t.procedure
      .input(sessionIdInput)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        return contract(async () => {
          const session = await getSession(proj.db, input.id);
          if (!session) throw new ContractError(404, sessionNotFoundMessage(input.id));
          return { session };
        });
      }),
    sessionsList: t.procedure
      .input(sessionsListInput)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        const s = proj.db.t.sessions;
        const rows = await proj.db.d.select().from(s)
          .where(and(
            input.taskId !== undefined ? eq(s.task_id, input.taskId) : undefined,
            input.kind !== undefined ? eq(s.kind, input.kind) : undefined,
          ))
          .orderBy(desc(s.created_at), desc(s.id))
          .limit(100); // 清单是新到的最前：翻历史走 sessionsEvents
        return { sessions: rows };
      }),
    sessionsUpdate: t.procedure
      .input(sessionsUpdateInput)
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'file', input.project);
        // tools 未出现在入参里＝不改；显式带 tools 键（含 null）＝整体替换（服务层卡 idle）
        const patch: { title?: string; metadata?: Record<string, unknown>; tools?: unknown } = {};
        if (input.title !== undefined) patch.title = input.title;
        if (input.metadata !== undefined) patch.metadata = input.metadata;
        if ('tools' in input) patch.tools = input.tools;
        return contract(() => updateSession(proj.db, input.id, patch).then(session => ({ session })));
      }),
    sessionsEvents: t.procedure
      .input(sessionsEventsInput)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        return contract(() => listSessionEvents(proj.db, input.id, {
          names: input.names,
          processedAtGte: input.processedAtGte,
          cursor: input.cursor,
          limit: input.limit,
        }));
      }),
    /** 用量汇总：会话 → 任务 → 流程（规格 05「成本口径」）；都不过滤＝整个项目 */
    sessionsUsage: t.procedure
      .input(sessionsUsageInput)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        return contract(() => usageRollup(proj.db, { taskId: input.taskId, workflow: input.workflow }));
      }),
  };
}

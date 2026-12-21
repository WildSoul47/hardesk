// tRPC Agent 库（2026-12-21 甲档）：带版本的 Agent——清单、读、保存、归档、版本历史。
// 读走项目域 read；写（保存、归档）走 manage。与 REST 的 /agents 同名路由共用 backend/agents-library.ts 这一份服务层，
// 校验结果与人话逐字相同（ContractError 经 contract() 折算，附加数据并进 error.data）。
import { t, contract, type TrpcCore } from '../base.js';
import { archiveLibraryAgent, getLibraryAgent, listAgentVersions, listLibraryAgents, saveLibraryAgent } from '../../agents-library.js';
import { agentByIdInput, agentSaveInput } from '../../../shared/schemas/agentDefinition.js';
import { projectOnly } from '../../../shared/schemas/common.js';

export function agentsProcedures(core: TrpcCore) {
  const { open } = core;
  return {
    agentsList: t.procedure
      .input(projectOnly)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        return contract(() => listLibraryAgents(proj.cfg.repoRoot, proj.db));
      }),
    agentsGet: t.procedure
      .input(agentByIdInput)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        return contract(() => getLibraryAgent(proj.cfg.repoRoot, proj.db, input.id));
      }),
    agentsVersions: t.procedure
      .input(agentByIdInput)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        return contract(() => listAgentVersions(proj.db, input.id));
      }),
    agentsSave: t.procedure
      .input(agentSaveInput)
      .mutation(async ({ ctx, input }) => {
        const { proj, viewer } = await open(ctx.viewer, 'manage', input.project);
        return contract(() => saveLibraryAgent({ repoRoot: proj.cfg.repoRoot, db: proj.db, patch: input.agent, expectedVersion: input.expectedVersion, actor: viewer.id, via: 'trpc' }));
      }),
    agentsArchive: t.procedure
      .input(agentByIdInput)
      .mutation(async ({ ctx, input }) => {
        const { proj, viewer } = await open(ctx.viewer, 'manage', input.project);
        return contract(() => archiveLibraryAgent({ repoRoot: proj.cfg.repoRoot, db: proj.db, id: input.id, actor: viewer.id, via: 'trpc' }));
      }),
  };
}

// tRPC 记忆库（2026-12-21 丙档提前施工）：库清单、建库、删库、版本历史、单条版本脱敏。
// 读（清单、版本历史）走项目域 read——记忆是项目资源，成员都该看得见；
// 写（建库、删库、脱敏）走 manage，与 MCP 登记、Agent 库保存同级卡。
// 挂载与写回不经 tRPC——引擎在会话边界调 backend/memory-stores.ts 的 mountMemoryStores / commitMemoryStores。
import { t, contract, contractSync, type TrpcCore } from '../base.js';
import { projectOnly } from '../../../shared/schemas/common.js';
import { memoryStoreInput, memoryVersionRedactInput, memoryVersionsInput } from '../../../shared/schemas/memory.js';
import {
  createMemoryStore, deleteMemoryStore, listMemoryStores, listMemoryVersions, redactMemoryVersion,
} from '../../memory-stores.js';

export function memoryProcedures(core: TrpcCore) {
  const { open } = core;
  return {
    memoryStores: t.procedure
      .input(projectOnly)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        return contractSync(() => ({ stores: listMemoryStores(proj.cfg.repoRoot) }));
      }),
    memoryStoreCreate: t.procedure
      .input(memoryStoreInput)
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        return contractSync(() => createMemoryStore(proj.cfg.repoRoot, input.store));
      }),
    memoryStoreDelete: t.procedure
      .input(memoryStoreInput)
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        return contractSync(() => deleteMemoryStore(proj.cfg.repoRoot, input.store));
      }),
    memoryVersions: t.procedure
      .input(memoryVersionsInput)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        return contract(() => listMemoryVersions(proj.db, { store: input.store, path: input.path }));
      }),
    memoryVersionRedact: t.procedure
      .input(memoryVersionRedactInput)
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        return contract(() => redactMemoryVersion(proj.db, input.id));
      }),
  };
}

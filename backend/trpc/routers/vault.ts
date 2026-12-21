// tRPC 凭据组（2026-12-21 丙档）：用户级保险箱里的凭据组——清单（掩码）、保存、删除。
// 只写不读：清单只回掩码元数据（keyName/header/scheme、OAuth 的 serverUrl/到期/connected），
// 令牌原文任何响应都不回。读=项目成员（read，与记忆库清单同级）；写=manage（与 MCP 登记同级卡）。
import { t, failStatus, type TrpcCore } from '../base.js';
import { P, projectOnly } from '../../../shared/schemas/common.js';
import { vaultGroupDeleteInput, vaultGroupSaveInput } from '../../../shared/schemas/mcp.js';
import { listVaultGroupsMasked, VaultGroupError, deleteVaultGroup, maskVaultGroup, saveVaultGroup } from '../../credentials.js';

export function vaultProcedures(core: TrpcCore) {
  const { open } = core;

  return {
    vaultGroupsList: t.procedure
      .input(projectOnly)
      .query(async ({ ctx, input }) => {
        await open(ctx.viewer, 'read', input.project);
        return { groups: listVaultGroupsMasked() };
      }),
    vaultGroupSave: t.procedure
      .input(vaultGroupSaveInput.extend({ ...P }))
      .mutation(async ({ ctx, input }) => {
        await open(ctx.viewer, 'manage', input.project);
        try {
          // 整组回包走掩码形状——saveVaultGroup 的返回值含令牌原文，绝不进响应；project 不进服务层
          return { group: maskVaultGroup(saveVaultGroup({ id: input.id, name: input.name, entries: input.entries })) };
        } catch (err) {
          if (err instanceof VaultGroupError) failStatus(err.status, err.message);
          throw err;
        }
      }),
    vaultGroupDelete: t.procedure
      .input(vaultGroupDeleteInput)
      .mutation(async ({ ctx, input }) => {
        await open(ctx.viewer, 'manage', input.project);
        try {
          deleteVaultGroup(input.id);
          return { ok: true as const };
        } catch (err) {
          if (err instanceof VaultGroupError) failStatus(err.status, err.message);
          throw err;
        }
      }),
  };
}

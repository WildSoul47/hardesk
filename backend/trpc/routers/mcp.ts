// tRPC MCP 授权面（2026-12-21 丙档）：MCP 分区的「授权」与授权状态查询。
// mcpOAuthStart=发起 OAuth（服务端顺手把 OAuth 条目/凭据组立好、登记的 auth 指过去），返回授权页地址；
// 用户在自己的浏览器里完成授权，回调由 backend/mcp-oauth-routes.ts（GET /api/mcp-oauth/callback）承接；
// mcpOAuthStatus 轮询授权是否落地（connected + 到期，只回元数据）。
// 两条都走 manage（与 mcpCreate/mcpUpdate 同级卡——授权改动等于改登记）。
import { t, failStatus, type TrpcCore } from '../base.js';
import { mcpOAuthStartInput, mcpOAuthStatusInput } from '../../../shared/schemas/mcp.js';
import { OAuthError } from '../../mcp-oauth.js';
import { McpRegistryError, mcpOAuthStateOf, startMcpOAuth } from '../../mcp.js';

export function mcpAuthProcedures(core: TrpcCore) {
  const { open } = core;

  async function mcpCall<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof McpRegistryError) failStatus(err.status, err.message);
      if (err instanceof OAuthError) failStatus(400, err.message);
      console.error('[mcp] 未处理异常：', (err as Error)?.name);
      failStatus(500, 'MCP 设置内部错误');
    }
  }

  return {
    mcpOAuthStart: t.procedure
      .input(mcpOAuthStartInput)
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        return mcpCall(async () => startMcpOAuth(proj.db, input.serverId));
      }),
    mcpOAuthStatus: t.procedure
      .input(mcpOAuthStatusInput)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        return mcpCall(async () => mcpOAuthStateOf(proj.db, input.serverId));
      }),
  };
}

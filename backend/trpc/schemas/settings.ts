// 设置面入参（routers/settings.ts 用：配置 / 工作流写入口 / harness / MCP）
import { z } from 'zod';
import { P } from '../base.js';

export const putConfigInput = z.object({ ...P, config: z.record(z.string(), z.unknown()) });
/** 工作流文档入参（putWorkflow 与 validateWorkflow 共用：整份文档，经服务层校验器） */
export const workflowDocInput = z.object({ ...P, doc: z.record(z.string(), z.unknown()) });
export const harnessProbeInput = z.object({
  ...P,
  harness: z.string(),
  provider: z.string(),
  baseURL: z.string().optional(),
  apiKey: z.string().optional(),
});
export const harnessKeyPutInput = z.object({ ...P, env: z.string(), value: z.string() });
export const harnessKeyDeleteInput = z.object({ ...P, env: z.string() });
/** 模型供应商一步落库（批 2 新）：body 原样交给 savePiProvider 校验（与 REST body 同口径） */
export const harnessProvidersSaveInput = z.object({ ...P, body: z.unknown() });
export const hrResolveInput = z.object({
  ...P,
  id: z.number().int().nonnegative(),
  action: z.enum(['approve', 'reject'], { message: 'action 只认 approve/reject' }),
});
// —— MCP 写操作（批 2 新）：body 原样交给 mcp.ts 的手写校验器（与 REST body 同口径；批 8 再 Zod 化） ——
export const mcpCreateInput = z.object({ ...P, body: z.unknown() });
export const mcpUpdateInput = z.object({ ...P, id: z.string().min(1), body: z.unknown() });
export const mcpApproveInput = z.object({ ...P, id: z.string().min(1), body: z.unknown() });

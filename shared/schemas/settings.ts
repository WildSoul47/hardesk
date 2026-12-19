// 设置面入参（routers/settings.ts 用：配置 / 工作流写入口 / harness / MCP）
import { z } from 'zod';
import { P } from './common.js';
import { hardeskConfigSchema } from './config.js';
import { providerSaveBodySchema } from './provider.js';

/** hardesk.json 整份配置。规则与配置页读取、引擎启动解析是同一份（shared/schemas/config.ts）；
 *  形状之外的语义（注册表、供应商绑定、工位能否解析）仍由保存后的 resolveCfg 查，报错与回滚契约不变。 */
export const putConfigInput = z.object({ ...P, config: hardeskConfigSchema });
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
/** 模型供应商一步落库：入口只取类型，校验在 savePiProvider（用同一份 providerSaveBodySchema——那组消息自带字段名） */
export const harnessProvidersSaveInput = z.object({
  ...P,
  body: z.custom<z.input<typeof providerSaveBodySchema>>(() => true, { error: () => 'body 缺失' }),
});
export const hrResolveInput = z.object({
  ...P,
  id: z.number().int().nonnegative(),
  action: z.enum(['approve', 'reject'], { message: 'action 只认 approve/reject' }),
});
// —— MCP 写操作（批 2 新）：body 原样交给 mcp.ts 的手写校验器（批 8 再 Zod 化） ——
export const mcpCreateInput = z.object({ ...P, body: z.unknown() });
export const mcpUpdateInput = z.object({ ...P, id: z.string().min(1), body: z.unknown() });
export const mcpApproveInput = z.object({ ...P, id: z.string().min(1), body: z.unknown() });

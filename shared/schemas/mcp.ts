// MCP（Model Context Protocol）这一路跨信任边界的数据形状（Zod schema）：服务器报上来的工具、核实后记进登记表的
// 授权条目、工具返回的文本块。约束同 shared/schemas/common.ts：只依赖 zod 与 shared/ 内部的相对路径。
import { z } from 'zod';

/** 工具名：字母、数字、下划线、点、短横，1–128 字符（运行时把它们改名为 hardesk_mcp_<序号>，原名只做标签） */
export const MCP_TOOL_NAME_RE = /^[A-Za-z0-9_.-]{1,128}$/;

/** 服务器报上来的一个工具。inputSchema 只认 type=object 的 JSON Schema，其余字段原样留着（指纹按原文算） */
export const mcpToolSchema = z.object({
  name: z.string().regex(MCP_TOOL_NAME_RE),
  description: z.string().optional(),
  inputSchema: z.object({ type: z.literal('object') }).passthrough(),
});

/** 核实后记在登记表 verified_tools 里的一条：工具本身 + 指纹 + 谁在何时批的 + 这一批授权的号 */
export const verifiedToolSchema = mcpToolSchema.extend({
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  approvedBy: z.string(),
  approvedAt: z.string(),
  grantId: z.string(),
});

/** 工具返回的内容块：只收文本（图片、资源等一律拒收） */
export const mcpTextBlockSchema = z.object({ type: z.literal('text'), text: z.string() });

/** 服务器报上来的一个工具（Hardesk 内部转手时另带按原文算的 fingerprint，见 backend/mcp-http.ts 的 McpTool） */
export type McpToolSpec = z.infer<typeof mcpToolSchema>;
export type VerifiedTool = z.infer<typeof verifiedToolSchema>;

// —— 连接登记表（public.hardesk_mcp_server）：新建 / 修改的 body 与核实工具的 body ——

export const MCP_ID_RULE = 'MCP ID 须为 1–64 个小写英文字母、数字、短横线或下划线，并以字母或数字开头';
/** 连接 id：小写字母或数字开头，其后小写字母、数字、短横线、下划线，至多 64 字符 */
export const mcpIdSchema = z.string({ error: MCP_ID_RULE }).regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, MCP_ID_RULE);

const MCP_NAME_RULE = 'MCP 名称须为 1–100 个字符，不含控制字符';
const MCP_URL_RULE = 'MCP 地址须为长度不超过 2048 的 HTTP(S) URL，且不含凭据、查询参数或片段';
const notSettings = (issue: { code: string }) => issue.code === 'unrecognized_keys' ? '存在不支持的 MCP 设置字段' : 'MCP 设置须为 JSON 对象';

/** 地址规则：长度不超限；不含空白、控制字符、反斜杠、?、#；形如 http(s)://<主机>/…；能解析；不内嵌账号密码 */
function isMcpAddress(url: string): boolean {
  if (url.length > 2048 || /[\s\x00-\x1f\x7f\\?#]/.test(url) || !/^https?:\/\/[^/@]+(?:\/|$)/i.test(url)) return false;
  try {
    const address = new URL(url);
    return !address.username && !address.password && address.href.length <= 2048;
  } catch {
    return false;
  }
}

/** 一条连接的设置。规则原先手写在 backend/mcp.ts 的 settingsOf，文案原样搬来。
 *  名字两端的空白去掉，地址按 URL 解析结果归一（与原先一致）；不认识的键拒收。 */
export const mcpSettingsSchema = z.strictObject({
  name: z.string({ error: MCP_NAME_RULE }).trim()
    .refine((name) => name.length <= 100 && name !== '' && !/[\x00-\x1f\x7f]/.test(name), { error: MCP_NAME_RULE }),
  url: z.string({ error: MCP_URL_RULE }).refine(isMcpAddress, { error: MCP_URL_RULE }).transform((url) => new URL(url).href),
  enabled: z.boolean({ error: 'MCP enabled 须为布尔值' }),
}, { error: notSettings });
export type McpSettings = z.output<typeof mcpSettingsSchema>;

/** 新建一条连接：设置之外带上 id */
export const mcpCreateBodySchema = z.strictObject({ ...mcpSettingsSchema.shape, id: mcpIdSchema }, { error: notSettings });
export type McpCreateBody = z.input<typeof mcpCreateBodySchema>;

/** 核实一个发现的工具：必须明确核实了只读行为（verifiedReadOnly 只认真）。入口只取类型，approveMcpTool 用它校验 */
export const mcpApproveBodySchema = z.object({ name: z.string().min(1), fingerprint: z.string().min(1), verifiedReadOnly: z.literal(true) });
export type McpApproveBody = z.input<typeof mcpApproveBodySchema>;

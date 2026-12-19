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

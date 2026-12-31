// MCP（Model Context Protocol）这一路跨信任边界的数据形状（Zod schema）：服务器报上来的工具、核实后记进登记表的
// 授权条目、工具返回的文本块。约束同 shared/schemas/common.ts：只依赖 zod 与 shared/ 内部的相对路径。
import { z } from 'zod';
import { P } from './common.js';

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

// —— auth（2026-12-21 丙档）：这台服务器怎么带凭据。null/缺省＝不带（{ type: 'none' }）；
//    group＝引用用户级保险箱里的一个凭据组（条目：key 引用 / OAuth 令牌），原文不进登记表。 ——

export const MCP_AUTH_RULE = 'MCP auth 须为 { "type": "none" } 或 { "type": "group", "group": "<凭据组 ID>" }';
/** 凭据组 / OAuth 条目的 ID：服务端生成（cg-… / oe-… 前缀 + UUID），这里只挡明显垃圾 */
export const VAULT_ID_RULE = '凭据组 ID 须为 1–80 个小写字母、数字或短横线，并以字母或数字开头';
export const vaultIdSchema = z.string({ error: VAULT_ID_RULE }).regex(/^[a-z0-9][a-z0-9-]{0,79}$/, VAULT_ID_RULE);

/** 纯 TS 形状（登记表 auth 列与前端共用；规则见 mcpAuthSchema） */
export type McpAuth = { type: 'none' } | { type: 'group'; group: string };
export const mcpAuthNoneSchema = z.strictObject({ type: z.literal('none') });
export const mcpAuthGroupSchema = z.strictObject({ type: z.literal('group'), group: vaultIdSchema });
export const mcpAuthSchema: z.ZodType<McpAuth> = z.discriminatedUnion('type', [mcpAuthNoneSchema, mcpAuthGroupSchema], { error: MCP_AUTH_RULE });

/** 一条连接的设置。规则原先手写在 backend/mcp.ts 的 settingsOf，文案原样搬来。
 *  名字两端的空白去掉，地址按 URL 解析结果归一（与原先一致）；不认识的键拒收。
 *  auth 缺省＝不带凭据（{ type: 'none' }）——存量入参不带 auth 也照收。 */
export const mcpSettingsSchema = z.strictObject({
  name: z.string({ error: MCP_NAME_RULE }).trim()
    .refine((name) => name.length <= 100 && name !== '' && !/[\x00-\x1f\x7f]/.test(name), { error: MCP_NAME_RULE }),
  url: z.string({ error: MCP_URL_RULE }).refine(isMcpAddress, { error: MCP_URL_RULE }).transform((url) => new URL(url).href),
  enabled: z.boolean({ error: 'MCP enabled 须为布尔值' }),
  auth: mcpAuthSchema.default({ type: 'none' }),
}, { error: notSettings });
export type McpSettings = z.output<typeof mcpSettingsSchema>;

// —— 凭据组（Vault，2026-12-21 丙档）：用户级保险箱里的命名条目组，MCP 登记按组引用。
//    key 条目＝引用保险箱里已有的一个 key（按名字），发成 HTTP 头（缺省 Authorization: Bearer <值>）；
//    oauth 条目＝OAuth 流程产出的令牌条目，客户端只按 id 引用（原文只写不读）。 ——

export const VAULT_GROUP_NAME_RULE = '凭据组名称须为 1–100 个字符，不含控制字符';
const VAULT_HEADER_RULE = 'Header 名须为 1–64 个 HTTP 头合法字符（字母、数字与 -_!#$%&\'*+.^`|~），不含空格或冒号';
const VAULT_SCHEME_RULE = 'scheme 须为不超过 64 个字符且不含空白或控制字符（空字符串＝把 key 原样作为头值发送）';

export const vaultHeaderSchema = z.string({ error: VAULT_HEADER_RULE })
  .refine((h) => /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,64}$/.test(h), { error: VAULT_HEADER_RULE });
export const vaultSchemeSchema = z.string({ error: VAULT_SCHEME_RULE })
  .refine((s) => s.length <= 64 && !/[\s\x00-\x1f\x7f]/.test(s), { error: VAULT_SCHEME_RULE });
const VAULT_KEY_NAME_RULE = 'key 名称须为 1–100 个字符，不含控制字符';

/** 凭据组的一条（保存入参）：key 引用按名字；oauth 只带 id——由 OAuth 流程产出，客户端永不直写令牌 */
export const vaultGroupEntryInputSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('key'),
    keyName: z.string({ error: VAULT_KEY_NAME_RULE }).trim()
      .refine((n) => n.length >= 1 && n.length <= 100 && !/[\x00-\x1f\x7f]/.test(n), { error: VAULT_KEY_NAME_RULE }),
    header: vaultHeaderSchema.optional(),
    scheme: vaultSchemeSchema.optional(),
  }, { error: 'key 条目须为 { kind: "key", keyName, header?, scheme? }' }),
  z.strictObject({ kind: z.literal('oauth'), id: vaultIdSchema }, { error: 'oauth 条目只按 id 引用：{ kind: "oauth", id }' }),
], { error: '凭据条目须为 key 或 oauth 形状' });
export type VaultGroupEntryInput = z.input<typeof vaultGroupEntryInputSchema>;

/** vaultGroupSave 入参（tRPC vaultGroupSave 与服务层 saveVaultGroup 共用同一份规则） */
export const vaultGroupSaveInput = z.strictObject({
  id: vaultIdSchema.optional(),
  name: z.string({ error: VAULT_GROUP_NAME_RULE }).trim()
    .refine((n) => n.length >= 1 && n.length <= 100 && !/[\x00-\x1f\x7f]/.test(n), { error: VAULT_GROUP_NAME_RULE }),
  entries: z.array(vaultGroupEntryInputSchema, { error: 'entries 须为数组' }).max(20, { error: '一个凭据组最多 20 条' }),
});
export type VaultGroupSaveBody = z.input<typeof vaultGroupSaveInput>;

export const vaultGroupDeleteInput = z.object({ ...P, id: vaultIdSchema });
export const mcpOAuthStartInput = z.object({ ...P, serverId: z.string().min(1) });
export const mcpOAuthStatusInput = z.object({ ...P, serverId: z.string().min(1) });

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

/** 保留的登记 id（2027-01-01）：Agent 工具条目写 `server: 'hardesk'` 引用的是 Hardesk 自带的工具（file_task / list_tasks），
 *  不是登记表里的一台服务器——登记时拒绝占这个 id。自带工具随引擎版本走，不用核实。 */
export const SELF_MCP_ID = 'hardesk';
const SELF_ID_RULE = `MCP ID「${SELF_MCP_ID}」留给 Hardesk 自带的工具，不能拿它登记外部服务器`;

/** 新建一条连接：设置之外带上 id */
export const mcpCreateBodySchema = z.strictObject({
  ...mcpSettingsSchema.shape,
  id: mcpIdSchema.refine((id) => id !== SELF_MCP_ID, { error: SELF_ID_RULE }),
}, { error: notSettings });
export type McpCreateBody = z.input<typeof mcpCreateBodySchema>;

/** 核实一个发现的工具：必须明确核实了只读行为（verifiedReadOnly 只认真）。入口只取类型，approveMcpTool 用它校验 */
export const mcpApproveBodySchema = z.object({ name: z.string().min(1), fingerprint: z.string().min(1), verifiedReadOnly: z.literal(true) });
export type McpApproveBody = z.input<typeof mcpApproveBodySchema>;

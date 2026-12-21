// Agent 定义的 Zod 入口（前后端共用）：十三字段的完整定义、保存时的补丁、按 id 定位的入参。
// 规格见 docs/agent-definition/02-agent.md、03-model-harness-mode-tools.md；不依赖 zod 的类型与判定在
// 同目录的 agentDef.ts（画布的流程合同本地跑，那一页不带 zod）。
// 约束同 shared/schemas/common.ts：只依赖 zod 与 shared/ 内部的相对路径，不碰 Node 与浏览器 API。
import { z } from 'zod';
import { AGENT_HARNESSES, AGENT_ID_PATTERN, AGENT_ID_RULE, AGENT_MODES, PERMISSION_POLICIES, type AgentDefinition } from './agentDef.js';
import { LIMIT_FIELDS, type RunLimits } from './limits.js';
import { SKILL_MODES } from './skills.js';
import { P } from './common.js';

const nonEmpty = (what: string) => z.string({ error: `${what}不能为空` }).trim().min(1, { error: `${what}不能为空` });
const received = (issue: { input?: unknown }) => `（收到 ${JSON.stringify(issue.input)}）`;

/** 运行上限（limits）：规则与人话在 limits.ts，这里是 Zod 入口。写死的类型标注让编译器核对它与 RunLimits 一致 */
export const runLimitsSchema: z.ZodType<RunLimits> = z.strictObject({
  maxCredits: z.number({ error: LIMIT_FIELDS.maxCredits.message }).refine(LIMIT_FIELDS.maxCredits.ok, { error: LIMIT_FIELDS.maxCredits.message }).optional(),
  maxRetries: z.number({ error: LIMIT_FIELDS.maxRetries.message }).refine(LIMIT_FIELDS.maxRetries.ok, { error: LIMIT_FIELDS.maxRetries.message }).optional(),
}, {
  error: (issue) => issue.code === 'unrecognized_keys'
    ? `不认识的键：${issue.keys.join('、')}（只认 maxCredits、maxRetries）`
    : '须为对象 { maxCredits?, maxRetries? }',
});

const toolConfig = z.strictObject({
  name: nonEmpty('工具名'),
  enabled: z.boolean({ error: (issue) => `enabled 须为布尔值${received(issue)}` }).optional(),
  permission_policy: z.strictObject({
    type: z.enum(PERMISSION_POLICIES, { error: (issue) => `权限策略只认 always_allow/always_ask${received(issue)}` }),
  }).optional(),
});
const toolEntry = z.discriminatedUnion('type', [
  // 内置工具集：预设由行为档推出，configs 只在要改缺省时才写
  z.strictObject({ type: z.literal('builtin'), configs: z.array(toolConfig).default([]) }),
  // MCP 工具集：引用项目里登记的一台服务器（登记制；地址与钥匙不在 Agent 里）
  z.strictObject({ type: z.literal('mcp'), server: nonEmpty('MCP 登记 id'), configs: z.array(toolConfig).default([]) }),
  // 自定义工具：模型发起调用、人执行后回传结果（规则与不依赖 zod 的 customToolProblems 同一份）
  z.strictObject({
    type: z.literal('custom'),
    name: z.string().min(1, { error: '自定义工具的 name 须为 1–128 个字符' }).max(128, { error: '自定义工具的 name 须为 1–128 个字符' })
      .refine(name => !name.startsWith('mcp__'), { error: '自定义工具的 name 不能以 mcp__ 开头（那是 MCP 工具的前缀）' }),
    description: z.string().min(1, { error: '自定义工具的 description 须为 1–4096 个字符' }).max(4096, { error: '自定义工具的 description 须为 1–4096 个字符' }),
    input_schema: z.record(z.string(), z.json()).refine(
      schema => Boolean(schema.properties) && typeof schema.properties === 'object' && !Array.isArray(schema.properties),
      { error: '自定义工具的 input_schema 须为 object 且带 properties' }),
  }),
]);

/** 同一个 Agent 里自定义工具不重名（跨条目的规则，挂在 tools 数组上） */
function uniqueCustomTools(ctx: { value: z.output<typeof toolEntry>[]; issues: z.core.$ZodRawIssue[] }): void {
  const names = new Set<string>();
  for (const [i, entry] of ctx.value.entries()) {
    if (entry.type !== 'custom') continue;
    if (names.has(entry.name)) ctx.issues.push({ code: 'custom', input: entry, path: [i, 'name'], message: `自定义工具「${entry.name}」与同一 Agent 里的另一个重名` });
    names.add(entry.name);
  }
}

/** 十三个字段各自的规则（不带缺省：完整定义、内联、补丁三处共用） */
export const agentFields = {
  name: z.string({ error: 'name 不能为空' }).trim().min(1, { error: 'name 不能为空' }).max(256, { error: 'name 最长 256 个字符' }),
  description: z.string({ error: 'description 须为字符串' }).max(4000, { error: 'description 最长 4000 个字符' }),
  // 未知键与 params 的取值用 z.json() 兜底而不是 unknown：会经 tRPC 到前端，带 unknown 的对象在推导类型时会丢掉已知键
  metadata: z.record(z.string(), z.json(), { error: 'metadata 须为键值对' }),
  model: z.strictObject({
    id: nonEmpty('模型 id'),
    effort: z.string().optional(), // 推理强度：档位按模型在供应商里声明，形状层不写死档位集合
    params: z.record(z.string(), z.json(), { error: 'params 须为键值对（传给模型的其他调用参数）' }),
  }),
  harness: z.enum(AGENT_HARNESSES, { error: (issue) => `harness 只认 ${AGENT_HARNESSES.join('/')}${received(issue)}` }),
  mode: z.enum(AGENT_MODES, { error: (issue) => `mode 只认 ${AGENT_MODES.join('/')}${received(issue)}` }),
  tools: z.array(toolEntry).max(20, { error: 'tools 最多 20 条' }).check(uniqueCustomTools),
  system: z.string({ error: 'system 须为字符串' }).max(32000, { error: 'system 最长 32000 个字符' }),
  skills: z.array(z.strictObject({
    id: nonEmpty('技能 id'),
    version: z.string().trim().min(1, { error: 'version 须为非空字符串' }).optional(), // 省略＝跟随最新
    mode: z.enum(SKILL_MODES, { error: (issue) => `mode 只认 ${SKILL_MODES.join('/')}${received(issue)}` }).optional(), // 省略＝钉住
  })).max(20, { error: '最多挂 20 个技能' }),
  memory: z.array(z.strictObject({
    store: nonEmpty('记忆库'),
    access: z.enum(['read_only', 'read_write'], { error: (issue) => `access 只认 read_only/read_write${received(issue)}` }),
    instructions: z.string().max(4096, { error: 'instructions 最长 4096 个字符' }).optional(),
  })).max(8, { error: '最多挂 8 个记忆库' }),
  limits: runLimitsSchema,
};

export const agentIdSchema = z.string({ error: AGENT_ID_RULE }).regex(AGENT_ID_PATTERN, { error: AGENT_ID_RULE });

/** 完整的 Agent 定义（agents/<id>.json 的文件内容）。类型标注让编译器核对它与 AgentDefinition 一致 */
export const agentDefinitionSchema: z.ZodType<AgentDefinition> = z.strictObject({
  id: agentIdSchema,
  name: agentFields.name,
  description: agentFields.description.default(''),
  metadata: agentFields.metadata.default({}),
  // 存下来的定义里 model.params 恒在（没写＝空对象）；补丁与覆盖里它可省
  model: agentFields.model.extend({ params: agentFields.model.shape.params.default({}) }),
  harness: agentFields.harness,
  mode: agentFields.mode,
  tools: agentFields.tools.default([]),   // 不写 tools＝不带工具，内置工具不会自动启用
  system: agentFields.system.default(''),
  skills: agentFields.skills.default([]),
  memory: agentFields.memory.default([]),
  limits: agentFields.limits.default({}),
  version: z.number({ error: 'version 须为正整数' }).int({ error: 'version 须为正整数' }).min(1, { error: 'version 从 1 起' }),
});

/** 保存时的补丁：省略的字段不动；写出来的字段整体替换（数组整体替换，metadata 按键合并） */
export const agentPatchSchema = z.strictObject({
  id: agentIdSchema,
  name: agentFields.name.optional(),
  description: agentFields.description.optional(),
  metadata: agentFields.metadata.optional(),
  model: agentFields.model.partial({ effort: true, params: true }).optional(),
  harness: agentFields.harness.optional(),
  mode: agentFields.mode.optional(),
  tools: agentFields.tools.optional(),
  system: agentFields.system.optional(),
  skills: agentFields.skills.optional(),
  memory: agentFields.memory.optional(),
  limits: agentFields.limits.optional(),
});
/** 补丁的读法（缺省已补齐）与写法（可省的都还没补） */
export type AgentPatch = z.output<typeof agentPatchSchema>;
export type AgentPatchInput = z.input<typeof agentPatchSchema>;

/** 按 id 定位（读、归档、版本历史） */
export const agentByIdInput = z.object({ ...P, id: agentIdSchema });
const expectedVersionSchema = z.number({ error: 'expectedVersion 须为正整数' }).int({ error: 'expectedVersion 须为正整数' }).min(1, { error: 'expectedVersion 须为正整数' });
/** 保存：带 expectedVersion 时，库里的版本和它不一致就拒绝（期间被别人改过） */
export const agentSaveInput = z.strictObject({ ...P, agent: agentPatchSchema, expectedVersion: expectedVersionSchema.optional() });
/** REST 的 PUT /agents/:id 请求体：id 在路径上，补丁里不用再写 */
export const agentSaveBody = z.strictObject({ agent: agentPatchSchema.partial({ id: true }), expectedVersion: expectedVersionSchema.optional() });

// Agent 卡相关的数据形状（Zod schema，前后端共用）：props、运行上限、卡的声明、卡上引用的 MCP 列表、产物附带的文件清单。
// 约束同 shared/schemas/common.ts：只依赖 zod 与 shared/ 内部的相对路径，不碰 Node 与浏览器 API。
import { z } from 'zod';
import { LIMIT_FIELDS, type RunLimits } from './limits.js';
import type { SkillBinding } from './skills.js';

export type { RunLimits };

/** 卡上的运行上限（props.limits）。规则与人话在同目录的 limits.ts（那份不依赖 zod，画布上的节点校验共用同一份规则）；
 *  这里是 Zod 入口：卡声明走配置保存时用它校验，报错按路径点名到那一项。写死的类型标注让编译器核对它与 RunLimits 一致。 */
export const runLimitsSchema: z.ZodType<RunLimits> = z.strictObject({
  maxCredits: z.number({ error: LIMIT_FIELDS.maxCredits.message }).refine(LIMIT_FIELDS.maxCredits.ok, { error: LIMIT_FIELDS.maxCredits.message }).optional(),
  maxRetries: z.number({ error: LIMIT_FIELDS.maxRetries.message }).refine(LIMIT_FIELDS.maxRetries.ok, { error: LIMIT_FIELDS.maxRetries.message }).optional(),
}, {
  error: (issue) => issue.code === 'unrecognized_keys'
    ? `不认识的键：${issue.keys.join('、')}（只认 maxCredits、maxRetries）`
    : '须为对象 { maxCredits?, maxRetries? }',
});

/** 卡的 props（库里 agents.props、hardesk.json 的 agents[].props）。已知键之外的原样保留。
 *  未知键与 params 的取值用 z.json() 兜底而不是 unknown：这几样会经 tRPC 到前端，带 unknown 的对象在它推导
 *  输出类型时会丢掉已知键（见 shared/schemas/config.ts 的说明）；库里与文件里本来就只可能是 JSON。 */
export const agentPropsSchema = z.object({
  systemPrompt: z.string().optional(),
  thinking: z.string().optional(),
  params: z.record(z.string(), z.json()).optional(),
  limits: runLimitsSchema.optional(),
}).catchall(z.json());
export type AgentProps = z.infer<typeof agentPropsSchema>;

export const AGENT_MODES = ['auto', 'plan', 'ask', 'implement'] as const;
export type AgentMode = (typeof AGENT_MODES)[number];
export const AGENT_STATUSES = ['active', 'retired'] as const;

/** hardesk.json 里的一张卡（agents[]，camelCase；入库时落 snake_case 列）。
 *  只把引擎本来就要求的两样设为必填：slug 是被引用的键，modelRef 须非空。其余可省，未知键原样保留（配置页原样回传）。
 *  形状之外的语义留给 resolveCfg：harness 是否在注册表、思考档位、技能绑定、工位能否解析。 */
export const agentCardDeclSchema = z.object({
  slug: z.string({ error: '须为非空字符串' }).min(1, '须为非空字符串'),
  name: z.string().optional(),
  role: z.string().optional(),
  modelRef: z.string({ error: (issue) => `须为非空字符串（收到 ${JSON.stringify(issue.input)}）` })
    .min(1, { error: (issue) => `须为非空字符串（收到 ${JSON.stringify(issue.input)}）` }),
  description: z.string().optional(),
  harness: z.string().optional(),
  props: agentPropsSchema.nullish(),
  mcps: z.array(z.string()).optional(),
  /** 技能绑定（裸字符串＝pinned，或 { identifier, mode }）。这里只定型不校验：绑的技能存不存在、mode 合不合法
   *  由 resolveCfg 的 validateBindings 查，报错带技能名。 */
  skills: z.custom<SkillBinding[]>(() => true).optional(),
  mode: z.enum(AGENT_MODES, { error: (issue) => `只认 auto/plan/ask/implement（收到 ${JSON.stringify(issue.input)}）` }).optional(),
  status: z.enum(AGENT_STATUSES, { error: (issue) => `只认 active/retired（收到 ${JSON.stringify(issue.input)}）` }).optional(),
}).catchall(z.json());
export type AgentCardDecl = z.output<typeof agentCardDeclSchema>;

/** 卡引用的 MCP 连接 id 列表（库里 agents.mcps） */
export const stringListSchema = z.array(z.string());

/** 文件类产物附带的仓库内相对路径（库里 artifacts.files；JSON 文本列） */
export const artifactFilesSchema = z.array(z.string());

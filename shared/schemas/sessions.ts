// 会话（Sessions，2026-12-21 乙档）的前后端共用 schema：形态/状态/停止原因、客户端与平台事件的载荷、
// tRPC 入参（sessionsCreate/Get/List/Update/Events 与批量发事件）。
// 规格见 docs/agent-definition/05-runtime.md（会话、事件、三个接口、停止原因、打断与中途追加指令、用量）。
// 约束同 shared/schemas/common.ts：只依赖 zod 与 shared/ 内部的相对路径，不碰 Node 与浏览器 API。
import { z } from 'zod';
import { P } from './common.js';
import { OUTCOME_VERDICTS } from './outcome.js';

// —— 会话本体 ————————————————————————————————————————————————

/** 会话的三种形态（规格 05 §一）：节点会话 / 聊天会话 / 建线会话，跑同一套运行协议 */
export const SESSION_KINDS = ['node', 'chat', 'ar'] as const;
export type SessionKind = (typeof SESSION_KINDS)[number];
export const SESSION_KIND_RULE = '会话形态只认 node（节点会话）/ chat（聊天会话）/ ar（建线会话）';

/** 会话四状态（规格 05 §一「状态」）：idle 等输入、running 执行中、rescheduling 重调度沙箱、terminated 已终止 */
export const SESSION_STATUSES = ['idle', 'running', 'rescheduling', 'terminated'] as const;
export type SessionStatus = (typeof SESSION_STATUSES)[number];

/** 停止原因（规格 05 §三）：会话每回到 idle 都带一个；event_ids 列出 requires_action 期间等待回传/审批的
 *  平台事件 id（agent.custom_tool_use / 等确认的 agent.tool_use） */
export const STOP_REASON_TYPES = ['end_turn', 'requires_action', 'retries_exhausted', 'refusal'] as const;
export type StopReasonType = (typeof STOP_REASON_TYPES)[number];
export const stopReasonSchema = z.object({
  type: z.enum(STOP_REASON_TYPES),
  event_ids: z.array(z.string()).optional(),
});
export type StopReason = z.infer<typeof stopReasonSchema>;

/** 会话累计用量（输入／输出／缓存读取 token）：从 span.model_request_end 逐次累加，session.usage 事件整体覆盖 */
export const sessionUsageSchema = z.object({
  input: z.number({ error: '用量须为非负数字' }).nonnegative({ error: '用量须为非负数字' }),
  output: z.number({ error: '用量须为非负数字' }).nonnegative({ error: '用量须为非负数字' }),
  cacheRead: z.number({ error: '用量须为非负数字' }).nonnegative({ error: '用量须为非负数字' }),
});
export type SessionUsage = z.infer<typeof sessionUsageSchema>;

const recordSchema = z.record(z.string(), z.unknown());

// —— 事件名与载荷（规格 05 §三；名字是厂商的，载荷形状 Hardesk 定案）——————————————————

/** 客户端发往平台的事件（一批 1–10 条，整批原子校验——一条非法整批零写入）。
 *  user.define_outcome（2026-12-22 丁档，规格 08「验收目标」）：验收目标经它下发——Hardesk 里由验收目标闸
 *  在开跑评估前代客户端落进评估会话（平台代发，插入即算已处理），交互面不收它（状态闸只放行其余四种）。 */
export const USER_EVENT_NAMES = ['user.message', 'user.interrupt', 'user.custom_tool_result', 'user.tool_confirmation', 'user.define_outcome'] as const;
export type UserEventName = (typeof USER_EVENT_NAMES)[number];

/** 平台发往客户端的事件（span.outcome_evaluation_*：2026-12-22 丁档，规格 08「验收目标」——评估进度） */
export const PLATFORM_EVENT_NAMES = [
  'agent.message', 'agent.thinking',
  'agent.tool_use', 'agent.tool_result', 'agent.mcp_tool_use', 'agent.mcp_tool_result', 'agent.custom_tool_use',
  'session.status_running', 'session.status_idle', 'session.updated', 'session.deleted', 'session.error', 'session.usage',
  'span.model_request_start', 'span.model_request_end',
  'span.outcome_evaluation_start', 'span.outcome_evaluation_end',
] as const;
export type PlatformEventName = (typeof PLATFORM_EVENT_NAMES)[number];

export const EVENT_NAME_RULE = '事件名不认识——客户端事件只收 ' + USER_EVENT_NAMES.join(' / ');

/** 工具名（自定义工具与审批回传共用）：1–128 字符 */
const toolNameSchema = z.string({ error: '工具名须为字符串' }).min(1, { error: '工具名不能为空' }).max(128, { error: '工具名最长 128 个字符' });

/** 客户端事件的载荷（按 name 对应的 schema 校验；服务层逐条给出人话，一条非法整批不写） */
export const USER_EVENT_PAYLOAD_SCHEMAS = {
  'user.message': z.object({
    text: z.string({ error: '消息正文须为文本' })
      .min(1, { error: '消息正文不能为空' })
      .max(20000, { error: '消息正文最长 20000 个字符' })
      .refine(v => v.trim().length > 0, { error: '消息正文不能全是空白——先写点内容再发' }),
  }),
  'user.interrupt': z.object({}),
  'user.custom_tool_result': z.object({
    tool: toolNameSchema,
    result: z.string({ error: '工具回传须为文本' }).min(1, { error: '工具回传不能为空' }).max(200000, { error: '工具回传最长 200000 个字符' }),
  }),
  'user.tool_confirmation': z.object({
    tool: toolNameSchema,
    decision: z.enum(['approve', 'reject'], { error: 'decision 只认 approve（批准）/ reject（拒绝）' }),
    note: z.string({ error: '备注须为文本' }).max(2000, { error: '备注最长 2000 个字符' }).optional(),
  }),
  // 验收目标下发（2026-12-22 丁档）：平台代客户端落进评估会话（插入即算已处理，不经交互状态闸）
  'user.define_outcome': z.object({
    description: z.string({ error: '交付要求（description）须为文本' }),
    rubric: z.string({ error: '评分标准（rubric）须为文本' }),
  }),
} as const satisfies Record<UserEventName, z.ZodType>;

/** 平台事件的载荷（emitSessionEvent 按 name 校验；会话存储/转发只认这些形状） */
export const PLATFORM_EVENT_PAYLOAD_SCHEMAS = {
  'agent.message': z.object({ text: z.string(), delta: z.boolean() }),
  'agent.thinking': z.object({ text: z.string() }),
  'agent.tool_use': z.object({ id: z.string(), name: z.string(), input: z.unknown() }),
  'agent.tool_result': z.object({ id: z.string(), name: z.string(), output: z.string().optional(), isError: z.boolean().optional() }),
  'agent.mcp_tool_use': z.object({ id: z.string(), name: z.string(), input: z.unknown() }),
  'agent.mcp_tool_result': z.object({ id: z.string(), name: z.string(), output: z.string().optional(), isError: z.boolean().optional() }),
  'agent.custom_tool_use': z.object({ tool: z.string(), input: z.unknown() }),
  'session.status_running': z.object({}),
  'session.status_idle': z.object({ stop_reason: stopReasonSchema }),
  'session.updated': z.object({ fields: z.array(z.string()) }),
  'session.deleted': z.object({}),
  'session.error': z.object({ message: z.string() }),
  'session.usage': z.object({ usage: sessionUsageSchema }),
  'span.model_request_start': z.object({}),
  'span.model_request_end': z.object({
    usage: z.object({
      input: z.number({ error: '用量须为非负数字' }).nonnegative({ error: '用量须为非负数字' }),
      output: z.number({ error: '用量须为非负数字' }).nonnegative({ error: '用量须为非负数字' }),
      cacheRead: z.number().nonnegative().optional(),
      cacheWrite: z.number().nonnegative().optional(),
    }),
    durationMs: z.number().nonnegative().optional(),
  }),
  // 验收目标闸的评估进度（2026-12-22 丁档）：开跑评估前发 start；结论落定后发 end（verdict=落库的那一种）
  'span.outcome_evaluation_start': z.object({
    iteration: z.number({ error: 'iteration 须为数字' }).int({ error: 'iteration 须为整数' }).min(1, { error: 'iteration 从 1 起' }),
    station: z.string({ error: 'station 须为文本' }),
  }),
  'span.outcome_evaluation_end': z.object({
    iteration: z.number({ error: 'iteration 须为数字' }).int({ error: 'iteration 须为整数' }).min(1, { error: 'iteration 从 1 起' }),
    verdict: z.enum(OUTCOME_VERDICTS, { error: 'verdict 只认五种评估结论' }),
    summary: z.string({ error: 'summary 须为文本' }),
    gaps: z.array(z.string({ error: '缺项须为文本' }), { error: 'gaps 须为字符串数组' }),
  }),
} as const satisfies Record<PlatformEventName, z.ZodType>;

// —— 线格式与 tRPC 入参 ————————————————————————————————————————————

/** 一条客户端事件的线格式：name + payload。payload 按 name 对应的 schema 由服务层校验（逐条人话） */
export const clientEventWire = z.object({
  name: z.string({ error: '事件名须为字符串' }).min(1, { error: '事件名不能为空' }),
  payload: recordSchema.default({}),
});
export type ClientEventWire = z.infer<typeof clientEventWire>;

/** 批量发事件（三个接口之一「发事件」）：一批 1–10 条，整批原子校验 */
export const userEventsBatch = z.object({
  events: z.array(clientEventWire)
    .min(1, { error: '一批至少 1 条事件' })
    .max(10, { error: '一批最多 10 条事件——拆开分批发' }),
});

export const sessionsCreateInput = z.object({
  ...P,
  kind: z.enum(SESSION_KINDS, { error: SESSION_KIND_RULE }),
  taskId: z.string().min(1).nullish(),
  nodeName: z.string().min(1).nullish(),
  title: z.string().max(500, { error: '标题最长 500 个字符' }).optional(),
  /** 冻结快照：创建那一刻的 Agent 定义（钉住的版本＋会话级覆盖）＋运行环境配置——之后改定义不影响在跑的会话 */
  snapshot: recordSchema,
  metadata: recordSchema.optional(),
});
export type SessionsCreateInput = z.infer<typeof sessionsCreateInput>;

/** 会话按 id 定位（id 是 UUID——短 id 在这里不认） */
export const sessionIdInput = z.object({ ...P, id: z.string().min(1) });

export const sessionsListInput = z.object({
  ...P,
  taskId: z.string().min(1).optional(),
  kind: z.enum(SESSION_KINDS, { error: SESSION_KIND_RULE }).optional(),
});

/** 用量汇总（成本口径：会话→任务→流程→项目）：按任务、按流程过滤；都不给＝整个项目 */
export const sessionsUsageInput = z.object({
  ...P,
  taskId: z.string().min(1).optional(),
  workflow: z.string().min(1).optional(),
});

/** 会话里能改什么（规格 05 §一「会话里能改什么」）：标题/元数据任意状态可改（元数据按键合并）；
 *  工具、MCP 仅 idle 时可改（整体替换）；模型、系统提示词、技能、凭据、运行环境创建后冻结，不可改 */
export const sessionsUpdateInput = z.object({
  ...P,
  id: z.string().min(1),
  title: z.string().max(500, { error: '标题最长 500 个字符' }).optional(),
  metadata: recordSchema.optional(),
  tools: z.unknown().optional(), // 整体替换；只在 idle 时收（服务层卡状态）
});

/** 列历史（三个接口之一）：names 过滤事件类型；processedAtGte 断线续传锚点（ISO，大于等于）；
 *  cursor 上一页末尾的事件 id（返回严格排在它之后的事件）；limit 缺省 100、最大 500 */
export const sessionsEventsInput = z.object({
  ...P,
  id: z.string().min(1),
  names: z.array(z.string().min(1)).optional(),
  processedAtGte: z.string().optional(),
  cursor: z.string().min(1).optional(),
  limit: z.number().int({ error: 'limit 须为整数' }).positive({ error: 'limit 须为正整数' }).optional(),
});

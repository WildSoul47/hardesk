// Webhook 通知的入参形状与事件清单（2026-12-22 丁档，规格 08「Webhook 通知」）：前后端共用（tRPC procedure
// 的 .input(...) 与前端表单都从这里取）。约束：只依赖 zod，不碰 Node 与浏览器 API。
import { z } from 'zod';
import { P } from './common.js';

/** 事件清单（本批定下，按 Hardesk 自己的资源——不是智谱的 33 种）：事件名即投递请求体里的 type。
 *  每条通知的 data 只放资源 id 与摘要（标题、状态、停止原因、一句话），不含完整资源——收到后按 id 回查。 */
export const WEBHOOK_EVENTS = [
  // 任务：提单 → 停下等人 → 完成 → 合入 → 弃置
  'task.filed',
  'task.awaiting_human',
  'task.completed',
  'task.merged',
  'task.abandoned',
  // 会话：节点会话与聊天会话回到空闲（data 带 stopReason）
  'session.idle',
  // Agent 库：保存（新版本）、归档
  'agent.saved',
  'agent.archived',
  // 定时任务：被触发、一次运行结束
  'schedule.triggered',
  'schedule.run_finished',
  // 记忆库：一次写入落定
  'memory.written',
  // 测试：设置页「发测试事件」排的样例通知
  'webhook.test',
] as const;

export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

/** 单个事件名的人话校验（写错时指路到清单，不回显英文枚举错误） */
export const webhookEventsSchema = z.enum(WEBHOOK_EVENTS, {
  error: () => `不是清单里的事件名——可选：${WEBHOOK_EVENTS.join('、')}`,
});

/** 订阅的事件：空数组或省略＝全部事件（notify 按这个语义过滤） */
export const webhookSubscriptionSchema = z.array(webhookEventsSchema);

/** 保存（新建/编辑）：id 缺省＝新建。secret 缺省＝编辑时保留原密钥、新建时自动生成；给值＝替换。 */
export const webhookSaveInput = z.object({
  ...P,
  id: z.string().min(1).optional(),
  url: z.string().min(1, '接收地址不能为空'),
  events: webhookSubscriptionSchema.optional(),
  secret: z.string().min(1).optional(),
});

export type WebhookSaveBody = z.infer<typeof webhookSaveInput>;

/** 启用/停用 */
export const webhookSetStatusInput = z.object({
  ...P,
  id: z.string().min(1),
  status: z.enum(['active', 'disabled']),
});

/** 按 webhook id 定位（投递记录等） */
export const webhookIdInput = z.object({ ...P, id: z.string().min(1) });

/** 按投递记录 id 定位（重投） */
export const webhookDeliveryIdInput = z.object({ ...P, deliveryId: z.string().min(1) });

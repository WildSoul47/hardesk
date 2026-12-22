// Webhook 通知（2026-12-22 丁档，规格 08「Webhook 通知」）：把资源的重要变化推到使用者的 HTTPS 接收服务，
// 签名遵循 Standard Webhooks；通知不含完整资源（资源 id ＋ 摘要），可能重复、乱序或丢失，不作为持久的变更日志。
// 投递：每个事件至多 3 次（含首次），两次重试间隔约 5–10 秒、20–40 秒；单次等待至多 15 秒；超过 20 分钟的待发通知放弃。
// 骨架（批 4 施工前先立接缝）：事件源只管调 notify()，投递由工作台进程里的 startWebhookDispatcher 异步做；
// 表 webhooks / webhook_deliveries 在 project-schema.ts，签名密钥在用户保险箱（键名 HARDESK_WEBHOOK_SECRET_<id>）。
import type { DbHandle } from './db/pg.js';

/** 资源的重要变化 → 投递队列（不含完整资源：资源 id ＋ 摘要）。事件名清单见 WEBHOOK_EVENTS。 */
export async function notify(_db: DbHandle, _event: string, _data: Record<string, unknown>): Promise<void> {}

/** 投递器：每个工作台进程每个项目一个，轮询待发通知并投递；返回停掉它的函数。 */
export function startWebhookDispatcher(_db: DbHandle, _opts: { pollMs?: number } = {}): () => void {
  return () => {};
}

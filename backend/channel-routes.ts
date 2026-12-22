// 渠道连接的入站路由（2026-12-22 丁档，规格 08「渠道连接（Channel）」）：聊天渠道的平台回调打到这里，
// 平台负责建或复用会话、把最终回复发回原聊天。渠道框架与四个适配器（通用 HTTP、飞书、企业微信、钉钉）在 backend/channels/。
// 骨架（批 4 施工前先立接缝）：serve.ts 把它挂在文件合同之前（单仓 /api/channels，聚合模式 /api/p/<项目名>/channels），
// 外面包一层项目作用域（会话事件的处理器据此知道在哪个项目里干活）。这些路由是外部平台调的，不走登录，
// 靠各渠道自己的签名／令牌校验。
import { Hono } from 'hono';
import type { ProjectCtx } from './serve.js';

export function channelRoutes(_pcx: ProjectCtx): Hono {
  return new Hono();
}

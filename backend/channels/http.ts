// 通用 HTTP 渠道适配器（2026-12-22 丁档）：完全可测——入站靠请求头令牌，出站把最终回复 POST 到 outboundUrl。
// 没配 outboundUrl 就只靠入站的同步回包（25 秒内没答完的回复无处投递，入站文档里写明这一点）。
// 出站体 { conversation, text, sessionId, messageId }，带与入站同一个令牌头，接收方按 messageId 对得上哪条消息。
import { ChannelSendError, channelHttp, type ChannelAdapter } from './types.js';

export const httpAdapter: ChannelAdapter = {
  kind: 'http',
  async send(secrets, config, to, text) {
    const url = typeof config.outboundUrl === 'string' ? config.outboundUrl.trim() : '';
    if (!url) return; // 没配出口：只靠同步回包，不是错
    const token = secrets.token;
    if (!token) throw new ChannelSendError('这个渠道没有入站令牌（token）——出站请求带不了同一个令牌头');
    let res: { status: number; text: string };
    try {
      res = await channelHttp()(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-hardesk-channel-token': token },
        body: JSON.stringify({ conversation: to.conversation, text, ...(to.sessionId ? { sessionId: to.sessionId } : {}), ...(to.messageId ? { messageId: to.messageId } : {}) }),
      });
    } catch (err) {
      throw new ChannelSendError(`出站地址发不过去（${url}）：${err instanceof Error ? err.message : String(err)}`);
    }
    if (res.status < 200 || res.status >= 300) {
      throw new ChannelSendError(`出站地址回了 HTTP ${res.status}——接收方要回 2xx 才算送达`);
    }
  },
};

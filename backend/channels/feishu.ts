// 飞书渠道适配器（2026-12-22 丁档）：出站取 tenant_access_token（app_id＋app_secret）后调
// im/v1/messages（群范围 receive_id_type=chat_id，个人=open_id）。核对过的文档（2026-12-22）：
// - token：POST /open-apis/auth/v3/tenant_access_token/internal，体 { app_id, app_secret }，
//   回 { code, tenant_access_token, expire }（有效期至多 2 小时）。
//   https://open.feishu.cn/document/server-docs/authentication-management/access-token/tenant_access_token_internal
// - 发消息：POST /open-apis/im/v1/messages?receive_id_type=open_id|chat_id，头 Authorization: Bearer <token>，
//   体 { receive_id, msg_type: 'text', content: JSON.stringify({ text }) }；成功 code=0（HTTP 200，失败统一 400+业务码）。
//   https://open.feishu.cn/document/server-docs/im-v1/message/create
import { ChannelSendError, cachedToken, channelHttp, platformBase, storeToken, type ChannelAdapter } from './types.js';

/** 取 tenant_access_token（按官方给的有效期缓存；自建应用 internal 版） */
async function tenantAccessToken(appId: string, appSecret: string): Promise<string> {
  const key = `feishu:${appId}`;
  const hit = cachedToken(key);
  if (hit) return hit;
  const res = await channelHttp()(`${platformBase('feishu')}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
  });
  const body = JSON.parse(res.text) as { code?: number; msg?: string; tenant_access_token?: string; expire?: number };
  if (!body.tenant_access_token || (body.code !== undefined && body.code !== 0)) {
    throw new ChannelSendError(`飞书 tenant_access_token 取不到：${body.msg ?? `HTTP ${res.status}`}`);
  }
  storeToken(key, body.tenant_access_token, body.expire ?? 7200);
  return body.tenant_access_token;
}

export const feishuAdapter: ChannelAdapter = {
  kind: 'feishu',
  async send(secrets, config, to, text) {
    const appId = String(config.appId ?? '');
    const appSecret = secrets.appSecret;
    if (!appId || !appSecret) throw new ChannelSendError('飞书渠道缺 appId 或 appSecret——到设置的「渠道连接」分区补上');
    const token = await tenantAccessToken(appId, appSecret);
    // 群范围按 chat_id 发（receive_id_type=chat_id），个人按 open_id 发——入站解析时已按 chat_type 定好
    const receiveIdType = to.group ? 'chat_id' : 'open_id';
    const res = await channelHttp()(`${platformBase('feishu')}/open-apis/im/v1/messages?receive_id_type=${receiveIdType}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8', authorization: `Bearer ${token}` },
      body: JSON.stringify({ receive_id: to.conversation, msg_type: 'text', content: JSON.stringify({ text }) }),
    });
    const body = JSON.parse(res.text) as { code?: number; msg?: string };
    if (body.code !== 0) {
      throw new ChannelSendError(`飞书发消息没成功：${body.msg ?? `HTTP ${res.status}`}`);
    }
  },
};

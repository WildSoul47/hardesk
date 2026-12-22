// 企业微信渠道适配器（2026-12-22 丁档，应用消息）：出站取 access_token（corpid＋corpsecret）后发文本。
// 核对过的文档（2026-12-22）：
// - token：GET /cgi-bin/gettoken?corpid=&corpsecret=，回 { access_token, expires_in: 7200 }。
//   https://developer.work.weixin.qq.com/document/path/91039
// - 发给个人：POST /cgi-bin/message/send?access_token=，体 { touser, msgtype: 'text', agentid, text: { content } }，
//   成功 errcode=0。注意官方 message/send 不收 chatid——
//   https://developer.work.weixin.qq.com/document/path/90236
// - 发到应用建的群聊会话：POST /cgi-bin/appchat/send?access_token=，体 { chatid, msgtype: 'text', text: { content } }。
//   https://developer.work.weixin.qq.com/document/path/90248
import { ChannelSendError, cachedToken, channelHttp, platformBase, storeToken, type ChannelAdapter } from './types.js';

/** 从企微回调的 XML 里取一个字段的值：CDATA 优先，其次裸文本（消息体是企微文档里固定的几段小 XML，够用） */
export function wecomXmlField(xml: string, tag: string): string {
  const cdata = xml.match(new RegExp(`<${tag}><!\\[CDATA\\[([\\s\\S]*?)\\]\\]></${tag}>`));
  if (cdata) return cdata[1]!;
  const bare = xml.match(new RegExp(`<${tag}>([^<]*)</${tag}>`));
  return bare ? bare[1]! : '';
}

async function accessToken(corpId: string, corpSecret: string): Promise<string> {
  const key = `wecom:${corpId}:${corpSecret.slice(-8)}`;
  const hit = cachedToken(key);
  if (hit) return hit;
  const res = await channelHttp()(`${platformBase('wecom')}/cgi-bin/gettoken?corpid=${encodeURIComponent(corpId)}&corpsecret=${encodeURIComponent(corpSecret)}`);
  const body = JSON.parse(res.text) as { access_token?: string; expires_in?: number; errmsg?: string };
  if (!body.access_token) throw new ChannelSendError(`企业微信 access_token 取不到：${body.errmsg ?? `HTTP ${res.status}`}`);
  storeToken(key, body.access_token, body.expires_in ?? 7200);
  return body.access_token;
}

export const wecomAdapter: ChannelAdapter = {
  kind: 'wecom',
  async send(secrets, config, to, text) {
    const corpId = String(config.corpId ?? '');
    const corpSecret = secrets.corpSecret;
    const agentId = Number(config.agentId);
    if (!corpId || !corpSecret) throw new ChannelSendError('企业微信渠道缺 corpId 或 corpSecret——到设置的「渠道连接」分区补上');
    const token = await accessToken(corpId, corpSecret);
    // 群范围走 appchat/send（应用建的群聊会话，按 chatid）；个人走 message/send（按 touser，带 agentid）
    const url = to.group ? `${platformBase('wecom')}/cgi-bin/appchat/send?access_token=${token}` : `${platformBase('wecom')}/cgi-bin/message/send?access_token=${token}`;
    const body = to.group
      ? { chatid: to.conversation, msgtype: 'text', text: { content: text } }
      : { touser: to.conversation, msgtype: 'text', agentid: agentId, text: { content: text } };
    const res = await channelHttp()(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const parsed = JSON.parse(res.text) as { errcode?: number; errmsg?: string };
    if (parsed.errcode !== 0) throw new ChannelSendError(`企业微信发消息没成功：${parsed.errmsg ?? `HTTP ${res.status}`}`);
  },
};

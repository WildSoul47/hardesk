// 钉钉渠道适配器（2026-12-22 丁档，企业内部机器人）：出站取 access token（appKey＋appSecret）后
// 调机器人发消息接口。核对过的文档（2026-12-22）：
// - token：POST https://api.dingtalk.com/v1.0/oauth2/accessToken，体 { appKey, appSecret }，
//   回 { accessToken, expireIn }（7200 秒）。
//   https://open.dingtalk.com/document/orgapp/obtain-org-access-token
// - 群聊：POST /v1.0/robot/groupMessages/send，头 x-acs-dingtalk-access-token，
//   体 { robotCode, openConversationId, msgKey: 'sampleText', msgParam: JSON.stringify({ content }) }。
//   https://open.dingtalk.com/document/development/the-robot-sends-a-group-message
// - 单聊：POST /v1.0/robot/oToMessages/batchSend，体 { robotCode, userIds: [staffId], msgKey, msgParam }。
//   https://open.dingtalk.com/document/development/robot-sends-a-one-to-one-message
import { ChannelSendError, cachedToken, channelHttp, platformBase, storeToken, type ChannelAdapter } from './types.js';

async function accessToken(appKey: string, appSecret: string): Promise<string> {
  const key = `dingtalk:${appKey}`;
  const hit = cachedToken(key);
  if (hit) return hit;
  const res = await channelHttp()(`${platformBase('dingtalk')}/v1.0/oauth2/accessToken`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ appKey, appSecret }),
  });
  const body = JSON.parse(res.text) as { accessToken?: string; expireIn?: number };
  if (!body.accessToken) throw new ChannelSendError(`钉钉 access token 取不到：HTTP ${res.status} ${res.text.slice(0, 200)}`);
  storeToken(key, body.accessToken, body.expireIn ?? 7200);
  return body.accessToken;
}

export const dingtalkAdapter: ChannelAdapter = {
  kind: 'dingtalk',
  async send(secrets, config, to, text) {
    const appKey = String(config.appKey ?? '');
    const appSecret = secrets.appSecret;
    const robotCode = String(config.robotCode ?? '');
    if (!appKey || !appSecret || !robotCode) throw new ChannelSendError('钉钉渠道缺 appKey、appSecret 或 robotCode——到设置的「渠道连接」分区补上');
    const token = await accessToken(appKey, appSecret);
    // 群范围按 openConversationId 发群消息；个人按 senderStaffId 发单聊（userIds 一个）
    const url = to.group
      ? `${platformBase('dingtalk')}/v1.0/robot/groupMessages/send`
      : `${platformBase('dingtalk')}/v1.0/robot/oToMessages/batchSend`;
    const body = to.group
      ? { robotCode, openConversationId: to.conversation, msgKey: 'sampleText', msgParam: JSON.stringify({ content: text }) }
      : { robotCode, userIds: [to.conversation], msgKey: 'sampleText', msgParam: JSON.stringify({ content: text }) };
    const res = await channelHttp()(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-acs-dingtalk-access-token': token },
      body: JSON.stringify(body),
    });
    // 新版接口成功回空体或 {}，失败回含 code/message 的 JSON（HTTP 仍可能 200，按字段判）
    const failure = res.text ? JSON.parse(res.text) as { code?: string; message?: string } : null;
    if (failure && failure.code && failure.code !== 'OK') {
      throw new ChannelSendError(`钉钉发消息没成功：${failure.message ?? failure.code}`);
    }
    if (res.status >= 300) throw new ChannelSendError(`钉钉发消息没成功：HTTP ${res.status}`);
  },
};

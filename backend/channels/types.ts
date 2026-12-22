// 渠道适配器的公共形状（2026-12-22 丁档）：出口统一接口、入站消息的统一形状、可注入的 HTTP。
// 测试一律对着桩服务器：HTTP 从这里走（生产是全局 fetch；测试在进程内换成记录请求的假件），
// 三个平台的 API 基地址用环境变量覆盖（HARDESK_CHANNEL_FEISHU_BASE 等）。
import type { ChannelKind } from '../../shared/schemas/channels.js';

/** 一条适配器解析好的入站消息：conversation 就是会话范围（私聊＝发送者 id，群聊＝群 id） */
export interface ChannelInboundMessage {
  conversation: string;
  group: boolean;
  userId: string;
  userName?: string;
  text: string;
  messageId?: string;
}

/** 出站目标：会话范围 ＋ 是群还是个人（适配器据此选 receive_id_type／touser 或 chatid／单聊或群聊接口）；
 *  sessionId／messageId 只有通用 HTTP 的出站体用得上（接收方按它对上哪条消息），其余平台忽略 */
export interface OutboundTarget { conversation: string; group: boolean; sessionId?: string; messageId?: string }

/** 可注入的 HTTP：POST/GET 一律走这一个口，回状态码与响应文本（适配器自行 JSON.parse） */
export type ChannelHttp = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<{ status: number; text: string }>;

/** 生产实现：全局 fetch，非 2xx/2xx 一律把响应读成文本交给适配器 */
export const defaultChannelHttp: ChannelHttp = async (url, init) => {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
  return { status: res.status, text: await res.text() };
};

/** 进程内的 HTTP 注入点（生产恒 defaultChannelHttp；测试换桩） */
let httpImpl: ChannelHttp = defaultChannelHttp;
export function channelHttp(): ChannelHttp { return httpImpl; }
export function setChannelHttp(impl: ChannelHttp | null): void { httpImpl = impl ?? defaultChannelHttp; }

/** 各平台 API 基地址：生产用官方域名；测试用环境变量指到桩服务器 */
export function platformBase(kind: Exclude<ChannelKind, 'http'>): string {
  const env = process.env[`HARDESK_CHANNEL_${kind.toUpperCase()}_BASE`];
  if (env) return env.replace(/\/+$/, '');
  switch (kind) {
    case 'feishu': return 'https://open.feishu.cn';
    case 'wecom': return 'https://qyapi.weixin.qq.com';
    case 'dingtalk': return 'https://api.dingtalk.com';
  }
}

/** 平台令牌缓存（按官方给的有效期提前 5 分钟刷新；key 含渠道 id 与机密指纹——换机密不串号） */
const tokenCache = new Map<string, { token: string; until: number }>();
export function cachedToken(key: string): string | undefined {
  const hit = tokenCache.get(key);
  if (!hit) return undefined;
  if (hit.until <= Date.now()) { tokenCache.delete(key); return undefined; }
  return hit.token;
}
export function storeToken(key: string, token: string, ttlSeconds: number): void {
  tokenCache.set(key, { token, until: Date.now() + Math.max(60, ttlSeconds - 300) * 1000 });
}
export function clearTokenCache(): void { tokenCache.clear(); }

/** 适配器统一接口（四个 kind 各一份）：出口只有一个动作——把最终回复发回原聊天。
 *  机密由服务层在调时从用户保险箱解析（只进内存，不落库不进日志）。 */
export interface ChannelAdapter {
  kind: ChannelKind;
  send(secrets: Record<string, string>, config: Record<string, unknown>, to: OutboundTarget, text: string): Promise<void>;
}

/** 出口发失败的人话（服务层折成 400／后台投递只记 stderr，不让进程挂在未处理的拒绝上） */
export class ChannelSendError extends Error {}

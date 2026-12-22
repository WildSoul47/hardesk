// 渠道连接的入站路由（2026-12-22 丁档，规格 08「渠道连接（Channel）」）：聊天渠道的平台回调打到这里，
// 平台负责建或复用会话、把最终回复发回原聊天。这些路由是外部平台调的，不走登录，靠各渠道自己的令牌／签名校验
// （校验不过回 401 人话、渠道不存在或已停用回 404／409 人话）。统一交给服务层 handleInbound：
// - 通用 HTTP：同步等（25 秒窗口）拿回复直接回包；没答完回 running，最终回复稍后 POST 到 outboundUrl。
// - 飞书／企业微信／钉钉：平台有秒级超时（飞书 3 秒、企微 5 秒且超时重试），请求里立即应答，回复一律走出口。
// 骨架（批 4 施工前先立接缝）：serve.ts 把它挂在文件合同之前（单仓 /api/channels，聚合模式 /api/p/<项目名>/channels），
// 外面包一层项目作用域（处理器据此知道在哪个项目里干活）。路由里用相对路径——/api 前缀只许 serve.ts 出现。
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import type { DbHandle } from './db/pg.js';
import type { ProjectCtx } from './serve.js';
import { projectRunContext } from './session-runs.js';
import { handleInbound } from './channels.js';
import { channelVaultKey } from './channels/index.js';
import {
  constEq, dingtalkSign, dingtalkTimestampFresh, feishuDecrypt, feishuEncrypt, feishuSign,
  wecomAesKey, wecomDecrypt, wecomSignature,
} from './channels/crypto.js';
import { wecomXmlField } from './channels/wecom.js';
import { resolveKey } from './credentials.js';
import { httpInboundSchema } from '../shared/schemas/channels.js';

type ChannelRow = DbHandle['t']['channels']['$inferSelect'];

/** 统一入口前的两道闸：渠道存在（404）、渠道启用（409）。 */
async function channelOrResponse(c: { json: (body: unknown, status?: number) => Response }, db: DbHandle, id: string): Promise<{ row: ChannelRow; res?: undefined } | { row?: undefined; res: Response }> {
  const [row] = await db.d.select().from(db.t.channels).where(eq(db.t.channels.id, id));
  if (!row) return { res: c.json({ error: `找不到渠道 ${id}——入站地址里的 id 对不上清单里的渠道，到设置的「渠道连接」分区核对` }, 404) };
  if (row.status !== 'active') return { res: c.json({ error: `渠道「${row.name}」已停用——先到设置的「渠道连接」分区启用，再收消息` }, 409) };
  return { row };
}

/** 项目作用域（serve.ts 包了一层 sessionScope，正常都在）；不在＝部署错了，别假装能处理 */
function ctxOrResponse(c: { json: (body: unknown, status?: number) => Response }): { ctx: NonNullable<ReturnType<typeof projectRunContext.getStore>>; res?: undefined } | { ctx?: undefined; res: Response } {
  const ctx = projectRunContext.getStore();
  if (!ctx) return { res: c.json({ error: '没有项目上下文——渠道路由要在项目作用域里调（检查 serve 的挂载）' }, 500) };
  return { ctx };
}

/** 平台回调（飞书／企微／钉钉）：立即应答、后台处理——回复一律走适配器出口（平台有自己的秒级超时） */
function kick(ctx: NonNullable<ReturnType<typeof projectRunContext.getStore>>, channel: ChannelRow, msg: Parameters<typeof handleInbound>[2]): void {
  void handleInbound(ctx, channel, msg, { waitMs: 0 }).then((res) => {
    if (res.status === 'failed') console.error(`[channels] 渠道 ${channel.id} 的一条消息失败：${res.reason}`);
  }).catch((err) => { console.error(`[channels] 渠道 ${channel.id} 的入站没跑起来：${String((err as Error)?.message ?? err)}`); });
}

export function channelRoutes(_pcx: ProjectCtx): Hono {
  const app = new Hono();

  // —— 通用 HTTP：POST /:id/inbound，头 X-Hardesk-Channel-Token（常数时间比较）——
  app.post('/:id/inbound', async (c) => {
    const scoped = ctxOrResponse(c);
    if (scoped.res) return scoped.res;
    const { ctx } = scoped;
    const found = await channelOrResponse(c, ctx.db, c.req.param('id'));
    if (found.res) return found.res;
    const channel = found.row;
    const token = resolveKey(channelVaultKey(channel.id, 'token'));
    if (!token) return c.json({ error: '这个渠道没有配置令牌——到设置的「渠道连接」分区补上 token 再收消息' }, 401);
    const given = c.req.header('x-hardesk-channel-token') ?? '';
    if (!given || !constEq(given, token)) return c.json({ error: '令牌不对（请求头 X-Hardesk-Channel-Token）——带上保存渠道时给的那一个' }, 401);
    const body: unknown = await c.req.json().catch(() => null);
    const parsed = httpInboundSchema.safeParse(body);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      return c.json({ error: `入站体不合规格：${first ? `${first.path.join('.')} ${first.message}` : '形状不对'}（要 { conversation, user: { id, name? }, text, messageId? }）` }, 400);
    }
    const result = await handleInbound(ctx, channel, {
      conversation: parsed.data.conversation,
      group: false,
      userId: parsed.data.user.id,
      ...(parsed.data.user.name ? { userName: parsed.data.user.name } : {}),
      text: parsed.data.text,
      ...(parsed.data.messageId ? { messageId: parsed.data.messageId } : {}),
    });
    return c.json(result);
  });

  // —— 飞书：POST /:id/feishu（事件订阅 v2）。配了 encryptKey 就先验签再解密（官方「步骤三：接收事件」）。
  //     url_verification 回 { challenge }（加密策略下把 challenge 加密回去）；im.message.receive_v1 取文本。
  app.post('/:id/feishu', async (c) => {
    const scoped = ctxOrResponse(c);
    if (scoped.res) return scoped.res;
    const { ctx } = scoped;
    const found = await channelOrResponse(c, ctx.db, c.req.param('id'));
    if (found.res) return found.res;
    const channel = found.row;
    const raw = await c.req.text();
    const encryptKey = resolveKey(channelVaultKey(channel.id, 'encryptKey'));
    let payload: Record<string, unknown>;
    if (encryptKey) {
      const signature = c.req.header('x-lark-signature') ?? '';
      const timestamp = c.req.header('x-lark-request-timestamp') ?? '';
      const nonce = c.req.header('x-lark-request-nonce') ?? '';
      if (!constEq(feishuSign(timestamp, nonce, encryptKey, raw), signature)) {
        return c.json({ error: '验签不过（X-Lark-Signature）——检查渠道的 Encrypt Key 是否配对' }, 401);
      }
      let encrypted: unknown;
      try { encrypted = (JSON.parse(raw) as { encrypt?: unknown }).encrypt; } catch { return c.json({ error: '请求体不是 JSON' }, 400); }
      if (typeof encrypted !== 'string' || !encrypted) return c.json({ error: '加密事件缺 encrypt 字段' }, 400);
      let plain: string;
      try { plain = feishuDecrypt(encryptKey, encrypted); } catch {
        return c.json({ error: '事件解不开——Encrypt Key 与事件不匹配' }, 401);
      }
      try { payload = JSON.parse(plain) as Record<string, unknown>; } catch { return c.json({ error: '解密后的事件不是 JSON' }, 400); }
    } else {
      try { payload = JSON.parse(raw) as Record<string, unknown>; } catch { return c.json({ error: '请求体不是 JSON' }, 400); }
    }
    if (payload.type === 'url_verification') {
      const challenge = typeof payload.challenge === 'string' ? payload.challenge : '';
      if (!challenge) return c.json({ error: 'url_verification 缺 challenge' }, 400);
      return c.json({ challenge: encryptKey ? feishuEncrypt(encryptKey, challenge) : challenge });
    }
    const header = (payload.header ?? {}) as { event_type?: unknown; token?: unknown };
    const verificationToken = resolveKey(channelVaultKey(channel.id, 'verificationToken'));
    if (verificationToken && header.token !== verificationToken) {
      return c.json({ error: 'Verification Token 不对——检查渠道配置' }, 401);
    }
    if (header.event_type === 'im.message.receive_v1') {
      const event = (payload.event ?? {}) as {
        sender?: { sender_id?: { open_id?: unknown; user_id?: unknown } };
        message?: { chat_type?: unknown; chat_id?: unknown; message_id?: unknown; message_type?: unknown; content?: unknown };
      };
      const message = event.message ?? {};
      if (message.message_type === 'text') {
        // 文本消息的 content 是 JSON 串（{"text":"…"}）；群里的 @ 占位符（@_user_1）剥掉
        let text = '';
        try { text = String((JSON.parse(String(message.content ?? '')) as { text?: unknown }).text ?? ''); } catch { text = ''; }
        text = text.replace(/@_user_\d+/g, '').trim();
        const group = message.chat_type === 'group';
        const userId = String(event.sender?.sender_id?.open_id ?? event.sender?.sender_id?.user_id ?? '');
        const conversation = group ? String(message.chat_id ?? '') : userId;
        if (conversation && text) {
          kick(ctx, channel, {
            conversation, group, userId, text,
            ...(typeof message.message_id === 'string' ? { messageId: message.message_id } : {}),
          });
        }
      }
    }
    return c.json({});
  });

  // —— 企业微信：GET /:id/wecom（URL 校验：验 msg_signature、解 echostr 回明文）；POST /:id/wecom（解密消息体）。
  //     回复不做被动包（企微 5 秒超时且超时重试），一律走 message/send / appchat/send 出口。
  app.get('/:id/wecom', async (c) => {
    const scoped = ctxOrResponse(c);
    if (scoped.res) return scoped.res;
    const { ctx } = scoped;
    const found = await channelOrResponse(c, ctx.db, c.req.param('id'));
    if (found.res) return found.res;
    const channel = found.row;
    const secret = wecomSecrets(channel);
    if (!secret) return c.json({ error: '这个渠道没有配置回调 Token 或 EncodingAESKey——到设置的「渠道连接」分区补上' }, 401);
    const msgSignature = c.req.query('msg_signature') ?? '';
    const timestamp = c.req.query('timestamp') ?? '';
    const nonce = c.req.query('nonce') ?? '';
    const echostr = c.req.query('echostr') ?? '';
    if (!constEq(wecomSignature(secret.token, timestamp, nonce, echostr), msgSignature)) {
      return c.text('验签不过（msg_signature）——检查渠道的回调 Token 是否配对', 401);
    }
    let decrypted: { msg: string; receiveid: string };
    try { decrypted = wecomDecrypt(secret.aesKey, echostr); } catch {
      return c.text('echostr 解不开——EncodingAESKey 与请求不匹配', 401);
    }
    if (decrypted.receiveid !== secret.corpId) {
      return c.text(`receiveid 不对（不是本渠道的企业 ID ${secret.corpId}）`, 401);
    }
    return c.text(decrypted.msg); // 官方要求：1 秒内回明文，不带引号/换行
  });

  app.post('/:id/wecom', async (c) => {
    const scoped = ctxOrResponse(c);
    if (scoped.res) return scoped.res;
    const { ctx } = scoped;
    const found = await channelOrResponse(c, ctx.db, c.req.param('id'));
    if (found.res) return found.res;
    const channel = found.row;
    const secret = wecomSecrets(channel);
    if (!secret) return c.json({ error: '这个渠道没有配置回调 Token 或 EncodingAESKey——到设置的「渠道连接」分区补上' }, 401);
    const xml = await c.req.text();
    const encrypt = wecomXmlField(xml, 'Encrypt');
    if (!encrypt) return c.json({ error: '消息体里没有 Encrypt 字段（加密模式下必须有）' }, 400);
    const msgSignature = c.req.query('msg_signature') ?? '';
    const timestamp = c.req.query('timestamp') ?? '';
    const nonce = c.req.query('nonce') ?? '';
    if (!constEq(wecomSignature(secret.token, timestamp, nonce, encrypt), msgSignature)) {
      return c.json({ error: '验签不过（msg_signature）——检查渠道的回调 Token 是否配对' }, 401);
    }
    let decrypted: { msg: string; receiveid: string };
    try { decrypted = wecomDecrypt(secret.aesKey, encrypt); } catch {
      return c.json({ error: '消息解不开——EncodingAESKey 与请求不匹配' }, 401);
    }
    if (decrypted.receiveid !== secret.corpId) {
      return c.json({ error: `receiveid 不对（不是本渠道的企业 ID ${secret.corpId}）` }, 401);
    }
    // 解出来的明文是一条 XML 消息；应用消息只按人（FromUserName），没有群范围
    const msgType = wecomXmlField(decrypted.msg, 'MsgType');
    const content = wecomXmlField(decrypted.msg, 'Content');
    const from = wecomXmlField(decrypted.msg, 'FromUserName');
    const msgId = wecomXmlField(decrypted.msg, 'MsgId');
    if (msgType === 'text' && content && from) {
      kick(ctx, channel, {
        conversation: from, group: false, userId: from, text: content,
        ...(msgId ? { messageId: msgId } : {}),
      });
    }
    return c.text(''); // 空串＝不做被动回复（官方文档：立即应答，业务异步处理）
  });

  // —— 钉钉：POST /:id/dingtalk（机器人回调：验 timestamp 与 sign，取 text.content／conversationId／senderStaffId）
  app.post('/:id/dingtalk', async (c) => {
    const scoped = ctxOrResponse(c);
    if (scoped.res) return scoped.res;
    const { ctx } = scoped;
    const found = await channelOrResponse(c, ctx.db, c.req.param('id'));
    if (found.res) return found.res;
    const channel = found.row;
    const appSecret = resolveKey(channelVaultKey(channel.id, 'appSecret'));
    if (!appSecret) return c.json({ error: '这个渠道没有配置 App Secret——到设置的「渠道连接」分区补上' }, 401);
    const timestamp = c.req.query('timestamp') ?? '';
    const sign = c.req.query('sign') ?? '';
    if (!timestamp || !sign) return c.json({ error: '回调缺 timestamp 或 sign 参数——检查钉钉后台的消息接收地址' }, 401);
    if (!dingtalkTimestampFresh(timestamp)) {
      return c.json({ error: '回调时间戳超过 1 小时（防重放）——核对服务器时间后重试' }, 401);
    }
    if (!constEq(dingtalkSign(timestamp, appSecret), sign)) {
      return c.json({ error: '验签不过（sign）——检查渠道的 App Secret 是否配对' }, 401);
    }
    const body: unknown = await c.req.json().catch(() => null);
    const event = (body ?? {}) as {
      conversationId?: unknown; conversationType?: unknown; senderStaffId?: unknown; senderNick?: unknown;
      msgId?: unknown; text?: { content?: unknown };
    };
    const text = String(event.text?.content ?? '').trim();
    const staffId = String(event.senderStaffId ?? '');
    const group = event.conversationType === '2';
    const conversation = group ? String(event.conversationId ?? '') : staffId;
    if (conversation && text) {
      kick(ctx, channel, {
        conversation, group, userId: staffId, text,
        ...(typeof event.senderNick === 'string' && event.senderNick ? { userName: event.senderNick } : {}),
        ...(typeof event.msgId === 'string' && event.msgId ? { messageId: event.msgId } : {}),
      });
    }
    return c.json({});
  });

  return app;
}

/** 企微回调要用的机密与配置：token／EncodingAESKey（保险箱）＋ corpId（配置）。没配齐＝null（调用方回 401） */
function wecomSecrets(channel: ChannelRow): { token: string; aesKey: Buffer; corpId: string } | null {
  const token = resolveKey(channelVaultKey(channel.id, 'token'));
  const encodingAesKey = resolveKey(channelVaultKey(channel.id, 'encodingAesKey'));
  const corpId = typeof channel.config.corpId === 'string' ? channel.config.corpId : '';
  if (!token || !encodingAesKey || !corpId) return null;
  try {
    return { token, aesKey: wecomAesKey(encodingAesKey), corpId };
  } catch { return null; }
}

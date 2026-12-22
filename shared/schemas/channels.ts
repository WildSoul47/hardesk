// 渠道连接（Channel，2026-12-22 丁档）的前后端共用 schema：四种渠道的 tRPC 入参
// （channelSave／SetStatus／Delete／Test／Sessions／List）与通用 HTTP 入站体的形状。
// 规格见 docs/agent-definition/08-roadmap.md「渠道连接（Channel）」。
// 约束同 shared/schemas/common.ts：只依赖 zod 与 shared/ 内部的相对路径，不碰 Node 与浏览器 API。
// 机密（token/appSecret/…）只经这里的「键值对象」过手，存用户保险箱、不进数据库与回包；
// 各 kind 必填哪些配置与机密由服务层定（shared 只管形状）。
import { z } from 'zod';
import { P } from './common.js';

// —— 渠道类型 ————————————————————————————————————————————————

/** 四种渠道：通用 HTTP（完全可测）、飞书、企业微信、钉钉（个人微信没有官方接口，不做） */
export const CHANNEL_KINDS = ['http', 'feishu', 'wecom', 'dingtalk'] as const;
export type ChannelKind = (typeof CHANNEL_KINDS)[number];
export const CHANNEL_KIND_RULE = '渠道类型只认 http（通用 HTTP）/ feishu（飞书）/ wecom（企业微信）/ dingtalk（钉钉）';
export const channelKindSchema = z.enum(CHANNEL_KINDS, { error: CHANNEL_KIND_RULE });

/** 渠道状态：active 收消息，disabled 停收（入站回调回 409） */
export const CHANNEL_STATUSES = ['active', 'disabled'] as const;
export type ChannelStatus = (typeof CHANNEL_STATUSES)[number];

// —— 保存（新建/编辑共用；编辑不改的机密留空） ————————————————————

const configRecord = z.record(z.string(), z.unknown(), { error: '配置须为对象' });
/** 机密：值非空字符串（空串与「没给」同义＝编辑时保留原值） */
const secretsRecord = z.record(z.string(), z.string(), { error: '机密须为对象' });

export const channelSaveInput = z.object({
  ...P,
  id: z.string().min(1).optional(),
  kind: channelKindSchema,
  name: z.string({ error: '名称须为字符串' }).trim().min(1, '名称不能为空').max(120, '名称最长 120 个字符'),
  agent: z.object({
    id: z.string({ error: 'Agent id 须为字符串' }).min(1, 'Agent id 不能为空'),
    version: z.number({ error: 'Agent 版本须为正整数' }).int().positive().optional(),
  }),
  config: configRecord.default({}),
  secrets: secretsRecord.default({}),
});
export type ChannelSaveBody = z.infer<typeof channelSaveInput>;

export const channelIdInput = z.object({ ...P, id: z.string({ error: 'id 须为字符串' }).min(1, 'id 不能为空') });

export const channelSetStatusInput = z.object({
  ...P,
  id: z.string({ error: 'id 须为字符串' }).min(1, 'id 不能为空'),
  status: z.enum(CHANNEL_STATUSES, { error: '状态只认 active / disabled' }),
});

/** 发测试消息：走该渠道适配器的出口，把 text 推到指定会话范围。
 *  group：范围是群（true）还是个人（false，缺省）——适配器据此选 receive_id_type／touser/chatid／batchSend。 */
export const channelTestInput = z.object({
  ...P,
  id: z.string({ error: 'id 须为字符串' }).min(1, 'id 不能为空'),
  conversation: z.string({ error: '会话范围须为字符串' }).min(1, '会话范围不能为空'),
  group: z.boolean().default(false),
  text: z.string({ error: '内容须为字符串' }).min(1, '测试内容不能为空').max(20000, '测试内容最长 20000 个字符'),
});

// —— 通用 HTTP 入站体（POST /api/channels/<id>/inbound） ————————————————
// 平台无关的通用形状：conversation 就是会话范围（调用方自定，私聊给个稳定的人标识、群聊给群标识）。

export const httpInboundSchema = z.object({
  conversation: z.string({ error: '会话范围须为字符串' }).min(1, 'conversation 不能为空'),
  user: z.object({
    id: z.string({ error: 'user.id 须为字符串' }).min(1, 'user.id 不能为空'),
    name: z.string().optional(),
  }, { error: 'user 须为 { id, name? } 对象' }),
  text: z.string({ error: 'text 须为字符串' }).min(1, 'text 不能为空').max(20000, 'text 最长 20000 个字符'),
  messageId: z.string().optional(),
});
export type HttpInbound = z.infer<typeof httpInboundSchema>;

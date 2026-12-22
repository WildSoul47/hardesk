// 渠道适配器注册表（2026-12-22 丁档）：kind → 适配器、各 kind 的配置／机密字段、入站相对路径。
// 字段清单是「必填」面：config 必填项在保存时校验，机密必填项在新建时校验（编辑留空＝保留）；
// 可选机密（飞书 verificationToken／encryptKey）给了才启用对应校验/解密。
import { randomUUID } from 'node:crypto';
import { setKey, resolveKey, deleteKey } from '../credentials.js';
import { ContractError } from '../contract-error.js';
import type { ChannelKind } from '../../shared/schemas/channels.js';
import type { ChannelAdapter } from './types.js';
import { httpAdapter } from './http.js';
import { feishuAdapter } from './feishu.js';
import { wecomAdapter } from './wecom.js';
import { dingtalkAdapter } from './dingtalk.js';

export const ADAPTERS: Record<ChannelKind, ChannelAdapter> = {
  http: httpAdapter,
  feishu: feishuAdapter,
  wecom: wecomAdapter,
  dingtalk: dingtalkAdapter,
};

export function adapterOf(kind: ChannelKind): ChannelAdapter {
  const adapter = ADAPTERS[kind];
  if (!adapter) throw new ContractError(400, `不认识的渠道类型 ${String(kind)}`);
  return adapter;
}

/** 各 kind 的非机密配置字段（http 的 outboundUrl 可选；其余是必填——保存时校验非空） */
export const CONFIG_FIELDS: Record<ChannelKind, Record<string, { required: boolean; label: string }>> = {
  http: { outboundUrl: { required: false, label: '出站地址（最终回复 POST 过去）' } },
  feishu: { appId: { required: true, label: 'App ID' } },
  wecom: { corpId: { required: true, label: '企业 ID（corpId）' }, agentId: { required: true, label: '应用 ID（agentId）' } },
  dingtalk: { appKey: { required: true, label: 'AppKey' }, robotCode: { required: true, label: '机器人代码（robotCode）' } },
};

/** 各 kind 的机密字段与必填性（存用户保险箱；http 的 token 新建没给就生成） */
export const SECRET_FIELDS: Record<ChannelKind, Record<string, { required: boolean; label: string }>> = {
  http: { token: { required: true, label: '入站令牌' } },
  feishu: { appSecret: { required: true, label: 'App Secret' }, verificationToken: { required: false, label: 'Verification Token（可选）' }, encryptKey: { required: false, label: 'Encrypt Key（可选，配了才验签解密）' } },
  wecom: { token: { required: true, label: '回调 Token' }, encodingAesKey: { required: true, label: 'EncodingAESKey' }, corpSecret: { required: true, label: '应用 Secret（corpSecret）' } },
  dingtalk: { appSecret: { required: true, label: 'App Secret' } },
};

/** 入站回调的相对路径（前端拿 origin ＋ 单仓 /api/channels 或多项目 /api/p/<别名>/channels 拼完整地址） */
export const INBOUND_PATHS: Record<ChannelKind, string> = {
  http: '/inbound',
  feishu: '/feishu',
  wecom: '/wecom',
  dingtalk: '/dingtalk',
};

/** 机密在用户保险箱里的键名：HARDESK_CHANNEL_<id 去横线大写>_<字段大写>（绝不进数据库与日志） */
export function channelVaultKey(channelId: string, field: string): string {
  return `HARDESK_CHANNEL_${channelId.replace(/-/g, '').toUpperCase()}_${field.toUpperCase()}`;
}

/** 机密字段名的白名单校验：不认识的人话 400（防手滑把机密写错地方） */
export function assertSecretFields(kind: ChannelKind, secrets: Record<string, string>): void {
  const known = SECRET_FIELDS[kind];
  for (const field of Object.keys(secrets)) {
    if (!known[field]) {
      throw new ContractError(400, `机密「${field}」不是 ${kind} 渠道的字段——可选：${Object.keys(known).join('、')}`);
    }
  }
}

/** 配置字段清洗：只留白名单内的字符串值（多余键剥掉——配置形状跟着 kind 走，不留散落的自由字段） */
export function cleanConfig(kind: ChannelKind, config: Record<string, unknown>): Record<string, string> {
  const known = CONFIG_FIELDS[kind];
  const out: Record<string, string> = {};
  for (const [field, spec] of Object.entries(known)) {
    const value = config[field];
    if (value === undefined || value === null || value === '') continue;
    if (typeof value !== 'string') throw new ContractError(400, `配置「${field}」须为字符串（${spec.label}）`);
    out[field] = value.trim();
  }
  for (const [field, spec] of Object.entries(known)) {
    if (spec.required && !out[field]) throw new ContractError(400, `${kind} 渠道缺配置「${field}」——${spec.label}；到设置的「渠道连接」分区补上`);
  }
  return out;
}

/** 必填机密是否齐全（新建时校验、清单里算 hasSecrets） */
export function requiredSecretsPresent(kind: ChannelKind, channelId: string): boolean {
  for (const [field, spec] of Object.entries(SECRET_FIELDS[kind])) {
    if (spec.required && resolveKey(channelVaultKey(channelId, field)) === undefined) return false;
  }
  return true;
}

/** 把入参里的机密写进保险箱（空串与没给同义＝编辑时保留）；返回实际写入的字段名 */
export function storeSecrets(kind: ChannelKind, channelId: string, secrets: Record<string, string>): string[] {
  assertSecretFields(kind, secrets);
  const written: string[] = [];
  for (const [field, value] of Object.entries(secrets)) {
    if (!value || !value.trim()) continue;
    setKey(channelVaultKey(channelId, field), value.trim());
    written.push(field);
  }
  return written;
}

/** http 的新入站令牌：24 字节随机、URL 安全（只此一次出现在保存回包里） */
export function generateChannelToken(): string {
  return `chk-${randomUUID().replace(/-/g, '')}${randomUUID().replace(/-/g, '')}`;
}

/** 删渠道时清掉它在保险箱里的全部机密（多余的键删了也没事） */
export function deleteChannelSecrets(kind: ChannelKind, channelId: string): void {
  for (const field of Object.keys(SECRET_FIELDS[kind])) {
    try { deleteKey(channelVaultKey(channelId, field)); } catch { /* 尽力删：vault 坏档时别拦着删渠道 */ }
  }
}

/** 从保险箱解析这个渠道的全部机密（内存用，不进日志） */
export function resolveChannelSecrets(kind: ChannelKind, channelId: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const field of Object.keys(SECRET_FIELDS[kind])) {
    const value = resolveKey(channelVaultKey(channelId, field));
    if (value !== undefined) out[field] = value;
  }
  return out;
}

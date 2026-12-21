// 凭据管理（Slice 7b；vault 用户级）：API key 存 ~/.hardesk/credentials.json（git 外、人可看可改、同 OS 用户可读）——
// key 是「人」的资产不是项目的，全项目共用一份，贴一次处处生效。
// 优先级：credentials.json > 环境变量（env 是兜底，UI 配的 key 优先）。
// HARDESK_CREDENTIALS 可重定向 vault 路径（测试隔离用，同 HARDESK_WORKSPACES 惯例）。
// 凭据组（2026-12-21 丙档）：同一份 vault 文件里加保留键 __hardesk_groups（组清单 + OAuth 条目池）——
// 其余键仍是扁平的 key 映射（旧文件、旧读写面原样可用）；只写不读：组里的令牌只按掩码/元数据出门。
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { vaultGroupSaveInput, type VaultGroupSaveBody } from '../shared/schemas/mcp.js';

export function credentialsPath(): string {
  return process.env.HARDESK_CREDENTIALS ?? path.join(os.homedir(), '.hardesk', 'credentials.json');
}

/** 凭据组在 vault 文件里的保留键：值是一个对象 { groups, oauth }，其余键一律视为扁平 key 映射的条目 */
const GROUPS_KEY = '__hardesk_groups';

/** vault 原样读取：不存在=空对象；存在且是 JSON 对象=其内容；存在但解析不出对象（坏档/数组/标量）=null。
 *  写入面（setKey/deleteKey/组操作）拿 null 必须拒写——否则按空库回写=整库被覆盖。 */
function loadVaultRaw(): Record<string, unknown> | null {
  const p = credentialsPath();
  if (!existsSync(p)) return {};
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch { return null; }
}

/** 扁平 key 视图（旧语义）：只挑字符串值的条目，保留键不进 key 视图。读不了按空库（env 兜底照旧生效）。 */
function loadVault(): Record<string, string> | null {
  const raw = loadVaultRaw();
  if (raw === null) return null;
  const keys: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw)) if (typeof value === 'string') keys[name] = value;
  return keys;
}

/** vault 完好性预检（写 key 前问一次，配置落盘前就能拒）：坏档=false——不在坏档上写任何 key。 */
export function vaultIntact(): boolean {
  return loadVault() !== null;
}

/** 只读面沿用旧语义：读不了按空库（env 兜底照旧生效），不因坏档炸读路径 */
function readCredentials(): Record<string, string> {
  return loadVault() ?? {};
}

/** 写 vault：临时文件 + rename 原子替换（半截写/磁盘满不砸已有 key）；坏档拒写。 */
function writeVault(doc: Record<string, unknown>): void {
  const p = credentialsPath();
  mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(doc, null, 2), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    renameSync(tmp, p);
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch { /* 尽力清理临时文件 */ }
    throw err;
  }
}

/** 坏档拒写的统一人话（不带文件内容——里面是明文 key） */
function corruptVaultError(): Error {
  return new Error(`凭据 vault 无法解析（${credentialsPath()}）——拒绝写入以免覆盖已有 key，请先人工修复该文件`);
}

// —— 凭据组（Vault，丙档）：对外形状见下；磁盘形状是保留键 __hardesk_groups = { groups, oauth }。
//    groups 里 key 条目存引用（keyName/header/scheme），oauth 条目只存 id（令牌在 oauth 池里按 id 单点存放，
//    刷新原地更新——多个组引用同一条授权时拿到的都是新令牌）。 ——

export interface VaultGroupKeyEntry {
  id: string;
  kind: 'key';
  /** 保险箱里已有的 key 名（同 apiKeyEnv） */
  keyName: string;
  /** 缺省 Authorization */
  header?: string;
  /** 缺省 Bearer；'' ＝把 key 原样作为头值发送 */
  scheme?: string;
}
export interface VaultGroupOAuthEntry {
  id: string;
  kind: 'oauth';
  /** 绑定的一台 MCP 服务器地址（登记表 url 归一后的 href） */
  serverUrl: string;
  accessToken: string;
  refreshToken?: string;
  expiresAt?: string;
  scope?: string;
}
export type VaultGroupEntry = VaultGroupKeyEntry | VaultGroupOAuthEntry;
export interface VaultGroup { id: string; name: string; entries: VaultGroupEntry[] }

/** 掩码元数据（API 出门形状）：不含任何令牌/原文 */
export interface VaultGroupMaskedKeyEntry { id: string; kind: 'key'; keyName: string; header: string; scheme: string }
export interface VaultGroupMaskedOAuthEntry { id: string; kind: 'oauth'; serverUrl: string; expiresAt: string | null; connected: boolean }
export type VaultGroupMaskedEntry = VaultGroupMaskedKeyEntry | VaultGroupMaskedOAuthEntry;
export interface VaultGroupMasked { id: string; name: string; entries: VaultGroupMaskedEntry[] }

/** OAuth 条目的池内记录：池里没有 kind（它不是组条目）；比组视图多保管刷新要用的端点与客户端信息
 *  （clientSecret 同样只写不读） */
export interface VaultOAuthRecord {
  id: string;
  serverUrl: string;
  accessToken: string;
  refreshToken?: string;
  expiresAt?: string;
  scope?: string;
  clientId?: string;
  clientSecret?: string;
  tokenEndpoint?: string;
  resource?: string;
}

/** 凭据组操作的错（tRPC 按 status 折算；文案是给人看的，不含任何原文） */
export class VaultGroupError extends Error {
  constructor(readonly status: 400 | 404 | 409, message: string) { super(message); }
}

/** 磁盘上的组存储：条目形状逐个宽松校验，不合形的条目丢弃（手改文件砸了组段≠key 段陪葬） */
interface StoredKeyEntry { kind: 'key'; id: string; keyName: string; header?: string; scheme?: string }
interface StoredOAuthRef { kind: 'oauth'; id: string }
type StoredEntry = StoredKeyEntry | StoredOAuthRef;
interface StoredGroup { id: string; name: string; entries: StoredEntry[] }
interface GroupsStore { groups: StoredGroup[]; oauth: VaultOAuthRecord[] }

const EMPTY_STORE: GroupsStore = { groups: [], oauth: [] };

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

function entryOf(raw: unknown): StoredEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const e = raw as Record<string, unknown>;
  if (e.kind === 'oauth' && typeof e.id === 'string') return { kind: 'oauth', id: e.id };
  if (e.kind === 'key' && typeof e.id === 'string' && typeof e.keyName === 'string') {
    return { kind: 'key', id: e.id, keyName: e.keyName, header: str(e.header), scheme: str(e.scheme) };
  }
  return null;
}

function groupsStoreOf(raw: unknown): GroupsStore {
  if (!raw || typeof raw !== 'object') return EMPTY_STORE;
  const store = raw as { groups?: unknown; oauth?: unknown };
  const groups = Array.isArray(store.groups) ? store.groups.flatMap((g) => {
    if (!g || typeof g !== 'object') return [];
    const { id, name, entries } = g as Record<string, unknown>;
    if (typeof id !== 'string' || typeof name !== 'string' || !Array.isArray(entries)) return [];
    const list = entries.flatMap((e) => { const parsed = entryOf(e); return parsed ? [parsed] : []; });
    return [{ id, name, entries: list }];
  }) : [];
  const oauth = Array.isArray(store.oauth) ? store.oauth.flatMap((o) => {
    if (!o || typeof o !== 'object') return [];
    const { id, serverUrl, accessToken } = o as Record<string, unknown>;
    if (typeof id !== 'string' || typeof serverUrl !== 'string' || typeof accessToken !== 'string') return [];
    const record: VaultOAuthRecord = { id, serverUrl, accessToken };
    for (const key of ['refreshToken', 'expiresAt', 'scope', 'clientId', 'clientSecret', 'tokenEndpoint', 'resource'] as const) {
      const value = str((o as Record<string, unknown>)[key]);
      if (value !== undefined) record[key] = value;
    }
    return [record];
  }) : [];
  return { groups, oauth };
}

function readStore(): { raw: Record<string, unknown>; store: GroupsStore } {
  const raw = loadVaultRaw();
  if (raw === null) throw new VaultGroupError(409, corruptVaultError().message);
  return { raw, store: groupsStoreOf(raw[GROUPS_KEY]) };
}

function writeStore(raw: Record<string, unknown>, store: GroupsStore): void {
  raw[GROUPS_KEY] = store;
  writeVault(raw);
}

function normalizeUrl(url: string): string {
  try { return new URL(url).href; } catch { return url; }
}

/** OAuth 池条目的落盘存储：同 id 覆盖，不存在就追加 */
function putOAuthRecord(store: GroupsStore, record: VaultOAuthRecord): void {
  const at = store.oauth.findIndex(o => o.id === record.id);
  if (at >= 0) store.oauth[at] = record; else store.oauth.push(record);
}

// —— 组视图（读） ——

/** 完整组视图（含令牌原文）：仅供引擎/服务层内部取用，任何 API 响应都不许直接回它 */
export function listVaultGroups(): VaultGroup[] {
  const { store } = readStoreSafe();
  return store.groups.map(group => {
    const entries: VaultGroupEntry[] = [];
    for (const entry of group.entries) {
      if (entry.kind === 'key') {
        entries.push({ id: entry.id, kind: 'key', keyName: entry.keyName, header: entry.header, scheme: entry.scheme });
        continue;
      }
      const record = store.oauth.find(o => o.id === entry.id);
      // 池里已被清掉的授权引用不进视图（悬空引用不报错也不泄露）
      if (!record) continue;
      entries.push({ id: record.id, kind: 'oauth', serverUrl: record.serverUrl, accessToken: record.accessToken,
        refreshToken: record.refreshToken, expiresAt: record.expiresAt, scope: record.scope });
    }
    return { id: group.id, name: group.name, entries };
  });
}

function readStoreSafe(): { store: GroupsStore } {
  const raw = loadVaultRaw();
  return { store: raw === null ? EMPTY_STORE : groupsStoreOf(raw[GROUPS_KEY]) };
}

/** 掩码元数据（keyName/header/scheme 不是秘密；令牌只留「连没连上、何时到期」） */
export function maskVaultGroup(group: VaultGroup): VaultGroupMasked {
  return {
    id: group.id,
    name: group.name,
    entries: group.entries.map((entry) => entry.kind === 'key'
      ? { id: entry.id, kind: 'key' as const, keyName: entry.keyName, header: entry.header ?? 'Authorization', scheme: entry.scheme ?? 'Bearer' }
      : { id: entry.id, kind: 'oauth' as const, serverUrl: entry.serverUrl, expiresAt: entry.expiresAt ?? null, connected: entry.accessToken !== '' }),
  };
}

/** API 出门的组清单（masked）：永不含令牌原文 */
export function listVaultGroupsMasked(): VaultGroupMasked[] {
  return listVaultGroups().map(maskVaultGroup);
}

// —— 组视图（写） ——

/** 保存（新建/整组替换）：oauth 条目按 id 引用池里的授权（必须已存在）；key 条目要求保险箱里真有这个 key。 */
export function saveVaultGroup(input: VaultGroupSaveBody): VaultGroup {
  const parsed = vaultGroupSaveInput.safeParse(input);
  if (!parsed.success) throw new VaultGroupError(400, parsed.error.issues[0]?.message ?? '凭据组保存参数无效');
  const { id, name, entries } = parsed.data;
  const { raw, store } = readStore();
  for (const entry of entries) {
    if (entry.kind === 'key' && resolveKey(entry.keyName) === undefined) {
      throw new VaultGroupError(400, `保险箱里没有 key「${entry.keyName}」——先在设置的模型分区配上，或用环境变量提供`);
    }
    if (entry.kind === 'oauth' && !store.oauth.some(o => o.id === entry.id)) {
      throw new VaultGroupError(400, 'OAuth 授权条目不存在——先到设置的 MCP 分区完成授权，再把它加进凭据组');
    }
  }
  const stored: StoredGroup = {
    id: id ?? `cg-${randomUUID()}`,
    name,
    entries: entries.map((entry) => entry.kind === 'key'
      ? { kind: 'key' as const, id: `ke-${randomUUID()}`, keyName: entry.keyName, ...(entry.header !== undefined ? { header: entry.header } : {}), ...(entry.scheme !== undefined ? { scheme: entry.scheme } : {}) }
      : { kind: 'oauth' as const, id: entry.id }),
  };
  const at = store.groups.findIndex(g => g.id === stored.id);
  if (at >= 0) store.groups[at] = stored; else store.groups.push(stored);
  writeStore(raw, store);
  return listVaultGroups().find(g => g.id === stored.id)!;
}

/** 删组：池里的 OAuth 授权条目保留（重新授权/其他组还能引用；完全没组引用的由 MCP 分区重新授权覆盖） */
export function deleteVaultGroup(id: string): void {
  const { raw, store } = readStore();
  const at = store.groups.findIndex(g => g.id === id);
  if (at < 0) throw new VaultGroupError(404, '未找到该凭据组');
  store.groups.splice(at, 1);
  writeStore(raw, store);
}

// —— OAuth 条目池（backend/mcp-oauth.ts / mcp.ts 用）：按 serverUrl 找、按 id 存取与刷新落盘 ——

/** 按绑定的服务器地址找授权条目（地址按 href 归一后精确比对） */
export function findVaultOAuthEntry(serverUrl: string): VaultOAuthRecord | undefined {
  const href = normalizeUrl(serverUrl);
  return readStoreSafe().store.oauth.find(o => normalizeUrl(o.serverUrl) === href);
}

/** 按服务器地址取授权条目，没有就先立一条空壳（还没授权=connected false）——id 稳定，授权后原地填令牌 */
export function ensureVaultOAuthEntry(serverUrl: string): VaultOAuthRecord {
  const href = normalizeUrl(serverUrl);
  const { raw, store } = readStore();
  const existing = store.oauth.find(o => normalizeUrl(o.serverUrl) === href);
  if (existing) return existing;
  const record: VaultOAuthRecord = { id: `oe-${randomUUID()}`, serverUrl: href, accessToken: '' };
  putOAuthRecord(store, record);
  writeStore(raw, store);
  return record;
}

export function getVaultOAuthEntry(id: string): VaultOAuthRecord | undefined {
  return readStoreSafe().store.oauth.find(o => o.id === id);
}

/** 授权/刷新结果落盘（按 id 覆盖；serverUrl 是绑定键不动） */
export function saveVaultOAuthEntry(record: VaultOAuthRecord): void {
  const { raw, store } = readStore();
  putOAuthRecord(store, { ...record, serverUrl: normalizeUrl(record.serverUrl) });
  writeStore(raw, store);
}

// —— 扁平 key 面（旧语义原样） ——

/** 读一个 key：credentials.json 优先，env 兜底 */
export function resolveKey(apiKeyEnv: string): string | undefined {
  const creds = readCredentials();
  return creds[apiKeyEnv] ?? process.env[apiKeyEnv];
}

/** 存/改一个 key */
export function setKey(apiKeyEnv: string, value: string): void {
  if (apiKeyEnv === GROUPS_KEY) throw new Error(`「${GROUPS_KEY}」是凭据组的保留键——请换一个 key 名`);
  const raw = loadVaultRaw();
  if (raw === null) throw corruptVaultError(); // 坏档上写=整库被覆盖，拒
  raw[apiKeyEnv] = value;
  writeVault(raw);
}

/** 删一个 key */
export function deleteKey(apiKeyEnv: string): void {
  if (apiKeyEnv === GROUPS_KEY) throw new Error(`「${GROUPS_KEY}」是凭据组的保留键——请换一个 key 名`);
  if (!existsSync(credentialsPath())) return; // vault 不存在=没东西可删，不新建空文件
  const raw = loadVaultRaw();
  if (raw === null) throw corruptVaultError(); // 坏档上删=整库被清空，拒
  delete raw[apiKeyEnv];
  writeVault(raw);
}

/** 掩码显示（sk-abc...xyz → sk-***...xyz） */
export function maskKey(key: string): string {
  if (key.length <= 8) return '****';
  return `${key.slice(0, 4)}****${key.slice(-4)}`;
}

/** key 来自哪里（credentials.json / env / 未设） */
export function keySource(apiKeyEnv: string): 'file' | 'env' | 'none' {
  const creds = readCredentials();
  if (creds[apiKeyEnv]) return 'file';
  if (process.env[apiKeyEnv]) return 'env';
  return 'none';
}

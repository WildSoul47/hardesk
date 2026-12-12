// 凭据管理（Slice 7b；vault 用户级）：API key 存 ~/.hardesk/credentials.json（git 外、人可看可改、同 OS 用户可读）——
// key 是「人」的资产不是项目的，全项目共用一份，贴一次处处生效。
// 优先级：credentials.json > 环境变量（env 是兜底，UI 配的 key 优先）。
// HARDESK_CREDENTIALS 可重定向 vault 路径（测试隔离用，同 HARDESK_WORKSPACES 惯例）。
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function credentialsPath(): string {
  return process.env.HARDESK_CREDENTIALS ?? path.join(os.homedir(), '.hardesk', 'credentials.json');
}

/** vault 原样读取：不存在=空对象；存在且是 JSON 对象=其内容；存在但解析不出对象（坏档/数组/标量）=null。
 *  写入面（setKey/deleteKey）拿 null 必须拒写——否则按空库回写=整库 key 被一把新 key 覆盖。 */
function loadVault(): Record<string, string> | null {
  const p = credentialsPath();
  if (!existsSync(p)) return {};
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, string> : null;
  } catch { return null; }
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
function writeVault(creds: Record<string, string>): void {
  const p = credentialsPath();
  mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(creds, null, 2), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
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

/** 读一个 key：credentials.json 优先，env 兜底 */
export function resolveKey(apiKeyEnv: string): string | undefined {
  const creds = readCredentials();
  return creds[apiKeyEnv] ?? process.env[apiKeyEnv];
}

/** 存/改一个 key */
export function setKey(apiKeyEnv: string, value: string): void {
  const creds = loadVault();
  if (creds === null) throw corruptVaultError(); // 坏档上写=整库被覆盖，拒
  creds[apiKeyEnv] = value;
  writeVault(creds);
}

/** 删一个 key */
export function deleteKey(apiKeyEnv: string): void {
  if (!existsSync(credentialsPath())) return; // vault 不存在=没东西可删，不新建空文件
  const creds = loadVault();
  if (creds === null) throw corruptVaultError(); // 坏档上删=整库被清空，拒
  delete creds[apiKeyEnv];
  writeVault(creds);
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

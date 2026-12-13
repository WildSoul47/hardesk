// Pi OpenAI 兼容 provider 一步落库（POST /api/harness/providers 的逻辑核；serve.ts 只做 HTTP 壳）。
// 铁律：
//  ① 真钥永不进 hardesk.json——配置里只有键引用 apiKeyEnv；真钥进用户级 vault（credentials.json）。
//  ② 键引用按「项目 + provider」生成：distinct（不同项目/不同 provider 绝不同名——不覆盖任何已有
//     vault/env 键，含全项目共用的 HARDESK_GLM_KEY）且 stable（同项目同 provider 重存=原地更新同一把 key，不撒 key）。
//  ③ 先校验后落盘：入参/模型歧义/键引用占用全过才写配置；配置走 writeHardeskConfig 共享产道
//     （全链校验+失败回滚）；key 写 vault / 留痕失败→恢复配置和本次凭据引用，不重写其他 Key。
//  ④ 回包/留痕只出掩码（maskKey，与 GET /api/harness/list 同口径）。
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { defaultAgentCards, insertEvent, listAgents, type AgentCardDecl, type AgentRow, type DB } from '../db.js';
import { writeHardeskConfig, type WriteConfigResult } from '../config-write.js';
import { credentialsPath, deleteKey, keySource, maskKey, resolveKey, setKey, vaultIntact } from '../credentials.js';
import { readProjectHarnessConfig, type ProviderConfig } from './registry.js';
import { parseProviderThinking, type ModelThinking } from '../thinking.js';

/** 入参/状态拒绝（status 随回包走；message 人话且永不含 key） */
export class ProviderInputError extends Error {
  constructor(readonly status: 400 | 409 | 500, message: string) { super(message); this.name = 'ProviderInputError'; }
}

export type ProviderKeySource = 'file' | 'env' | 'none';

/** 回包/留痕用的 provider 行（与 GET /api/harness/list 的 providers[] 同形——前端可直接拼接） */
export interface SavedProvider {
  name: string;
  baseURL: string;
  apiKeyEnv: string;
  keyConfigured: boolean;
  keySource: ProviderKeySource;
  keyMasked: string | null;
  models: string[];
  /** 各模型声明的思考档位（没声明任何档位的供应商不带这个字段） */
  thinking?: ModelThinking;
}

export interface SavePiProviderResult {
  /** writeHardeskConfig 的解析结果（调用方就地刷新 ctx.cfg/policy/legion/roles） */
  resolved: Awaited<ReturnType<typeof writeHardeskConfig>>['resolved'];
  provider: SavedProvider;
  /** true=本次新建了 provider 条目；false=覆盖已有条目（其余 provider 与其他配置键原样保留） */
  created: boolean;
  /** true=本次把 body.apiKey 写进了 vault；false=沿用已存 key（body 未带） */
  keyChanged: boolean;
  warnings: string[];
  restartRequired: boolean;
}

/** provider 落库留痕的 events kind（task_id='legion'；payload 只含引用与掩码，永不含 key） */
export const PROVIDER_EVENT_KIND = 'harness_provider_updated';

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/; // 与前端名称规则同款；Pi 只把 provider id 当 Map 键（点号无碍）
const RESERVED_NAMES = new Set(['__proto__', 'prototype', 'constructor']);
/** Bearer token 形状：可见 ASCII、无空白/控制字符（换行会砸 authorization 头）——实例级供应商（ar-config.ts）同口径 */
export const API_KEY_RE = /^[\x21-\x7e]+$/;
const MAX_MODELS = 200;
export const MAX_KEY_LEN = 4096;

function plain(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
}

/**
 * 键引用：HARDESK_PI_KEY_<PROVIDER 大写 slug>_<项目+provider 哈希 8 位>。
 * distinct：项目（ctx.db.schema——授权与审计同一事实源）与 provider 全名都进哈希，不同项目/不同 provider
 *   （含 slug 撞车的 my-relay vs my_relay）绝不同名，自然绕开一切已有 vault/env 键；
 * stable：同项目同 provider 恒等——重存原地更新，不撒 key。
 */
export function providerKeyRef(project: string, provider: string): string {
  const slug = provider.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 24) || 'PROVIDER';
  const h = createHash('sha1').update(`${project}\u0000${provider}`).digest('hex').slice(0, 8).toUpperCase();
  return `HARDESK_PI_KEY_${slug}_${h}`;
}

/** provider id 校验（POST /api/harness/providers 与实例级供应商共用） */
export function validateProviderName(raw: unknown): { ok: true; name: string } | { ok: false; error: string } {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (!name) return { ok: false, error: 'body 缺 name（provider id）' };
  if (!NAME_RE.test(name) || RESERVED_NAMES.has(name)) {
    return { ok: false, error: `provider name 只认字母/数字开头的字母、数字、.、-、_（≤64 字符，收到 ${JSON.stringify(name)}）` };
  }
  return { ok: true, name };
}

/** provider baseURL 校验（与上拆开：未保存地址的先测后存只验地址）；本入口只收 OpenAI 兼容轨 */
export function validateProviderBaseURL(raw: unknown): { ok: true; baseURL: string } | { ok: false; error: string } {
  const baseURL = typeof raw === 'string' ? raw.trim() : '';
  if (!baseURL) return { ok: false, error: 'body 缺 baseURL' };
  if (baseURL.length > 2048) return { ok: false, error: 'baseURL 过长（≤2048 字符）' };
  let u: URL;
  try { u = new URL(baseURL); } catch { return { ok: false, error: `baseURL 须为完整 http(s) 地址（收到 ${JSON.stringify(baseURL)}）` }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, error: `baseURL 只认 http/https（收到 ${u.protocol}//）` };
  if (u.username || u.password) return { ok: false, error: 'baseURL 不得内嵌账号密码（key 只走 apiKey 进 vault，不进配置文件）' };
  if (u.search || u.hash) return { ok: false, error: 'baseURL 不得带查询串或 #（只填 API 根地址）' };
  // 本入口只收 OpenAI 兼容轨：runner 以 baseURL 含 /anthropic 判走 anthropic-messages——这种地址请走模型设置页原有流程
  if (baseURL.includes('/anthropic')) return { ok: false, error: 'baseURL 含 /anthropic（Anthropic 兼容轨）——本入口只收 OpenAI 兼容地址' };
  return { ok: true, baseURL };
}

/** provider id + baseURL 校验（POST /api/harness/providers 与未保存 provider 的探针共用——测什么=存什么） */
export function validateProviderInput(raw: { name?: unknown; baseURL?: unknown }): { ok: true; name: string; baseURL: string } | { ok: false; error: string } {
  const id = validateProviderName(raw.name);
  if (!id.ok) return id;
  const url = validateProviderBaseURL(raw.baseURL);
  return url.ok ? { ok: true, name: id.name, baseURL: url.baseURL } : url;
}

/** models 校验：非空字符串数组，trim + 去重（保序） */
export function validateProviderModels(raw: unknown): { ok: true; models: string[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) return { ok: false, error: 'models 须为数组（模型 id 列表，如 ["relay-model"]）' };
  if (raw.length === 0) return { ok: false, error: 'models 不能为空——至少一个模型 id' };
  if (raw.length > MAX_MODELS) return { ok: false, error: `models 过多（≤${MAX_MODELS}）` };
  const out: string[] = [];
  for (const m of raw) {
    if (typeof m !== 'string') return { ok: false, error: 'models 每项须为字符串（模型 id）' };
    const id = m.trim();
    if (!id) return { ok: false, error: 'models 含空模型 id' };
    if (/\s/.test(id)) return { ok: false, error: `模型 id 不能含空白（收到 ${JSON.stringify(id)}）` };
    if (id.length > 200) return { ok: false, error: '模型 id 过长（≤200 字符）' };
    if (!out.includes(id)) out.push(id);
  }
  return { ok: true, models: out };
}

/** 模型歧义（Pi runner 按「模型名 → 唯一 provider」选路，同名模型配置在多个供应商即拒跑）：
 *  基线=项目 hardesk.json 浅合并默认后的全量 pi providers（含默认 zhipu 的 glm-5.3/glm-5.3-flash），
 *  self=本次要写的 provider（覆盖自己的旧模型表不算冲突）。返回每条撞车模型及其现有归属。 */
export function ambiguousModels(models: string[], providers: Record<string, ProviderConfig>, self: string): { model: string; owners: string[] }[] {
  const out: { model: string; owners: string[] }[] = [];
  for (const model of models) {
    const owners = Object.entries(providers)
      .filter(([name, pc]) => name !== self && Array.isArray(pc?.models) && pc.models.includes(model))
      .map(([name]) => name);
    if (owners.length > 0) out.push({ model, owners });
  }
  return out;
}

/** DB 卡行 → 声明形状（camelCase；空 props/mcps/skills 与缺省 mode/status 不写——与前端 saveAgentCard 的写法同款） */
export function toDeclaredCard(row: AgentRow): AgentCardDecl {
  return {
    slug: row.slug, name: row.name, role: row.role, modelRef: row.model_ref, harness: row.harness,
    ...(row.description ? { description: row.description } : {}),
    ...(row.props && Object.keys(row.props).length ? { props: row.props } : {}),
    ...(row.mcps && row.mcps.length ? { mcps: row.mcps } : {}),
    ...(row.skills && row.skills.length ? { skills: row.skills } : {}),
    ...(row.mode ? { mode: row.mode } : {}),
    ...(row.status && row.status !== 'active' ? { status: row.status } : {}),
  };
}

/** 军团声明补种（首跑可操作性，2026-12-01）：hardesk.json 无 agents 声明（缺/空）时，军团卡编辑产道
 *  （GET /api/config → agents[slug] → PUT）找不到卡=改不了配置。这里把库里现卡按声明形状写回文件——
 *  只取 source='declared' 的行（local 手插试验卡永不进声明：一旦写入，syncAgentCards 会把它改判成 declared），
 *  modelRef 等原样照搬（不换模型）；库空（从未种过）才落 defaultAgentCards()。已有声明=原样不动。 */
export async function seedAgentDecls(conf: Record<string, unknown>, db: DB): Promise<AgentCardDecl[] | null> {
  if (Array.isArray(conf.agents) && conf.agents.length > 0) return null; // 已有声明：不碰
  const declared = (await listAgents(db)).filter(a => a.source === 'declared').map(toDeclaredCard);
  return declared.length > 0 ? declared : defaultAgentCards();
}

/**
 * 落库主体：校验（零副作用）→ 写配置（writeHardeskConfig）→ 写 key（vault）→ 留痕。
 * 任一步失败：恢复配置和本次凭据引用，再抛 ProviderInputError（400 入参 / 409 键引用占用或 vault 坏档 / 500 落盘失败）。
 * project=ctx.db.schema（项目事实源，进键引用哈希——per-project 的根）；actor=viewer.id（留痕身份）。
 */
export async function savePiProvider(opts: {
  repoRoot: string;
  db: DB;
  project: string;
  body: unknown;
  actor: string;
  via?: string;
}): Promise<SavePiProviderResult> {
  const { repoRoot, db } = opts;
  const body = plain(opts.body);
  if (!body) throw new ProviderInputError(400, 'body 须为 JSON 对象 {name, baseURL, models, apiKey}');
  const via = opts.via ?? 'api-harness-providers';

  // ① 入参：id/URL、models
  const input = validateProviderInput({ name: body.name, baseURL: body.baseURL });
  if (!input.ok) throw new ProviderInputError(400, input.error);
  const models = validateProviderModels(body.models);
  if (!models.ok) throw new ProviderInputError(400, models.error);

  // ② 现配置（请求时现读——用户经其他入口改过的 provider 原样保留）；坏档拒写不覆盖
  const cfgPath = path.join(repoRoot, 'hardesk.json');
  let backup: string | null = null;
  try { backup = readFileSync(cfgPath, 'utf8'); } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw new ProviderInputError(500, `hardesk.json 读取失败：${String((err as Error).message)}`);
  }
  let conf: Record<string, unknown> = {};
  if (backup !== null) {
    try {
      const parsed = JSON.parse(backup);
      if (!plain(parsed)) throw new Error('not an object');
      conf = parsed as Record<string, unknown>;
    } catch { throw new ProviderInputError(400, 'hardesk.json 读取/解析失败——为免覆盖现有配置，拒绝写入（请先修复该文件）'); }
  }
  const harnesses = { ...(plain(conf.harnesses) ?? {}) };
  const pi = { ...(plain(harnesses.pi) ?? {}) };
  const fileProviders = plain(pi.providers) ?? {};
  const existing = plain(fileProviders[input.name]);

  // 思考档位段（2026-12-13）：body 带了就照 body；没带就沿用这家已存的声明里还在模型表内的部分
  const kept = Object.fromEntries(Object.entries(plain(existing?.thinking) ?? {}).filter(([m]) => models.models.includes(m)));
  const thinking = parseProviderThinking(
    body.thinking === undefined || body.thinking === null ? (Object.keys(kept).length ? kept : undefined) : body.thinking, models.models);
  if (!thinking.ok) throw new ProviderInputError(400, thinking.error);

  // ③ 键引用：生成 + 占用守卫——引用下已有 vault/env 值，却不是本 provider 当前引用的 =别人的 key，拒覆盖
  const apiKeyEnv = providerKeyRef(opts.project, input.name);
  const mine = existing?.apiKeyEnv === apiKeyEnv;
  if (!mine && keySource(apiKeyEnv) !== 'none') {
    throw new ProviderInputError(409, `键引用 ${apiKeyEnv} 在 ${keySource(apiKeyEnv) === 'file' ? 'vault' : '环境变量'} 已有值且不属于本 provider——拒绝覆盖；换 provider name，或先用 DELETE /api/harness/key 清理该引用`);
  }

  // ④ apiKey：新 provider 必填；已保存的 provider 重存可省略（=保持已存 key）
  let apiKey: string | null = null;
  const rawKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
  if (rawKey) {
    if (!API_KEY_RE.test(rawKey) || rawKey.length > MAX_KEY_LEN) throw new ProviderInputError(400, `apiKey 形状不合法（可见 ASCII、无空白/换行，≤${MAX_KEY_LEN} 字符）`);
    apiKey = rawKey;
  } else if (!mine || !resolveKey(apiKeyEnv)) {
    throw new ProviderInputError(400, '请填写此供应商的 API Key');
  } else if (input.baseURL !== existing?.baseURL) {
    throw new ProviderInputError(400, '更换供应商地址时，请重新填写该地址的 API Key');
  }
  if (apiKey && !vaultIntact()) {
    throw new ProviderInputError(409, `凭据 vault 无法解析（${credentialsPath()}）——拒绝写入以免覆盖已有 key，请先人工修复该文件`);
  }

  // ⑤ 模型歧义（含默认供应商）
  const conflicts = ambiguousModels(models.models, readProjectHarnessConfig(repoRoot, 'pi').providers, input.name);
  if (conflicts.length > 0) {
    const detail = conflicts.map(c => `「${c.model}」→ ${c.owners.join('、')}`).join('；');
    throw new ProviderInputError(400, `模型已属于其他供应商（Pi 按模型名选供应商，同一模型只能属于一个，含默认供应商）：${detail}——要改绑请先在原供应商删掉该模型`);
  }

  // ⑥ 写配置：只动 harnesses.pi.providers[name]，其余 provider/配置键原样
  const { apiKey: _stripped, ...rest } = (existing ?? {}) as Record<string, unknown>; // 条目永不带明文 key（手滑写进配置的一并清掉）
  const thinkingOut = Object.keys(thinking.thinking).length ? thinking.thinking : undefined;
  const providers = { ...fileProviders, [input.name]: { ...rest, baseURL: input.baseURL, models: models.models, apiKeyEnv, thinking: thinkingOut } };
  let next: Record<string, unknown> = { ...conf, harnesses: { ...harnesses, pi: { ...pi, providers } } };
  // 军团声明补种：无 agents 声明的仓（首跑）顺手把库里的现卡声明写进文件——军团卡编辑产道才有的放矢
  const seeded = await seedAgentDecls(conf, db);
  if (seeded) next = { ...next, agents: seeded };
  const restoreConfig = () => {
    try {
      if (backup !== null) writeFileSync(cfgPath, backup, 'utf8');
      else rmSync(cfgPath, { force: true }); // 首建场景：写坏的文件不留
    } catch { /* 回滚尽力而为（磁盘级故障只能靠日志与人） */ }
  };
  let written: WriteConfigResult;
  try {
    written = await writeHardeskConfig({ repoRoot, db, next, actor: opts.actor, via });
  } catch (err) {
    restoreConfig();
    throw new ProviderInputError(400, `配置校验未过，已回滚未落盘：${String((err as Error).message)}`);
  }

  // ⑦ 写 key → 留痕：回滚只改这一个引用，不覆盖其他供应商同时保存的凭据。
  const oldKey = apiKey && keySource(apiKeyEnv) === 'file' ? resolveKey(apiKeyEnv) : undefined;
  let vaultTouched = false;
  try {
    if (apiKey) { setKey(apiKeyEnv, apiKey); vaultTouched = true; }
    await insertEvent(db, 'legion', PROVIDER_EVENT_KIND, {
      actor: opts.actor, via, harness: 'pi', provider: input.name, baseURL: input.baseURL, models: models.models,
      apiKeyEnv, created: !existing, keyChanged: apiKey !== null,
    });
  } catch (err) {
    restoreConfig();
    if (apiKey && vaultTouched && resolveKey(apiKeyEnv) === apiKey) {
      try { if (oldKey === undefined) deleteKey(apiKeyEnv); else setKey(apiKeyEnv, oldKey); } catch { /* 尽力 */ }
    }
    const what = apiKey && !vaultTouched ? 'key 写入 vault 失败' : '留痕失败';
    throw new ProviderInputError(500, `${what}，配置已回滚：${String((err as Error).message)}`);
  }

  const key = resolveKey(apiKeyEnv);
  const src = keySource(apiKeyEnv);
  return {
    resolved: written.resolved,
    provider: { name: input.name, baseURL: input.baseURL, apiKeyEnv, keyConfigured: src !== 'none', keySource: src, keyMasked: key ? maskKey(key) : null, models: models.models, ...(thinkingOut ? { thinking: thinkingOut } : {}) },
    created: !existing, keyChanged: apiKey !== null,
    warnings: written.warnings, restartRequired: written.restartRequired,
  };
}

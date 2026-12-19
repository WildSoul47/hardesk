// AR 三支柱的实例级配置：整个 Hardesk 实例只配一套 ARBP / Agent CoE / SSC，所有项目共用。
// 三根支柱各自选模型（实例级供应商，不借项目的模型和 Key）；三根都就绪才允许新建工作流。
// 已启用的一套与未验证的草稿分开存：改草稿不影响已启用的版本，三根验证通过才替换成新版本。
// 状态机只写一份（createArConfigStore）：持久化收窄成 ArConfigPort——生产用 PG（public 表、admin 池），
// 测试用内存实现，测试不碰真实实例的那一行。
import { createHash } from 'node:crypto';
import { and, asc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { getIdentityDb } from './db/pg.js';
import { identitySchema } from './db/project-schema.js';
import { isThinkingLevel } from './thinking.js';
import { credentialsPath, deleteKey, keySource, maskKey, resolveKey, setKey, vaultIntact } from './credentials.js';
import {
  API_KEY_RE, MAX_KEY_LEN, ambiguousModels, providerKeyRef, validateProviderBaseURL, validateProviderInput,
  validateProviderModels, type ProviderKeySource,
} from './harness/provider-config.js';
import { HARNESS_SPECS, harnessBinary, probeProvider } from './harness/registry.js';

export const AR_ROLES = ['arbp', 'coe', 'services'] as const;
export type ArRole = typeof AR_ROLES[number];
const roleLabel: Record<ArRole, string> = { arbp: 'ARBP', coe: 'Agent CoE', services: 'SSC' };

/** 每根支柱：执行器（首版只有 Pi 支持只读建线）、模型、可选的职责说明（缺省用内置文案）、可选的思考档位。
 *  实例级供应商不声明档位，所以这里只认档位的名字（Pi 的七档）；没选＝执行器缺省 */
const pillar = z.strictObject({
  harness: z.literal('pi'), modelRef: z.string().trim().min(1).max(200),
  responsibility: z.string().trim().min(1).max(2000).optional(),
  thinking: z.string().refine(isThinkingLevel, { message: '不是思考档位' }).optional(),
});
export const pillarSet = z.strictObject({ arbp: pillar, coe: pillar, services: pillar });
export type PillarConfig = z.infer<typeof pillar>;
export type PillarSet = z.infer<typeof pillarSet>;

export interface EnabledPillars { version: number; pillars: PillarSet; verifiedAt: string; verifiedBy: string }
/** 一次验证的结果：hash 绑定被验证的那份草稿，草稿一改就不再匹配 */
export interface PillarCheck { hash: string; at: string; by: string; ok: boolean; message: string }
export interface ArConfigState {
  revision: number; draft: PillarSet | null; enabled: EnabledPillars | null;
  checks: Partial<Record<ArRole, PillarCheck>>;
}
export interface InstanceProvider { name: string; baseURL: string; models: string[]; apiKeyEnv: string }
export interface ProviderView extends InstanceProvider { keyConfigured: boolean; keySource: ProviderKeySource; keyMasked: string | null }
export interface ReadinessProblem { role?: ArRole; text: string }
export type Readiness =
  | { ready: true; config: EnabledPillars; providers: Record<ArRole, InstanceProvider> }
  | { ready: false; problems: ReadinessProblem[] };
export type ProbeResult = { status: 'connected' | 'auth_error' | 'unreachable'; models?: string[]; detail?: string };
/** 一套支柱当前的运行条件：三根各自的供应商都找得到、凭据都可用，否则列出缺项 */
export type Resolution = { providers: Record<ArRole, InstanceProvider> } | { problems: ReadinessProblem[] };

/** 配置入参/状态拒绝（status 随回包走；message 人话且永不含 key） */
export class ArConfigError extends Error {
  constructor(readonly status: 400 | 404 | 409 | 500, message: string, readonly problems: ReadinessProblem[] = []) {
    super(message); this.name = 'ArConfigError';
  }
}

/** 三支柱未就绪：新建工作流、发起建线轮次前的统一拒绝（REST 409 { code: 'ar_not_ready', problems }） */
export class ArNotReadyError extends Error {
  readonly code = 'ar_not_ready' as const;
  constructor(readonly problems: ReadinessProblem[]) {
    super(`AR 三支柱未就绪：${problems.map(p => p.text).join('；')}`); this.name = 'ArNotReadyError';
  }
}
export async function requireArReady(store: ArConfigStore): Promise<Extract<Readiness, { ready: true }>> {
  const readiness = await store.readiness();
  if (!readiness.ready) throw new ArNotReadyError(readiness.problems);
  return readiness;
}

export interface ProviderRow extends InstanceProvider { updatedBy: string; updatedAt: string }
/** 持久化端口：只管存取，不含业务规则（update 的 revision 不匹配=有人先改了，返回 false） */
export interface ArConfigPort {
  read(): Promise<{ revision: number; draft: unknown; enabled: unknown; checks: unknown }>;
  update(expectedRevision: number, next: Omit<ArConfigState, 'revision'>): Promise<boolean>;
  listProviderRows(): Promise<ProviderRow[]>;
  upsertProviderRow(row: ProviderRow): Promise<void>;
  deleteProviderRow(name: string): Promise<void>;
}

/** 运行环境探针：生产读真实凭据库与本机执行器，测试可替换成确定值 */
export interface ArConfigEnv {
  keySource: (apiKeyEnv: string) => ProviderKeySource;
  vaultIntact: () => boolean;
  harnessInstalled: (harness: string) => boolean;
}
const realEnv: ArConfigEnv = {
  keySource, vaultIntact, harnessInstalled: name => Boolean(HARNESS_SPECS[name] && harnessBinary(HARNESS_SPECS[name]!)),
};

export interface ArConfigStore {
  state(): Promise<ArConfigState>;
  saveDraft(pillars: unknown, expectedRevision: number): Promise<ArConfigState>;
  recordCheck(role: ArRole, hash: string, result: { ok: boolean; message: string }, actor: string): Promise<ArConfigState>;
  enable(actor: string, expectedRevision: number): Promise<ArConfigState>;
  /** 按给定的一套支柱现算三根各自的供应商与凭据（验证草稿用） */
  resolve(pillars: PillarSet): Promise<Resolution>;
  /** 按已启用的那套现算：新建工作流、发起轮次前的就绪判定 */
  readiness(): Promise<Readiness>;
  listProviders(): Promise<ProviderView[]>;
  upsertProvider(body: unknown, actor: string): Promise<ProviderView>;
  deleteProvider(name: string): Promise<void>;
  probe(body: unknown): Promise<ProbeResult>;
}

/** 一份草稿的指纹：验证结果绑定它，草稿一改指纹就变，旧验证不再作数 */
export const pillarSetHash = (pillars: PillarSet) => createHash('sha1').update(JSON.stringify(pillarSet.parse(pillars))).digest('hex').slice(0, 16);
const stale = () => new ArConfigError(409, '三支柱配置已被更新，请刷新后重试');
const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

function stateOf(row: { revision: number; draft: unknown; enabled: unknown; checks: unknown }): ArConfigState {
  const draft = pillarSet.safeParse(row.draft);
  const saved = record(row.enabled);
  const pillars = saved ? pillarSet.safeParse(saved.pillars) : null;
  const enabled = pillars?.success && saved && Number.isInteger(saved.version) && typeof saved.verifiedAt === 'string' && typeof saved.verifiedBy === 'string'
    ? { version: saved.version as number, pillars: pillars.data, verifiedAt: saved.verifiedAt, verifiedBy: saved.verifiedBy } : null;
  const checks: ArConfigState['checks'] = {};
  const stored = record(row.checks);
  for (const role of AR_ROLES) {
    const c = stored ? record(stored[role]) : null;
    if (c && typeof c.hash === 'string' && typeof c.at === 'string' && typeof c.by === 'string' && typeof c.ok === 'boolean' && typeof c.message === 'string') {
      checks[role] = { hash: c.hash, at: c.at, by: c.by, ok: c.ok, message: c.message };
    }
  }
  return { revision: row.revision, draft: draft.success ? draft.data : null, enabled, checks };
}

/** 三根各自找到唯一的供应商和可用的凭据；任一根缺项就整体未就绪（轮次不半跑） */
function resolvePillars(pillars: PillarSet, rows: ProviderRow[], env: ArConfigEnv):
  { providers: Record<ArRole, InstanceProvider> } | { problems: ReadinessProblem[] } {
  const problems: ReadinessProblem[] = [];
  const providers = {} as Record<ArRole, InstanceProvider>;
  for (const role of AR_ROLES) {
    const p = pillars[role];
    const name = roleLabel[role];
    if (p.harness !== 'pi' || !env.harnessInstalled(p.harness)) { problems.push({ role, text: `${name}：建线执行器 Pi 未安装` }); continue; }
    const owners = rows.filter(r => r.models.includes(p.modelRef));
    if (!owners.length) { problems.push({ role, text: `${name}：模型「${p.modelRef}」没有对应的供应商` }); continue; }
    if (owners.length > 1) { problems.push({ role, text: `${name}：模型「${p.modelRef}」配置在多个供应商` }); continue; }
    const provider = owners[0]!;
    if (!env.vaultIntact()) { problems.push({ role, text: '凭据库无法解析，请先修复 credentials.json' }); continue; }
    if (env.keySource(provider.apiKeyEnv) === 'none') { problems.push({ role, text: `${name}：供应商「${provider.name}」未设置 API Key` }); continue; }
    providers[role] = { name: provider.name, baseURL: provider.baseURL, models: provider.models, apiKeyEnv: provider.apiKeyEnv };
  }
  return problems.length ? { problems } : { providers };
}

const INSTANCE_SCOPE = 'instance'; // 进键引用哈希：与任何项目 schema 都不同名，实例级供应商各有各的 key

export function createArConfigStore(port: ArConfigPort, env: ArConfigEnv = realEnv): ArConfigStore {
  const load = async (): Promise<ArConfigState> => stateOf(await port.read());
  const view = (rows: ProviderRow[]): ProviderView[] => rows.map(r => {
    const key = resolveKey(r.apiKeyEnv);
    return {
      name: r.name, baseURL: r.baseURL, models: r.models, apiKeyEnv: r.apiKeyEnv,
      keySource: env.keySource(r.apiKeyEnv), keyConfigured: env.keySource(r.apiKeyEnv) !== 'none', keyMasked: key ? maskKey(key) : null,
    };
  });
  const resolve = async (pillars: PillarSet): Promise<Resolution> => resolvePillars(pillars, await port.listProviderRows(), env);
  const expectRevision = (current: ArConfigState, expected: number) => {
    if (!Number.isInteger(expected) || expected !== current.revision) throw stale();
  };
  return {
    state: load,
    async saveDraft(input, expectedRevision) {
      const parsed = pillarSet.safeParse(input);
      if (!parsed.success) throw new ArConfigError(400, '三支柱配置无效：每根需要执行器 Pi 和模型，职责说明为 1–2000 字，思考强度须是可选档位之一');
      const current = await load();
      expectRevision(current, expectedRevision);
      if (current.draft && pillarSetHash(current.draft) === pillarSetHash(parsed.data)) return current;
      // 草稿一改，之前对旧草稿的验证结果全部作废；已启用的那套原样保留。
      if (!(await port.update(current.revision, { draft: parsed.data, enabled: current.enabled, checks: {} }))) throw stale();
      return load();
    },
    async recordCheck(role, hash, result, actor) {
      for (let attempt = 0; attempt < 3; attempt++) {
        const current = await load();
        if (!current.draft || pillarSetHash(current.draft) !== hash) return current; // 草稿已变：这次验证不作数
        const check: PillarCheck = { hash, at: new Date().toISOString(), by: actor, ok: result.ok, message: result.message.slice(0, 400) };
        if (await port.update(current.revision, { draft: current.draft, enabled: current.enabled, checks: { ...current.checks, [role]: check } })) return load();
      }
      throw stale();
    },
    async enable(actor, expectedRevision) {
      const current = await load();
      expectRevision(current, expectedRevision);
      if (!current.draft) throw new ArConfigError(409, '请先保存三支柱配置');
      const hash = pillarSetHash(current.draft);
      const missing = AR_ROLES.filter(role => current.checks[role]?.hash !== hash || !current.checks[role]?.ok);
      if (missing.length) throw new ArConfigError(409, `还有支柱没有验证通过：${missing.map(role => roleLabel[role]).join('、')}`);
      // 验证之后、启用之前，供应商或 Key 可能已被改动：落笔前再确认一次运行条件。
      const found = resolvePillars(current.draft, await port.listProviderRows(), env);
      if ('problems' in found) throw new ArConfigError(409, '启用前的运行条件检查未通过', found.problems);
      const enabled: EnabledPillars = { version: (current.enabled?.version ?? 0) + 1, pillars: current.draft,
        verifiedAt: new Date().toISOString(), verifiedBy: actor };
      if (!(await port.update(current.revision, { draft: current.draft, enabled, checks: current.checks }))) throw stale();
      return load();
    },
    resolve,
    async readiness() {
      const current = await load();
      if (!current.enabled) return { ready: false, problems: [{ text: '尚未配置并启用 AR 三支柱' }] };
      const found = resolvePillars(current.enabled.pillars, await port.listProviderRows(), env);
      return 'providers' in found ? { ready: true, config: current.enabled, providers: found.providers }
        : { ready: false, problems: found.problems };
    },
    listProviders: async () => view(await port.listProviderRows()),
    async upsertProvider(body, actor) {
      const input = record(body);
      if (!input) throw new ArConfigError(400, 'body 须为 JSON 对象 {name, baseURL, models, apiKey}');
      const id = validateProviderInput({ name: input.name, baseURL: input.baseURL });
      if (!id.ok) throw new ArConfigError(400, id.error);
      const models = validateProviderModels(input.models);
      if (!models.ok) throw new ArConfigError(400, models.error);
      const rows = await port.listProviderRows();
      const existing = rows.find(r => r.name === id.name);
      const apiKeyEnv = providerKeyRef(INSTANCE_SCOPE, id.name);
      const mine = existing?.apiKeyEnv === apiKeyEnv;
      if (!mine && env.keySource(apiKeyEnv) !== 'none') {
        throw new ArConfigError(409, `键引用 ${apiKeyEnv} 已有值且不属于本供应商——拒绝覆盖；换一个供应商名称`);
      }
      // 新供应商必填 key；已存的重存可省略（=保持已存）；换地址必须重新填写该地址的 key。
      let apiKey: string | null = null;
      const rawKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
      if (rawKey) {
        if (!API_KEY_RE.test(rawKey) || rawKey.length > MAX_KEY_LEN) throw new ArConfigError(400, `apiKey 形状不合法（可见 ASCII、无空白/换行，≤${MAX_KEY_LEN} 字符）`);
        apiKey = rawKey;
      } else if (!mine || !resolveKey(apiKeyEnv)) {
        throw new ArConfigError(400, '请填写此供应商的 API Key');
      } else if (id.baseURL !== existing!.baseURL) {
        throw new ArConfigError(400, '更换供应商地址时，请重新填写该地址的 API Key');
      }
      if (apiKey && !vaultIntact()) {
        throw new ArConfigError(409, `凭据 vault 无法解析（${credentialsPath()}）——拒绝写入以免覆盖已有 key，请先人工修复该文件`);
      }
      // 三支柱按模型名在实例级供应商里选路：同一模型只能属于一家（与项目供应商互不相干）。
      const conflicts = ambiguousModels(models.models, Object.fromEntries(rows.map(r => [r.name, r])), id.name);
      if (conflicts.length) {
        const detail = conflicts.map(c => `「${c.model}」→ ${c.owners.join('、')}`).join('；');
        throw new ArConfigError(400, `模型已属于其他供应商（同一模型只能属于一个）：${detail}`);
      }
      const next: ProviderRow = { name: id.name, baseURL: id.baseURL, models: models.models, apiKeyEnv, updatedBy: actor, updatedAt: new Date().toISOString() };
      await port.upsertProviderRow(next);
      if (apiKey) {
        try { setKey(apiKeyEnv, apiKey); } catch (err) {
          // key 没写进去就把供应商行退回去，不留一条「有地址没钥匙」的配置。
          if (existing) await port.upsertProviderRow(existing); else await port.deleteProviderRow(next.name);
          throw new ArConfigError(500, `key 写入凭据库失败，供应商已回滚：${String((err as Error).message)}`);
        }
      }
      return view(await port.listProviderRows()).find(p => p.name === id.name)!;
    },
    async deleteProvider(name) {
      const row = (await port.listProviderRows()).find(r => r.name === name);
      if (!row) throw new ArConfigError(404, '未找到该供应商');
      await port.deleteProviderRow(name);
      // 键引用专属这一家供应商，随手清掉它自己的 key（环境变量提供的 key 不归这里管）。
      if (keySource(row.apiKeyEnv) === 'file') deleteKey(row.apiKeyEnv);
    },
    async probe(body) {
      const b = record(body);
      const row = typeof b?.name === 'string' ? (await port.listProviderRows()).find(r => r.name === b.name) : undefined;
      const inline = typeof b?.apiKey === 'string' ? b.apiKey.trim() : '';
      // 地址省略=测已保存的那一家（按名字找）；给了就先过与保存同一道地址校验。
      const given = typeof b?.baseURL === 'string' && b.baseURL.trim() ? validateProviderBaseURL(b.baseURL) : null;
      if (given && !given.ok) throw new ArConfigError(400, given.error);
      const baseURL = given?.ok ? given.baseURL : row?.baseURL;
      if (!baseURL) throw new ArConfigError(400, 'body 缺 baseURL');
      if (inline) return probeProvider(baseURL, inline); // 明文 key 只来自本次请求，只发往本次给出的地址
      if (!row) throw new ArConfigError(400, '未保存的供应商测试连接须同时填写 API Key');
      const stored = resolveKey(row.apiKeyEnv);
      if (!stored) return { status: 'auth_error', detail: `key 未设置——用户级 vault 与环境变量 ${row.apiKeyEnv} 均无值` };
      // 已保存的 key 只发往已保存的地址（与项目供应商探测同一道守卫）。
      const norm = (u: string) => u.trim().replace(/\/+$/, '').toLowerCase();
      if (norm(baseURL) !== norm(row.baseURL)) {
        return { status: 'auth_error', detail: '已保存的 key 不发往未保存的 baseURL——换地址测试请一并填入该地址的 API Key' };
      }
      return probeProvider(baseURL, stored);
    },
  };
}

/** 生产端口：public 表、admin 池（与 MCP 注册表同一模式）。批 6 起读写走 Drizzle 构造器；
 *  JSONB 参数仍按 ::text::jsonb 送、时间取 now()，这两类用 sql 片段嵌在构造器调用里。 */
export function pgArConfigPort(): ArConfigPort {
  const db = () => getIdentityDb(); // 每次现取：admin 池会被 restartPools() 重建
  const config = identitySchema.hardesk_ar_config;
  const provider = identitySchema.hardesk_ar_provider;
  const configCols = { revision: config.revision, draft: config.draft, enabled: config.enabled, checks: config.checks };
  return {
    async read() {
      const d = db();
      await d.insert(config).values({ id: 1 }).onConflictDoNothing();
      const [row] = await d.select(configCols).from(config).where(eq(config.id, 1));
      return row!;
    },
    async update(expectedRevision, next) {
      const rows = await db().update(config).set({
        revision: sql`${config.revision} + 1`,
        draft: sql`${JSON.stringify(next.draft)}::text::jsonb`,
        enabled: sql`${JSON.stringify(next.enabled)}::text::jsonb`,
        checks: sql`${JSON.stringify(next.checks)}::text::jsonb`,
        updated_at: sql`now()`,
      }).where(and(eq(config.id, 1), eq(config.revision, expectedRevision))).returning({ revision: config.revision });
      return rows.length === 1;
    },
    async listProviderRows() {
      const rows = await db().select({
        name: provider.name, base_url: provider.base_url, models: provider.models, api_key_env: provider.api_key_env,
        updated_by: provider.updated_by, updated_at: provider.updated_at,
      }).from(provider).orderBy(asc(provider.name));
      return rows.map(r => ({ name: r.name, baseURL: r.base_url, models: r.models, apiKeyEnv: r.api_key_env, updatedBy: r.updated_by,
        updatedAt: r.updated_at.toISOString() }));
    },
    async upsertProviderRow(row) {
      await db().insert(provider).values({
        name: row.name, base_url: row.baseURL, models: sql`${JSON.stringify(row.models)}::text::jsonb`,
        api_key_env: row.apiKeyEnv, updated_by: row.updatedBy, updated_at: sql`${row.updatedAt}`,
      }).onConflictDoUpdate({
        target: provider.name,
        set: { base_url: sql`excluded.base_url`, models: sql`excluded.models`, updated_by: sql`excluded.updated_by`, updated_at: sql`excluded.updated_at` },
      });
    },
    async deleteProviderRow(name) {
      await db().delete(provider).where(eq(provider.name, name));
    },
  };
}

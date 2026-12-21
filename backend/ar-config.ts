// AR 三支柱的项目级配置（2026-12-20 项目化）：每个项目在自己的 schema 里存一行（proj_<name>.ar_config），
// 供应商就是本项目自己的——hardesk.json 的 harnesses.pi.providers，按模型名选路，与卡片、节点同一条规则。
// 三根都就绪才允许这个项目新建工作流、发起建线轮次。
// 已启用的一套与未验证的草稿分开存：改草稿不影响已启用的版本，三根验证通过才替换成新版本。
// 状态机只写一份（createArConfigStore）：持久化收窄成 ArConfigPort——生产用 PG（项目句柄），
// 测试用内存实现，测试不碰真实项目的那一行。
import { createHash } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import type { DbHandle } from './db/pg.js';
import { AR_ROLES, arPillarSetSchema, type ArRole, type ArPillarConfig, type ArPillarSet } from '../shared/schemas/ar.js';
import { keySource, vaultIntact } from './credentials.js';
import { HARNESS_SPECS, harnessBinary, readProjectHarnessConfig, type ProviderConfig } from './harness/registry.js';
import type { ProviderKeySource } from './harness/provider-config.js';

// 支柱名与三支柱的形状住在仓库根 shared/schemas/ar.ts（规则只有一份，前端类型经 tRPC 从它推导）；这里按原名转出。
export { AR_ROLES };
export type { ArRole };
const roleLabel: Record<ArRole, string> = { arbp: 'ARBP', coe: 'Agent CoE', services: 'SSC' };
export const pillarSet = arPillarSetSchema;
export type PillarConfig = ArPillarConfig;
export type PillarSet = ArPillarSet;

export interface EnabledPillars { version: number; pillars: PillarSet; verifiedAt: string; verifiedBy: string }
/** 一次验证的结果：hash 绑定被验证的那份草稿，草稿一改就不再匹配 */
export interface PillarCheck { hash: string; at: string; by: string; ok: boolean; message: string }
export interface ArConfigState {
  revision: number; draft: PillarSet | null; enabled: EnabledPillars | null;
  checks: Partial<Record<ArRole, PillarCheck>>;
}
export interface ReadinessProblem { role?: ArRole; text: string }
export type Readiness =
  | { ready: true; config: EnabledPillars }
  | { ready: false; problems: ReadinessProblem[] };
/** 一套支柱当前的运行条件：三根各自的模型都在本项目唯一的供应商里、凭据都可用，否则列出缺项 */
export type Resolution = { ok: true } | { problems: ReadinessProblem[] };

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

/** 持久化端口：只管存取那一行，不含业务规则（update 的 revision 不匹配=有人先改了，返回 false） */
export interface ArConfigPort {
  read(): Promise<{ revision: number; draft: unknown; enabled: unknown; checks: unknown }>;
  update(expectedRevision: number, next: Omit<ArConfigState, 'revision'>): Promise<boolean>;
}

/** 运行环境探针：生产读真实凭据库、本机执行器与项目 hardesk.json，测试可替换成确定值 */
export interface ArConfigEnv {
  keySource: (apiKeyEnv: string) => ProviderKeySource;
  vaultIntact: () => boolean;
  harnessInstalled: (harness: string) => boolean;
  /** 支柱模型按名选路的供应商清单：生产=项目 hardesk.json 的 harnesses.pi.providers（与卡片同一处）；
   *  收进探针是为了测试注入确定值，不必在临时仓里摆配置文件。 */
  providers: () => Record<string, ProviderConfig>;
}
const realEnv = (repoRoot: string): ArConfigEnv => ({
  keySource, vaultIntact, providers: () => readProjectHarnessConfig(repoRoot, 'pi').providers,
  harnessInstalled: name => Boolean(HARNESS_SPECS[name] && harnessBinary(HARNESS_SPECS[name]!)),
});

export interface ArConfigStore {
  state(): Promise<ArConfigState>;
  saveDraft(pillars: unknown, expectedRevision: number): Promise<ArConfigState>;
  recordCheck(role: ArRole, hash: string, result: { ok: boolean; message: string }, actor: string): Promise<ArConfigState>;
  enable(actor: string, expectedRevision: number): Promise<ArConfigState>;
  /** 按给定的一套支柱现算运行条件（验证草稿用） */
  resolve(pillars: PillarSet): Promise<Resolution>;
  /** 按已启用的那套现算：新建工作流、发起轮次前的就绪判定 */
  readiness(): Promise<Readiness>;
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

/** 三根各自的模型都恰好落在项目的一家供应商里、凭据可用；任一根缺项就整体未就绪（轮次不半跑） */
function resolvePillars(pillars: PillarSet, providers: Record<string, ProviderConfig>, env: ArConfigEnv):
  Resolution {
  const names = Object.keys(providers);
  if (!names.length) {
    return { problems: [{ text: '本项目还没有配任何模型供应商——到项目设置的「模型」分区配一个（名字、API 地址、模型列表、钥匙）' }] };
  }
  const problems: ReadinessProblem[] = [];
  for (const role of AR_ROLES) {
    const p = pillars[role];
    const name = roleLabel[role];
    if (p.harness !== 'pi' || !env.harnessInstalled(p.harness)) { problems.push({ role, text: `${name}：建线执行器 Pi 未安装` }); continue; }
    const owners = names.filter(n => providers[n]!.models.includes(p.modelRef));
    if (!owners.length) {
      problems.push({ role, text: `${name}：模型「${p.modelRef}」不在本项目任何供应商的模型列表里——到项目设置的「模型」分区把它加进对应供应商，或给这根支柱换一个列表里的模型` });
      continue;
    }
    if (owners.length > 1) {
      problems.push({ role, text: `${name}：模型「${p.modelRef}」同时配置在多个供应商（${owners.join('、')}）——每个模型只能属于一家` });
      continue;
    }
    const owner = owners[0]!;
    if (!env.vaultIntact()) { problems.push({ role, text: '凭据库无法解析，请先修复 credentials.json' }); continue; }
    if (env.keySource(providers[owner]!.apiKeyEnv) === 'none') {
      problems.push({ role, text: `${name}：供应商「${owner}」未设置 API Key——到项目设置的「模型」分区给它填上` });
    }
  }
  return problems.length ? { problems } : { ok: true };
}

export function createArConfigStore(port: ArConfigPort, repoRoot: string, env: ArConfigEnv = realEnv(repoRoot)): ArConfigStore {
  const load = async (): Promise<ArConfigState> => stateOf(await port.read());
  const resolveNow = (pillars: PillarSet): Resolution => resolvePillars(pillars, env.providers(), env);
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
      // 验证之后、启用之前，项目供应商或 Key 可能已被改动：落笔前再确认一次运行条件。
      const found = resolveNow(current.draft);
      if ('problems' in found) throw new ArConfigError(409, '启用前的运行条件检查未通过', found.problems);
      const enabled: EnabledPillars = { version: (current.enabled?.version ?? 0) + 1, pillars: current.draft,
        verifiedAt: new Date().toISOString(), verifiedBy: actor };
      if (!(await port.update(current.revision, { draft: current.draft, enabled, checks: current.checks }))) throw stale();
      return load();
    },
    resolve: async pillars => resolveNow(pillars),
    async readiness() {
      const current = await load();
      if (!current.enabled) return { ready: false, problems: [{ text: '尚未配置并启用 AR 三支柱' }] };
      const found = resolveNow(current.enabled.pillars);
      return 'ok' in found ? { ready: true, config: current.enabled } : { ready: false, problems: found.problems };
    },
  };
}

/** 生产端口：项目 schema 的 ar_config 表（恒一行），经该项目的 Drizzle 句柄读写（admin 池不再参与）。
 *  JSONB 参数仍按 ::text::jsonb 送、时间取 now()，这两类用 sql 片段嵌在构造器调用里。 */
export function pgArConfigPort(db: DbHandle): ArConfigPort {
  const config = db.t.ar_config;
  const cols = { revision: config.revision, draft: config.draft, enabled: config.enabled, checks: config.checks };
  return {
    async read() {
      await db.d.insert(config).values({ id: 1 }).onConflictDoNothing();
      const [row] = await db.d.select(cols).from(config).where(eq(config.id, 1));
      return row!;
    },
    async update(expectedRevision, next) {
      const rows = await db.d.update(config).set({
        revision: sql`${config.revision} + 1`,
        draft: sql`${JSON.stringify(next.draft)}::text::jsonb`,
        enabled: sql`${JSON.stringify(next.enabled)}::text::jsonb`,
        checks: sql`${JSON.stringify(next.checks)}::text::jsonb`,
        updated_at: sql`now()`,
      }).where(and(eq(config.id, 1), eq(config.revision, expectedRevision))).returning({ revision: config.revision });
      return rows.length === 1;
    },
  };
}

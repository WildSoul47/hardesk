// AR 三支柱的项目级配置（2026-12-20 项目化；2026-12-21 起三支柱各是 Agent 库里一份带版本的 Agent）：
// 每个项目在自己的 schema 里存一行（proj_<name>.ar_config），内容只是三根对库的引用（id＋可选钉住的版本）。
// 执行器、模型、职责说明都随库里的定义走；三根都就绪（引用都能解析、模型配了钥匙）才允许这个项目
// 新建工作流、发起建线轮次。已启用的一套与未验证的草稿分开存：启用时把当时验证过的版本钉进 enabled，
// 库里那份以后再改版也不影响已启用的这套；改草稿不影响已启用的版本，三根验证通过才替换成新版本。
// 旧形状（每根自带 harness/modelRef）不做迁移：读出来不合新形状就当作「未配置」。
// 状态机只写一份（createArConfigStore）：持久化收窄成 ArConfigPort——生产用 PG（项目句柄，库 Agent
// 的解析也要用它），测试用内存实现（解析探针注入确定值），测试不碰真实项目的那一行。
import { createHash } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import type { DbHandle } from './db/pg.js';
import { AR_ROLES, arPillarSetSchema, type ArRole, type ArPillarConfig, type ArPillarSet } from '../shared/schemas/ar.js';
import type { AgentDefinition } from '../shared/schemas/agentDef.js';
import { isAgentArchived, resolveAgentVersion } from './agents-library.js';
import { ContractError } from './contract-error.js';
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
  | { ready: true; config: EnabledPillars; agents: Record<ArRole, AgentDefinition> }
  | { ready: false; problems: ReadinessProblem[] };
/** 一套支柱当前的运行条件：三份库 Agent 都能解析（存在、未归档、钉的版本在），各自的模型都在本项目
 *  唯一的供应商里、凭据都可用，否则列出缺项；ok 时把解析出的三份定义一并带回（轮次与演练要拿它们跑） */
export type Resolution = { ok: true; agents: Record<ArRole, AgentDefinition> } | { problems: ReadinessProblem[] };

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

/** 持久化端口：只管存取那一行，不含业务规则（update 的 revision 不匹配=有人先改了，返回 false）。
 *  db 是生产端口附带的项目句柄（库 Agent 的版本快照与归档状态都在项目库里；内存端口不带，
 *  测试注入自己的解析探针）。 */
export interface ArConfigPort {
  read(): Promise<{ revision: number; draft: unknown; enabled: unknown; checks: unknown }>;
  update(expectedRevision: number, next: Omit<ArConfigState, 'revision'>): Promise<boolean>;
  db?: DbHandle;
}

/** 运行环境探针：生产读真实凭据库、本机执行器、项目 hardesk.json 与项目 Agent 库，测试可替换成确定值 */
export interface ArConfigEnv {
  keySource: (apiKeyEnv: string) => ProviderKeySource;
  vaultIntact: () => boolean;
  harnessInstalled: (harness: string) => boolean;
  /** 支柱模型按名选路的供应商清单（按执行器分开问）：生产=项目 hardesk.json 的 harnesss.<name>.providers
   *  （与卡片同一处）；收进探针是为了测试注入确定值，不必在临时仓里摆配置文件。 */
  providers: (harness: string) => Record<string, ProviderConfig>;
  /** 支柱引用的库 Agent：按引用解析（钉版本取快照、不钉跟随最新）；没有、版本不在、已归档、文件坏档
   *  都折成一句人话，不让 ContractError 的原始报错漏出去。 */
  resolveAgent: (ref: PillarConfig) => Promise<{ ok: true; agent: AgentDefinition } | { ok: false; text: string }>;
}

/** 生产探针：按引用取库 Agent。缺哪个都是「去哪修」的一句话——三支柱配置弹窗与 readiness 直接展示它 */
export const libraryAgentResolver = (db: DbHandle, repoRoot: string): ArConfigEnv['resolveAgent'] => async ref => {
  try {
    const agent = await resolveAgentVersion(db, repoRoot, ref.id, ref.version);
    if (await isAgentArchived(db, ref.id)) {
      return { ok: false, text: `库 Agent「${ref.id}」已归档，不能再被三支柱引用——到 Agent 页恢复它，或另存一份新的再引用` };
    }
    return { ok: true, agent };
  } catch (err) {
    const missing = err instanceof ContractError && err.status === 404;
    return { ok: false, text: missing && ref.version === undefined
      ? `库 Agent「${ref.id}」不在本项目的 Agent 库里——在三支柱配置里选好模型并「存入 Agent 库」`
      : missing ? `库 Agent「${ref.id}」没有第 ${ref.version} 版——钉住的版本已被覆盖，改回跟随最新或另存一份`
        : `库 Agent「${ref.id}」读不出来：${(err as Error).message}` };
  }
};

const realEnv = (repoRoot: string, db?: DbHandle): ArConfigEnv => ({
  keySource, vaultIntact,
  providers: harness => readProjectHarnessConfig(repoRoot, harness).providers,
  harnessInstalled: name => Boolean(HARNESS_SPECS[name] && harnessBinary(HARNESS_SPECS[name]!)),
  resolveAgent: db ? libraryAgentResolver(db, repoRoot) : async () => ({ ok: false, text: '配置存储没有接项目库，读不到支柱引用的 Agent' }),
});

export interface ArConfigStore {
  state(): Promise<ArConfigState>;
  saveDraft(pillars: unknown, expectedRevision: number): Promise<ArConfigState>;
  recordCheck(role: ArRole, hash: string, result: { ok: boolean; message: string }, actor: string): Promise<ArConfigState>;
  enable(actor: string, expectedRevision: number): Promise<ArConfigState>;
  /** 按给定的一套支柱现算运行条件，并把解析出的三份库 Agent 一并带回（验证与轮次都用它们跑） */
  resolve(pillars: PillarSet): Promise<Resolution>;
  /** 按已启用的那套现算：新建工作流、发起轮次前的就绪判定 */
  readiness(): Promise<Readiness>;
}

/** 一份草稿的指纹：验证结果绑定它，草稿一改指纹就变，旧验证不再作数。
 *  入参放宽成任意对象（parse 仍会拒掉不合新形状的）：2026-12-21 形状切换后，个别旧调用点传的是旧形状字面量。 */
export const pillarSetHash = (pillars: PillarSet | Record<string, unknown>) =>
  createHash('sha1').update(JSON.stringify(pillarSet.parse(pillars))).digest('hex').slice(0, 16);
const stale = () => new ArConfigError(409, '三支柱配置已被更新，请刷新后重试');
const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

function stateOf(row: { revision: number; draft: unknown; enabled: unknown; checks: unknown }): ArConfigState {
  // 2026-12-21 起配置只存库引用：旧形状（每根自带 harness/modelRef）不合新 schema，按「未配置」处理，不做迁移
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

/** 三份库 Agent 都能解析；每根的模型都恰好落在项目的一家供应商里、凭据可用；任一根缺项就整体未就绪
 *  （轮次不半跑）。先看项目有没有供应商（没有就一句话指路项目设置），再逐根解析、逐根对模型。 */
async function resolvePillars(pillars: PillarSet, env: ArConfigEnv): Promise<Resolution> {
  if (!Object.keys(env.providers('pi')).length) {
    return { problems: [{ text: '本项目还没有配任何模型供应商——到项目设置的「模型」分区配一个（名字、API 地址、模型列表、钥匙）' }] };
  }
  const problems: ReadinessProblem[] = [];
  const agents = {} as Record<ArRole, AgentDefinition>;
  for (const role of AR_ROLES) {
    const name = roleLabel[role];
    const found = await env.resolveAgent(pillars[role]);
    if (!found.ok) { problems.push({ role, text: `${name}：${found.text}` }); continue; }
    const agent = found.agent;
    agents[role] = agent;
    if (agent.harness !== 'pi') { problems.push({ role, text: `${name}：建线只支持执行器 Pi，库 Agent「${agent.id}」用的是「${agent.harness}」` }); continue; }
    if (!env.harnessInstalled(agent.harness)) { problems.push({ role, text: `${name}：建线执行器 Pi 未安装` }); continue; }
    const providers = env.providers(agent.harness);
    const owners = Object.keys(providers).filter(n => providers[n]!.models.includes(agent.model.id));
    if (!owners.length) {
      problems.push({ role, text: `${name}：模型「${agent.model.id}」不在本项目任何供应商的模型列表里——到项目设置的「模型」分区把它加进对应供应商，或到 Agent 页给「${agent.id}」换一个列表里的模型` });
      continue;
    }
    if (owners.length > 1) {
      problems.push({ role, text: `${name}：模型「${agent.model.id}」同时配置在多个供应商（${owners.join('、')}）——每个模型只能属于一家` });
      continue;
    }
    const owner = owners[0]!;
    if (!env.vaultIntact()) { problems.push({ role, text: '凭据库无法解析，请先修复 credentials.json' }); continue; }
    if (env.keySource(providers[owner]!.apiKeyEnv) === 'none') {
      problems.push({ role, text: `${name}：供应商「${owner}」未设置 API Key——到项目设置的「模型」分区给它填上` });
    }
  }
  return problems.length ? { problems } : { ok: true, agents };
}

export function createArConfigStore(port: ArConfigPort, repoRoot: string, env: ArConfigEnv = realEnv(repoRoot, port.db)): ArConfigStore {
  const load = async (): Promise<ArConfigState> => stateOf(await port.read());
  const resolveNow = (pillars: PillarSet) => resolvePillars(pillars, env);
  const expectRevision = (current: ArConfigState, expected: number) => {
    if (!Number.isInteger(expected) || expected !== current.revision) throw stale();
  };
  return {
    state: load,
    async saveDraft(input, expectedRevision) {
      const parsed = pillarSet.safeParse(input);
      if (!parsed.success) throw new ArConfigError(400, '三支柱配置无效：每根须是 Agent 库的一份引用——id 按约定固定（arbp、coe、ssc），版本为可选的正整数');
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
      // 验证之后、启用之前，项目供应商、Key 或库里的 Agent 可能已被改动：落笔前再确认一次运行条件。
      const found = await resolveNow(current.draft);
      if ('problems' in found) throw new ArConfigError(409, '启用前的运行条件检查未通过', found.problems);
      // 启用即钉版：把这次验证过的那个版本写进 enabled——库里那份以后改到第几版都不影响正在用的这套。
      const enabledPillars: PillarSet = Object.fromEntries(AR_ROLES.map(role =>
        [role, { id: current.draft![role].id, version: found.agents[role]!.version }])) as PillarSet;
      const enabled: EnabledPillars = { version: (current.enabled?.version ?? 0) + 1, pillars: enabledPillars,
        verifiedAt: new Date().toISOString(), verifiedBy: actor };
      if (!(await port.update(current.revision, { draft: current.draft, enabled, checks: current.checks }))) throw stale();
      return load();
    },
    resolve: resolveNow,
    async readiness() {
      const current = await load();
      if (!current.enabled) return { ready: false, problems: [{ text: '尚未配置并启用 AR 三支柱' }] };
      const found = await resolveNow(current.enabled.pillars);
      return 'ok' in found ? { ready: true, config: current.enabled, agents: found.agents } : { ready: false, problems: found.problems };
    },
  };
}

/** 生产端口：项目 schema 的 ar_config 表（恒一行），经该项目的 Drizzle 句柄读写（admin 池不再参与）。
 *  句柄也挂在端口上（db 字段）：库 Agent 的解析要用它。JSONB 参数仍按 ::text::jsonb 送、时间取 now()，
 *  这两类用 sql 片段嵌在构造器调用里。 */
export function pgArConfigPort(db: DbHandle): ArConfigPort {
  const config = db.t.ar_config;
  const cols = { revision: config.revision, draft: config.draft, enabled: config.enabled, checks: config.checks };
  return {
    db,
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

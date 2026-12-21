// PG 连接层（Slice 8 批 1 终版）：一台 PG（本机 5433 docker），一项目一 schema 一角色。
// - search_path 由服务器端强制：每项目 LOGIN 角色 + ALTER ROLE ... IN DATABASE SET search_path
//   （登录即绑 schema——任何连接/重连/换池都逃不掉，零会话管理。前车之鉴：DDL SET 只对单连接生效、
//    postgres.js connection 启动参数不随重连重发——会话态路线全部否决）
// - admin 池（hardesk 用户）管 DDL/建角色；业务池以 usr_<schema> 角色登录，max:1 顺序查询
// - 旧 backend/db.ts（better-sqlite3 同步）已由本体系整体取代
import postgres, { type Sql, type ISql, type ReservedSql, type TransactionSql } from 'postgres';
import dc from 'node:diagnostics_channel';
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DrizzleQueryError } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { makeProjectSchema, instanceSchema, projectDdl, grantDdl, AUTH_DDL, CREDENTIAL_DDL, LEGACY_ACL_SCOPE, LEGACY_PUBLIC_DDL, schemaNameOf, type ProjectSchema } from './project-schema.js';

export const DATABASE_URL = process.env.HARDESK_DATABASE_URL ?? 'postgres://hardesk:hardesk@127.0.0.1:5433/hardesk';

export { schemaNameOf };

/** 项目库的 Drizzle 句柄（查询构造器 + sql 片段）。根句柄与 d.transaction 回调里的句柄是同一个类型族：
 *  PgTransaction 本就是 PgDatabase 的子类，所以 db.ts 的函数两种都能收。 */
export type ProjectDb = PostgresJsDatabase<ProjectSchema>;
/** 事务回调里的句柄（含嵌套事务用的 .transaction） */
export type ProjectTx = Parameters<Parameters<ProjectDb['transaction']>[0]>[0];

/** db.ts 各函数收的句柄：只用得到 d（构造器）与 t（表对象）。根句柄 PgDb 满足它；
 *  事务里用 txHandle(db, tx) 包一个同样满足——同一条连接、同一个事务，任何 db.ts 函数原样可调。 */
export type DbHandle = Pick<PgDb, 'd' | 't'>;
export function txHandle(db: Pick<PgDb, 't'>, tx: ProjectDb): DbHandle {
  return { d: tx, t: db.t };
}

/** 调用方看到的数据库错误 = 驱动原始错误（与手写 SQL 时代逐字相同）。
 *  Drizzle 会把驱动错误包成 DrizzleQueryError：消息是「失败的 SQL 全文 + 全部参数值」，原始错误码（如
 *  QUEUE_TIMEOUT、23505）只在 cause 上；0.45 没有关闭开关。本项目会把错误消息写进升级单/事件/界面提示，
 *  参数值（任务内容等）不能跟着外泄，按码判断的地方也不能断——所以在各进程边界（tRPC 错误格式化器、HTTP 全局
 *  错误处理、CLI 顶层出口、引擎落升级单处）统一用它还原。 */
export function dbError(err: unknown): unknown {
  return err instanceof DrizzleQueryError && err.cause !== undefined ? err.cause : err;
}

export interface PgDb {
  /** schema 名（proj_<project>） */
  schema: string;
  /** postgres.js 原始客户端（以项目角色登录，search_path 服务器端已绑）。批 6 起业务代码不再直接用它写 SQL——
   *  查询一律走 d；留着是给池的管理动作（end/reserve 仪表）与极少数实在表达不了的原生语句。 */
  sql: Sql;
  /** Drizzle 实例（绑定本项目 schema 的表对象）——批 6 起全部读写走它 */
  d: ProjectDb;
  /** 表对象快捷引用（d.select().from(t.tasks) 用） */
  t: ProjectSchema;
  /** 软关闭（仅摘缓存；硬终结走 dropPg/shutdownPool） */
  close(): Promise<void>;
}

/** openPg 可选项：
 *  - leakThresholdMs：checkout 泄漏告警阈值（毫秒，缺省 60s；测试注入毫秒级不真等）
 *  - queryTimeoutS / queueTimeoutS：语句/排队有界超时（秒；缺省 30s，见 poolFor 注释；测试注入秒级不真等）。
 *    均首开登记（池已建则不回灌）。 */
export interface OpenPgOpts {
  leakThresholdMs?: number;
  queryTimeoutS?: number;
  queueTimeoutS?: number;
}

// —— 语句级 checkout 统一入口（2026-11-17 挂死案收口）————————————————————————————
/** 预留一条连接执行语句：可观测 checkout 的唯一正道入口。
 *  - 可观测：sql.reserve() 独占 max:1 池的唯一连接并进 postgres:pool 仪表面（lease/release
 *    配对，泄漏仪表可见）——裸 tagged template 不进观测面（前单实读结论），关键写入走此入口。
 *  - 必释放：try/finally——fn 抛错/超时/被拒都还连接，错误路径零泄漏。
 *  - 有界：语句超时=池级 query_timeout（超限取消拒绝；取消无响应 5s 后销毁连接重连自愈），
 *    排队超时=queue_timeout（max:1 被独占时快速失败而非永挂）。
 *  职责边界三层勿混：withReserve=语句级 checkout（何时借何时还）；poolFor/getAdmin=池生命周期
 *  （建/收，dropPg/shutdownPool 终结）；openDb/DB=项目绑定软关（close 只摘缓存）。
 *  ⚠ fn 内不得再用同一池的 withReserve/begin（max:1 自锁死）。 */
export async function withReserve<T>(sql: Sql, fn: (reserved: ReservedSql) => PromiseLike<T>): Promise<T> {
  const reserved = await sql.reserve();
  try {
    return await fn(reserved);
  } finally {
    reserved.release(); // v4.1.1 同步释放；连接已毁亦安全（release 事件仍发布，仪表配对成立）
  }
}

// —— PG 池 checkout 仪表（2026-11-17 挂死取证催生）————————————————————————————————
// postgres.js 无显式 checkout API：sql.reserve()/sql.begin()（drizzle d.transaction 同道）才会从池里
// 独占一条连接，并在 postgres:pool 诊断通道发布 lease/release 事件（v4.1.1 实读 src/pool.js 验证：
// 事件仅含 connection id/host/port/database/stats/kind，无池回引、无 user；订阅侧堆栈因 await 微任务
// 断链不含调用方帧）。故仪表双层：①本模块创建的每个池在 begin/reserve 入口包一层记录获取点堆栈+池
// 标签（与 dc lease 事件按 kind+FIFO 配对得归属，配不上=池外裸 postgres()，标签如实置 null）；
// ②模块加载即订阅 postgres:pool（规避 listened() 门控：无订阅者则零事件发布）。阈值内不告警；超阈值
// 单发告警（console.error 含获取点堆栈+持有时长）+ 经 admin 池写 events 告警行（业务池可能正被
// 泄漏堵死，绝不经它写）。
export type PgLeaseKind = 'reserve' | 'transaction';

interface CheckoutMark {
  tag: string | null; // 池标签（schema 名 / 'admin'；null=未能归属）
  kind: PgLeaseKind;
  stack: string; // 获取点堆栈（含调用方帧——订阅侧堆栈不含，只能入口捕获）
  at: number;
}

interface ActiveLease {
  tag: string | null;
  kind: string; // reserve | transaction（postgres v4.1.1 实测仅此两种；外来值如实存）
  connectionId: number | null;
  acquiredAt: number;
  thresholdMs: number;
  stack: string;
  attribution: 'exact' | 'inferred' | 'unknown'; // 同刻同 kind 多候选时 FIFO 配对=推断；池外裸池=未知，如实标注
  timer: NodeJS.Timeout | null;
}

export interface PgLeasePoolStats { active: number; checkouts: number; overheld: number }
export interface PgLeaseStats {
  /** 当前活跃（已租未还）checkout 总数 */
  active: number;
  /** 累计 checkout 次数 */
  checkouts: number;
  /** 累计超阈值告警次数 */
  overheld: number;
  /** 按池标签分桶（null 池=未知桶 '_unknown'） */
  byPool: Record<string, PgLeasePoolStats>;
}

const DEFAULT_LEAK_THRESHOLD_MS = 60_000; // 持有超 60s 判疑似泄漏/挂死
const pendingCheckouts: CheckoutMark[] = []; // 已调用未配对的 checkout 记录（kind+FIFO）
const activeLeases = new Map<number | string, ActiveLease>(); // connection id → 活跃租约
const leaseCounters = new Map<string, PgLeasePoolStats>(); // tag → 计数（'_unknown' 桶收未知）
const UNKNOWN_TAG = '_unknown';
let totalCheckouts = 0;
let totalOverheld = 0;

function countersOf(tag: string | null): PgLeasePoolStats {
  const key = tag ?? UNKNOWN_TAG;
  let c = leaseCounters.get(key);
  if (!c) { c = { active: 0, checkouts: 0, overheld: 0 }; leaseCounters.set(key, c); }
  return c;
}

/** checkout 仪表只读快照（测试/运维观察口） */
export function pgLeaseStats(): PgLeaseStats {
  const byPool: Record<string, PgLeasePoolStats> = {};
  for (const [k, v] of leaseCounters) byPool[k] = { ...v };
  if (!byPool[UNKNOWN_TAG]) byPool[UNKNOWN_TAG] = { active: 0, checkouts: 0, overheld: 0 };
  return { active: activeLeases.size, checkouts: totalCheckouts, overheld: totalOverheld, byPool };
}

/** 入口包装：记录获取点堆栈与池标签（begin/reserve 专属；普通查询不经此）。
 *  被拒的 checkout（排队超时/连接失败）永不产生 lease 事件（v4.1.1 pool.js：QUEUE_TIMEOUT 直接
 *  reject，grant 才发 lease）——标记必须随拒绝收回，否则滞留标记会被后续事件 FIFO 误配，
 *  归属错池、计数失真、告警丢靶（2026-11-17 收口单注入 queue_timeout 后实测踩中）。 */
function wrapCheckout<T extends (...args: never[]) => unknown>(sql: Sql, tag: string, kind: PgLeaseKind, fn: T): T {
  return function (this: unknown, ...args: never[]) {
    const mark = { tag, kind, stack: new Error().stack ?? '', at: performance.now() };
    pendingCheckouts.push(mark);
    // 兜底自洁：限长防极端场景下的无限滞留（拒绝收回是主道，此为保险丝）
    if (pendingCheckouts.length > 256) pendingCheckouts.splice(0, pendingCheckouts.length - 256);
    const discard = () => {
      const i = pendingCheckouts.indexOf(mark);
      if (i >= 0) pendingCheckouts.splice(i, 1);
    };
    try {
      const r = (fn as (...a: never[]) => unknown).apply(sql, args) as unknown;
      if (r != null && typeof (r as PromiseLike<unknown>).then === 'function') {
        void (r as PromiseLike<unknown>).then(null, discard); // 拒绝（QUEUE_TIMEOUT/连接失败）：收回标记
      }
      return r;
    } catch (err) {
      discard(); // 同步抛出同理：无 lease 事件，不留标记
      throw err;
    }
  } as T;
}

function instrumentPool(sql: Sql, tag: string): void {
  sql.reserve = wrapCheckout(sql, tag, 'reserve', sql.reserve) as Sql['reserve'];
  sql.begin = wrapCheckout(sql, tag, 'transaction', sql.begin) as Sql['begin'];
}

/** dc 事件消息（strict 下 unknown 收窄；字段名以 postgres v4.1.1 src/pool.js event() 实读为准） */
interface PoolEventMsg {
  event: 'open' | 'lease' | 'release' | 'idle' | 'close' | 'wait' | string;
  connection: number | null;
  kind?: string;
}

function releaseLease(key: number | string): void {
  const entry = activeLeases.get(key);
  if (!entry) return;
  if (entry.timer) clearTimeout(entry.timer);
  activeLeases.delete(key);
  countersOf(entry.tag).active -= 1;
}

function fireOverheldAlarm(entry: ActiveLease): void {
  totalOverheld += 1;
  countersOf(entry.tag).overheld += 1;
  const heldMs = Math.round(performance.now() - entry.acquiredAt);
  console.error(
    `[pg-pool] pg_lease_overheld：checkout 持有超阈值，疑似连接泄漏/挂死——schema=${entry.tag ?? '未知池'} `
    + `connection#${String(entry.connectionId)} kind=${entry.kind} heldMs=${heldMs} thresholdMs=${entry.thresholdMs} attribution=${entry.attribution}\n获取点堆栈：\n${entry.stack}`,
  );
  // 告警事件走 admin 池写入（业务池可能正被泄漏 checkout 堵死；tag 未知则无处可落，只留日志）
  if (entry.tag) {
    const payload = JSON.stringify({
      schemaKey: entry.tag, poolTag: entry.tag, connectionId: entry.connectionId, kind: entry.kind,
      heldMs, thresholdMs: entry.thresholdMs, acquiredStack: entry.stack, attribution: entry.attribution,
    });
    getAdmin()
      .unsafe(`INSERT INTO "${entry.tag.replace(/"/g, '')}".events (task_id, kind, payload, created_at) VALUES ($1, $2, $3, $4)`,
        ['pg-pool', 'pg_lease_overheld', payload, new Date().toISOString()])
      .catch(() => { /* 尽力写：admin 池不可用时日志先行，不重复告警 */ });
  }
}

function onPoolEvent(msg: unknown): void {
  const m = msg as PoolEventMsg;
  if (m.event === 'lease') {
    const kind = (m.kind === 'reserve' || m.kind === 'transaction') ? m.kind : null;
    const mark = kind ? pendingCheckouts.find((p) => p.kind === kind) ?? null : null;
    if (mark) pendingCheckouts.splice(pendingCheckouts.indexOf(mark), 1);
    // 同刻同 kind 候选>1 时 FIFO 配对是推断非精确（跨池并发 checkout 理论可交叉，如实标注）
    const inferred = kind ? pendingCheckouts.some((p) => p.kind === kind) : false;
    const tag = mark?.tag ?? null;
    const thresholdMs = mark?.tag ? leakThresholdOf(mark.tag) : DEFAULT_LEAK_THRESHOLD_MS;
    const entry: ActiveLease = {
      tag, kind: m.kind ?? 'unknown', connectionId: m.connection,
      acquiredAt: performance.now(), thresholdMs, stack: mark?.stack ?? '（未能捕获：池外裸 postgres() 的 checkout，非 pg.ts 创建的池）',
      attribution: mark ? (inferred ? 'inferred' : 'exact') : 'unknown',
      timer: null,
    };
    entry.timer = setTimeout(() => fireOverheldAlarm(entry), thresholdMs);
    entry.timer.unref?.();
    activeLeases.set(m.connection ?? `anon-${entry.acquiredAt}`, entry);
    totalCheckouts += 1;
    countersOf(tag).checkouts += 1;
    countersOf(tag).active += 1;
  } else if (m.event === 'release' || m.event === 'close') {
    if (m.connection != null) releaseLease(m.connection);
  }
}

// 模块加载即订阅（先于任何池创建，规避 listened() 门控：无订阅者则 postgres 零事件发布）
dc.channel('postgres:pool').subscribe(onPoolEvent);

/** 池标签 → 泄漏阈值（openPg 注入；未登记的池用缺省 60s） */
const leakThresholds = new Map<string, number>();
function leakThresholdOf(tag: string): number {
  return leakThresholds.get(tag) ?? DEFAULT_LEAK_THRESHOLD_MS;
}

// —— 语句/排队有界超时（2026-11-17 挂死案：根因=语句永不 settle + 全部超时默认关）————————
// postgres v4.1.1 实读（src/index.js 默认表 + src/pool.js deadline/wait）：query_timeout/queue_timeout
// 均为池级秒数选项、默认全关（0=无限），**无逐语句超时 API**——池级是唯一挂点，故业务池一律设 Bounds：
//  - query_timeout：任何语句超限即取消并拒绝（QUERY_TIMEOUT）；取消后 cancel_timeout（缺省 5s）
//    无响应则销毁连接、池重开自愈——僵尸语句从「永挂」变「有界失败+自愈」。
//  - queue_timeout：等连接超限拒绝（QUEUE_TIMEOUT）——max:1 池被独占/堵死时后续语句快速失败，
//    不再无声排队到地老天荒（这也是泄漏仪表告警之外的第二道可见性）。
// 基线 30s：本库语句均为本地毫秒级小查询，三个数量级余量，不误伤；两值均可经环境变量放宽/收紧。
// 不设 idle_timeout/max_lifetime（记录理由）：池是 max:1 常驻小池，闲置关连接只省一条本地连接却引入
// 重连抖动面；max_lifetime 强制轮换连接对长驻 serve 同样只添乱——两者针对的是「连接堆积/长寿命劣化」
// 大池问题，与本池无关，挂死根因已由 query/queue_timeout 有界化收口，最小变更面不动它们。
const DEFAULT_QUERY_TIMEOUT_S = 30;
const DEFAULT_QUEUE_TIMEOUT_S = 30;
const envPositiveInt = (name: string, fallback: number): number => {
  const v = Number(process.env[name] ?? '');
  return Number.isFinite(v) && v > 0 ? v : fallback;
};
const POOL_QUERY_TIMEOUT_S = envPositiveInt('HARDESK_PG_QUERY_TIMEOUT_S', DEFAULT_QUERY_TIMEOUT_S);
const POOL_QUEUE_TIMEOUT_S = envPositiveInt('HARDESK_PG_QUEUE_TIMEOUT_S', DEFAULT_QUEUE_TIMEOUT_S);

interface PoolBounds { queryTimeoutS: number; queueTimeoutS: number }
/** schema → 池界（openPg 注入；未登记用环境/缺省基线）。首开登记，池已建不回灌 */
const poolBounds = new Map<string, PoolBounds>();

const roleOf = (schema: string) => `usr_${schema}`;
/** 引导锁：建库、迁移、删项目都排在它后面；测试要改共享的 public 认证表权限时也得拿它（pg-smoke.test.ts） */
export const bootstrapLock = 94217250;

// Historical roles are cluster-wide. Match the exact old database-local search path and
// hardesk grant, paired with an app-owned project schema and its core tables. Do not
// adopt roles with other memberships, settings, owned objects, or references in other DBs.
const LEGACY_PROJECTS = `
  SELECT n.nspname AS schema, r.oid::text AS role_oid
  FROM pg_catalog.pg_roles r
  JOIN pg_catalog.pg_namespace n ON r.rolname::text = 'usr_' || n.nspname
  JOIN pg_catalog.pg_db_role_setting s ON s.setrole = r.oid AND s.setdatabase = (
    SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database()
  )
  JOIN pg_catalog.pg_auth_members m ON m.member = r.oid
  JOIN pg_catalog.pg_roles parent ON parent.oid = m.roleid AND parent.rolname = 'hardesk'
  WHERE n.nspname ~ '^proj_[a-z0-9_]+$' AND length(r.rolname) <= 63
    AND n.nspowner = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = current_user)
    AND s.setconfig = ARRAY['search_path=' || n.nspname]
    AND r.rolcanlogin AND NOT (r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls)
    AND (SELECT count(*) FROM pg_catalog.pg_class c WHERE c.relnamespace = n.oid
          AND c.relowner = n.nspowner AND c.relkind = 'r' AND c.relname IN ('tasks', 'settings', 'events')) = 3
    AND NOT EXISTS (SELECT FROM pg_catalog.pg_db_role_setting other WHERE other.setrole = r.oid
                    AND other.setdatabase <> s.setdatabase)
    AND NOT EXISTS (SELECT FROM pg_catalog.pg_auth_members other WHERE other.roleid = r.oid
                    OR (other.member = r.oid AND other.roleid <> m.roleid))
    AND NOT EXISTS (SELECT FROM pg_catalog.pg_shdepend d WHERE d.refclassid = 'pg_catalog.pg_authid'::regclass
                    AND d.refobjid = r.oid AND (d.dbid <> s.setdatabase OR d.deptype <> 'a'
                                               OR NOT (${LEGACY_ACL_SCOPE})))
    AND NOT EXISTS (SELECT FROM hardesk_private.project_credentials c WHERE c.schema_name = n.nspname)
  ORDER BY n.nspname
`;

let adminPool: Sql | null = null;
const pools = new Map<string, Sql>();
const cache = new Map<string, PgDb>();
/** 本进程创建、收尾时要删的项目 schema——清理只删自己的，绝不能扫射（vitest 文件并行时
 *  旁的 worker 还在用它们的 schema；扫射=误杀活人，教训实测）。
 *  2026-12-13 起不限于随机的 t_ schema：测试用临时路径或裸名字开的项目同样记账（见 testOwnsProject），
 *  否则每跑一遍全量就在库里留下几十个 schema＋角色（当时清出 627 个）。 */
const ownedTmpSchemas = new Set<string>();

/** 这个项目是不是「测试进程自己建的临时库」——是则收尾时删。
 *  生产实例永远不在 Vitest 里跑，所以这里对生产恒为 false，真实项目不可能被记账。
 *  在测试进程里只有一种情况不算：路径是系统临时目录之外的绝对路径（真实仓库），不碰。 */
export function testOwnsProject(project: string): boolean {
  if (project === ':memory:') return true;
  if (!process.env.VITEST) return false;
  if (!path.isAbsolute(project)) return true; // 裸名字（测试直接起的 schema 名）
  const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const root = norm(path.resolve(tmpdir()));
  const full = norm(path.resolve(project));
  return full === root || full.startsWith(root + path.sep);
}

function getAdmin(): Sql {
  if (!adminPool) {
    adminPool = postgres(DATABASE_URL, { max: 2, debug: false, onnotice: () => {} });
    instrumentPool(adminPool, 'admin');
  }
  return adminPool;
}

// PostgreSQL utility statements cannot bind a password. Send only a SCRAM verifier
// (not the login secret) in ALTER ROLE; bind the registry write and do not expose
// driver errors containing SQL, parameters, or verifier text.
function scramVerifier(password: string): string {
  const salt = randomBytes(16);
  const iterations = 4096;
  const salted = pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  const client = createHmac('sha256', salted).update('Client Key').digest();
  const stored = createHash('sha256').update(client).digest('base64');
  const server = createHmac('sha256', salted).update('Server Key').digest('base64');
  return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${stored}:${server}`;
}

async function storeCredential(tx: TransactionSql, schema: string, roleOid: string): Promise<string> {
  const role = roleOf(schema);
  const password = randomBytes(32).toString('base64url');
  try {
    await tx`SET LOCAL log_statement = 'none'`;
    await tx`SET LOCAL log_min_error_statement = 'panic'`;
    await tx`SET LOCAL log_error_verbosity = 'terse'`;
    await tx`SET LOCAL log_parameter_max_length = 0`;
    await tx`SET LOCAL log_parameter_max_length_on_error = 0`;
    await tx.unsafe(`ALTER ROLE "${role}" PASSWORD '${scramVerifier(password)}'`);
    await tx`INSERT INTO hardesk_private.project_credentials (schema_name, role_oid, password)
      VALUES (${schema}, ${roleOid}::oid, ${password})`;
  } catch {
    throw new Error(`Could not persist the PostgreSQL project credential for ${schema}`);
  }
  return password;
}

async function migrateLegacyProjects(tx: TransactionSql): Promise<void> {
  // Cutover: stop old Hardesk processes and drain legacy sessions (including ones
  // that already SET ROLE) before opening the new version. Do not kill backends
  // by global role name: another database may be sharing this cluster.
  const legacy = await tx.unsafe<{ schema: string; role_oid: string }[]>(LEGACY_PROJECTS);
  for (const { schema, role_oid } of legacy) {
    await tx`REVOKE hardesk FROM ${tx(roleOf(schema))}`;
    await tx.unsafe(projectDdl(schema));
    await tx.unsafe(grantDdl(schema));
    await storeCredential(tx, schema, role_oid);
  }
}

/** public 认证表（AUTH_DDL 建的 8 张）是不是已经是终态——逐项按表定义查：表、列、声明的索引都在，且没有待迁移的旧类型
 *  （两条触发条件照抄 AUTH_DDL 里那段 DO 块）。表定义与建表语句有对账测试守着（schema-parity），清单从表定义推出来，
 *  就不会和建表语句脱节。
 *
 *  为什么开库要问它（2026-12-19 死锁修刀）：AUTH_DDL 里的 CREATE INDEX / ALTER TABLE … IF NOT EXISTS 即使对象已存在，
 *  也会先给表上 ShareLock / AccessExclusiveLock。原先每次开库都无条件重跑这段 DDL，和并发的登录事务（读 account →
 *  写 session）各持一把、各等一把：开库这边拿着 session 等 account，登录那边拿着 account 等 session，PG 判死锁后掐掉
 *  开库。稳态下跳过这段 DDL，开库就不再碰认证表上的重锁；只在真缺东西（首次初始化、升级补对象）时才跑。 */
export async function authSchemaIsCurrent(client: ISql): Promise<boolean> {
  const tables = Object.values(instanceSchema).map(table => getTableConfig(table));
  const columns = tables.flatMap(t => t.columns.map(c => [t.name, c.name] as const));
  const indexes = tables.flatMap(t => t.indexes.map(i => i.config.name!));
  const [state] = await client<{ missing: number; legacy: boolean }[]>`
    WITH have AS (
      SELECT c.relname AS table_name, a.attname AS column_name, format_type(a.atttypid, a.atttypmod) AS type
      FROM pg_catalog.pg_attribute a
      JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
    )
    SELECT (
      (SELECT count(*) FROM unnest(${tables.map(t => t.name)}::text[]) AS t(name)
         WHERE pg_catalog.to_regclass('public.' || t.name) IS NULL)
      + (SELECT count(*) FROM unnest(${indexes}::text[]) AS i(name)
         WHERE pg_catalog.to_regclass('public.' || i.name) IS NULL)
      + (SELECT count(*) FROM unnest(${columns.map(c => c[0])}::text[], ${columns.map(c => c[1])}::text[]) AS c(table_name, column_name)
         WHERE NOT EXISTS (SELECT 1 FROM have h WHERE h.table_name = c.table_name AND h.column_name = c.column_name))
    )::int AS missing,
    EXISTS (SELECT 1 FROM have WHERE table_name = 'user' AND column_name = 'email_verified' AND type = 'integer')
      OR EXISTS (SELECT 1 FROM have WHERE table_name = 'account' AND column_name = 'updated_at' AND type = 'text') AS legacy`;
  return state!.missing === 0 && !state!.legacy;
}

async function initializeProjectStorage(tx: TransactionSql): Promise<void> {
  await tx`SELECT pg_catalog.pg_advisory_xact_lock(${bootstrapLock})`;
  await tx`SET LOCAL search_path TO pg_catalog, public`;
  // Do not treat a same-name registry owned by another role as trusted storage.
  const [foreignRegistry] = await tx`
    SELECT 1 FROM pg_catalog.pg_namespace n
    LEFT JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relname = 'project_credentials'
    WHERE n.nspname = 'hardesk_private'
      AND (pg_catalog.pg_get_userbyid(n.nspowner) <> current_user
        OR (c.oid IS NOT NULL AND (pg_catalog.pg_get_userbyid(c.relowner) <> current_user OR c.relkind <> 'r')))`;
  if (foreignRegistry) throw new Error('Refusing to use an unrelated PostgreSQL credential registry');
  if (!(await authSchemaIsCurrent(tx))) await tx.unsafe(AUTH_DDL);
  await tx.unsafe(CREDENTIAL_DDL);
  // 2026-12-20 项目化退役的三张实例级表：开库引导里幂等 DROP（不迁移数据——旧东西直接删）。
  // 每进程只跑一次：表已删后语句虽是空操作，反复上 AccessExclusiveLock 毫无意义（死锁教训见 authSchemaIsCurrent 注释）。
  if (!legacyDropped) {
    await tx.unsafe(LEGACY_PUBLIC_DDL);
    legacyDropped = true;
  }
  await migrateLegacyProjects(tx);
}
/** 本进程是否已经 DROP 过三张退役的 public 表（开库引导是幂等的，但删表这一步一次就够） */
let legacyDropped = false;

async function provisionProject(tx: TransactionSql, schema: string): Promise<string> {
  const role = roleOf(schema);
  const [scope] = await tx<{ database: string; owner: string; schema_owner: string | null;
    role_oid: string | null; registered_oid: string | null; password: string | null }[]>`
    SELECT current_database() AS database, current_user AS owner,
      pg_catalog.pg_get_userbyid(n.nspowner) AS schema_owner, r.oid::text AS role_oid,
      c.role_oid::text AS registered_oid, c.password
    FROM (SELECT 1) seed
    LEFT JOIN pg_catalog.pg_namespace n ON n.nspname = ${schema}
    LEFT JOIN pg_catalog.pg_roles r ON r.rolname = ${role}
    LEFT JOIN hardesk_private.project_credentials c ON c.schema_name = ${schema}`;
  if ((scope.schema_owner !== null && scope.schema_owner !== scope.owner)
      || (scope.registered_oid !== null && scope.registered_oid !== scope.role_oid)
      || (scope.role_oid !== null && scope.registered_oid === null)
      || (scope.schema_owner !== null && scope.registered_oid === null)) {
    throw new Error(`Refusing to provision a project over unrelated PostgreSQL objects: ${schema}`);
  }
  let password = scope.password;
  if (password === null) {
    await tx`CREATE ROLE ${tx(role)} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`;
    const [created] = await tx<{ oid: string }[]>`SELECT oid::text AS oid FROM pg_catalog.pg_roles WHERE rolname = ${role}`;
    password = await storeCredential(tx, schema, created.oid);
  }
  await tx`ALTER ROLE ${tx(role)} IN DATABASE ${tx(scope.database)} SET search_path TO ${tx(schema)}`;
  await tx.unsafe(projectDdl(schema));
  await tx.unsafe(grantDdl(schema));
  return password;
}

/** 业务池：以项目角色登录（服务器端已绑 search_path）；max=1 顺序查询（引擎本就顺序 await）。
 *  语句/排队有界：query_timeout/queue_timeout 见上方 Bounds 注释（admin 池不设——DDL 幂等重试，
 *  connect_timeout 缺省 30s 兜网络死；隔离变更面，本单不动它）。 */
function poolFor(schema: string, password: string): Sql {
  let p = pools.get(schema);
  if (!p) {
    const bounds = poolBounds.get(schema) ?? { queryTimeoutS: POOL_QUERY_TIMEOUT_S, queueTimeoutS: POOL_QUEUE_TIMEOUT_S };
    p = postgres(DATABASE_URL, {
      user: roleOf(schema),
      pass: password,
      debug: false,
      max: 1,
      onnotice: () => {},
      query_timeout: bounds.queryTimeoutS,
      queue_timeout: bounds.queueTimeoutS,
    });
    instrumentPool(p, schema);
    pools.set(schema, p);
  }
  return p;
}

/** 打开（或复用）一个项目的 DB：幂等建角色/授权/schema/表，返回业务池绑定实例。
 *  opts 均首开登记（契约）：只在真正建池的那次 openPg 生效，池已建（缓存命中复用 / 软关 close
 *  后复开——pools 仍命中）则注入被忽略，不回灌已建池的仪表阈值/有界超时。 */
export async function openPg(project: string, opts: OpenPgOpts = {}): Promise<PgDb> {
  const schema = schemaNameOf(project);
  const hit = cache.get(schema);
  if (hit) return hit; // 复用：opts 不回灌
  if (!pools.has(schema)) { // 池已建（软关后复开同理）也不回灌：阈值/池界保持首开值
    if (opts.leakThresholdMs != null && opts.leakThresholdMs > 0) leakThresholds.set(schema, opts.leakThresholdMs);
    if ((opts.queryTimeoutS != null && opts.queryTimeoutS > 0) || (opts.queueTimeoutS != null && opts.queueTimeoutS > 0)) {
      poolBounds.set(schema, { // 未指定的一侧用基线（可独立注入，测试只调一侧是常态）
        queryTimeoutS: opts.queryTimeoutS ?? POOL_QUERY_TIMEOUT_S,
        queueTimeoutS: opts.queueTimeoutS ?? POOL_QUEUE_TIMEOUT_S,
      });
    }
  }
  const admin = getAdmin();
  // PostgreSQL truncates identifiers to 63 bytes. Refuse before touching the
  // registry rather than silently aliasing an existing cluster-wide role.
  if (roleOf(schema).length > 63) throw new Error(`PostgreSQL project identifier is too long: ${schema}`);
  const password = await admin.begin(async tx => {
    await initializeProjectStorage(tx);
    return provisionProject(tx, schema);
  });
  const sql = poolFor(schema, password);
  if (testOwnsProject(project)) ownedTmpSchemas.add(schema);
  const tables = makeProjectSchema(schema);
  const d = drizzle(sql, { schema: tables });
  const db: PgDb = {
    schema,
    sql,
    d,
    t: tables,
    close: async () => { cache.delete(schema); },
  };
  cache.set(schema, db);
  return db;
}

/** 测试辅助：删一个项目 schema+角色（teardown 用） */
export async function dropPg(project: string): Promise<void> {
  const schema = schemaNameOf(project);
  await dropProject(schema);
}

async function dropProject(schema: string): Promise<void> {
  cache.delete(schema);
  const p = pools.get(schema);
  if (p) { try { await p.end({ timeout: 2_000 }); } catch { /* 已散容忍 */ } pools.delete(schema); }
  // 仪表收尾：清该池残留租约的告警 timer 与计数（池已终结，后续事件不再来）
  for (const [k, e] of [...activeLeases]) if (e.tag === schema) releaseLease(k);
  leakThresholds.delete(schema);
  poolBounds.delete(schema);
  await getAdmin().begin(async tx => {
    await tx`SELECT pg_advisory_xact_lock(${bootstrapLock})`;
    const [registry] = await tx`SELECT pg_catalog.to_regclass('hardesk_private.project_credentials') IS NOT NULL AS present`;
    if (!registry.present) return;
    const [owned] = await tx`
      SELECT 1 FROM hardesk_private.project_credentials c
      JOIN pg_catalog.pg_roles r ON r.oid = c.role_oid
      LEFT JOIN pg_catalog.pg_namespace n ON n.nspname = c.schema_name
      WHERE c.schema_name = ${schema} AND r.rolname = ${roleOf(schema)}
        AND (n.oid IS NULL OR pg_catalog.pg_get_userbyid(n.nspowner) = current_user)`;
    if (!owned) return; // never drop an unregistered role just because of its name
    await tx`DROP SCHEMA IF EXISTS ${tx(schema)} CASCADE`;
    await tx`DROP ROLE ${tx(roleOf(schema))}`;
    await tx`DELETE FROM hardesk_private.project_credentials WHERE schema_name = ${schema}`;
  });
  ownedTmpSchemas.delete(schema);
}

/** 旧 state.db 路径 → schema 键（basename + 全路径 6 位哈希，防不同仓同名目录撞车）；
 *  ':memory:' → 随机 t_ 前缀（每次新 schema，测试隔离） */
export function schemaKeyOfPath(dbPath: string): string {
  if (dbPath === ':memory:') return `t_${Math.random().toString(36).slice(2, 10)}`;
  const full = path.resolve(dbPath);
  const base = path.basename(path.dirname(path.dirname(full))); // <repoRoot>/.hardesk/state.db → repoRoot 名
  const h = createHash('sha1').update(full.toLowerCase()).digest('hex').slice(0, 6);
  return `${base}_${h}`;
}

/** 断开全部池、清空复用缓存——之后各池按需重建，连接层面等同于「换了一个新进程」。
 *  不删任何 schema、角色、凭据，库里的数据原样都在。给「重启之后还能接着用」的测试用；
 *  测试收尾的清理是另一件事，见 shutdownPool。 */
export async function restartPools(): Promise<void> {
  for (const p of pools.values()) { try { await p.end({ timeout: 2_000 }); } catch { /* 已散容忍 */ } }
  pools.clear();
  if (adminPool) { try { await adminPool.end(); } catch { /* 已散容忍 */ } adminPool = null; }
  cache.clear();
  // 仪表收尾：全部租约 timer 清空，防进程悬挂/泄漏误报延续
  for (const k of [...activeLeases.keys()]) releaseLease(k);
  pendingCheckouts.length = 0;
}

/** 全部测试结束后收尾（vitest afterAll / CLI 退出用）：先删本进程建的测试库（schema＋角色＋凭据登记，
 *  见 testOwnsProject），再断开全部池。只删自己记过账的，不扫射。 */
export async function shutdownPool(): Promise<void> {
  if (adminPool) {
    for (const s of ownedTmpSchemas) {
      try { await dropProject(s); } catch { /* 清理尽力而为 */ }
    }
    ownedTmpSchemas.clear();
  }
  await restartPools();
}

/** 实例级身份使用 public 中的表，不经过项目连接池。 */
export function getIdentitySql() {
  return getAdmin();
}

export type IdentityDb = PostgresJsDatabase<typeof instanceSchema>;

/** 实例级全局表（身份/成员/邀请，外加 Better Auth 四表）的 Drizzle 句柄，绑 admin 池。
 *  MCP 登记与 AR 三支柱配置已项目化（proj_<name> schema，经项目句柄访问）；这里只剩身份与认证。
 *  每次现取不缓存：admin 池会被 restartPools() 重建，缓存下来的句柄会绑在旧池上。表对象从 instanceSchema 直接引。 */
export function getIdentityDb(): IdentityDb {
  return drizzle(getIdentitySql(), { schema: instanceSchema });
}

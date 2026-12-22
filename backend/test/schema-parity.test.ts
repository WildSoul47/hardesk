// 表定义对账（批 6 数据层重写）：真 PG 上逐表比对「建表语句建出来的表」与「Drizzle 表定义」——
// 列名、类型、可空、索引。建表语句仍是手写的（projectDdl / AUTH_DDL，另立项），表定义是查询与行类型的唯一来源；
// 两边任何一处改了另一处没跟，这里立刻红。另核对「建表语句里的表都在表定义里」（原先缺的 artifacts 与
// 7 张全局表就是这么漏的）。比对器自带反例：故意改坏一份期望必须报出来——永远不会失败的对账等于没有。
import { randomBytes } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { sql } from 'drizzle-orm';
import { getTableConfig, type PgColumn, type PgTable } from 'drizzle-orm/pg-core';
import { authSchemaIsCurrent, getIdentityDb, getIdentitySql, DATABASE_URL, openPg, shutdownPool, type PgDb, type ProjectDb } from '../db/pg.js';
import { AUTH_DDL, authSchema, identitySchema, instanceSchema, makeProjectSchema, projectDdl } from '../db/project-schema.js';

interface ColumnDesc { name: string; type: string; nullable: boolean }
interface IndexDesc { name: string; columns: string[]; unique: boolean; partial: boolean }
interface TableDesc { table: string; columns: ColumnDesc[]; indexes: IndexDesc[] }

/** Drizzle 表定义 → 可比对的描述（索引只取 index()/uniqueIndex() 声明的；列级 unique 与主键约束另由 PG 侧排除） */
function fromDrizzle(table: PgTable): TableDesc {
  const cfg = getTableConfig(table);
  return {
    table: cfg.name,
    columns: cfg.columns.map(c => ({ name: c.name, type: c.getSQLType(), nullable: !c.notNull })),
    indexes: cfg.indexes.map(i => ({
      name: i.config.name ?? '',
      columns: i.config.columns.map(c => (c as PgColumn).name!),
      unique: i.config.unique,
      partial: !!i.config.where,
    })),
  };
}

/** PG 里的真实结构：information_schema 的列 + pg_index 的索引（主键与唯一约束自带的索引不算「声明的索引」）。
 *  只发系统目录查询、不碰任何绑定 schema 的表，所以项目库句柄与全局库句柄都能传（类型上按项目句柄收）。 */
async function readSchema(d: ProjectDb, schema: string): Promise<TableDesc[]> {
  const colRows = await d.select({
    table: sql<string>`table_name`, name: sql<string>`column_name`, type: sql<string>`data_type`, nullable: sql<boolean>`is_nullable = 'YES'`,
  }).from(sql`information_schema.columns`).where(sql`table_schema = ${schema}`).orderBy(sql`table_name, ordinal_position`);
  const idxRows = await d.select({
    table: sql<string>`c.relname`, name: sql<string>`i.relname`, unique: sql<boolean>`x.indisunique`, predicate: sql<string | null>`pg_get_expr(x.indpred, x.indrelid)`, def: sql<string>`pg_get_indexdef(x.indexrelid)`,
  }).from(sql`pg_index x
    JOIN pg_class i ON i.oid = x.indexrelid
    JOIN pg_class c ON c.oid = x.indrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace`)
    .where(sql`n.nspname = ${schema} AND NOT x.indisprimary
      AND NOT EXISTS (SELECT 1 FROM pg_constraint con WHERE con.conindid = x.indexrelid)`);
  const out = new Map<string, TableDesc>();
  for (const r of colRows) {
    let t = out.get(r.table);
    if (!t) out.set(r.table, t = { table: r.table, columns: [], indexes: [] });
    t.columns.push({ name: r.name, type: r.type, nullable: r.nullable });
  }
  for (const r of idxRows) {
    const t = out.get(r.table);
    if (!t) continue;
    // CREATE [UNIQUE] INDEX name ON schema.table USING btree (a, b) [WHERE ...]
    const m = /\(([^()]*)\)(?: WHERE (.*))?$/.exec(r.def);
    if (!m) throw new Error(`看不懂的索引定义：${r.def}`);
    t.indexes.push({ name: r.name, columns: m[1]!.split(',').map(s => s.trim().replace(/^"|"$/g, '')), unique: r.unique, partial: !!r.predicate });
  }
  for (const t of out.values()) t.indexes.sort((a, b) => a.name.localeCompare(b.name));
  return [...out.values()].sort((a, b) => a.table.localeCompare(b.table));
}

/** 建表语句里建了哪些表（CREATE TABLE IF NOT EXISTS <schema>."name"） */
function ddlTables(ddl: string): string[] {
  return [...ddl.matchAll(/CREATE TABLE IF NOT EXISTS (?:(?:"[^"]+"|\w+)\.)?"?([A-Za-z_]+)"?/g)].map(m => m[1]!);
}

/** 两份描述逐表比对，返回全部差异（空=一致）。pgTables 限定了参与比对的库内表集合 */
function diffTables(expected: TableDesc[], actual: TableDesc[], pgTables?: (table: string) => boolean): string[] {
  const problems: string[] = [];
  const act = new Map(actual.filter(t => pgTables?.(t.table) ?? true).map(t => [t.table, t]));
  const expNames = expected.map(t => t.table).sort();
  const actNames = [...act.keys()].sort();
  if (expNames.join(',') !== actNames.join(',')) {
    problems.push(`表集合不一致：表定义=[${expNames.join(', ')}] PG=[${actNames.join(', ')}]`);
  }
  for (const e of expected) {
    const a = act.get(e.table);
    if (!a) continue;
    const n = Math.max(e.columns.length, a.columns.length);
    for (let i = 0; i < n; i++) {
      const x = e.columns[i];
      const y = a.columns[i];
      if (!x) problems.push(`${e.table}.columns[${i}]：PG 多出一列 ${y!.name}（${y!.type}）`);
      else if (!y) problems.push(`${e.table}.columns[${i}]：表定义多出一列 ${x.name}（${x.type}）`);
      else if (x.name !== y.name) problems.push(`${e.table}.columns[${i}]：列名 表定义=${x.name} PG=${y.name}`);
      else if (x.type !== y.type) problems.push(`${e.table}.${x.name}：类型 表定义=${x.type} PG=${y.type}`);
      else if (x.nullable !== y.nullable) problems.push(`${e.table}.${x.name}：可空 表定义=${x.nullable} PG=${y.nullable}`);
    }
    const aIdx = new Map(a.indexes.map(i => [i.name, i]));
    for (const x of e.indexes) {
      const y = aIdx.get(x.name);
      if (!y) { problems.push(`${e.table} 索引 ${x.name}：表定义有、PG 没有`); continue; }
      if (x.columns.join(',') !== y.columns.join(',')) problems.push(`${e.table} 索引 ${x.name}：列 表定义=[${x.columns}] PG=[${y.columns}]`);
      if (x.unique !== y.unique) problems.push(`${e.table} 索引 ${x.name}：唯一性 表定义=${x.unique} PG=${y.unique}`);
      if (x.partial !== y.partial) problems.push(`${e.table} 索引 ${x.name}：部分索引 表定义=${x.partial} PG=${y.partial}`);
    }
    for (const y of a.indexes) if (!e.indexes.some(x => x.name === y.name)) problems.push(`${e.table} 索引 ${y.name}：PG 有、表定义没有`);
  }
  return problems;
}

describe('表定义对账：Drizzle 表定义 == 建表语句建出来的表', () => {
  let db: PgDb;
  afterAll(async () => { await shutdownPool(); });

  it('项目 schema：二十四张表的列（名/类型/可空/顺序）与索引逐一对应；建表语句里的表都有定义', async () => {
    db = await openPg(':memory:');
    const expected = Object.values(db.t).map(fromDrizzle);
    const actual = await readSchema(db.d, db.schema);
    expect(diffTables(expected, actual)).toEqual([]);
    expect(ddlTables(projectDdl(db.schema)).sort()).toEqual(expected.map(t => t.table).sort());
    expect(expected.map(t => t.table)).toContain('artifacts'); // 原先漏定义的那张
    // 2026-12-20 项目化：MCP 登记与 AR 三支柱配置搬进项目 schema
    expect(expected.map(t => t.table)).toEqual(expect.arrayContaining(['mcp_server', 'ar_config']));
  });

  it('public 全局表：Better Auth 四表 + 身份/成员/邀请/密钥四张的列与索引逐一对应；建表语句里的表都有定义', async () => {
    const expected = [...Object.values(authSchema), ...Object.values(identitySchema)].map(fromDrizzle);
    const names = new Set(expected.map(t => t.table));
    const actual = await readSchema(getIdentityDb() as unknown as ProjectDb, 'public');
    expect(diffTables(expected, actual, t => names.has(t))).toEqual([]);
    expect(ddlTables(AUTH_DDL).sort()).toEqual([...names].sort());
    expect([...names]).toEqual(expect.arrayContaining(['hardesk_identity', 'hardesk_membership', 'hardesk_invite', 'hardesk_auth_secret']));
    // 2026-12-20 项目化退役的三张表：定义与建表语句都不再有它们（pg.ts 开库时幂等 DROP，见 project-scope.test）
    expect(names.has('hardesk_mcp_server')).toBe(false);
    expect(names.has('hardesk_ar_provider')).toBe(false);
    expect(names.has('hardesk_ar_config')).toBe(false);
  });

  it('对账器自己能红：列名/类型/可空/索引任何一处对不上都报得出来，多表少表也报', async () => {
    const good = fromDrizzle(makeProjectSchema('proj_x').tasks);
    const firstIdx = good.indexes[0]!; // idx_tasks_external（idx_tasks_parent 已随 PM 拆单退役）
    const broken: TableDesc = {
      table: 'tasks',
      columns: good.columns.map((c, i) => (i === 1 ? { ...c, name: 'titel' } : i === 2 ? { ...c, type: 'varchar' } : i === 3 ? { ...c, nullable: !c.nullable } : c)),
      indexes: [{ ...firstIdx, columns: ['bogus'], unique: true }, { name: 'ghost_idx', columns: ['id'], unique: false, partial: true }],
    };
    const problems = diffTables([broken, { ...good, table: 'extra_table' }], [good]);
    expect(problems).toEqual(expect.arrayContaining([
      '表集合不一致：表定义=[extra_table, tasks] PG=[tasks]',
      'tasks.columns[1]：列名 表定义=titel PG=title',
      'tasks.acceptance_criteria：类型 表定义=varchar PG=text',
      'tasks.status：可空 表定义=true PG=false',
      `tasks 索引 ${firstIdx.name}：列 表定义=[bogus] PG=[external_ref]`,
      `tasks 索引 ${firstIdx.name}：唯一性 表定义=true PG=false`,
      'tasks 索引 ghost_idx：表定义有、PG 没有',
    ]));
    expect(diffTables([good], [good])).toEqual([]); // 原样比对恒绿——上面的红确实来自被改坏的那几处
  });
});

// 开库守卫（2026-12-19 死锁修刀）：pg.ts 的 authSchemaIsCurrent 判定「AUTH_DDL 要不要跑」。清单从表定义推出来，
// 这里逐个对象验证它不漏：任何一张表、一列、一个声明的索引缺失，或旧类型待迁移，都必须判「要跑」。
describe('开库守卫：AUTH_DDL 只在 public 认证表不是终态时才跑', () => {
  it('清单跟着表定义走：缺表、缺列、缺声明的索引、旧类型待迁移都判「要跑」；建完即「不用跑」', async () => {
    const admin = getIdentitySql();
    const name = `hardesk_guard_${randomBytes(6).toString('hex')}`;
    // 逐个删对象要动公共表：放进单独建的一次性库里做，不碰并行用例正在用的那套
    await admin`CREATE DATABASE ${admin(name)}`;
    // onnotice 静默：这个用例反复 DROP SCHEMA … CASCADE，每回都刷十几条「drop cascades to …」提示，会灌满 CI 日志
    const scratch = postgres(DATABASE_URL.replace(/\/[^/]*$/, `/${name}`), { max: 1, onnotice: () => {} });
    const rebuild = async () => {
      await scratch`DROP SCHEMA public CASCADE`;
      await scratch`CREATE SCHEMA public`;
      await scratch.unsafe(AUTH_DDL);
    };
    const current = async (want: boolean, what: string) => { expect(await authSchemaIsCurrent(scratch), what).toBe(want); };
    try {
      await rebuild();
      await current(true, '刚按 AUTH_DDL 建完');
      const tables = Object.values(instanceSchema).map(t => getTableConfig(t));
      for (const t of tables) {
        await scratch`DROP TABLE public.${scratch(t.name)} CASCADE`;
        await current(false, `缺表 ${t.name}`);
        await rebuild();
      }
      for (const t of tables) for (const c of t.columns) {
        // 级联：被外键引用的列（user.id 等）连约束一起删，随后整库重建
        await scratch`ALTER TABLE public.${scratch(t.name)} DROP COLUMN ${scratch(c.name)} CASCADE`;
        await current(false, `缺列 ${t.name}.${c.name}`);
        await rebuild();
      }
      for (const t of tables) for (const i of t.indexes) {
        await scratch`DROP INDEX public.${scratch(i.config.name!)}`;
        await current(false, `缺索引 ${i.config.name}`);
        await rebuild();
      }
      // 旧类型：AUTH_DDL 里那段 DO 块的两条触发条件——判「要跑」，跑完各自迁回终态。
      // 第一条分支假定的是整套旧版布局（sqlite 迁移来的那套）：email_verified 是整数，且各时间列是文本；
      // 只改一列是现实中到不了的半迁移状态（那段迁移在一个事务里全成或全不做），所以这里把整套都摆出来
      const stamps: Record<string, string[]> = {
        user: ['created_at', 'updated_at'], session: ['expires_at', 'created_at', 'updated_at'],
        account: ['created_at', 'access_token_expires_at', 'refresh_token_expires_at'],
        verification: ['expires_at', 'created_at', 'updated_at'],
      };
      for (const [table, cols] of Object.entries(stamps)) for (const col of cols) {
        await scratch`ALTER TABLE public.${scratch(table)} ALTER COLUMN ${scratch(col)} TYPE text USING (${scratch(col)}::text)`;
      }
      await scratch`ALTER TABLE public."user" ALTER COLUMN email_verified DROP DEFAULT`;
      await scratch`ALTER TABLE public."user" ALTER COLUMN email_verified TYPE integer USING (CASE WHEN email_verified THEN 1 ELSE 0 END)`;
      await current(false, 'user.email_verified 还是 integer（旧版布局）');
      await scratch.unsafe(AUTH_DDL);
      await current(true, '旧版布局已迁到终态');
      await scratch`ALTER TABLE public."account" ALTER COLUMN updated_at TYPE text USING (updated_at::text)`;
      await current(false, 'account.updated_at 还是 text');
      await scratch.unsafe(AUTH_DDL);
      await current(true, 'updated_at 已迁回 timestamptz');
    } finally {
      await scratch.end();
      await admin`DROP DATABASE IF EXISTS ${admin(name)}`;
    }
  }, 120_000);
});

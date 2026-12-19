// 表定义对账（批 6 数据层重写）：真 PG 上逐表比对「建表语句建出来的表」与「Drizzle 表定义」——
// 列名、类型、可空、索引。建表语句仍是手写的（projectDdl / AUTH_DDL，另立项），表定义是查询与行类型的唯一来源；
// 两边任何一处改了另一处没跟，这里立刻红。另核对「建表语句里的表都在表定义里」（原先缺的 artifacts 与
// 7 张全局表就是这么漏的）。比对器自带反例：故意改坏一份期望必须报出来——永远不会失败的对账等于没有。
import { afterAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { getTableConfig, type PgColumn, type PgTable } from 'drizzle-orm/pg-core';
import { getIdentityDb, openPg, shutdownPool, type PgDb, type ProjectDb } from '../db/pg.js';
import { AUTH_DDL, authSchema, identitySchema, makeProjectSchema, projectDdl } from '../db/project-schema.js';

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

  it('项目 schema：十一张表的列（名/类型/可空/顺序）与索引逐一对应；建表语句里的表都有定义', async () => {
    db = await openPg(':memory:');
    const expected = Object.values(db.t).map(fromDrizzle);
    const actual = await readSchema(db.d, db.schema);
    expect(diffTables(expected, actual)).toEqual([]);
    expect(ddlTables(projectDdl(db.schema)).sort()).toEqual(expected.map(t => t.table).sort());
    expect(expected.map(t => t.table)).toContain('artifacts'); // 原先漏定义的那张
  });

  it('public 全局表：Better Auth 四表 + 身份/成员/邀请/密钥/MCP/AR 七张的列与索引逐一对应；建表语句里的表都有定义', async () => {
    const expected = [...Object.values(authSchema), ...Object.values(identitySchema)].map(fromDrizzle);
    const names = new Set(expected.map(t => t.table));
    const actual = await readSchema(getIdentityDb() as unknown as ProjectDb, 'public');
    expect(diffTables(expected, actual, t => names.has(t))).toEqual([]);
    expect(ddlTables(AUTH_DDL).sort()).toEqual([...names].sort());
    expect([...names]).toEqual(expect.arrayContaining(['hardesk_identity', 'hardesk_membership', 'hardesk_invite', 'hardesk_auth_secret', 'hardesk_mcp_server', 'hardesk_ar_provider', 'hardesk_ar_config']));
  });

  it('对账器自己能红：列名/类型/可空/索引任何一处对不上都报得出来，多表少表也报', async () => {
    const good = fromDrizzle(makeProjectSchema('proj_x').tasks);
    const broken: TableDesc = {
      table: 'tasks',
      columns: good.columns.map((c, i) => (i === 1 ? { ...c, name: 'titel' } : i === 2 ? { ...c, type: 'varchar' } : i === 3 ? { ...c, nullable: !c.nullable } : c)),
      indexes: [{ ...good.indexes[0]!, columns: ['bogus'], unique: true }, { name: 'ghost_idx', columns: ['id'], unique: false, partial: true }],
    };
    const problems = diffTables([broken, { ...good, table: 'extra_table' }], [good]);
    expect(problems).toEqual(expect.arrayContaining([
      '表集合不一致：表定义=[extra_table, tasks] PG=[tasks]',
      'tasks.columns[1]：列名 表定义=titel PG=title',
      'tasks.acceptance_criteria：类型 表定义=varchar PG=text',
      'tasks.status：可空 表定义=true PG=false',
      'tasks 索引 idx_tasks_parent：列 表定义=[bogus] PG=[parent_task_id]',
      'tasks 索引 idx_tasks_parent：唯一性 表定义=true PG=false',
      'tasks 索引 ghost_idx：表定义有、PG 没有',
      'tasks 索引 idx_tasks_external：PG 有、表定义没有',
    ]));
    expect(diffTables([good], [good])).toEqual([]); // 原样比对恒绿——上面的红确实来自被改坏的那几处
  });
});

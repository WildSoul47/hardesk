// PG 地基冒烟：在提供的 disposable PostgreSQL 上验证项目 ACL 与旧角色迁移。
import { randomBytes } from 'node:crypto';
import { describe, it, expect, afterAll } from 'vitest';
import postgres from 'postgres';
import { openPg, dropPg, shutdownPool, restartPools, DATABASE_URL, getIdentitySql, schemaNameOf, bootstrapLock } from '../db/pg.js';
import { projectDdl } from '../db/project-schema.js';

const unique = () => randomBytes(6).toString('hex');
const denied = { code: '42501' };
const projectRole = (schema: string) => `usr_${schema}`;
const asRole = (user: string, pass: string) => postgres(DATABASE_URL, { user, pass, max: 1 });
const wrongPassword = { code: '28P01' };

afterAll(async () => { await shutdownPool(); });

describe('PG 地基（批 0 冒烟）', () => {
  it('openPg 幂等建 schema 和项目表；insert/select/清场全链通', async () => {
    const project = `t_smoke_${Math.random().toString(36).slice(2, 10)}`;
    const db = await openPg(project);
    await db.d.insert(db.t.tasks).values({
      id: 'smoke0001', title: '冒烟', acceptance_criteria: '过',
      created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    });
    const row = await db.d.select().from(db.t.tasks);
    expect(row).toHaveLength(1);
    expect(row[0]!.title).toBe('冒烟');

    // identity 主键 + 返回 id（对应旧 lastInsertRowid 语义；schema 表对象不知 DDL 的 identity 默认，走 sql 直插）
    const evRows = (await db.sql`INSERT INTO events (task_id, kind, payload, created_at)
      VALUES (${'smoke0001'}, ${'transition'}, ${'{}'}, ${new Date().toISOString()}) RETURNING id`) as unknown as { id: number }[];
    expect(evRows[0]!.id).toBeGreaterThan(0);

    // 认证表由 admin 使用，业务连接既不能发现授权，也不能直接读。
    const authTables = (await getIdentitySql()`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name IN ('user','session','account','verification')
      ORDER BY table_name`) as unknown as { table_name: string }[];
    expect(authTables.map(r => r.table_name)).toEqual(['account', 'session', 'user', 'verification']);

    // 项目表建齐，包括手搭产物和 AR 建线会话；2026-12-20 项目化又各落一份 MCP 登记（mcp_server）与 AR 三支柱配置（ar_config）；
    // 2026-12-21 Agent 库的版本快照（agent_versions）与归档状态（agent_archive）。
    const projTables = (await db.sql`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = ${db.schema} ORDER BY table_name`) as unknown as { table_name: string }[];
    expect(projTables.map(r => r.table_name)).toEqual(
      ['agent_archive', 'agent_versions', 'agents', 'ar_config', 'ar_sessions', 'artifacts', 'briefs', 'escalations', 'events', 'mcp_server', 'operations', 'profiles', 'proposals', 'settings', 'tasks']);

    // 幂等：重开不炸
    const again = await openPg(project);
    expect(again.schema).toBe(db.schema);

    await dropPg(project);
    // dropPg 连该 schema 的池一并终结（db.sql 此后 CONNECTION_ENDED）——清场断言走独立裸连接
    const check = postgres(DATABASE_URL, { max: 1 });
    try {
      const after = (await check`SELECT count(*)::int AS n FROM information_schema.schemata WHERE schema_name = ${db.schema}`) as unknown as { n: number }[];
      expect(after[0]!.n).toBe(0);
    } finally {
      await check.end();
    }
  }, 30_000);

  it('keeps tenant DML working across a pool restart without granting owner privileges', async () => {
    // This project must survive a pool restart (a fresh process at the connection level).
    const project = `acl_smoke_${unique()}`;
    const other = `acl_smoke_${unique()}`;
    const db = await openPg(project);
    const neighbor = await openPg(other);
    const beforeRestart = postgres(DATABASE_URL, { user: projectRole(db.schema), pass: db.sql.options.pass, max: 1 });
    try {
      const [who] = await db.sql`SELECT current_user AS role, current_schema() AS schema`;
      expect(who).toEqual({ role: projectRole(db.schema), schema: db.schema });
      await db.sql`INSERT INTO settings VALUES ('probe', 'before')`;
      await db.sql`UPDATE settings SET value = 'after' WHERE key = 'probe'`;
      await expect(db.sql`DELETE FROM settings WHERE key = 'probe' RETURNING value`).resolves.toEqual([{ value: 'after' }]);
      await expect(db.sql`SELECT * FROM ${db.sql(neighbor.schema)}.settings`).rejects.toMatchObject(denied);
      await expect(db.sql`SELECT 1 FROM hardesk_private.project_credentials`).rejects.toMatchObject(denied);
      await expect(db.sql`UPDATE events SET payload = '{}'`).rejects.toMatchObject(denied);
      await expect(db.sql`DELETE FROM tasks`).rejects.toMatchObject(denied);
      // hardesk_mcp_server 不在清单里（2026-12-20 项目化）：整表搬进项目 schema，租户对自己的副本有授权，public 已无此表
      for (const table of ['user', 'session', 'account', 'verification', 'hardesk_auth_secret', 'hardesk_identity',
        'hardesk_membership', 'hardesk_invite']) {
        await expect(db.sql`SELECT * FROM public.${db.sql(table)}`).rejects.toMatchObject(denied);
      }
      await expect(db.sql`CREATE TABLE cannot_create (i integer)`).rejects.toMatchObject(denied);
      await expect(db.sql`CREATE TABLE public.cannot_create (i integer)`).rejects.toMatchObject(denied);
      await expect(db.sql`TRUNCATE settings`).rejects.toMatchObject(denied);
      await expect(db.sql`DROP TABLE settings`).rejects.toMatchObject(denied);
      const [owner] = await getIdentitySql()`SELECT current_user AS role`;
      await expect(db.sql`SET ROLE ${db.sql(owner.role)}`).rejects.toMatchObject(denied);
      const old = asRole(projectRole(db.schema), projectRole(db.schema));
      try {
        await expect(old`SELECT 1`).rejects.toMatchObject(wrongPassword);
      } finally {
        await old.end();
      }
      // A fresh login using the previously issued credential still works after restart.
      // restartPools only drops the connections (a fresh process at the pool level); the
      // schema, its role and credential stay. shutdownPool would also drop them as test-owned.
      await restartPools();
      const restarted = await openPg(project);
      await expect(restarted.sql`SELECT current_schema() AS schema`).resolves.toEqual([{ schema: db.schema }]);
      await expect(beforeRestart`SELECT current_schema() AS schema`).resolves.toEqual([{ schema: db.schema }]);
    } finally {
      await beforeRestart.end();
      await dropPg(project);
      await dropPg(other);
    }
  }, 30_000);

  it('hardens verified legacy roles before their projects open and leaves an unrelated lookalike alone', async () => {
    const admin = getIdentitySql();
    const [context] = await admin`SELECT current_database() AS database, current_user AS owner`;
    // 夹具角色是集群级的：上一轮被掐断（用例超时、进程被杀）时 finally 跑不到，残留会一直留在集群里。
    // 开跑前清掉同前缀的残留（2026-12-19 收尾时清出两个）。顺序与 finally 的清场同理：先在引导锁里收回 hardesk 成员资格
    // （扫描靠它认「历史项目」，不先收回，并发的开库会在这段窗口里把残留当成要迁移的对象）；再 DROP OWNED 清掉它在
    // 本库的权限，角色才删得掉。（第一版这里写的是 `REVOKE ALL FROM <角色>`——不是合法 SQL；这段只在真有残留时才执行，
    // 所以一直没被跑到，2026-12-19 夜机器忙掐断一轮后才第一次执行、当场语法错。）
    const staleRoles = (await admin`SELECT rolname FROM pg_roles WHERE rolname LIKE 'usr\\_proj\\_legacy\\_%'`).map(r => r.rolname);
    if (staleRoles.length) {
      await admin.begin(async (tx) => {
        await tx`SELECT pg_catalog.pg_advisory_xact_lock(${bootstrapLock})`;
        for (const role of staleRoles) await tx`REVOKE hardesk FROM ${tx(role)}`;
      });
      for (const role of staleRoles) {
        await admin`DROP OWNED BY ${admin(role)}`; // 它在本库被授的权限（夹具给过 TRUNCATE／SELECT）
        await admin`ALTER ROLE ${admin(role)} RESET ALL`; // 与「像历史项目」有关的那几句 ALTER ROLE … SET
        await admin`ALTER ROLE ${admin(role)} IN DATABASE ${admin(context.database)} RESET ALL`;
        await admin`DROP ROLE IF EXISTS ${admin(role)}`;
      }
    }
    // The historical implementation granted the hardesk role irrespective of the admin login.
    const [legacyOwner] = await admin`SELECT EXISTS (SELECT FROM pg_roles WHERE rolname = 'hardesk') AS present`;
    if (!legacyOwner.present) await admin`CREATE ROLE hardesk NOLOGIN`;
    const legacyProject = `legacy_smoke_${unique()}`;
    const legacy = schemaNameOf(legacyProject);
    const legacyLogin = projectRole(legacy);
    const unrelatedProject = `legacy_unrelated_${unique()}`;
    const unrelated = schemaNameOf(unrelatedProject);
    const unrelatedLogin = projectRole(unrelated);
    const crossScopeProject = `legacy_shared_${unique()}`;
    const crossScope = schemaNameOf(crossScopeProject);
    const crossScopeLogin = projectRole(crossScope);
    const otherDatabase = `hardesk_smoke_${unique()}`;
    const trigger = `t_migration_${unique()}`;
    const legacyClient = asRole(legacyLogin, legacyLogin);
    const unrelatedClient = asRole(unrelatedLogin, unrelatedLogin);
    const crossScopeClient = asRole(crossScopeLogin, crossScopeLogin);
    const fixtures = [[legacy, legacyLogin], [unrelated, unrelatedLogin], [crossScope, crossScopeLogin]] as const;
    try {
      await admin`CREATE DATABASE ${admin(otherDatabase)}`;
      // 夹具创建不占引导锁（2026-12-19 两次返工）：引导扫描（LEGACY_PROJECTS）认出「历史项目」的关键只有
      // 下面的 `ALTER ROLE … IN DATABASE … SET search_path`——建表、建角色这些重活儿先做（此时扫描扫不到这套
      // 夹具），最后才打那几句。不这么做而把整个创建排进引导锁，磁盘慢时占锁数秒，所有 worker 的开库都排在后面，
      // 这个用例自己也要开库，反被插队饿死到超时。清场只在「收回成员资格」这一步占锁（见 finally），其余不占。
      for (const [schema, role] of fixtures) {
        await admin.unsafe(projectDdl(schema));
        await admin.unsafe(`CREATE ROLE "${role}" LOGIN PASSWORD '${role}'`);
        await admin`GRANT hardesk TO ${admin(role)}`;
      }
      await admin`INSERT INTO ${admin(legacy)}.settings VALUES ('legacy', 'preserved')`;
      await admin`GRANT TRUNCATE ON ${admin(legacy)}.settings TO ${admin(legacyLogin)}`;
      // public 认证表是全库共享的：并行的别的测试文件一开库，就在引导锁保护的事务里对它做 REVOKE（grantDdl）。
      // 这一句授权排到引导锁后面，否则撞出 tuple concurrently updated（2026-12-09 CI 偶发红）。
      await admin.begin(async (tx) => {
        await tx`SELECT pg_catalog.pg_advisory_xact_lock(${bootstrapLock})`;
        await tx`GRANT SELECT ON public.hardesk_auth_secret TO ${tx(legacyLogin)}`;
      });
      // 现在才让这两个角色「像」历史项目（扫描命中所需的最后一块）；随后的开库随即触发迁移。
      // 跨库那个角色先打「另一个库」的设置、再打本库的：扫描靠「没有别的库的设置」排除它，顺序反了会有一瞬间
      // 它只有本库的设置——并发的开库会把它当成要迁移的历史项目。
      await admin`ALTER ROLE ${admin(legacyLogin)} IN DATABASE ${admin(context.database)} SET search_path TO ${admin(legacy)}`;
      await admin`ALTER ROLE ${admin(crossScopeLogin)} IN DATABASE ${admin(otherDatabase)} SET search_path TO ${admin(crossScope)}`;
      await admin`ALTER ROLE ${admin(crossScopeLogin)} IN DATABASE ${admin(context.database)} SET search_path TO ${admin(crossScope)}`;

      await openPg(trigger); // no call to openPg(legacyProject) yet
      await expect(legacyClient`SELECT 1`).rejects.toMatchObject(wrongPassword);
      await expect(unrelatedClient`SELECT pg_has_role(current_user, 'hardesk', 'MEMBER') AS member`)
        .resolves.toEqual([{ member: true }]);
      await expect(crossScopeClient`SELECT pg_has_role(current_user, 'hardesk', 'MEMBER') AS member`)
        .resolves.toEqual([{ member: true }]);
      await expect(openPg(unrelatedProject)).rejects.toThrow(/unrelated/);
      await expect(openPg(crossScopeProject)).rejects.toThrow(/unrelated/);
      const migrated = await openPg(legacyProject);
      await expect(migrated.sql`SELECT value FROM settings WHERE key = 'legacy'`).resolves.toEqual([{ value: 'preserved' }]);
      await expect(migrated.sql`SELECT pg_has_role(current_user, 'hardesk', 'MEMBER') AS member`).resolves.toEqual([{ member: false }]);
      await expect(migrated.sql`TRUNCATE settings`).rejects.toMatchObject(denied);
      await expect(migrated.sql`SELECT 1 FROM public.hardesk_auth_secret`).rejects.toMatchObject(denied);
    } finally {
      await Promise.all([legacyClient.end(), unrelatedClient.end(), crossScopeClient.end()]);
      // 清场第一步：在引导锁里收回三个夹具角色的 hardesk 成员资格。扫描（LEGACY_PROJECTS）靠它认「历史项目」，
      // 收回之后并发的开库就不会再把夹具当成要迁移的对象，下面怎么删都安全。必须排在 DROP DATABASE 之前：
      // 删掉另一个一次性库会连带删掉角色在它上面的设置，角色会瞬间变回「像历史项目」——并发的开库扫描在这个
      // 窗口里认出它，等要去收权限时角色已经被下面删了（2026-12-19 CI：briefs 的开库撞上这一下，
      // migrateLegacyProjects 的 REVOKE 报 role does not exist）。
      const names = fixtures.map(([, role]) => role);
      const alive = (await admin`SELECT rolname FROM pg_roles WHERE rolname = ANY(${names}::text[])`).map(r => r.rolname);
      await admin.begin(async (tx) => {
        await tx`SELECT pg_catalog.pg_advisory_xact_lock(${bootstrapLock})`;
        for (const role of alive) await tx`REVOKE hardesk FROM ${tx(role)}`;
      });
      await dropPg(trigger);
      await dropPg(legacyProject);
      await admin`DROP DATABASE IF EXISTS ${admin(otherDatabase)}`;
      for (const [schema, role] of fixtures) {
        await admin`DROP SCHEMA IF EXISTS ${admin(schema)} CASCADE`;
        await admin`DROP ROLE IF EXISTS ${admin(role)}`;
      }
      if (!legacyOwner.present) await admin`DROP ROLE hardesk`;
    }
  }, 30_000);

  it('an open in steady state does not contend with a sign-in for the shared auth tables (deadlock fix, 2026-12-19)', async () => {
    // A sign-in holds locks of this kind on the shared tables: it reads account, then writes session
    // (row-level write locks; they never block each other). The IF NOT EXISTS statements of AUTH_DDL take
    // ShareLock / AccessExclusiveLock on a table even when the object already exists. Every open used to
    // rerun that DDL, so an open and a sign-in each held one lock and waited for the other: a deadlock.
    // In steady state an open must not even ask for those locks.
    const blocker = postgres(DATABASE_URL, { max: 1 });
    // If the fix regresses, release the lock after 12 s so the assertion fails instead of hanging to the test timeout.
    const release = setTimeout(() => { void blocker`ROLLBACK`.catch(() => {}); }, 12_000);
    try {
      await openPg(`guard_warm_${unique()}`); // make sure the shared tables exist (parallel files usually have)
      const base = Date.now();
      await openPg(`guard_base_${unique()}`);
      const baseline = Date.now() - base; // an uncontended open: bootstrap-lock queue and disk speed land in here
      await blocker`BEGIN`;
      await blocker`LOCK TABLE public."session", public."account" IN ROW EXCLUSIVE MODE`;
      const held = Date.now();
      await openPg(`guard_held_${unique()}`);
      const blocked = Date.now() - held;
      expect(blocked, 'a steady-state open waited for auth-table locks held by a sign-in').toBeLessThan(baseline + 5_000);
    } finally {
      clearTimeout(release);
      await blocker`ROLLBACK`.catch(() => {});
      await blocker.end();
    }
  }, 30_000);
});

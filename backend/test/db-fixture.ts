// 测试夹具的直写口（批 6g）：摆数据、绕过状态机时直接读写表。全部走查询构造器——守卫测试（guards.test.ts）不许
// 测试里再出现 postgres.js 的 SQL 模板；连接层的三个文件除外（pg-smoke / pg-leak / schema-parity：
// 它们测的就是连接、ACL 与建表语句本身）。
import { eq, sql, type SQL } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import { getTask, type DB, type TaskRow } from '../db.js';
import type { ProjectDb } from '../db/pg.js';

/** 改一行任务的若干列。与 updateTask 的区别：不盖 updated_at（夹具只摆指定的列，行为与原先的裸 UPDATE 一致）。 */
export async function patchTask(db: DB, id: string, patch: Partial<TaskRow>): Promise<void> {
  const tk = db.t.tasks;
  await db.d.update(tk).set(patch).where(eq(tk.id, id));
}

/** 读任务的一列；找不到任务返回 undefined */
export async function taskField<K extends keyof TaskRow>(db: DB, id: string, field: K): Promise<TaskRow[K] | undefined> {
  return (await getTask(db, id))?.[field];
}

/** 数一张表里满足条件的行数（条件用构造器写；不给=全表）。项目库句柄与实例级句柄（getIdentityDb）都收。 */
export async function countRows(db: DB | Pick<ProjectDb, 'select'>, table: PgTable, where?: SQL): Promise<number> {
  const [row] = await ('d' in db ? db.d : db).select({ c: sql<number>`count(*)::int` }).from(table).where(where);
  return row!.c;
}

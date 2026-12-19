// 任务级合并幂等闸（2026-11-13 案：合并 30s+ 期间看板灰按钮静默 30 秒 / 多端双击竞态互炸坞位）。
// 设计：双层租约——
//  ① 进程内 Map（同进程 tick×人工×tRPC 毫秒级快断，仿 inflightTick 先例）
//  ② settings 表持久租约 `merge:lease:<taskId>`（CLI 是独立进程，跨进程互斥全靠它；
//     boardJson 的 merging 瞬态信号也读它——服务端单一稳定源，30s+ 全程不闪，轮询间隙不回灰）
// 值格式 `<sinceISO>|<owner>|<heartbeatISO>`：
//  since=板面存活秒数锚点 / owner=只删自己的租约（防接管后误删新持有者）/ heartbeat=每 30s 续活。
// 进程崩溃 → 心跳停摆，≤STALE_MS 内可被接管、死租约不上板（无「合并中」永挂、无需恢复迁移）。
// 已知限制（规划者拍板不过度设计）：settings 租约的判陈旧+条件写是单条原子 SQL，但跨进程双发在
// 极端时钟窗口仍理论可双入——主热路径（单 serve 进程内 tick×人工）已被进程内 Map 挡死。
// 2026-11-17 挂死案收口：全部租约写入（INSERT/心跳 UPDATE/释放 DELETE）走可观测 checkout
// （进 postgres:pool lease/release 配对仪表面）+ 语句/排队有界超时（池级 Bounds），
// 异常/零行/超时分支均 finally 释放、零泄漏；心跳吞错改为 console.error 可观测。
// 批 6 数据层重写：语句改走 Drizzle 构造器；可观测 checkout 由 withReserve 改为「事务内单语句」
// （d.transaction 同样经 sql.begin 独占连接并发布 lease/release，仪表配对不变）。进程内快断位改按
// 表对象身份分池（每个项目库一套表对象），不再读 db.schema。
import { randomUUID } from 'node:crypto';
import { and, eq, like, sql } from 'drizzle-orm';
import type { DbHandle } from './db/pg.js';

export const MERGE_LEASE_PREFIX = 'merge:lease:';
const BEAT_MS_DEFAULT = 30_000; // 持有者心跳周期（测试用 HARDESK_MERGE_LEASE_BEAT_MS 调速）
export const STALE_MS = 120_000; // 心跳超过此限=持有者已死（可接管 / 不上板）

function resolveBeatMs(): number {
  const v = Number(process.env.HARDESK_MERGE_LEASE_BEAT_MS ?? '');
  return Number.isFinite(v) && v > 0 ? v : BEAT_MS_DEFAULT;
}

/** 撞闸人话：REST 409 / tRPC CONFLICT / CLI 退出 共用同一句 */
export class MergeInProgressError extends Error {
  constructor(since: string) {
    super(`合并中：该任务已有一笔合并正在进行（约 ${Math.max(1, Math.round((Date.now() - Date.parse(since)) / 1000))} 秒前开始）——完成或失败后看板会自动更新，请勿重复下令`);
    this.name = 'MergeInProgressError';
  }
}

/** 进程内快断位：池身份 × taskId → since（跨项目同名任务不互扰）。池身份按表对象身份认——每个项目库
 *  一套表对象（openPg 建的 t.tasks），WeakMap 不拖住已关掉的项目。 */
const inflight = new Map<string, string>();
const poolIds = new WeakMap<object, number>();
let poolSeq = 0;
function inflightKey(db: DbHandle, taskId: string): string {
  const pool = db.t.tasks;
  let id = poolIds.get(pool);
  if (id === undefined) poolIds.set(pool, id = ++poolSeq);
  return `${id}|${taskId}`;
}

/** 取任务合并租约：拿到返回释放函数（幂等，finally 里调）；被占抛 MergeInProgressError。 */
export async function acquireMergeLease(db: DbHandle, taskId: string): Promise<() => Promise<void>> {
  const key = inflightKey(db, taskId);
  const held = inflight.get(key);
  if (held) throw new MergeInProgressError(held);
  const since = new Date().toISOString();
  const owner = `${process.pid}-${randomUUID().slice(0, 8)}`;
  inflight.set(key, since); // 先占进程内位：同进程第二发连 DB 都不用碰
  const s = db.t.settings;
  const settingKey = `${MERGE_LEASE_PREFIX}${taskId}`;
  const val = `${since}|${owner}|${since}`;
  const cutoff = new Date(Date.now() - STALE_MS).toISOString();
  let acquired: { value: string }[];
  try {
    // 原子闸：无租约=插入；有但心跳已死=接管续写；活着=零行返回（拒）。可观测 checkout+有界超时。
    acquired = await db.d.transaction((tx) => tx.insert(s).values({ key: settingKey, value: val })
      .onConflictDoUpdate({
        target: s.key,
        set: { value: val },
        setWhere: sql`split_part(${s.value}, '|', 3) < ${cutoff}`,
      })
      .returning({ value: s.value }));
  } catch (err) {
    inflight.delete(key);
    throw err; // 语句错/排队超时（QUEUE_TIMEOUT）均穿透：进程内位已清，不假活
  }
  if (acquired.length === 0) {
    inflight.delete(key);
    const heldRow = (await db.d.transaction((tx) => tx.select({ value: s.value }).from(s).where(eq(s.key, settingKey))))[0];
    throw new MergeInProgressError(heldRow?.value.split('|')[0] ?? since);
  }
  // 心跳续活：长合并（复验全套检查可达数分钟）不该被误判陈旧遭接管。
  // 失败不致命但要可观测（2026-11-17 假活陷阱：静默吞错+无界语句=心跳看似在跳实则死）——
  // console.error 留痕，语句/排队超时由池 Bounds 兜底（必 settle，不会永挂占 timer）。
  const beat = setInterval(() => {
    void db.d.transaction((tx) => tx.update(s).set({ value: `${since}|${owner}|${new Date().toISOString()}` })
      .where(and(eq(s.key, settingKey), sql`split_part(${s.value}, '|', 2) = ${owner}`)))
      .catch((err) => console.error(`[merge-lock] 租约心跳写入失败（${key}，owner=${owner}）：${err instanceof Error ? err.message : String(err)}——不致命（STALE_MS 内有余量），连续失败将判死可被接管`));
  }, resolveBeatMs());
  beat.unref?.();
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    clearInterval(beat);
    inflight.delete(key);
    // 只删自己的租约：若已被接管（新 owner），不动新持有者。删零行/表已毁皆良性终态，静默容忍
    await db.d.transaction((tx) => tx.delete(s)
      .where(and(eq(s.key, settingKey), sql`split_part(${s.value}, '|', 2) = ${owner}`))).catch(() => { /* 已散容忍 */ });
  };
}

export interface MergeLeaseInfo { since: string; owner: string }

/** 活租约清单（boardJson 瞬态信号源）：心跳新鲜才算活——死租约不上板，防崩溃后永挂「合并中」。 */
export async function mergeLeases(db: DbHandle): Promise<Map<string, MergeLeaseInfo>> {
  const cutoff = new Date(Date.now() - STALE_MS).toISOString();
  const s = db.t.settings;
  const rows = await db.d.select({ key: s.key, value: s.value }).from(s)
    .where(and(like(s.key, `${MERGE_LEASE_PREFIX}%`), sql`split_part(${s.value}, '|', 3) >= ${cutoff}`));
  const out = new Map<string, MergeLeaseInfo>();
  for (const r of rows) {
    const [since, owner] = r.value.split('|');
    out.set(r.key.slice(MERGE_LEASE_PREFIX.length), { since, owner });
  }
  return out;
}

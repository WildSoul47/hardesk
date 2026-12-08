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
// 2026-11-17 挂死案收口：全部租约写入（INSERT/心跳 UPDATE/释放 DELETE）走 withReserve 可观测
// checkout（进 postgres:pool lease/release 配对仪表面）+ 语句/排队有界超时（池级 Bounds），
// 异常/零行/超时分支均 finally 释放、零泄漏；心跳吞错改为 console.error 可观测。
import { randomUUID } from 'node:crypto';
import type { DB } from './db.js';
import { withReserve } from './db/pg.js';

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

/** 进程内快断位：`${schema}|${taskId}` → since（跨项目同名任务不互扰） */
const inflight = new Map<string, string>();

/** 取任务合并租约：拿到返回释放函数（幂等，finally 里调）；被占抛 MergeInProgressError。 */
export async function acquireMergeLease(db: DB, taskId: string): Promise<() => Promise<void>> {
  const key = `${db.schema}|${taskId}`;
  const held = inflight.get(key);
  if (held) throw new MergeInProgressError(held);
  const since = new Date().toISOString();
  const owner = `${process.pid}-${randomUUID().slice(0, 8)}`;
  inflight.set(key, since); // 先占进程内位：同进程第二发连 DB 都不用碰
  const settingKey = `${MERGE_LEASE_PREFIX}${taskId}`;
  const val = `${since}|${owner}|${since}`;
  const cutoff = new Date(Date.now() - STALE_MS).toISOString();
  let acquired: unknown[];
  try {
    // 原子闸：无租约=插入；有但心跳已死=接管续写；活着=零行返回（拒）。可观测 checkout+有界超时。
    acquired = await withReserve(db.sql, (r) => r`
      INSERT INTO settings (key, value) VALUES (${settingKey}, ${val})
      ON CONFLICT (key) DO UPDATE SET value = ${val}
        WHERE split_part(settings.value, '|', 3) < ${cutoff}
      RETURNING value` as unknown as Promise<unknown[]>);
  } catch (err) {
    inflight.delete(key);
    throw err; // 语句错/排队超时（QUEUE_TIMEOUT）均穿透：进程内位已清，不假活
  }
  if (acquired.length === 0) {
    inflight.delete(key);
    const rows = await withReserve(db.sql, (r) => r`SELECT value FROM settings WHERE key = ${settingKey}` as unknown as Promise<{ value: string }[]>);
    throw new MergeInProgressError(rows[0]?.value.split('|')[0] ?? since);
  }
  // 心跳续活：长合并（复验全套检查可达数分钟）不该被误判陈旧遭接管。
  // 失败不致命但要可观测（2026-11-17 假活陷阱：静默吞错+无界语句=心跳看似在跳实则死）——
  // console.error 留痕，语句/排队超时由池 Bounds 兜底（必 settle，不会永挂占 timer）。
  const beat = setInterval(() => {
    void withReserve(db.sql, (r) => r`UPDATE settings SET value = ${`${since}|${owner}|${new Date().toISOString()}`}
      WHERE key = ${settingKey} AND split_part(value, '|', 2) = ${owner}`)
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
    await withReserve(db.sql, (r) => r`DELETE FROM settings WHERE key = ${settingKey} AND split_part(value, '|', 2) = ${owner}`).catch(() => { /* 已散容忍 */ });
  };
}

export interface MergeLeaseInfo { since: string; owner: string }

/** 活租约清单（boardJson 瞬态信号源）：心跳新鲜才算活——死租约不上板，防崩溃后永挂「合并中」。 */
export async function mergeLeases(db: DB): Promise<Map<string, MergeLeaseInfo>> {
  const cutoff = new Date(Date.now() - STALE_MS).toISOString();
  const rows = await db.sql`SELECT key, value FROM settings WHERE key LIKE ${MERGE_LEASE_PREFIX + '%'} AND split_part(value, '|', 3) >= ${cutoff}` as unknown as { key: string; value: string }[];
  const out = new Map<string, MergeLeaseInfo>();
  for (const r of rows) {
    const [since, owner] = r.value.split('|');
    out.set(r.key.slice(MERGE_LEASE_PREFIX.length), { since, owner });
  }
  return out;
}

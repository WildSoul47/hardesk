// start 循环自愈地基（2026-10-22 血案驱动交付）。
// 背景：start 循环当日无声死亡×2（exit 1 零输出，死在 pi 派接后数分钟），无心跳无尸检——
// 24h 无人值守的地基缺陷。本模块三件事：
// ① 心跳：start 命令进程每拍写 settings kv（loop_heartbeat=ISO）。语义=「循环进程活着」，
//    绝不进 engineTick（单发 tick 调用会污染语义）；另有 30s 独立刷新——implement 单拍可跑
//    30 分钟，若只在拍首写心跳，长拍期间 watchdog 会误判死亡→双循环互踩同一坞位。
// ② watchdog 被动探活：不监听端口不常驻不写心跳（并行会话纪律），外部 schtasks/cron 驱动。
//    三分支：新鲜→退出；超时+有非终态任务→记事件+detached 拉起新 start；从无心跳→提示不动。
// ③ 重启命令镜像仓库现行启动习惯：npx tsx --env-file=.env backend/cli.ts start --repo <root>（入口相对仓库根）。
//    2026-12-23 修刀：这里曾写 src/cli.ts——仓库里从没有这个路径（入口一直是 backend/cli.ts），自愈重拉一直是死的。
// 批 6 数据层重写：settings 表的读写与三段事务（认领/心跳/释放）全走 Drizzle 构造器；事务经 d.transaction
// （底层仍是 sql.begin：独占连接并进 postgres:pool 仪表，与原先一致）。
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { getSetting, insertEvent, listTasks, setSetting } from './db.js';
import { closeNodeSessionsLeftRunning } from './sessions.js';
import { dbError, type DbHandle } from './db/pg.js';
import { randomUUID } from 'node:crypto';
import { LOOP_GRACE_MS } from '../shared/constants.js';

export const HEARTBEAT_KEY = 'loop_heartbeat';
export const LOOP_STOPPED_KEY = 'loop_stopped';
/** start 进程 PID（首跑事故修刀 2026-11-10）：start 启动即落库，stopLoop 据此整树杀——
 *  TaskStop/杀 bash 壳杀不穿 tsx 子进程树（引擎 node+其执行器孙进程）的坑由此根治 */
export const LOOP_PID_KEY = 'loop_pid';
/** 心跳独立刷新间隔：须远小于 watchdog 默认 grace（6 分钟） */
export const HEARTBEAT_REFRESH_MS = 30_000;
/** 心跳超过这个时长没刷新＝循环已停或冻结。常量在仓库根 shared/constants.ts（前端看板顶条按同一口径判） */
export const DEFAULT_GRACE_MS = LOOP_GRACE_MS;

const LOOP_OWNER_KEY = 'loop_owner';

export async function readLoopStatus(db: DbHandle): Promise<{ heartbeat: string | null; loopRunning: boolean }> {
  const s = db.t.settings;
  const rows = await db.d.select({ key: s.key, value: s.value }).from(s).where(inArray(s.key, [HEARTBEAT_KEY, LOOP_STOPPED_KEY]));
  const times = Object.fromEntries(rows.map(r => [r.key, r.value]));
  const heartbeat = times[HEARTBEAT_KEY] ?? null;
  const time = Date.parse(heartbeat ?? '');
  return { heartbeat, loopRunning: Date.now() - time < DEFAULT_GRACE_MS && time > (Date.parse(times[LOOP_STOPPED_KEY] ?? '') || 0) };
}

/** Claim the single project worker without reserving a connection across an engine tick. */
export async function claimLoop(db: DbHandle): Promise<(() => Promise<void>) & { beat: () => Promise<boolean> }> {
  const token = randomUUID();
  const value = (time: string) => `${token}|${time}`;
  const s = db.t.settings;
  await db.d.transaction(async (tx) => {
    const time = new Date().toISOString();
    const cutoff = new Date(Date.now() - DEFAULT_GRACE_MS).toISOString();
    const acquired = await tx.insert(s).values({ key: LOOP_OWNER_KEY, value: value(time) })
      .onConflictDoUpdate({
        target: s.key,
        set: { value: value(time) },
        setWhere: sql`split_part(${s.value}, '|', 2) < ${cutoff}`,
      })
      .returning({ key: s.key });
    if (!acquired.length) throw new Error('此项目的执行引擎已在运行，请勿重复启动');
    await tx.insert(s).values([
      { key: LOOP_PID_KEY, value: String(process.pid) },
      { key: HEARTBEAT_KEY, value: time },
    ]).onConflictDoUpdate({ target: s.key, set: { value: sql`excluded.value` } });
    await tx.delete(s).where(eq(s.key, LOOP_STOPPED_KEY));
  });
  // 接管成功＝上一个引擎已经不在（认领只在上一个的心跳过了宽限期才成功）：它留下的 running 节点会话在这里收口，
  // 否则永远显示在运行（2027-01-01 引擎进程被打死后所见）。收口失败不拦启动——认领已经成立，这只是把账对齐。
  try {
    await closeNodeSessionsLeftRunning(db, '执行引擎在运行中退出，这一轮没有收口；新的引擎接管时补记为已停止');
  } catch (err) {
    // 只报驱动原始错误的码和人话：Drizzle 的包装消息带 SQL 全文与参数值，不进日志（见 pg.ts dbError）
    const raw = dbError(err) as { code?: unknown; message?: string } | null;
    console.error(`[loop] 收口遗留的 running 节点会话失败（不影响启动）：${raw?.code ?? ''} ${raw?.message ?? ''}`);
  }
  const beat = () => db.d.transaction(async (tx) => {
    const time = new Date().toISOString();
    const claimed = await tx.update(s).set({ value: value(time) })
      .where(and(eq(s.key, LOOP_OWNER_KEY), sql`split_part(${s.value}, '|', 1) = ${token}`))
      .returning({ key: s.key });
    if (!claimed.length) return false;
    await tx.update(s).set({ value: time }).where(eq(s.key, HEARTBEAT_KEY));
    return true;
  });
  const close = async () => {
    await db.d.transaction(async (tx) => {
      const claimed = await tx.delete(s)
        .where(and(eq(s.key, LOOP_OWNER_KEY), sql`split_part(${s.value}, '|', 1) = ${token}`))
        .returning({ key: s.key });
      if (!claimed.length) return;
      await tx.delete(s).where(eq(s.key, LOOP_PID_KEY));
      await tx.insert(s).values({ key: LOOP_STOPPED_KEY, value: new Date().toISOString() })
        .onConflictDoUpdate({ target: s.key, set: { value: sql`excluded.value` } });
    });
  };
  return Object.assign(close, { beat });
}

export interface StopLoopResult { stopped: boolean; detail: string }

/** 整树停循环：Windows taskkill /T /F（杀穿执行器孙进程），其他平台进程组 kill。
 *  killImpl 可注入（测试）；杀后验尸（process.kill(pid,0)）——报成功必须真死。
 *  实证坑：execFileSync('taskkill') 无 .exe 在 Windows ENOENT 被吞=假成功，故全路径。 */
export async function stopLoop(db: DbHandle, killImpl?: (pid: number) => void, expectedPid?: number): Promise<StopLoopResult> {
  const s = db.t.settings;
  const rows = await db.d.select({ key: s.key, value: s.value }).from(s).where(inArray(s.key, [LOOP_PID_KEY, LOOP_OWNER_KEY]));
  const settings = Object.fromEntries(rows.map(r => [r.key, r.value]));
  const raw = settings[LOOP_PID_KEY];
  const pid = raw ? Number(raw) : NaN;
  if (!raw || !Number.isSafeInteger(pid) || pid <= 0 || (expectedPid !== undefined && expectedPid !== pid)) {
    return { stopped: false, detail: '循环未在跑（无匹配的 loop_pid 记录）' };
  }
  const owner = settings[LOOP_OWNER_KEY]?.split('|')[0];
  const defaultKill = (p: number) => {
    if (process.platform === 'win32') {
      const exe = `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32\\taskkill.exe`;
      const r = spawnSync(exe, ['/T', '/F', '/PID', String(p)], { stdio: 'ignore', windowsHide: true });
      if (r.error || r.status !== 0) {
        try { process.kill(p, 0); } catch { return; } // 已死=目标达成
        throw new Error(`taskkill 退出码 ${r.status ?? r.error?.message}，进程 ${p} 仍存活`);
      }
    } else {
      try { process.kill(-p, 'SIGKILL'); } catch { try { process.kill(p, 'SIGKILL'); } catch { /* 已死 */ } }
    }
  };
  try {
    (killImpl ?? defaultKill)(pid);
  } catch (err) {
    return { stopped: false, detail: `停止失败：${err instanceof Error ? err.message : String(err)}——手动执行 taskkill /T /F /PID ${pid}` };
  }
  await db.d.transaction(async (tx) => {
    if (owner) {
      const released = await tx.delete(s)
        .where(and(eq(s.key, LOOP_OWNER_KEY), sql`split_part(${s.value}, '|', 1) = ${owner}`))
        .returning({ key: s.key });
      if (!released.length) return; // 已退出或已有新一轮，不覆写新状态
    } else {
      const active = await tx.select({ key: s.key }).from(s).where(eq(s.key, LOOP_OWNER_KEY));
      if (active.length) return;
    }
    await tx.delete(s).where(and(eq(s.key, LOOP_PID_KEY), eq(s.value, raw)));
    await tx.insert(s).values({ key: LOOP_STOPPED_KEY, value: new Date().toISOString() })
      .onConflictDoUpdate({ target: s.key, set: { value: sql`excluded.value` } });
  });
  return { stopped: true, detail: `已整树停止循环进程 ${pid}（含在途子进程）` };
}

/** start 循环每拍/定时刷新调用：写心跳（ISO 时间戳） */
export async function writeHeartbeat(db: DbHandle): Promise<string> {
  const ts = new Date().toISOString();
  await setSetting(db, HEARTBEAT_KEY, ts);
  return ts;
}

/** 循环退出路径（SIGINT/SIGTERM 优雅停机）留痕 */
export async function markLoopStopped(db: DbHandle): Promise<string> {
  const ts = new Date().toISOString();
  await setSetting(db, LOOP_STOPPED_KEY, ts);
  return ts;
}

/** 读心跳：无记录或不可解析返回 null（不可解析按无记录处理，不触发重启） */
export async function readHeartbeat(db: DbHandle, now: number = Date.now()): Promise<{ ts: string; ageMs: number } | null> {
  const raw = await getSetting(db, HEARTBEAT_KEY);
  if (!raw) return null;
  const t = Date.parse(raw);
  if (Number.isNaN(t)) return null;
  return { ts: raw, ageMs: Math.max(0, now - t) };
}

/** detached 拉起所需的最小 spawn 形状（测试注入 mock 用同一形状断言） */
export interface DetachedChild {
  pid?: number;
  unref(): void;
  on(event: 'error', listener: (err: Error) => void): unknown;
}
export type DetachedSpawn = (
  cmd: string,
  args: string[],
  opts: { cwd: string; detached: boolean; stdio: 'ignore'; shell: boolean },
) => DetachedChild;

export type WatchdogVerdict = 'fresh' | 'no-heartbeat' | 'stale-idle' | 'restarted';

/**
 * watchdog 主逻辑（三分支，纯被动：自身不写心跳、不常驻、不监听端口）。
 * - fresh：心跳距今 < graceMs → 循环活着，打印状态即走
 * - no-heartbeat：从未有心跳记录 → 打印提示不动作（start 没启动过，重启无从谈起）
 * - stale-idle：心跳超时但库内无非终态任务 → 不动作（重启了也无单可跑，避免无意义进程堆积）
 * - restarted：心跳超时 + 有非终态任务 → 记 events(kind=watchdog_restart) + detached 拉起新 start
 */
export async function runWatchdog(opts: {
  db: DbHandle;
  repoRoot: string;
  graceMs?: number;
  now?: number;
  spawnFn?: DetachedSpawn;
  /** 覆写 --env-file 探测（测试用）；传 null 强制不带 env-file */
  envFile?: string | null;
}): Promise<WatchdogVerdict> {
  const graceMs = opts.graceMs ?? DEFAULT_GRACE_MS;
  const now = opts.now ?? Date.now();
  const hb = await readHeartbeat(opts.db, now);
  if (!hb) {
    console.log('watchdog：从无心跳记录（start 循环未启动过），不动作。拉起：npx tsx --env-file=.env backend/cli.ts start --repo .');
    return 'no-heartbeat';
  }
  if (hb.ageMs < graceMs) {
    console.log(`watchdog：心跳新鲜（${hb.ts}，${Math.round(hb.ageMs / 1000)}s 前）循环存活，无需干预`);
    return 'fresh';
  }
  const active = await listTasks(opts.db); // 默认排除终态（merged/abandoned）
  if (active.length === 0) {
    console.log(`watchdog：心跳超时 ${Math.round(hb.ageMs / 1000)}s，但库内无非终态任务——无单可跑，不重启（下次 add 进件后由外部调度再评估）`);
    return 'stale-idle';
  }
  // 分支 b：超时 + 有活单 → 先留事件尸检线索，再 detached 拉起新循环（镜像现行 start 启动习惯）
  const envFile =
    opts.envFile !== undefined ? opts.envFile : existsSync(path.join(opts.repoRoot, '.env')) ? '.env' : null;
  const args = [
    'tsx',
    ...(envFile ? [`--env-file=${envFile}`] : []),
    'backend/cli.ts',
    'start',
    '--repo',
    opts.repoRoot,
  ];
  const cmd = ['npx', ...args].join(' ');
  await insertEvent(opts.db, 'loop', 'watchdog_restart', {
    heartbeatAt: hb.ts,
    ageMs: hb.ageMs,
    activeTasks: active.length,
    cmd,
    graceMs,
  });
  // 无头（2026-12-23）：watchdog 多半没有控制台（外部调度拉起），这一下不藏窗口就是一个常驻的 cmd 窗口。
  // 注入的 spawnFn 是测试的口；真缺省在这一处直接调用并带上 windowsHide（守卫⑧不许把 spawn 当值递出去）。
  const doSpawn: DetachedSpawn = opts.spawnFn ?? ((cmd, args, opts) => spawn(cmd, args, { ...opts, windowsHide: true }));
  const child = doSpawn('npx', args, { cwd: opts.repoRoot, detached: true, stdio: 'ignore', shell: true });
  child.unref();
  child.on?.('error', () => {}); // detached+ignore 下 spawn 异步失败也不炸 watchdog 自身（事件里已有 cmd 可查）
  console.log(
    `watchdog：心跳超时 ${Math.round(hb.ageMs / 1000)}s 且有 ${active.length} 张非终态任务——已 detached 拉起新 start 循环（pid=${child.pid ?? '?'}）：${cmd}`,
  );
  return 'restarted';
}

// start 循环自愈地基（2026-10-22 血案驱动交付）。
// 背景：start 循环当日无声死亡×2（exit 1 零输出，死在 pi 派接后数分钟），无心跳无尸检——
// 24h 无人值守的地基缺陷。本模块三件事：
// ① 心跳：start 命令进程每拍写 settings kv（loop_heartbeat=ISO）。语义=「循环进程活着」，
//    绝不进 engineTick（单发 tick 调用会污染语义）；另有 30s 独立刷新——implement 单拍可跑
//    30 分钟，若只在拍首写心跳，长拍期间 watchdog 会误判死亡→双循环互踩同一坞位。
// ② watchdog 被动探活：不监听端口不常驻不写心跳（并行会话纪律），外部 schtasks/cron 驱动。
//    三分支：新鲜→退出；超时+有非终态任务→记事件+detached 拉起新 start；从无心跳→提示不动。
// ③ 重启命令镜像仓库现行启动习惯：npx tsx --env-file=.env src/cli.ts start --repo <root>。
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { DB, getSetting, insertEvent, listTasks, setSetting } from './db.js';
import { randomUUID } from 'node:crypto';

export const HEARTBEAT_KEY = 'loop_heartbeat';
export const LOOP_STOPPED_KEY = 'loop_stopped';
/** start 进程 PID（首跑事故修刀 2026-11-10）：start 启动即落库，stopLoop 据此整树杀——
 *  TaskStop/杀 bash 壳杀不穿 tsx 子进程树（引擎 node+其 zcode 孙进程）的坑由此根治 */
export const LOOP_PID_KEY = 'loop_pid';
/** 心跳独立刷新间隔：须远小于 watchdog 默认 grace（6 分钟） */
export const HEARTBEAT_REFRESH_MS = 30_000;
export const DEFAULT_GRACE_MS = 360_000;

const LOOP_OWNER_KEY = 'loop_owner';

export async function readLoopStatus(db: DB): Promise<{ heartbeat: string | null; loopRunning: boolean }> {
  const rows = await db.sql<{ key: string; value: string }[]>`
    SELECT key, value FROM settings WHERE key IN (${HEARTBEAT_KEY}, ${LOOP_STOPPED_KEY})`;
  const times = Object.fromEntries(rows.map(r => [r.key, r.value]));
  const heartbeat = times[HEARTBEAT_KEY] ?? null;
  const time = Date.parse(heartbeat ?? '');
  return { heartbeat, loopRunning: Date.now() - time < DEFAULT_GRACE_MS && time > (Date.parse(times[LOOP_STOPPED_KEY] ?? '') || 0) };
}

/** Claim the single project worker without reserving a connection across an engine tick. */
export async function claimLoop(db: DB): Promise<(() => Promise<void>) & { beat: () => Promise<boolean> }> {
  const token = randomUUID();
  const value = (time: string) => `${token}|${time}`;
  await db.sql.begin(async sql => {
    const time = new Date().toISOString();
    const cutoff = new Date(Date.now() - DEFAULT_GRACE_MS).toISOString();
    const acquired = await sql`
      INSERT INTO settings (key, value) VALUES (${LOOP_OWNER_KEY}, ${value(time)})
      ON CONFLICT (key) DO UPDATE SET value = excluded.value
        WHERE split_part(settings.value, '|', 2) < ${cutoff}
      RETURNING key`;
    if (!acquired.length) throw new Error('此项目的执行引擎已在运行，请勿重复启动');
    await sql`INSERT INTO settings (key, value) VALUES (${LOOP_PID_KEY}, ${String(process.pid)}), (${HEARTBEAT_KEY}, ${time})
      ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
    await sql`DELETE FROM settings WHERE key = ${LOOP_STOPPED_KEY}`;
  });
  const beat = () => db.sql.begin(async sql => {
    const time = new Date().toISOString();
    const claimed = await sql`UPDATE settings SET value = ${value(time)}
      WHERE key = ${LOOP_OWNER_KEY} AND split_part(value, '|', 1) = ${token} RETURNING key`;
    if (!claimed.length) return false;
    await sql`UPDATE settings SET value = ${time} WHERE key = ${HEARTBEAT_KEY}`;
    return true;
  });
  const close = async () => {
    await db.sql.begin(async sql => {
      const claimed = await sql`DELETE FROM settings WHERE key = ${LOOP_OWNER_KEY} AND split_part(value, '|', 1) = ${token} RETURNING key`;
      if (!claimed.length) return;
      await sql`DELETE FROM settings WHERE key = ${LOOP_PID_KEY}`;
      await sql`INSERT INTO settings (key, value) VALUES (${LOOP_STOPPED_KEY}, ${new Date().toISOString()})
        ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
    });
  };
  return Object.assign(close, { beat });
}

export interface StopLoopResult { stopped: boolean; detail: string }

/** 整树停循环：Windows taskkill /T /F（杀穿 zcode 孙进程），其他平台进程组 kill。
 *  killImpl 可注入（测试）；杀后验尸（process.kill(pid,0)）——报成功必须真死。
 *  实证坑：execFileSync('taskkill') 无 .exe 在 Windows ENOENT 被吞=假成功，故全路径。 */
export async function stopLoop(db: DB, killImpl?: (pid: number) => void, expectedPid?: number): Promise<StopLoopResult> {
  const rows = await db.sql<{ key: string; value: string }[]>`
    SELECT key, value FROM settings WHERE key IN (${LOOP_PID_KEY}, ${LOOP_OWNER_KEY})`;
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
      const r = spawnSync(exe, ['/T', '/F', '/PID', String(p)], { stdio: 'ignore' });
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
  await db.sql.begin(async sql => {
    if (owner) {
      const released = await sql`DELETE FROM settings WHERE key = ${LOOP_OWNER_KEY} AND split_part(value, '|', 1) = ${owner} RETURNING key`;
      if (!released.length) return; // 已退出或已有新一轮，不覆写新状态
    } else {
      const active = await sql`SELECT 1 FROM settings WHERE key = ${LOOP_OWNER_KEY}`;
      if (active.length) return;
    }
    await sql`DELETE FROM settings WHERE key = ${LOOP_PID_KEY} AND value = ${raw}`;
    await sql`INSERT INTO settings (key, value) VALUES (${LOOP_STOPPED_KEY}, ${new Date().toISOString()})
      ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
  });
  return { stopped: true, detail: `已整树停止循环进程 ${pid}（含在途子进程）` };
}

/** start 循环每拍/定时刷新调用：写心跳（ISO 时间戳） */
export async function writeHeartbeat(db: DB): Promise<string> {
  const ts = new Date().toISOString();
  await setSetting(db, HEARTBEAT_KEY, ts);
  return ts;
}

/** 循环退出路径（SIGINT/SIGTERM 优雅停机）留痕 */
export async function markLoopStopped(db: DB): Promise<string> {
  const ts = new Date().toISOString();
  await setSetting(db, LOOP_STOPPED_KEY, ts);
  return ts;
}

/** 读心跳：无记录或不可解析返回 null（不可解析按无记录处理，不触发重启） */
export async function readHeartbeat(db: DB, now: number = Date.now()): Promise<{ ts: string; ageMs: number } | null> {
  const raw = await getSetting(db, HEARTBEAT_KEY);
  if (!raw) return null;
  const t = Date.parse(raw);
  if (Number.isNaN(t)) return null;
  return { ts: raw, ageMs: Math.max(0, now - t) };
}

/** detached 拉起所需的最小 spawn 形状（测试注入 mock 用同一形状断言） */
export interface DetachedChild {
  pid: number | undefined;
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
  db: DB;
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
    console.log('watchdog：从无心跳记录（start 循环未启动过），不动作。拉起：npx tsx --env-file=.env src/cli.ts start --repo .');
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
    'src/cli.ts',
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
  const doSpawn: DetachedSpawn = opts.spawnFn ?? (spawn as DetachedSpawn);
  const child = doSpawn('npx', args, { cwd: opts.repoRoot, detached: true, stdio: 'ignore', shell: true });
  child.unref();
  child.on?.('error', () => {}); // detached+ignore 下 spawn 异步失败也不炸 watchdog 自身（事件里已有 cmd 可查）
  console.log(
    `watchdog：心跳超时 ${Math.round(hb.ageMs / 1000)}s 且有 ${active.length} 张非终态任务——已 detached 拉起新 start 循环（pid=${child.pid ?? '?'}）：${cmd}`,
  );
  return 'restarted';
}

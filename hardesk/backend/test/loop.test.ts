// 循环自愈地基测试：心跳写读往返 + watchdog 三分支判定（spawn 注入 mock 断言 detached/参数）。
// 血案背景：start 无声死亡×2 无从取证——心跳+watchdog+pi 留尸是 24h 无人值守的地基。
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { vi, describe, expect, it, afterAll } from 'vitest';
import { openDb, setSetting, getSetting, type DB } from '../db.js';
import { createTask } from '../engine.js';
import {
  HEARTBEAT_KEY,
  LOOP_STOPPED_KEY,
  claimLoop,
  readLoopStatus,
  markLoopStopped,
  readHeartbeat,
  runWatchdog,
  writeHeartbeat,
  type DetachedChild,
} from '../loop.js';
import { shutdownPool } from '../db/pg.js';

afterAll(async () => { await shutdownPool(); });

function memDb(): Promise<DB> {
  return openDb(':memory:');
}

function fakeChild(pid = 4321): DetachedChild {
  return { pid, unref: vi.fn(), on: vi.fn() };
}

describe('心跳（loop_heartbeat / loop_stopped）', () => {
  it('写读往返：ISO 可解析、age 随注入时钟走、单键覆盖不堆积', async () => {
    const db = await memDb();
    const ts = await writeHeartbeat(db);
    expect(Date.parse(ts)).not.toBeNaN(); // ISO 时间戳
    const hb = await readHeartbeat(db);
    expect(hb?.ts).toBe(ts);
    // 注入 now：ageMs 确定性等于间隔（5s 前 → 5000）
    expect((await readHeartbeat(db, Date.parse(ts) + 5_000))?.ageMs).toBe(5_000);
    // 再写一次：settings 单键覆盖（心跳是「最新一拍」，不是流水）
    await writeHeartbeat(db);
    const cnt = ((await db.sql`SELECT COUNT(*)::int AS c FROM settings WHERE key = ${HEARTBEAT_KEY}`) as unknown as { c: number }[])[0]!.c;
    expect(cnt).toBe(1);
    // 退出留痕
    const stopped = await markLoopStopped(db);
    expect(await getSetting(db, LOOP_STOPPED_KEY)).toBe(stopped);
    expect(Date.parse(stopped)).not.toBeNaN();
  });

  it('无心跳记录（或脏数据）读回 null——不触发重启判据', async () => {
    const db = await memDb();
    expect(await readHeartbeat(db)).toBeNull();
    await setSetting(db, HEARTBEAT_KEY, 'not-a-date');
    expect(await readHeartbeat(db)).toBeNull();
  });
});

describe('项目执行循环', () => {
  it('同一项目只能有一个循环，退出后可重启且心跳状态正确', async () => {
    const db = await memDb();
    expect(await readLoopStatus(db)).toEqual({ heartbeat: null, loopRunning: false });
    const close = await claimLoop(db);
    try {
      await expect(claimLoop(db)).rejects.toThrow(/已在运行/);
      expect(await readLoopStatus(db)).toMatchObject({ loopRunning: true });
    } finally {
      await close();
    }
    expect(await readLoopStatus(db)).toMatchObject({ loopRunning: false });
    const closeAgain = await claimLoop(db);
    try {
      expect(await readLoopStatus(db)).toMatchObject({ loopRunning: true });
    } finally {
      await closeAgain();
    }
  });
});

describe('watchdog 三分支判定', () => {
  it('分支 a：心跳新鲜 → 打印即走，无 spawn 无事件', async () => {
    const db = await memDb();
    await writeHeartbeat(db);
    const spawnFn = vi.fn();
    const v = await runWatchdog({ db, repoRoot: '/tmp/repo', graceMs: 60_000, spawnFn });
    expect(v).toBe('fresh');
    expect(spawnFn).not.toHaveBeenCalled();
    const ev = ((await db.sql`SELECT COUNT(*)::int AS c FROM events WHERE kind = 'watchdog_restart'`) as unknown as { c: number }[])[0]!;
    expect(ev.c).toBe(0);
  });

  it('分支 b：超时+有活单 → detached 拉起新 start（参数/选项断言）+ 事件留痕', async () => {
    const db = await memDb();
    await setSetting(db, HEARTBEAT_KEY, new Date(Date.now() - 3_600_000).toISOString()); // 1h 前
    await createTask(db, '活单', '验收标准');
    const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-wd-'));
    writeFileSync(path.join(repo, '.env'), 'ZAI_CODING_CN_API_KEY=dummy\n'); // 现行启动习惯带 --env-file=.env
    const child = fakeChild();
    const spawnFn = vi.fn(() => child);
    const v = await runWatchdog({ db, repoRoot: repo, graceMs: 360_000, spawnFn });
    expect(v).toBe('restarted');
    expect(spawnFn).toHaveBeenCalledTimes(1);
    const [cmd, args, opts] = spawnFn.mock.calls[0] as unknown as [string, string[], Record<string, unknown>];
    expect(cmd).toBe('npx');
    expect(args[0]).toBe('tsx'); // 镜像现行启动：npx tsx --env-file=.env src/cli.ts start --repo <root>
    expect(args).toContain('--env-file=.env');
    expect(args).toContain('src/cli.ts');
    expect(args).toContain('start');
    expect(args[args.indexOf('--repo') + 1]).toBe(repo);
    expect(opts).toMatchObject({ cwd: repo, detached: true, stdio: 'ignore', shell: true });
    expect(child.unref).toHaveBeenCalledTimes(1); // 不阻塞不挂死
    const ev = ((await db.sql`SELECT payload FROM events WHERE kind = 'watchdog_restart'`) as unknown as any[])[0]!;
    const p = JSON.parse(ev.payload);
    expect(p.activeTasks).toBe(1);
    expect(p.graceMs).toBe(360_000);
    expect(String(p.cmd)).toContain('start');
  });

  it('分支 b 边界：超时但全是终态任务 → 不重启（无单可跑）', async () => {
    const db = await memDb();
    await setSetting(db, HEARTBEAT_KEY, new Date(Date.now() - 3_600_000).toISOString());
    const t = await createTask(db, '已完', '验收');
    await db.sql`UPDATE tasks SET status = 'merged' WHERE id = ${t.id}`;
    const spawnFn = vi.fn();
    const v = await runWatchdog({ db, repoRoot: '/tmp/repo', graceMs: 360_000, spawnFn });
    expect(v).toBe('stale-idle');
    expect(spawnFn).not.toHaveBeenCalled();
    const ev = ((await db.sql`SELECT COUNT(*)::int AS c FROM events WHERE kind = 'watchdog_restart'`) as unknown as { c: number }[])[0]!;
    expect(ev.c).toBe(0);
  });

  it('分支 c：从无心跳记录 → 提示不动作', async () => {
    const db = await memDb();
    await createTask(db, '活单', '验收标准'); // 有活单也没用：循环从未启动过
    const spawnFn = vi.fn();
    const v = await runWatchdog({ db, repoRoot: '/tmp/repo', graceMs: 360_000, spawnFn });
    expect(v).toBe('no-heartbeat');
    expect(spawnFn).not.toHaveBeenCalled();
    const ev = ((await db.sql`SELECT COUNT(*)::int AS c FROM events WHERE kind = 'watchdog_restart'`) as unknown as { c: number }[])[0]!;
    expect(ev.c).toBe(0);
  });
});

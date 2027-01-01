// 循环自愈地基测试：心跳写读往返 + watchdog 三分支判定（spawn 注入 mock 断言 detached/参数）。
// 血案背景：start 无声死亡×2 无从取证——心跳+watchdog+pi 留尸是 24h 无人值守的地基。
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { vi, describe, expect, it, afterAll } from 'vitest';
import { eq } from 'drizzle-orm';
import { openDb, setSetting, getSetting, type DB } from '../db.js';
import { countRows, patchTask } from './db-fixture.js';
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
import { createSession, getSession, listSessionEvents, setSessionStatus } from '../sessions.js';

// 真缺省的 spawn 只在「不注入 spawnFn」时走到：换成桩，断言它带的选项（其余用例都注入自己的桩，不受影响）
const realSpawn = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async importOriginal => ({ ...await importOriginal<typeof import('node:child_process')>(), spawn: realSpawn }));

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
    const cnt = await countRows(db, db.t.settings, eq(db.t.settings.key, HEARTBEAT_KEY));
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

  it('接管时把上个引擎留下的 running 节点会话收口：回 idle、停止原因 end_turn、记一条 session.error；聊天会话与本来就停着的不碰', async () => {
    const db = await memDb();
    // 引擎进程在跑着这一轮时被打死：会话停在 running，没人替它收口（2027-01-01 所见）
    const stale = await createSession(db, { kind: 'node', taskId: 't1', nodeName: '拆解', snapshot: {} });
    await setSessionStatus(db, stale.id, 'running');
    await setSessionStatus(db, stale.id, 'running'); // 同一个状态再设一次：不多发事件
    const chat = await createSession(db, { kind: 'chat', snapshot: {} }); // 聊天会话跑在工作台进程里，引擎换了不代表它死了
    await setSessionStatus(db, chat.id, 'running');
    const idle = await createSession(db, { kind: 'node', taskId: 't1', nodeName: '拆解', snapshot: {} });
    const close = await claimLoop(db);
    try {
      expect(await getSession(db, stale.id)).toMatchObject({ status: 'idle', stop_reason: { type: 'end_turn' } });
      const events = (await listSessionEvents(db, stale.id, {})).events;
      expect(events.map(e => e.name)).toEqual(['session.status_running', 'session.error', 'session.status_idle']);
      expect((events[1]!.payload as { message: string }).message).toContain('执行引擎在运行中退出');
      expect((events[2]!.payload as { stop_reason: unknown }).stop_reason).toEqual({ type: 'end_turn' });
      expect((await getSession(db, chat.id))!.status).toBe('running');
      expect((await listSessionEvents(db, chat.id, {})).events.map(e => e.name)).toEqual(['session.status_running']);
      expect((await getSession(db, idle.id))!.status).toBe('idle');
      expect((await listSessionEvents(db, idle.id, {})).events).toEqual([]);
    } finally {
      await close();
    }
    // 认领没成功（另一个引擎在跑）就不动任何会话
    const again = await claimLoop(db);
    try {
      await expect(claimLoop(db)).rejects.toThrow(/已在运行/);
      const live = await createSession(db, { kind: 'node', taskId: 't1', nodeName: '拆解', snapshot: {} });
      await setSessionStatus(db, live.id, 'running');
      await expect(claimLoop(db)).rejects.toThrow(/已在运行/);
      expect((await getSession(db, live.id))!.status).toBe('running');
    } finally {
      await again();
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
    expect(await countRows(db, db.t.events, eq(db.t.events.kind, 'watchdog_restart'))).toBe(0);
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
    expect(args[0]).toBe('tsx'); // 镜像现行启动：npx tsx --env-file=.env backend/cli.ts start --repo <root>
    expect(args).toContain('--env-file=.env');
    expect(args).toContain('backend/cli.ts');
    expect(args).toContain('start');
    expect(args[args.indexOf('--repo') + 1]).toBe(repo);
    expect(opts).toMatchObject({ cwd: repo, detached: true, stdio: 'ignore', shell: true });
    expect(child.unref).toHaveBeenCalledTimes(1); // 不阻塞不挂死
    const ev = db.t.events;
    const p = JSON.parse((await db.d.select({ payload: ev.payload }).from(ev).where(eq(ev.kind, 'watchdog_restart')))[0]!.payload);
    expect(p.activeTasks).toBe(1);
    expect(p.graceMs).toBe(360_000);
    expect(String(p.cmd)).toContain('start');
  });

  it('分支 b 不注入 spawnFn：真缺省的 spawn 无头（windowsHide），拉起的是仓库里真实存在的入口', async () => {
    const db = await memDb();
    await setSetting(db, HEARTBEAT_KEY, new Date(Date.now() - 3_600_000).toISOString());
    await createTask(db, '活单', '验收标准');
    realSpawn.mockReset();
    realSpawn.mockReturnValue(fakeChild());
    const v = await runWatchdog({ db, repoRoot: '/tmp/repo', graceMs: 360_000 });
    expect(v).toBe('restarted');
    expect(realSpawn).toHaveBeenCalledTimes(1);
    const [cmd, args, opts] = realSpawn.mock.calls[0] as unknown as [string, string[], Record<string, unknown>];
    expect(cmd).toBe('npx');
    // 入口相对仓库根，文件必须真的在：这里曾写 src/cli.ts（本仓从没有过），自愈重拉一直是死的
    expect(args[1]).toBe('backend/cli.ts');
    expect(existsSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', args[1]!))).toBe(true);
    // watchdog 多半没有控制台（外部调度拉起）：不藏窗口，这一下就是一个常驻的 cmd 窗口
    expect(opts).toMatchObject({ detached: true, stdio: 'ignore', shell: true, windowsHide: true });
  });

  it('分支 b 边界：超时但全是终态任务 → 不重启（无单可跑）', async () => {
    const db = await memDb();
    await setSetting(db, HEARTBEAT_KEY, new Date(Date.now() - 3_600_000).toISOString());
    const t = await createTask(db, '已完', '验收');
    await patchTask(db, t.id, { status: 'merged' });
    const spawnFn = vi.fn();
    const v = await runWatchdog({ db, repoRoot: '/tmp/repo', graceMs: 360_000, spawnFn });
    expect(v).toBe('stale-idle');
    expect(spawnFn).not.toHaveBeenCalled();
    expect(await countRows(db, db.t.events, eq(db.t.events.kind, 'watchdog_restart'))).toBe(0);
  });

  it('分支 c：从无心跳记录 → 提示不动作', async () => {
    const db = await memDb();
    await createTask(db, '活单', '验收标准'); // 有活单也没用：循环从未启动过
    const spawnFn = vi.fn();
    const v = await runWatchdog({ db, repoRoot: '/tmp/repo', graceMs: 360_000, spawnFn });
    expect(v).toBe('no-heartbeat');
    expect(spawnFn).not.toHaveBeenCalled();
    expect(await countRows(db, db.t.events, eq(db.t.events.kind, 'watchdog_restart'))).toBe(0);
  });
});

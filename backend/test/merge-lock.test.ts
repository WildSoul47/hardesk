// 合并幂等闸（2026-11-13 案：30 秒静默灰按钮之死）——任务级合并租约单测。
// 双层：进程内 Map（同进程快断）+ settings 表持久租约（CLI 独立进程跨进程互斥）。
// 2026-11-17 挂死案收口：租约写入路径（INSERT/心跳 UPDATE/释放 DELETE）必须走可观测 checkout
// （sql.reserve → postgres:pool lease/release 配对），异常/零行/超时分支收尾配对归零。
import { describe, it, expect, afterAll, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { openDb, setSetting } from '../db.js';
import { acquireMergeLease, mergeLeases, MergeInProgressError, MERGE_LEASE_PREFIX } from '../merge-lock.js';
import { getIdentitySql, openPg, shutdownPool, pgLeaseStats } from '../db/pg.js';

// Fault injection is fixture DDL, not a tenant capability.
function dropSettings(schema: string) {
  const admin = getIdentitySql();
  return admin`DROP TABLE ${admin(schema)}.settings`;
}

afterAll(async () => { await shutdownPool(); });

describe('合并租约（任务级幂等闸）', () => {
  it('进行中第二发 → MergeInProgressError 人话含「合并中」；释放后可再取', async () => {
    const db = await openDb(':memory:');
    const release = await acquireMergeLease(db, 't1');
    await expect(acquireMergeLease(db, 't1')).rejects.toThrow(/合并中/);
    await expect(acquireMergeLease(db, 't1')).rejects.toBeInstanceOf(MergeInProgressError);
    await release();
    const r2 = await acquireMergeLease(db, 't1'); // 释放后可复取（失败/成功都 finally 释放）
    await r2();
  });

  it('不同任务互不干扰（任务级锁，不是全局锁）', async () => {
    const db = await openDb(':memory:');
    const r1 = await acquireMergeLease(db, 'ta');
    const r2 = await acquireMergeLease(db, 'tb'); // 另一任务照常可合
    await r1();
    await r2();
  });

  it('陈旧租约（持有者已死）→ 超阈值可接管', async () => {
    const db = await openDb(':memory:');
    const stale = new Date(Date.now() - 10 * 60_000).toISOString();
    await setSetting(db, `${MERGE_LEASE_PREFIX}t2`, `${stale}|dead-owner|${stale}`);
    const release = await acquireMergeLease(db, 't2'); // 接管成功不抛
    await release();
  });

  it('mergeLeases：活租约带 since 上板（boardJson 瞬态源）；死租约不上板（防崩溃后永挂「合并中」）', async () => {
    const db = await openDb(':memory:');
    expect((await mergeLeases(db)).size).toBe(0);
    const release = await acquireMergeLease(db, 't3');
    const live = await mergeLeases(db);
    expect(live.get('t3')?.since).toBeTruthy();
    await release();
    expect((await mergeLeases(db)).size).toBe(0);
    const stale = new Date(Date.now() - 10 * 60_000).toISOString();
    await setSetting(db, `${MERGE_LEASE_PREFIX}t4`, `${stale}|dead|${stale}`);
    expect((await mergeLeases(db)).size).toBe(0); // 心跳过期=持有者已死，不上板
  });
});

// —— 池 checkout 纪律（2026-11-17 挂死案：泄漏仪表先行合入后的收口验收）——————————————————
// 口径（前单 f512b1f 实读注释）：只有 sql.reserve()/sql.begin() 产生 lease 事件进观测面；
// 裸 tagged template 不进。本组断言租约写入路径「进观测面 + 收尾配对归零 + 语句/排队有界」。
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function statOf(schema: string) {
  return pgLeaseStats().byPool[schema] ?? { active: 0, checkouts: 0, overheld: 0 };
}

describe('合并租约写入路径的池 checkout 纪律', () => {
  it('正常取/放：INSERT 与 DELETE 都进观测面（checkout 计数可见），收尾配对归零零告警', async () => {
    const db = await openDb(':memory:');
    const before = statOf(db.schema);
    const release = await acquireMergeLease(db, 'p1');
    await release();
    await sleep(80); // release 事件经 dc 通道到达
    const after = statOf(db.schema);
    expect(after.checkouts).toBeGreaterThanOrEqual(before.checkouts + 2); // INSERT..RETURNING + owner 守卫 DELETE
    expect(after.active).toBe(0); // 配对归零：无未还 checkout
    expect(after.overheld).toBe(0);
  });

  it('被占（INSERT 零行拒绝）路径：拒绝后不持 checkout，且 inflight 已清（陈旧化后可接管）', async () => {
    const db = await openDb(':memory:');
    const fresh = new Date().toISOString();
    await db.d.insert(db.t.settings).values({ key: MERGE_LEASE_PREFIX + 'p2', value: `${fresh}|foreign-owner|${fresh}` });
    await expect(acquireMergeLease(db, 'p2')).rejects.toBeInstanceOf(MergeInProgressError);
    expect(statOf(db.schema).active).toBe(0); // 拒绝路径不留未还 checkout
    expect(statOf(db.schema).checkouts).toBeGreaterThanOrEqual(1); // INSERT..RETURNING 即便零行也进观测面
    const stale = new Date(Date.now() - 10 * 60_000).toISOString();
    await db.d.update(db.t.settings).set({ value: `${stale}|foreign-owner|${stale}` }).where(eq(db.t.settings.key, MERGE_LEASE_PREFIX + 'p2'));
    const rel = await acquireMergeLease(db, 'p2'); // 同进程可再取=进程内位已清（否则先撞 Map 快断）
    await rel();
  });

  it('INSERT 抛错路径：异常穿透 + inflight 已清 + 不持 checkout', async () => {
    const db = await openDb(':memory:');
    await dropSettings(db.schema);
    await expect(acquireMergeLease(db, 'p3')).rejects.toThrow(/settings|exist/i);
    await expect(acquireMergeLease(db, 'p3')).rejects.toThrow(/settings|exist/i); // 同错复现=进程内位已清（残留会变 MergeInProgressError）
    expect(statOf(db.schema).active).toBe(0);
    expect(statOf(db.schema).checkouts).toBeGreaterThanOrEqual(2); // 两发失败 INSERT 都进观测面
  });

  it('心跳续活写入进观测面：持有期间 checkout 涨、语句间不占连接；心跳失败可观测（不再静默吞）', async () => {
    process.env.HARDESK_MERGE_LEASE_BEAT_MS = '40';
    const db = await openDb(':memory:');
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let release: (() => Promise<void>) | null = null; // finally 兜释放：任何断言失败也不漏 beat interval/租约
    try {
      release = await acquireMergeLease(db, 'p4');
      const atHold = statOf(db.schema).checkouts;
      await sleep(500); // ≥ 数个心跳周期
      const during = statOf(db.schema);
      expect(during.checkouts).toBeGreaterThanOrEqual(atHold + 2); // 心跳 UPDATE 持续进观测面
      // 语句间不占连接：跨多拍采样，至少一刻 active=0（若租约长期霸占连接则恒 ≥1，必被撞穿）。
      // 不能断瞬时恒为 0——采样恰落在某拍语句执行窗口（~几 ms）会闪 1，那是合法瞬态非泄漏。
      const samples: number[] = [];
      for (let i = 0; i < 12; i++) { samples.push(statOf(db.schema).active); await sleep(50); }
      expect(samples.some((a) => a === 0)).toBe(true);
      expect(Math.max(...samples)).toBeLessThanOrEqual(1); // max:1 单连接，心跳不堆积并发 checkout
      // 心跳失败可观测：表被拆后下一次心跳 UPDATE 必然失败 → console.error 留痕（不再 void 吞错）
      await dropSettings(db.schema);
      await sleep(300);
      const beats = errSpy.mock.calls.map((c) => c.map(String).join(' ')).filter((s) => s.includes('心跳'));
      expect(beats.length).toBeGreaterThanOrEqual(1);
      await release(); // 释放 DELETE 同样失败但须良性容忍（不抛）
      release = null;
      expect(statOf(db.schema).active).toBe(0);
      const settled = statOf(db.schema).checkouts;
      await sleep(250);
      expect(statOf(db.schema).checkouts).toBe(settled); // clearInterval 后心跳不再产生 checkout
    } finally {
      await release?.().catch(() => { /* 已散容忍 */ });
      errSpy.mockRestore();
      delete process.env.HARDESK_MERGE_LEASE_BEAT_MS;
    }
  }, 20_000);

  it('语句挂死 → 有界超时拒绝（不陪跑 pg_sleep 全程）；池随后自愈可用', async () => {
    const db = await openPg('t mlock stmtbound', { queryTimeoutS: 2 });
    const t0 = Date.now();
    await expect(db.sql`SELECT pg_sleep(8) AS s`).rejects.toThrow(); // 2s 超时截断，不是 8s 陪跑
    expect(Date.now() - t0).toBeLessThan(7_000);
    const ok = (await db.sql`SELECT 1 AS ok`) as unknown as { ok: number }[]; // 池自愈：后续查询照常
    expect(ok[0]).toEqual({ ok: 1 });
  }, 20_000);

  it('max:1 池被占死 → 排队有界拒绝而非永挂；占死解除后租约照常可取可放', async () => {
    const db = await openPg('t mlock queuebound', { queueTimeoutS: 2, queryTimeoutS: 5 });
    const held = await db.sql.reserve(); // 模拟泄漏/长占：max:1 的唯一连接被 checkout
    try {
      const t0 = Date.now();
      await expect(acquireMergeLease(db, 'q1')).rejects.toThrow(/connection|QUEUE_TIMEOUT/i); // 2s 排队上限，非永挂
      expect(Date.now() - t0).toBeLessThan(10_000);
      // 注：不断言此刻 active===1——高并发下 PG 偶发连接抖动会 kill 被占连接（close 事件如实减数，
      // 仪表行为正确）；本测的行为铁律是「有界拒绝」与「自愈」，非中间态计数。
    } finally {
      held.release(); // 解除占死（连接已死亦安全）
    }
    const release = await acquireMergeLease(db, 'q1'); // 池已自愈：取放照常
    await release();
    await sleep(80);
    expect(statOf(db.schema).active).toBe(0); // 全部配对归零
  }, 30_000);

  it('loop 心跳写入（setSetting）进观测面：checkout 计数可见且即取即还——loop_heartbeat 假活陷阱的观测前提', async () => {
    const db = await openDb(':memory:');
    const before = statOf(db.schema);
    await setSetting(db, 'loop_heartbeat', new Date().toISOString());
    await sleep(50); // release 事件经 dc 通道到达
    const after = statOf(db.schema);
    expect(after.checkouts).toBeGreaterThanOrEqual(before.checkouts + 1); // INSERT..ON CONFLICT 进 reserve 观测面
    expect(after.active).toBe(0); // 即取即还：心跳写入不占住 max:1 唯一连接
    expect(after.overheld).toBe(0);
  });
});

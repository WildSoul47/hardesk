// PG 池 checkout 泄漏仪表（2026-11-17 挂死取证催生）：
// ① 不释放的 checkout（reserve）超阈值 → 必触发告警（日志含获取点堆栈+持有时长，events 表落 pg_lease_overheld）
// ② 正常快 checkout → 零误报
// ③ checkout 计数导出（stats 快照：活跃/累计计数随 lease/release 涨落）
// ④ 首开登记契约：opts 不回灌——池已建后（缓存命中复用 / 软关 close 后复开）注入的阈值/池界被忽略
// 跑法：pnpm vitest run backend/test/pg-leak.test.ts（需 docker/pg.yml 的 5433 在跑）
// 阈值经 openPg 注入毫秒级（不真等 60s）；被测池可能正被泄漏 checkout 占死，断言查询绝借道它——走独立裸连接。
import { describe, it, expect, afterAll, vi } from 'vitest';
import postgres from 'postgres';
import { openPg, dropPg, shutdownPool, pgLeaseStats, DATABASE_URL } from '../db/pg.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 轮询等待条件成立（告警事件写入是 timer 触发后的异步 INSERT，固定 sleep 有竞态） */
async function waitFor<T>(fn: () => Promise<T>, check: (v: T) => boolean, ms = 4_000): Promise<T> {
  let v = await fn();
  const deadline = Date.now() + ms;
  while (!check(v) && Date.now() < deadline) { await sleep(100); v = await fn(); }
  return v;
}

/** 独立裸连接查询（admin 身份，绝不占用/借道被测池） */
async function withBareConn<T>(fn: (c: postgres.Sql) => Promise<T>): Promise<T> {
  const c = postgres(DATABASE_URL, { max: 1 });
  try { return await fn(c); } finally { await c.end(); }
}

afterAll(async () => { await shutdownPool(); });

describe('PG 池 checkout 泄漏仪表', () => {
  it('不释放的 checkout（reserve）超阈值→告警日志（获取点堆栈+持有时长）+ events 落 pg_lease_overheld', async () => {
    const db = await openPg('leakA', { leakThresholdMs: 250 });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let held: Awaited<ReturnType<typeof db.sql.reserve>> | null = null;
    try {
      held = await db.sql.reserve(); // 模拟泄漏：取 checkout 后不释放（mergeWithRetry/租约事务同机理）

      // 告警日志：含标识、获取点堆栈（测试帧）、持有时长
      const logged = await waitFor(
        () => Promise.resolve(errSpy.mock.calls.map((c) => c.map(String).join(' ')).join('\n')),
        (s) => s.includes('pg_lease_overheld'),
      );
      expect(logged).toContain('pg_lease_overheld');
      expect(logged).toContain('pg-leak.test.ts'); // 获取点堆栈含调用方帧
      expect(logged).toMatch(/heldMs[=:]\s*\d{3,}/); // 持有时长 ≥ 250ms 阈值
      expect(logged).toContain(db.schema);

      // events 表落告警行（经 admin 通道异步写入，轮询等待；payload 字段齐全）
      const rows = await withBareConn((c) => waitFor(
        () => c`SELECT task_id, kind, payload FROM ${c.identifier(db.schema, 'events')} WHERE kind = 'pg_lease_overheld'` as unknown as Promise<{ task_id: string; kind: string; payload: string }[]>,
        (r) => r.length > 0,
      ));
      expect(rows).toHaveLength(1);
      expect(rows[0]!.task_id).toBe('pg-pool'); // 哨兵 task_id（池级告警不隶属具体任务）
      const p = JSON.parse(rows[0]!.payload) as Record<string, unknown>;
      expect(p.schemaKey).toBe(db.schema);
      expect(p.poolTag).toBe(db.schema);
      expect(typeof p.connectionId).toBe('number');
      expect(typeof p.heldMs).toBe('number');
      expect(p.heldMs as number).toBeGreaterThanOrEqual(250);
      expect(p.thresholdMs).toBe(250);
      expect(String(p.acquiredStack)).toContain('pg-leak.test.ts');
    } finally {
      held?.release(); // 断言失败也先还连接（dropPg 的 p.end() 会等租约归还，不还=测试悬挂）
      errSpy.mockRestore();
      await dropPg('leakA');
    }
  }, 30_000);

  it('首开登记契约：复用（缓存命中/软关后复开）注入的 leakThresholdMs 不回灌——已建池保持首开阈值', async () => {
    // 契约（OpenPgOpts/openPg 注释）：阈值/池界只在真正建池的那次 openPg 登记，池已建则后续 opts 忽略。
    // 反证法：若复用注入回灌生效，首开 60s 阈值会被 60ms 覆盖——400ms 持有 checkout 必触发告警。
    const db = await openPg('leakE', { leakThresholdMs: 60_000 }); // 首开：阈值 60s
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let held: Awaited<ReturnType<typeof db.sql.reserve>> | null = null;
    try {
      await openPg('leakE', { leakThresholdMs: 60 }); // 缓存命中复用：注入必须被忽略
      await db.close(); // 软关（只摘缓存，池仍活着——pools 命中）
      await openPg('leakE', { leakThresholdMs: 60 }); // 复开：池已建，同样不回灌
      held = await db.sql.reserve();
      await sleep(400); // 远超被拒的 60ms、远小于首开的 60s：只有回灌才会触发告警
      const alarms = errSpy.mock.calls.map((c) => c.map(String).join(' ')).filter((s) => s.includes('pg_lease_overheld'));
      expect(alarms).toEqual([]);
      expect(pgLeaseStats().byPool[db.schema]?.overheld ?? 0).toBe(0);
    } finally {
      held?.release();
      errSpy.mockRestore();
      await dropPg('leakE');
    }
  }, 30_000);

  it('正常快 checkout（heldMs 远小于阈值）零告警', async () => {
    const db = await openPg('leakB', { leakThresholdMs: 250 });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await db.sql.begin(async (tx) => { await tx`SELECT 1 AS ok`; }); // 快事务：即取即还
      await sleep(600); // 越过阈值窗口，确认零误报
      const alarms = errSpy.mock.calls.map((c) => c.map(String).join(' ')).filter((s) => s.includes('pg_lease_overheld'));
      expect(alarms).toEqual([]);
      expect(pgLeaseStats().byPool[db.schema]?.overheld ?? 0).toBe(0); // 本池从未告警（全局计数含其他测试池，不看）
    } finally {
      errSpy.mockRestore();
      await dropPg('leakB');
    }
  }, 30_000);

  it('被拒 checkout（排队超时）不留陈旧标记——后续 lease 事件归属正确池（FIFO 误配之死）', async () => {
    // 2026-11-17 挂死案收口注入 queue_timeout 后的仪器 correctness：被拒的 reserve() 不产生 lease 事件
    // （v4.1.1 pool.js wait()：QUEUE_TIMEOUT 直接 reject，grant 才发 lease），若它的 pending 标记
    // 滞留，下一个 reserve 事件的 FIFO 配对会错拿到陈旧标记——归属到错误的池，计数失真、告警丢靶。
    const a = await openPg('leakD1', { queueTimeoutS: 1, queryTimeoutS: 10 });
    let held: Awaited<ReturnType<typeof a.sql.reserve>> | null = null;
    try {
      held = await a.sql.reserve(); // 占死 max:1 唯一连接（此 checkout 正常产生 lease 事件并配对）
      await expect(a.sql.reserve()).rejects.toThrow(/QUEUE_TIMEOUT|connection/i); // 被拒：无 lease 事件

      const b = await openPg('leakD2', { leakThresholdMs: 60_000 });
      const before = pgLeaseStats().byPool[b.schema]?.checkouts ?? 0;
      const h = await b.sql.reserve(); // 正常快 checkout：lease 事件必须归属池 B
      await h.release();
      await sleep(50); // release 事件异步到达
      const after = pgLeaseStats();
      expect(after.byPool[b.schema]!.checkouts).toBeGreaterThanOrEqual(before + 1); // 归属正确（误配刻B不动，必红）
      await dropPg('leakD2');
    } finally {
      held?.release();
      await dropPg('leakD1');
    }
  }, 30_000);

  it('checkout 计数与活跃表随 lease/release 涨落（stats 只读快照）', async () => {
    const db = await openPg('leakC', { leakThresholdMs: 60_000 });
    const before = pgLeaseStats().byPool[db.schema]?.checkouts ?? 0;
    const held = await db.sql.reserve();
    const during = pgLeaseStats();
    try {
      expect(during.byPool[db.schema]!.active).toBeGreaterThanOrEqual(1);
      expect(during.byPool[db.schema]!.checkouts).toBe(before + 1);
      expect(during.active).toBeGreaterThanOrEqual(1);
    } finally {
      await held.release();
    }
    await sleep(50); // release 事件异步到达
    const after = pgLeaseStats();
    expect(after.byPool[db.schema]!.active).toBeLessThan(during.byPool[db.schema]!.active);
    expect(after.byPool[db.schema]!.overheld).toBe(0); // 本池从未告警（阈值 60s 内即还）
    await dropPg('leakC');
  }, 30_000);
});

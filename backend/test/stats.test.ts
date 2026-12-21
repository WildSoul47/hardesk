// stats 总览行测试（2026-12-21 卡表/工作流绑定退役）：既有指标段原样，熔断告警收尾。
import { describe, it, expect, afterAll } from 'vitest';
import { openDb, DB } from '../db.js';
import { statsOverviewLine } from '../report.js';
import { shutdownPool } from '../db/pg.js';

afterAll(async () => { await shutdownPool(); });

function memDb(): Promise<DB> {
  return openDb(':memory:');
}

const zeroNums = { merged: 0, autoMerged: 0, reverted: 0, awaiting: 0, escalated: 0, rejects: 0 };

describe('statsOverviewLine（总览行）', () => {
  it('既有指标段保持，不抛异常', async () => {
    const db = await memDb();
    const line = await statsOverviewLine(db, { ...zeroNums, merged: 3, autoMerged: 2, reverted: 1, awaiting: 1, rejects: 4 });
    expect(line).toContain('合入 3（自动 2/签字 1）');
    expect(line).toContain('回滚 1');
    expect(line).toContain('待签 1');
    expect(line).toContain('升级位 0');
    expect(line).toContain('闸打回累计 4');
    expect(line).not.toContain('自动档已熔断');
    await db.close();
  });

  it('熔断告警收尾；不读卡表/工作流绑定（随老开发线退役）', async () => {
    const db = await memDb();
    const line = await statsOverviewLine(db, { ...zeroNums }, { autoOff: true });
    expect(line).toContain('⚠自动档已熔断');
    expect(line).not.toContain('军团卡');
    expect(line).not.toContain('工作流');
    await db.close();
  });
});

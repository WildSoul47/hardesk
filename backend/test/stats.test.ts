// stats 总览行（军团化补强）测试：总览行吸收军团卡注册数+工作流绑定链，既有指标段保持原样。
import { describe, it, expect, afterAll } from 'vitest';
import { openDb, DB, syncAgentCards } from '../db.js';
import { statsOverviewLine } from '../report.js';
import { shutdownPool } from '../db/pg.js';

afterAll(async () => { await shutdownPool(); });

function memDb(): Promise<DB> {
  return openDb(':memory:');
}

const zeroNums = { merged: 0, autoMerged: 0, reverted: 0, awaiting: 0, escalated: 0, rejects: 0 };

describe('statsOverviewLine（总览行军团化）', () => {
  it('既有指标段保持 + 空仓空绑回退（军团卡: 0 / 工作流: 默认链），不抛异常', async () => {
    const db = await memDb();
    const line = await statsOverviewLine(db, { ...zeroNums, merged: 3, autoMerged: 2, reverted: 1, awaiting: 1, rejects: 4 });
    expect(line).toContain('合入 3（自动 2/签字 1）');
    expect(line).toContain('回滚 1');
    expect(line).toContain('待签 1');
    expect(line).toContain('升级开口 0');
    expect(line).toContain('评审打回累计 4');
    expect(line).toContain('军团卡: 0');
    expect(line).toContain('工作流: 默认链');
    expect(line).not.toContain('自动档已熔断');
    await db.close();
  });

  it('军团卡数随注册表事实源；声明工作流=绑定链入行；熔断告警仍收尾', async () => {
    const db = await memDb();
    await syncAgentCards(db, [
      { slug: 'planner', name: '规划', role: 'planner', modelRef: 'glm-5.3-flash' },
      { slug: 'implementer', name: '实现', role: 'implementer', modelRef: 'glm-5.3' },
      { slug: 'reviewer', name: '评审', role: 'reviewer', modelRef: 'glm-5.3-flash' },
    ]);
    const line = await statsOverviewLine(db, { ...zeroNums }, { wf: { planner: 'planner', implementer: 'implementer', reviewer: 'reviewer' }, autoOff: true });
    expect(line).toContain('军团卡: 3');
    expect(line).toContain('工作流: planner→implementer→reviewer');
    expect(line).toContain('⚠自动档已熔断');
    await db.close();
  });

  it('新段落在总览行内以全角竖线分隔，grep 锚点（军团卡/工作流）齐备', async () => {
    const db = await memDb();
    await syncAgentCards(db, [{ slug: 'pm', name: 'PM', role: 'pm', modelRef: 'glm-5.3' }]);
    const line = await statsOverviewLine(db, { ...zeroNums });
    expect(line).toMatch(/军团卡: 1｜工作流: 默认链/); // 与既有行分隔风格一致（全角｜）
    await db.close();
  });
});

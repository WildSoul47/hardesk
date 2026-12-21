// 汇报线（军团化 M4）测试（2026-12-21 升级单/卡表/工作流绑定退役）：pmReport 异常聚合 / tasksBoardLines 看板 / projectSummary（ask 上下文）。
import { describe, it, expect, afterAll } from 'vitest';
import { openDb, DB, setSetting } from '../db.js';
import { createTask, transitionTask, recordGate } from '../engine.js';
import { HEARTBEAT_KEY } from '../loop.js';
import { pmReport, tasksBoardLines, projectSummary } from '../report.js';
import { patchTask } from './db-fixture.js';
import { shutdownPool } from '../db/pg.js';

afterAll(async () => { await shutdownPool(); });

async function memDb(): Promise<DB> {
  return openDb(':memory:');
}

describe('pmReport（异常即报层）', () => {
  it('无异常=无 alerts；待签与等人都进 alerts；含 merge 提示', async () => {
    const db = await memDb();
    await setSetting(db, HEARTBEAT_KEY, new Date().toISOString()); // 新鲜心跳：心跳自检不添行，保住「无异常=无 alerts」前提
    expect((await pmReport(db)).hasAlerts).toBe(false);
    const t1 = await createTask(db, '任务A', '验收');
    await patchTask(db, t1.id, { status: 'awaiting_merge' });
    const t2 = await createTask(db, '任务B', '验收');
    await patchTask(db, t2.id, { status: 'awaiting_human' }); // 手搭流程停下等人
    const rep = await pmReport(db);
    expect(rep.hasAlerts).toBe(true);
    expect(rep.alerts.some(a => a.includes('[待签]') && a.includes('hardesk merge'))).toBe(true);
    expect(rep.alerts.some(a => a.includes('[等人]') && a.includes(t2.id.slice(0, 8)))).toBe(true);
    await db.close();
  });

  it('署名恒 hardesk（PM 署名随 PM 工位退役）', async () => {
    const db = await memDb();
    expect((await pmReport(db)).header).toBe('hardesk 汇报');
    await db.close();
  });
});

describe('pmReport 循环心跳行（loop_heartbeat 计龄，读 loop.ts 同源）', () => {
  const NOW = Date.parse('2026-11-10T12:00:00.000Z'); // now 注入：不碰真实时钟
  const setHeartbeat = async (db: DB, ageMs: number) => { await setSetting(db, HEARTBEAT_KEY, new Date(NOW - ageMs).toISOString()); };

  it('无心跳记录：alerts 开头插 [循环] 未在跑', async () => {
    const db = await memDb();
    const rep = await pmReport(db, NOW);
    expect(rep.alerts[0]).toBe('[循环] 未在跑');
    await db.close();
  });

  it('心跳新鲜（1 分钟前）：不加心跳行，alerts 与裸状态一致', async () => {
    const db = await memDb();
    await setHeartbeat(db, 60_000);
    const rep = await pmReport(db, NOW);
    expect(rep.alerts.some(a => a.includes('[循环]'))).toBe(false);
    expect(rep.hasAlerts).toBe(false);
    await db.close();
  });

  it('心跳超 6 分钟（7 分钟前）：开头插 [循环] 心跳 7 分钟前（可疑冻结），既有告警原序其后', async () => {
    const db = await memDb();
    await setHeartbeat(db, 7 * 60_000);
    const t = await createTask(db, '任务C', '验收');
    await patchTask(db, t.id, { status: 'awaiting_merge' }); // 造一条既有告警，验心跳行占首不扰后
    const rep = await pmReport(db, NOW);
    expect(rep.alerts[0]).toBe('[循环] 心跳 7 分钟前（可疑冻结）');
    expect(rep.alerts[1]).toContain('[待签]');
    await db.close();
  });

  it('边界：恰 6 分钟不报（严格大于才报）', async () => {
    const db = await memDb();
    await setHeartbeat(db, 6 * 60_000);
    const rep = await pmReport(db, NOW);
    expect(rep.alerts.some(a => a.includes('[循环]'))).toBe(false);
    await db.close();
  });
});

describe('tasksBoardLines（tasks 命令看板：平铺一行一单）', () => {
  // created_at 同毫秒会并列：测试里强制互异，钉死顺序断言
  const setCreated = async (db: DB, id: string, at: string) => { await patchTask(db, id, { created_at: at }); };

  it('按 created_at 原序平铺；闸列只认自检/复跑', async () => {
    const db = await memDb();
    const t1 = await createTask(db, '普通任务标题', '验收');
    const t2 = await createTask(db, '带门禁任务', '验收');
    await recordGate(db, t2.id, 'self_check', true);
    await recordGate(db, t2.id, 'rerun', true);
    await setCreated(db, t1.id, '2026-10-22T11:00:00.000Z');
    await setCreated(db, t2.id, '2026-10-22T11:00:01.000Z');
    const lines = await tasksBoardLines(db);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(`${t1.id.slice(0, 8)}  ${'intake'.padEnd(14)} 闸[自· 复·]  普通任务标题`);
    expect(lines[1]).toBe(`${t2.id.slice(0, 8)}  ${'intake'.padEnd(14)} 闸[自✓ 复✓]  带门禁任务`);
    await db.close();
  });
});

describe('projectSummary（ask 的通用上下文）', () => {
  it('进行中任务逐行列出（状态+闸+标题），终态只报计数', async () => {
    const db = await memDb();
    const live = await createTask(db, '在途单', '验收');
    await transitionTask(db, live.id, 'planning');
    await transitionTask(db, live.id, 'implementing');
    const done = await createTask(db, '完单', '验收');
    await patchTask(db, done.id, { status: 'merged' });
    const s = await projectSummary(db);
    expect(s).toContain('进行中任务 1');
    expect(s).toContain('在途单');
    expect(s).toContain('implementing');
    expect(s).not.toContain('完单');
    expect(s).toContain('已收官 1');
    await db.close();
  });
});

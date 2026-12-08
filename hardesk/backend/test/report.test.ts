// 汇报线（军团化 M4）测试：pmReport 异常聚合与 PM 署名 / pmBoard 父子单缩进看板。
import { describe, it, expect, afterAll } from 'vitest';
import { openDb, DB, setSetting, syncAgentCards, defaultAgentCards } from '../db.js';
import { createTask, transitionTask, escalateTask, recordGate } from '../engine.js';
import { HEARTBEAT_KEY } from '../loop.js';
import { pmReport, pmBoard, legionRoster, tasksBoardLines } from '../report.js';
import { shutdownPool } from '../db/pg.js';

afterAll(async () => { await shutdownPool(); });

async function memDb(): Promise<DB> {
  return openDb(':memory:');
}

describe('pmReport（异常即报层）', () => {
  it('无异常=无 alerts；升级+待签都进 alerts；含 merge 提示', async () => {
    const db = await memDb();
    await setSetting(db, HEARTBEAT_KEY, new Date().toISOString()); // 新鲜心跳：心跳自检不添行，保住「无异常=无 alerts」前提
    expect((await pmReport(db)).hasAlerts).toBe(false);
    const t1 = await createTask(db, '任务A', '验收');
    await transitionTask(db, t1.id, 'planning'); // 状态机合法轨：intake→planning→escalated
    await escalateTask(db, t1.id, 'P1', '评审连续打回\n需要人裁');
    const t2 = await createTask(db, '任务B', '验收');
    await db.sql`UPDATE tasks SET status = ${'reviewing'} WHERE id = ${t2.id}`;
    await transitionTask(db, t2.id, 'awaiting_merge');
    const rep = await pmReport(db);
    expect(rep.hasAlerts).toBe(true);
    expect(rep.alerts.some(a => a.includes('[升级P1]') && a.includes(t1.id.slice(0, 8)))).toBe(true);
    expect(rep.alerts.some(a => a.includes('[待签]') && a.includes('hardesk merge'))).toBe(true);
    await db.close();
  });

  it('PM 署名：声明 pm 卡=PM 名署名，未声明=旱dock 署名', async () => {
    const db = await memDb();
    expect((await pmReport(db)).header).toBe('hardesk 汇报');
    await syncAgentCards(db, [{ slug: 'pm-01', name: '项目大脑', role: 'pm', modelRef: 'glm-5.3' }]);
    expect((await pmReport(db, 'pm-01')).header).toBe('PM「项目大脑」汇报');
    await db.close();
  });
});

describe('pmReport 循环心跳行（loop_heartbeat 计龄，读 loop.ts 同源）', () => {
  const NOW = Date.parse('2026-11-10T12:00:00.000Z'); // now 注入：不碰真实时钟
  const setHeartbeat = async (db: DB, ageMs: number) => { await setSetting(db, HEARTBEAT_KEY, new Date(NOW - ageMs).toISOString()); };

  it('无心跳记录：alerts 开头插 [循环] 未在跑', async () => {
    const db = await memDb();
    const rep = await pmReport(db, undefined, NOW);
    expect(rep.alerts[0]).toBe('[循环] 未在跑');
    await db.close();
  });

  it('心跳新鲜（1 分钟前）：不加心跳行，alerts 与裸状态一致', async () => {
    const db = await memDb();
    await setHeartbeat(db, 60_000);
    const rep = await pmReport(db, undefined, NOW);
    expect(rep.alerts.some(a => a.includes('[循环]'))).toBe(false);
    expect(rep.hasAlerts).toBe(false);
    await db.close();
  });

  it('心跳超 6 分钟（7 分钟前）：开头插 [循环] 心跳 7 分钟前（可疑冻结），既有告警原序其后', async () => {
    const db = await memDb();
    await setHeartbeat(db, 7 * 60_000);
    const t = await createTask(db, '任务C', '验收');
    await db.sql`UPDATE tasks SET status = ${'reviewing'} WHERE id = ${t.id}`;
    await transitionTask(db, t.id, 'awaiting_merge'); // 造一条既有告警，验心跳行占首不扰后
    const rep = await pmReport(db, undefined, NOW);
    expect(rep.alerts[0]).toBe('[循环] 心跳 7 分钟前（可疑冻结）');
    expect(rep.alerts[1]).toContain('[待签]');
    await db.close();
  });

  it('边界：恰 6 分钟不报（严格大于才报）', async () => {
    const db = await memDb();
    await setHeartbeat(db, 6 * 60_000);
    const rep = await pmReport(db, undefined, NOW);
    expect(rep.alerts.some(a => a.includes('[循环]'))).toBe(false);
    await db.close();
  });
});

describe('pmBoard（ask 上下文看板）', () => {
  it('父子单缩进展示', async () => {
    const db = await memDb();
    const parent = await createTask(db, '父单大任务', '粗验收');
    await db.sql`UPDATE tasks SET status = ${'blocked'} WHERE id = ${parent.id}`; // 父单容器
    const kid = await createTask(db, '子单A', '验收A', parent.id);
    const board = await pmBoard(db);
    expect(board).toContain('父单大任务');
    expect(board).toContain(`└ ${kid.id.slice(0, 8)}`);
    await db.close();
  });

  it('军团阵容段：声明全量（默认三卡+pm）每卡一行，末尾跟绑定行；不再声明的卡被清（M12 生命周期）', async () => {
    const db = await memDb();
    const seeded = defaultAgentCards(); // 模型档随 env，断言用种子卡真实值（不硬编码模型名）
    await syncAgentCards(db, []); // 表空无声明 → 种默认三卡一次
    await syncAgentCards(db, [
      ...seeded,
      { slug: 'pm', name: '项目大脑', role: 'pm', modelRef: 'glm-5.3' },
    ]);
    const board = await pmBoard(db);
    expect(board).toContain('军团阵容：');
    for (const c of seeded) expect(board).toContain(`${c.slug}(${c.role}/${c.modelRef}/active)`);
    expect(board).toContain('pm(pm/glm-5.3/active)'); // pm 卡行：slug(role/model_ref/status)
    await db.close();
  });

  it('工作流绑定行：传 wf 显三工位绑定链，不传显(默认链)', async () => {
    const db = await memDb();
    await syncAgentCards(db, []); // 种子三卡，阵容段非空
    const bound = await pmBoard(db, { planner: 'p-a', implementer: 'i-a', reviewer: 'r-a' });
    expect(bound).toContain('工作流绑定：p-a→i-a→r-a');
    expect(bound).not.toContain('(默认链)');
    const bare = await pmBoard(db);
    expect(bare).toContain('工作流绑定：(默认链)');
    expect(bare.trimEnd().endsWith('(默认链)')).toBe(true); // 绑定行收尾=阵容段在看板末尾
    await db.close();
  });
});

describe('tasksBoardLines（tasks 命令看板：父子单缩进）', () => {
  // created_at 同毫秒会并列：测试里强制互异，钉死顺序断言
  const setCreated = async (db: DB, id: string, at: string) => { await db.sql`UPDATE tasks SET created_at = ${at} WHERE id = ${id}`; };

  it('子单紧随父单下方带 └ 缩进，夹在中间的根单不吸子单、根单间保持原序', async () => {
    const db = await memDb();
    const u1 = await createTask(db, '独立单一', '验收');
    const p = await createTask(db, '父单大任务', '粗验收');
    const k2 = await createTask(db, '子单B', '验收B', p.id);
    const u2 = await createTask(db, '独立单二', '验收');
    const k1 = await createTask(db, '子单A', '验收A', p.id);
    // created_at 交错：旧平铺序=u1,p,k2,u2,k1 —— 看板必须聚成 u1,p,└k2,└k1,u2（根单原序+子单归堆+子单按创建序）
    await setCreated(db, u1.id, '2026-10-22T10:00:00.000Z');
    await setCreated(db, p.id, '2026-10-22T10:00:01.000Z');
    await setCreated(db, k2.id, '2026-10-22T10:00:02.000Z');
    await setCreated(db, u2.id, '2026-10-22T10:00:03.000Z');
    await setCreated(db, k1.id, '2026-10-22T10:00:04.000Z');
    const lines = await tasksBoardLines(db);
    expect(lines).toHaveLength(5);
    expect(lines[0].startsWith(u1.id.slice(0, 8))).toBe(true); // 根单原序首位
    expect(lines[1].startsWith(p.id.slice(0, 8))).toBe(true);
    expect(lines[2]).toBe(`  └ ${k2.id.slice(0, 8)}  ${'intake'.padEnd(14)} 闸[自· 评· 复·]  子单B`); // 子单=缩进前缀+原行格式
    expect(lines[3]).toMatch(/^ {2}└ /);
    expect(lines[3].startsWith(`  └ ${k1.id.slice(0, 8)}`, 0)).toBe(true); // 子单A 紧随子单B
    expect(lines[4].startsWith(u2.id.slice(0, 8))).toBe(true); // 独立单二不被吸走、仍在根单原序位
    await db.close();
  });

  it('无父子：普通任务行与旧版格式逐字节一致（无门禁· 与门禁✓）', async () => {
    const db = await memDb();
    const t1 = await createTask(db, '普通任务标题', '验收');
    const t2 = await createTask(db, '带门禁任务', '验收');
    await recordGate(db, t2.id, 'self_check', true);
    await recordGate(db, t2.id, 'review', true);
    await recordGate(db, t2.id, 'rerun', true);
    await setCreated(db, t1.id, '2026-10-22T11:00:00.000Z');
    await setCreated(db, t2.id, '2026-10-22T11:00:01.000Z');
    const lines = await tasksBoardLines(db);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(`${t1.id.slice(0, 8)}  ${'intake'.padEnd(14)} 闸[自· 评· 复·]  普通任务标题`);
    expect(lines[1]).toBe(`${t2.id.slice(0, 8)}  ${'intake'.padEnd(14)} 闸[自✓ 评✓ 复✓]  带门禁任务`);
    await db.close();
  });

  it('孤儿子单（父单引用悬空）：不丢行、平铺根位无缩进', async () => {
    const db = await memDb();
    const t = await createTask(db, '孤儿子单', '验收');
    await db.sql`UPDATE tasks SET parent_task_id = ${'00000000-dead-beef-0000-000000000000'} WHERE id = ${t.id}`;
    const lines = await tasksBoardLines(db);
    expect(lines).toHaveLength(1);
    expect(lines[0].startsWith(t.id.slice(0, 8))).toBe(true);
    expect(lines[0]).not.toContain('└');
    await db.close();
  });

  it('环脏数据（A↔B 互指父）：不无限递归、不丢行，先遘者平铺、后者按其声明降级为其子', async () => {
    const db = await memDb();
    const a = await createTask(db, '环A', '验收');
    const b = await createTask(db, '环B', '验收');
    await db.sql`UPDATE tasks SET parent_task_id = ${b.id} WHERE id = ${a.id}`;
    await db.sql`UPDATE tasks SET parent_task_id = ${a.id} WHERE id = ${b.id}`;
    await setCreated(db, a.id, '2026-10-22T12:00:00.000Z');
    await setCreated(db, b.id, '2026-10-22T12:00:01.000Z');
    const lines = await tasksBoardLines(db);
    expect(lines).toHaveLength(2); // 各渲染一次，不丢行也不无限递归
    expect(lines[0].startsWith(a.id.slice(0, 8))).toBe(true);
    expect(lines[0]).not.toContain('└');
    expect(lines[1].startsWith(`  └ ${b.id.slice(0, 8)}`)).toBe(true); // 降级：B 声明父=A，按子单缩进展示
    await db.close();
  });
});

describe('legionRoster（digest 军团阵容段）', () => {
  it('独立段：标题+每卡一行（卡名+slug+档位）+工作流绑定行；与既有段落无耦合', async () => {
    const db = await memDb();
    const seeded = defaultAgentCards(); // 种默认三卡（env 档）
    await syncAgentCards(db, [
      ...seeded,
      { slug: 'pm', name: '项目大脑', role: 'pm', modelRef: 'glm-5.3' },
    ]);
    const s = await legionRoster(db, { planner: 'planner', implementer: 'implementer', reviewer: 'reviewer' });
    const lines = s.split('\n');
    expect(lines[0]).toBe('军团阵容：'); // 独立段标题（grep 锚点）
    for (const c of seeded) expect(s).toContain(`${c.name}[${c.slug}](${c.role}/${c.modelRef}/active)`);
    expect(s).toContain('项目大脑[pm](pm/glm-5.3/active)'); // 声明卡同格式
    expect(s).toContain('工作流绑定：planner→implementer→reviewer'); // 显 wf=绑定链
    expect(s).not.toContain('(默认链)');
    expect(s.trimEnd().endsWith('planner→implementer→reviewer')).toBe(true); // 绑定行收尾
    expect(s).not.toContain('近24h'); // 不夹带日报其他段落内容
    await db.close();
  });

  it('未传 wf=工作流绑定(默认链)兜底', async () => {
    const db = await memDb();
    await syncAgentCards(db, []); // 种子三卡，阵容段非空
    const s = await legionRoster(db);
    expect(s).toContain('工作流绑定：(默认链)');
    await db.close();
  });

  it('空注册表=（无卡）兜底，不报错不残缺', async () => {
    const db = await memDb();
    await db.sql`DELETE FROM agents`; // 清仓（绕过表空自动种默认卡）
    const s = await legionRoster(db, { planner: 'p-a', implementer: 'i-a', reviewer: 'r-a' });
    expect(s).toContain('军团阵容：');
    expect(s).toContain('  （无卡）');
    expect(s).toContain('工作流绑定：p-a→i-a→r-a'); // 空仓仍给绑定链
    expect(s.split('\n')).toHaveLength(3); // 标题+兜底+绑定行，无残缺行
    await db.close();
  });
});

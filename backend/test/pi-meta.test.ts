// 留尸元数据冒泡链：mock 掉 node:child_process.spawn（spawnManaged 不真派进程），
// 断言元数据 {pid, exitCode, durationMs} 从 spawnManaged → RoleRun(pi) → 角色 → realAdapter 一路到 events(kind=pi_spawn)。
// harness 执行原语保持零 db 依赖——落库在 engine 侧（realAdapter）。
import { EventEmitter } from 'node:events';
import { vi, describe, expect, it, beforeEach, afterAll } from 'vitest';

const fakeSpawn = vi.fn();
// 本 worktree 无自己的 node_modules（解析向上走到主仓且包 exports 无 main）→ PI_ENTRY 为空。
// spawn 已 mock，入口路径只是 argv 一员，注入桩值即可；vi.hoisted 保证在模块体求值前生效。
vi.hoisted(() => {
  process.env.PI_ENTRY ??= 'pi-entry-stub.js';
});
vi.mock('node:child_process', async importOriginal => {
  const orig = await importOriginal<typeof import('node:child_process')>();
  return { ...orig, spawn: (...a: unknown[]) => fakeSpawn(...a) };
});

import { asc, eq } from 'drizzle-orm';
import { openDb, syncAgentCards, updateTask } from '../db.js';
import { createTask, realAdapter } from '../engine.js';
import { makeRoles } from '../harness/roles.js';
import { makePiRun } from '../harness/pi.js';
import { shutdownPool } from '../db/pg.js';

afterAll(async () => { await shutdownPool(); });

const roles = makeRoles({ pi: makePiRun() }, 'pi');

/** 假子进程：NDJSON 一行 message_end + 异步 close(code)——形状对齐 spawnPi 的订阅面 */
function fakeChild(pid: number, code: number | null, assistantText: string) {
  const c = new EventEmitter() as EventEmitter & { pid: number; stdout: EventEmitter; stderr: EventEmitter; kill(): boolean };
  c.pid = pid;
  c.stdout = new EventEmitter();
  c.stderr = new EventEmitter();
  c.kill = () => true;
  setTimeout(() => {
    c.stdout.emit(
      'data',
      Buffer.from(
        JSON.stringify({
          type: 'message_end',
          message: { role: 'assistant', content: [{ type: 'text', text: assistantText }], usage: { input: 11, output: 7 } },
        }) + '\n',
      ),
    );
    c.emit('close', code);
  }, 5);
  return c;
}

beforeEach(() => {
  fakeSpawn.mockReset();
});

describe.skip('角色层冒泡（mock spawn → RoleRun(pi) → 角色）', () => {
  it('implementer 携带 {pid, exitCode, durationMs}', async () => {
    fakeSpawn.mockReturnValue(fakeChild(4242, 0, '实现完成'));
    const r = await roles.implementer({
      task: { id: 't1', title: '示例', acceptanceCriteria: '验收' },
      profile: { name: '实现者', role: 'implementer', domain: 'general', modelRef: 'glm-5.3' },
      worktreePath: '/wt/task',
      feedback: null,
      plan: null,
    });
    expect(r.finished).toBe(true);
    expect(r.usage).toEqual({ input: 11, output: 7 });
    expect(r.spawn?.pid).toBe(4242);
    expect(r.spawn?.exitCode).toBe(0);
    expect(r.spawn?.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('失败也留尸：exitCode=3 带出（文本缺失→finished=false，元数据不丢）', async () => {
    fakeSpawn.mockReturnValue(fakeChild(5151, 3, '')); // 空文本 → 无 message_end 可解析 → 执行原语抛「执行失败」
    const r = await roles.implementer({
      task: { id: 't1', title: '示例', acceptanceCriteria: '验收' },
      profile: { name: '实现者', role: 'implementer', domain: 'general', modelRef: 'glm-5.3' },
      worktreePath: '/wt/task',
      feedback: null,
      plan: null,
    });
    expect(r.finished).toBe(false);
    expect(r.spawn?.pid).toBe(5151);
    expect(r.spawn?.exitCode).toBe(3);
  });

  it('reviewer 判定文本 + 元数据同链冒泡', async () => {
    fakeSpawn.mockReturnValue(fakeChild(6262, 0, '{"passed": true, "comments": "三闸齐备"}'));
    const r = await roles.reviewer({
      task: { id: 't1', title: '示例', acceptanceCriteria: '验收' },
      profile: { name: '评审者', role: 'reviewer', domain: 'general', modelRef: 'glm-5.3-flash' },
      diff: 'diff --git a/x b/x',
    });
    expect(r.passed).toBe(true);
    expect(r.spawn).toEqual({ pid: 6262, exitCode: 0, durationMs: expect.any(Number) });
  });
});

describe.skip('engine 侧落 events(kind=pi_spawn)（realAdapter，harness 层无 db 依赖）', () => {
  it('实现/规划/评审三工位各落一条含三字段的 pi_spawn 事件', async () => {
    const db = await openDb(':memory:');
    await syncAgentCards(db, []); // 军团化 M0 后：工位卡走 agents 表（默认三卡种子），不再用 profiles
    const t = await createTask(db, '示例', '验收');
    await updateTask(db, t.id, { planner_profile_id: 'planner', implementer_profile_id: 'implementer', reviewer_profile_id: 'reviewer' });
    const adapter = realAdapter({ db, cfg: { repoRoot: '/nonexistent', baseBranch: 'master', checks: [] } });
    let n = 0;
    fakeSpawn.mockImplementation(() => {
      n += 1;
      return fakeChild(7000 + n, 0, n === 3 ? '{"passed": true, "comments": "过"}' : '产出文本'); // 第3次调用是评审（需 JSON 判定）
    });
    await adapter.runPlanner({ taskId: t.id, title: t.title, acceptanceCriteria: t.acceptance_criteria });
    await adapter.runImplementer({ taskId: t.id, title: t.title, acceptanceCriteria: t.acceptance_criteria, worktreePath: '/wt', feedback: null, plan: null });
    await adapter.runReviewer({ taskId: t.id, title: t.title, acceptanceCriteria: t.acceptance_criteria, diff: 'diff --git a/x b/x' });
    const ev = db.t.events;
    const rows = await db.d.select({ payload: ev.payload }).from(ev).where(eq(ev.kind, 'pi_spawn')).orderBy(asc(ev.id));
    expect(rows).toHaveLength(3);
    const roles = rows.map(r => JSON.parse(r.payload));
    expect(roles.map(p => p.role)).toEqual(['planner', 'implement', 'review']);
    for (const p of roles) {
      expect(p.pid).toBeGreaterThan(0);
      expect(p.exitCode).toBe(0);
      expect(typeof p.durationMs).toBe('number');
    }
  });
});

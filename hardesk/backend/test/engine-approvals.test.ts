// 引擎侧人工决策审计（auth 拍板第一刀批 3 引擎件）：resolveDecompose / transitionTask / resolveNovel /
// mergeAndCloseAsync / retryTaskMerge 带 actor（HumanActor=稳定用户 ID+项目）时，实举动作落
// events kind='human_decision' 审计行——与自动闸（gate_result/state_change auto:true）分流，不冒充闸。
// 拆解裁决单事务原子写入 + 任务行 FOR UPDATE 并发串行化。全部走公开接口（engine 公开函数 + 既有
// db 公开工具）；连接面=测试既有 ：memory: 临时 schema + 本机 git 临时仓——无新持久外部连接。
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { openDb, insertEvent, listEvents, type DB } from '../db.js';
import { createTask, transitionTask, escalateTask, resolveDecompose, resolveNovel, mergeAndCloseAsync, retryTaskMerge, recordHumanDecision, type HumanActor } from '../engine.js';
import { shutdownPool, pgLeaseStats } from '../db/pg.js';
import type { RepoConfig } from '../worktree.js';

const exec = promisify(execFile);
const tempRepos: string[] = [];
const tmps: string[] = [];

afterEach(() => {
  void tempRepos.splice(0);
  for (const t of tmps.splice(0)) { try { rmSync(t, { recursive: true, force: true }); } catch { /* 容忍 */ } }
});
afterAll(async () => { await shutdownPool(); });

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const actorOf = (db: DB, userId = 'user-stable-1'): HumanActor => ({ userId, project: db.schema });

/** 人工决策审计行读取（kind 不在 EventRow 联合类型内——raw SQL 读，不与 listEvents 的 kind 比对） */
async function decisionsOf(db: DB, taskId: string): Promise<Record<string, unknown>[]> {
  const rows = (await db.sql`SELECT payload FROM events WHERE task_id = ${taskId} AND kind = 'human_decision' ORDER BY id`) as unknown as { payload: string }[];
  return rows.map(r => JSON.parse(r.payload) as Record<string, unknown>);
}

/** 拆解草案直落档 + 父单进 awaiting_decompose（照 engine.test.ts 的公开接口惯例） */
async function awaitingDecomposeWithDraft(db: DB, subtasks: { title: string; acceptanceCriteria: string }[], fit?: 'novel'): Promise<string> {
  const parent = await createTask(db, '大任务', '粗验收');
  await insertEvent(db, parent.id, 'decompose_draft', { ...(fit ? { fit } : {}), reason: '草案', subtasks });
  await transitionTask(db, parent.id, 'planning'); // intake→planning
  await transitionTask(db, parent.id, 'awaiting_decompose');
  return parent.id;
}

// —— 拆解裁决：审计行 + 事务原子 + 并发串行化 ————————————————————————————————

describe('resolveDecompose：人工裁决审计 + 单事务原子 + 并发串行化', () => {
  it('approve 带 actor：human_decision 审计行（动作+稳定身份+子单实举）落档；子单/父单/gate_result 既有行为不漂', async () => {
    const db = await openDb(':memory:');
    const id = await awaitingDecomposeWithDraft(db, [
      { title: '子A', acceptanceCriteria: '验收A' },
      { title: '子B', acceptanceCriteria: '验收B' },
    ]);
    const res = await resolveDecompose(db, id, 'approve', undefined, undefined, actorOf(db));
    expect(res.outcome).toBe('approved');
    expect(res.children).toHaveLength(2);
    const p = (await db.sql`SELECT status FROM tasks WHERE id = ${id}`)[0] as any;
    expect(p.status).toBe('blocked');
    // 既有闸留痕不动（自动化闸语义保持——审计另立一行，不冒充闸）
    expect((await listEvents(db, id)).some(e => e.kind === 'gate_result' && String((e.payload as any).gate) === 'decompose_review')).toBe(true);
    const rows = await decisionsOf(db, id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'decompose_approve', userId: 'user-stable-1', project: db.schema });
    expect(rows[0].children).toEqual(res.children); // 实举效果（子单 id）入档
  });

  it('reject 带 actor：decompose_reject 审计行；升级既有行为不漂', async () => {
    const db = await openDb(':memory:');
    const id = await awaitingDecomposeWithDraft(db, [{ title: '子A', acceptanceCriteria: '验收A' }]);
    const res = await resolveDecompose(db, id, 'reject', undefined, undefined, actorOf(db, 'user-2'));
    expect(res.outcome).toBe('rejected');
    const p = (await db.sql`SELECT status FROM tasks WHERE id = ${id}`)[0] as any;
    expect(p.status).toBe('escalated');
    expect((await db.sql`SELECT COUNT(*)::int AS c FROM tasks WHERE parent_task_id = ${id}`)[0] as any).toMatchObject({ c: 0 });
    const rows = await decisionsOf(db, id);
    expect(rows).toEqual([{ action: 'decompose_reject', userId: 'user-2', project: db.schema }]);
  });

  it('不带 actor（CLI 本机轨/存量调用）：行为零变化、零 human_decision 行（不伪造 local 身份）', async () => {
    const db = await openDb(':memory:');
    const id = await awaitingDecomposeWithDraft(db, [{ title: '子A', acceptanceCriteria: '验收A' }]);
    const res = await resolveDecompose(db, id, 'approve'); // 老签名照常
    expect(res.outcome).toBe('approved');
    const p = (await db.sql`SELECT status FROM tasks WHERE id = ${id}`)[0] as any;
    expect(p.status).toBe('blocked');
    expect(await decisionsOf(db, id)).toHaveLength(0);
  });

  it('并发裁决串行化+原子：approve×reject 同单并发——恰一胜出、败者零残笔、审计恰一行', async () => {
    const db = await openDb(':memory:');
    const id = await awaitingDecomposeWithDraft(db, [
      { title: '子A', acceptanceCriteria: '验收A' },
      { title: '子B', acceptanceCriteria: '验收B' },
    ]);
    const settled = await Promise.allSettled([
      resolveDecompose(db, id, 'approve', undefined, undefined, actorOf(db)),
      resolveDecompose(db, id, 'reject', undefined, undefined, actorOf(db, 'user-2')),
    ]);
    expect(settled.filter(r => r.status === 'fulfilled')).toHaveLength(1); // 先到先决，恰一胜出
    const loser = settled.find(r => r.status === 'rejected') as PromiseRejectedResult;
    expect(String((loser.reason as Error).message)).toMatch(/仅「等拆解」态可裁决/); // 后到者=幂等守卫人话拒
    const winner = (settled.find(r => r.status === 'fulfilled') as PromiseFulfilledResult<Awaited<ReturnType<typeof resolveDecompose>>>).value;
    const p = (await db.sql`SELECT status FROM tasks WHERE id = ${id}`)[0] as any;
    const kids = (await db.sql`SELECT id FROM tasks WHERE parent_task_id = ${id}`) as unknown as { id: string }[];
    const rows = await decisionsOf(db, id);
    expect(rows).toHaveLength(1); // 恰一行人工审计（胜者）；败者整笔回滚零残笔
    if (winner.outcome === 'approved') {
      expect(p.status).toBe('blocked');
      expect(kids).toHaveLength(winner.children.length); // 子单与放行一致——无双份子单、无双份升级
      expect(rows[0]).toMatchObject({ action: 'decompose_approve', userId: 'user-stable-1' });
    } else {
      expect(p.status).toBe('escalated');
      expect(kids).toHaveLength(0);
      expect(rows[0]).toMatchObject({ action: 'decompose_reject', userId: 'user-2' });
    }
    await sleep(60);
    expect(pgLeaseStats().byPool[db.schema]?.active ?? 0).toBe(0); // 事务 checkout 全配对归还（无嵌套 checkout 卡死）
  }, 30_000);
});

// —— 人工状态迁移（resume/revert/abandon 等）审计 ————————————————————————————

describe('transitionTask：带 actor 的人工迁移记状态审计（resume 轨）', () => {
  it('resume 形态：escalated→implementing 记 transition 审计行（from/to/note）；拍内无 actor 迁移零新行', async () => {
    const db = await openDb(':memory:');
    const t = await createTask(db, '升级单', '验收');
    await transitionTask(db, t.id, 'planning'); // intake→planning（intake→escalated 非法迁移）
    await escalateTask(db, t.id, 'P1', '评审不收敛'); // 公开接口置升级态
    const r = await transitionTask(db, t.id, 'implementing', '定向重做：只补 X', actorOf(db));
    expect(r.status).toBe('implementing');
    const rows = await decisionsOf(db, t.id);
    expect(rows).toEqual([{ action: 'transition', userId: 'user-stable-1', project: db.schema, from: 'escalated', to: 'implementing', note: '定向重做：只补 X' }]);
    const before = await decisionsOf(db, t.id);
    await transitionTask(db, t.id, 'reviewing'); // 引擎拍内/无 actor 调用——零新行（与自动闸分流）
    expect(await decisionsOf(db, t.id)).toHaveLength(before.length);
  });

  it('守卫拒（非法迁移）不记审计：实迁成功才记', async () => {
    const db = await openDb(':memory:');
    const t = await createTask(db, '进件单', '验收'); // intake
    await expect(transitionTask(db, t.id, 'merged', undefined, actorOf(db))).rejects.toThrow(/不允许的迁移|终态/);
    expect(await decisionsOf(db, t.id)).toHaveLength(0);
  });
});

// —— novel 处置审计（trivial extra）———————————————————————————————————

describe('resolveNovel：三处置各记实举审计行', () => {
  function novelRepo(): string {
    const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-approvals-'));
    tmps.push(repo);
    mkdirSync(path.join(repo, 'workflows'), { recursive: true });
    const doc = {
      name: 'copy', description: '测试线',
      nodes: [{ name: '进件', type: 'hardesk.station.intake', typeVersion: 1, position: [0, 0], parameters: {} }],
      connections: {},
    };
    writeFileSync(path.join(repo, 'workflows', 'copy.json'), JSON.stringify(doc));
    return repo;
  }
  async function seedNovel(db: DB): Promise<string> {
    const t = await createTask(db, '搭视频剪辑阵列', '验收');
    await insertEvent(db, t.id, 'decompose_draft', { fit: 'novel', reason: '清单内无适配', subtasks: [] });
    await transitionTask(db, t.id, 'planning');
    await transitionTask(db, t.id, 'awaiting_decompose');
    return t.id;
  }

  it('route：novel_route 行带 workflow；assemble：novel_assemble 行带编排官单 id；discard：novel_discard 行', async () => {
    const repo = novelRepo();
    const db = await openDb(':memory:');
    const t1 = await seedNovel(db);
    const r1 = await resolveNovel(db, t1, { kind: 'route', workflow: 'copy' }, repo, actorOf(db, 'user-r'));
    expect(r1.outcome).toBe('routed');
    expect(await decisionsOf(db, t1)).toEqual([{ action: 'novel_route', userId: 'user-r', project: db.schema, workflow: 'copy' }]);

    const t2 = await seedNovel(db);
    const r2 = await resolveNovel(db, t2, { kind: 'assemble' }, repo, actorOf(db, 'user-a'));
    expect(r2.outcome).toBe('assembling');
    expect(await decisionsOf(db, t2)).toEqual([{ action: 'novel_assemble', userId: 'user-a', project: db.schema, childTaskId: r2.childTaskId }]);

    const t3 = await seedNovel(db);
    const r3 = await resolveNovel(db, t3, { kind: 'discard' }, repo, actorOf(db, 'user-d'));
    expect(r3.outcome).toBe('discarded');
    expect((await db.sql`SELECT status FROM tasks WHERE id = ${t3}`)[0] as any).toMatchObject({ status: 'abandoned' });
    expect(await decisionsOf(db, t3)).toEqual([{ action: 'novel_discard', userId: 'user-d', project: db.schema }]);

    const t4 = await seedNovel(db);
    await resolveNovel(db, t4, { kind: 'discard' }, repo); // 无 actor=零新行
    expect(await decisionsOf(db, t4)).toHaveLength(0);
  });
});

// —— 合并轨审计（真 git 临时仓；失败不写成功）———————————————————————————————

function cfgOf(repo: string): RepoConfig {
  return { repoRoot: repo, baseBranch: 'master', checks: [] };
}

async function makeSignRepo(branch: string): Promise<{ repo: string }> {
  const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-approvals-sign-'));
  tempRepos.push(repo);
  const run = (args: string[]) => exec('git', args, { cwd: repo });
  await run(['init', '-b', 'master']);
  await run(['config', 'user.email', 't@t']);
  await run(['config', 'user.name', 't']);
  await run(['config', 'core.autocrlf', 'false']); // 行尾行为钉死（merge-close.test.ts 同律）
  writeFileSync(path.join(repo, 'roles.ts'), 'export const ROLES = ["pm"];\n');
  await run(['add', '-A']);
  await run(['commit', '-m', 'base']);
  await run(['checkout', '-b', branch]);
  writeFileSync(path.join(repo, 'roles.ts'), 'export const ROLES = ["pm"];\nexport const SELF_HEAL = 1;\n');
  await run(['add', '-A']);
  await run(['commit', '-m', 'task work']);
  await run(['checkout', 'master']);
  return { repo };
}

/** 任务直落 awaiting_merge + 三闸全绿（绕过引擎推进，只测合并闭环；merge-close.test.ts 同款） */
async function greenAwaitingMerge(db: DB, taskId: string): Promise<void> {
  await db.sql`UPDATE tasks SET status='awaiting_merge' WHERE id = ${taskId}`;
  for (const gate of ['self_check', 'rerun', 'review']) {
    await insertEvent(db, taskId, 'gate_result', { gate, passed: true, detail: '绿' });
  }
}

describe('mergeAndCloseAsync / retryTaskMerge：签字审计（实合成功才记，不双计）', () => {
  beforeAll(() => { process.env.HARDESK_MERGE_RETRY_DELAY_MS = '0'; });
  afterAll(() => { delete process.env.HARDESK_MERGE_RETRY_DELAY_MS; });

  it('签字带 actor：merge_sign 行含 mergeCommit；无 actor：零新行', async () => {
    const db = await openDb(':memory:');
    const t1 = await createTask(db, '签字单A', '验收');
    const { repo: repo1 } = await makeSignRepo(`hardesk/${t1.id.slice(0, 8)}`);
    await greenAwaitingMerge(db, t1.id);
    const r1 = await mergeAndCloseAsync(db, cfgOf(repo1), t1.id, actorOf(db));
    expect(r1.mergeCommit).toBeTruthy();
    expect((await db.sql`SELECT status FROM tasks WHERE id = ${t1.id}`)[0] as any).toMatchObject({ status: 'merged' });
    expect(await decisionsOf(db, t1.id)).toEqual([
      { action: 'merge_sign', userId: 'user-stable-1', project: db.schema, mergeCommit: r1.mergeCommit },
    ]);

    const t2 = await createTask(db, '签字单B', '验收');
    const { repo: repo2 } = await makeSignRepo(`hardesk/${t2.id.slice(0, 8)}`);
    await greenAwaitingMerge(db, t2.id);
    await mergeAndCloseAsync(db, cfgOf(repo2), t2.id); // CLI/存量轨
    expect(await decisionsOf(db, t2.id)).toHaveLength(0);
  }, 60_000);

  it('合并失败（环境故障烧满预算升 P2）：不落 merge_sign——未完成的合并不写成成功', async () => {
    const db = await openDb(':memory:');
    const t = await createTask(db, '脏树签字单', '验收');
    const { repo } = await makeSignRepo(`hardesk/${t.id.slice(0, 8)}`);
    await greenAwaitingMerge(db, t.id);
    writeFileSync(path.join(repo, 'roles.ts'), 'export const ROLES = ["pm"];\nexport const LOCAL_EDIT = 1;\n'); // 主树真脏
    await expect(mergeAndCloseAsync(db, cfgOf(repo), t.id, actorOf(db))).rejects.toThrow(/主工作树有未提交改动/);
    const task = (await db.sql`SELECT status FROM tasks WHERE id = ${t.id}`)[0] as any;
    expect(task.status).toBe('escalated'); // 既有升级轨不动
    expect(await decisionsOf(db, t.id)).toHaveLength(0); // 失败不记成功
  }, 60_000);

  it('retryTaskMerge 带 actor：恰一行 retry_merge（不与 merge_sign 双计），实合成功后记', async () => {
    const db = await openDb(':memory:');
    const t = await createTask(db, '重试签字单', '验收');
    const { repo } = await makeSignRepo(`hardesk/${t.id.slice(0, 8)}`);
    await greenAwaitingMerge(db, t.id);
    writeFileSync(path.join(repo, 'roles.ts'), 'export const ROLES = ["pm"];\nexport const LOCAL_EDIT = 1;\n');
    await expect(mergeAndCloseAsync(db, cfgOf(repo), t.id)).rejects.toThrow(); // 烧满预算 → escalated
    await exec('git', ['checkout', '--', 'roles.ts'], { cwd: repo }); // 环境复原（人处置）
    const { mergeCommit } = await retryTaskMerge(db, cfgOf(repo), t.id, actorOf(db, 'user-retry'));
    expect(mergeCommit).toBeTruthy();
    expect((await db.sql`SELECT status FROM tasks WHERE id = ${t.id}`)[0] as any).toMatchObject({ status: 'merged' });
    expect(await decisionsOf(db, t.id)).toEqual([
      { action: 'retry_merge', userId: 'user-retry', project: db.schema, mergeCommit },
    ]); // 一次人审动作一行——内层 merge 不双计 merge_sign
  }, 60_000);
});

// —— recordHumanDecision primitive（供 resume 等其余人工动词复用）——————————————

describe('recordHumanDecision：审计 primitive 合同', () => {
  it('动作+稳定身份+detail 摊平入档；legion 级（task_id=legion）可落', async () => {
    const db = await openDb(':memory:');
    await recordHumanDecision(db, 'legion', 'resume', { userId: 'u9', project: db.schema }, { note: '定向重做' });
    const rows = (await db.sql`SELECT payload FROM events WHERE task_id = 'legion' AND kind = 'human_decision'`) as unknown as { payload: string }[];
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].payload)).toEqual({ action: 'resume', userId: 'u9', project: db.schema, note: '定向重做' });
  });

  it('缺稳定身份=拒（不伪造 local 兜底——HTTP 轨必须传真实会话身份）', async () => {
    const db = await openDb(':memory:');
    await expect(recordHumanDecision(db, 'legion', 'resume', { userId: '', project: db.schema })).rejects.toThrow(/稳定身份/);
    await expect(recordHumanDecision(db, 'legion', 'resume', { userId: 'u1', project: '' })).rejects.toThrow(/稳定身份/);
    expect((await db.sql`SELECT COUNT(*)::int AS c FROM events WHERE kind = 'human_decision'`)[0] as any).toMatchObject({ c: 0 });
  });
});

// 签字合并（mergeAndCloseAsync）必须过合并闸预检（2026-11-13 双自愈 roles.ts 碰撞案为动机）：
// 冲突干跑拦截时签字人看到的是人话（两边分支名+冲突文件清单），不是裸 git 错误；
// 主工作树不相交放行时日志（transition_note）留说明。
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { openDb, insertEvent, listEvents } from '../db.js';
import { shutdownPool } from '../db/pg.js';
import { createTask, mergeAndCloseAsync, mergeWithRetry, retryTaskMerge } from '../engine.js';
import { mergeTaskBranch, type RepoConfig } from '../worktree.js';

const exec = promisify(execFile);
const tempRepos: string[] = [];

afterEach(() => {
  void tempRepos.splice(0);
});
afterAll(async () => {
  await shutdownPool();
});

function cfgOf(repo: string): RepoConfig {
  return { repoRoot: repo, baseBranch: 'master', checks: [] };
}

async function makeSignRepo(branch: string, collide: boolean): Promise<{ repo: string }> {
  const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-sign-'));
  tempRepos.push(repo);
  const run = (args: string[]) => exec('git', args, { cwd: repo });
  await run(['init', '-b', 'master']);
  await run(['config', 'user.email', 't@t']);
  await run(['config', 'user.name', 't']);
  await run(['config', 'core.autocrlf', 'false']); // 行尾行为钉死：本机 true/CI 无配置两态归一
  writeFileSync(path.join(repo, 'roles.ts'), 'export const ROLES = ["pm"];\n');
  await run(['add', '-A']);
  await run(['commit', '-m', 'base']);
  await run(['checkout', '-b', branch]);
  if (collide) {
    writeFileSync(path.join(repo, 'roles.ts'), 'export const ROLES = ["pm", "selfheal-a"];\n');
  } else {
    writeFileSync(path.join(repo, 'roles.ts'), 'export const ROLES = ["pm"];\nexport const SELF_HEAL = 1;\n');
  }
  await run(['add', '-A']);
  await run(['commit', '-m', 'task work']);
  await run(['checkout', 'master']);
  if (collide) {
    writeFileSync(path.join(repo, 'roles.ts'), 'export const ROLES = ["pm", "selfheal-b"];\n'); // 双自愈碰撞
    await run(['add', '-A']);
    await run(['commit', '-m', 'master self-heal']);
  }
  return { repo };
}

/** 任务直落 awaiting_merge + 三闸全绿（绕过引擎推进，只测合并闭环；db 与用例同实例） */
async function greenAwaitingMerge(db: Awaited<ReturnType<typeof openDb>>, taskId: string): Promise<void> {
  await db.sql`UPDATE tasks SET status='awaiting_merge' WHERE id = ${taskId}`;
  for (const gate of ['self_check', 'rerun', 'review']) {
    await insertEvent(db, taskId, 'gate_result', { gate, passed: true, detail: '绿' });
  }
}

describe('瞬态合并失败重试（2026-11-13 主树脏挡合并致 P2 升级案：环境复原即过，不误伤打回）', () => {
  beforeAll(() => { process.env.HARDESK_MERGE_RETRY_DELAY_MS = '0'; });
  afterAll(() => { delete process.env.HARDESK_MERGE_RETRY_DELAY_MS; });

  it('主树脏相交（env 失败）→ 重试间隙环境复原 → 第二次合并成功且不升级，计数归零，master 真前进', async () => {
    const db = await openDb(':memory:');
    const t = await createTask(db, '示例任务', '验收');
    const branch = `hardesk/${t.id.slice(0, 8)}`;
    const { repo } = await makeSignRepo(branch, false);
    const cfg = cfgOf(repo);
    await greenAwaitingMerge(db, t.id);
    // 主树真脏（与合并路径相交）：第一次合并被预检拦截（env）
    writeFileSync(path.join(repo, 'roles.ts'), 'export const ROLES = ["pm"];\nexport const LOCAL_EDIT = 1;\n');
    const baseBefore = (await exec('git', ['rev-parse', 'master'], { cwd: repo })).stdout.trim();
    const retryInfos: any[] = [];
    const r = await mergeWithRetry(db, t.id, () => mergeTaskBranch(cfg, t.id, t.title), {
      retryDelayMs: 0,
      onRetry: async info => {
        retryInfos.push(info);
        await exec('git', ['checkout', '--', 'roles.ts'], { cwd: repo }); // 重试前环境复原（人/脚本清理现场）
      },
    });
    expect(r.outcome).toBe('merged');
    expect(retryInfos).toHaveLength(1); // 第一次失败后只重试了一次就成功
    expect(retryInfos[0].kind).toBe('env');
    expect(readFileSync(path.join(repo, 'roles.ts'), 'utf8')).toContain('SELF_HEAL'); // 第二次合并真落了
    expect((await exec('git', ['rev-parse', 'master'], { cwd: repo })).stdout.trim()).not.toBe(baseBefore); // master 前进
    expect((await db.sql`SELECT COUNT(*)::int AS c FROM escalations`)[0]).toMatchObject({ c: 0 }); // 无升级
    const task = (await db.sql`SELECT status, merge_retries FROM tasks WHERE id = ${t.id}`)[0] as any;
    expect(task.merge_retries).toBe(0); // 成功归零
  }, 60_000);

  it('环境不复原：烧满预算（3 次 env 失败）才升 P2，reason 标「环境故障」+重试合并处置，master 分毫不动（C-004）', async () => {
    const db = await openDb(':memory:');
    const t = await createTask(db, '示例任务', '验收');
    const branch = `hardesk/${t.id.slice(0, 8)}`;
    const { repo } = await makeSignRepo(branch, false);
    await greenAwaitingMerge(db, t.id);
    writeFileSync(path.join(repo, 'roles.ts'), 'export const ROLES = ["pm"];\nexport const LOCAL_EDIT = 1;\n');
    const baseBefore = (await exec('git', ['rev-parse', 'master'], { cwd: repo })).stdout.trim();
    let msg = '';
    try {
      await mergeAndCloseAsync(db, cfgOf(repo), t.id);
    } catch (err) {
      msg = String((err as Error).message);
    }
    expect(msg).toContain('主工作树有未提交改动'); // 人话直达
    const task = (await db.sql`SELECT status, merge_retries FROM tasks WHERE id = ${t.id}`)[0] as any;
    expect(task.status).toBe('escalated'); // 烧满 3 次才升 P2
    expect(task.merge_retries).toBe(3);
    const esc = (await db.sql`SELECT * FROM escalations`)[0] as any;
    expect(esc.severity).toBe('P2');
    const reason = String(esc.reason);
    expect(reason).toContain('环境故障');
    expect(reason).toContain('重试合并');
    expect(reason).not.toMatch(/resume|打回/);
    expect((await exec('git', ['rev-parse', 'master'], { cwd: repo })).stdout.trim()).toBe(baseBefore); // base 分毫不动
  }, 60_000);

  it('retryTaskMerge：环境故障升级单重跑——合法转移回 awaiting_merge（关升级单+闭环战报），预算归零，合并成功 → merged', async () => {
    const db = await openDb(':memory:');
    const t = await createTask(db, '示例任务', '验收');
    const branch = `hardesk/${t.id.slice(0, 8)}`;
    const { repo } = await makeSignRepo(branch, false);
    const cfg = cfgOf(repo);
    await greenAwaitingMerge(db, t.id);
    writeFileSync(path.join(repo, 'roles.ts'), 'export const ROLES = ["pm"];\nexport const LOCAL_EDIT = 1;\n');
    await expect(mergeAndCloseAsync(db, cfg, t.id)).rejects.toThrow(); // 烧满 → escalated
    await exec('git', ['checkout', '--', 'roles.ts'], { cwd: repo }); // 环境复原（人处置）
    const { mergeCommit } = await retryTaskMerge(db, cfg, t.id);
    expect(mergeCommit).toBeTruthy();
    const task = (await db.sql`SELECT status, merge_retries, merge_commit FROM tasks WHERE id = ${t.id}`)[0] as any;
    expect(task.status).toBe('merged');
    expect(task.merge_retries).toBe(0); // 预算归零重跑
    expect(task.merge_commit).toBe(mergeCommit);
    expect(readFileSync(path.join(repo, 'roles.ts'), 'utf8')).toContain('SELF_HEAL'); // 合并真落了
    const escs = (await db.sql`SELECT status FROM escalations`)[0] as any;
    expect(escs.status).toBe('resolved'); // 离开升级态=升级单闭环
    const notes = (await listEvents(db, t.id)).filter(e => e.kind === 'transition_note');
    expect(notes.some(e => String((e.payload as any).note).includes('重试合并'))).toBe(true); // 重跑留痕
  }, 60_000);

  it('retryTaskMerge 守卫：非待签/升级态拒绝并给人话（resume 语义不因此漂移）', async () => {
    const db = await openDb(':memory:');
    const t = await createTask(db, '示例', '验收'); // intake 态
    await expect(retryTaskMerge(db, cfgOf('/nonexistent'), t.id)).rejects.toThrow(/重试合并只适用/);
  });
});

describe('mergeAndCloseAsync：合并闸预检人话直达签字人', () => {
  it('冲突干跑拦截：抛错含两边分支名与冲突文件清单（非裸 git 错误），任务升 P2', async () => {
    const db = await openDb(':memory:');
    const t = await createTask(db, '双自愈改 roles', '验收');
    const branch = `hardesk/${t.id.slice(0, 8)}`;
    const { repo } = await makeSignRepo(branch, true);
    await greenAwaitingMerge(db, t.id);
    let msg = '';
    try {
      await mergeAndCloseAsync(db, cfgOf(repo), t.id);
    } catch (err) {
      msg = String((err as Error).message);
    }
    expect(msg).toMatch(/冲突/);
    expect(msg).toContain('master'); // 两边分支名
    expect(msg).toContain(branch);
    expect(msg).toContain('roles.ts'); // 冲突文件清单
    expect(msg).not.toContain('Command failed'); // 非裸 git 错误
    const task = (await db.sql`SELECT status FROM tasks WHERE id = ${t.id}`)[0] as any;
    expect(task.status).toBe('escalated'); // P2 叫人
  }, 60_000);

  it('主工作树不相交放行：合并成功，transition_note 落「合并预检」日志说明', async () => {
    const db = await openDb(':memory:');
    const t = await createTask(db, '示例任务', '验收');
    const branch = `hardesk/${t.id.slice(0, 8)}`;
    const { repo } = await makeSignRepo(branch, false);
    writeFileSync(path.join(repo, 'notes-local.md'), '本地草稿\n'); // 未提交但不在合并路径
    await greenAwaitingMerge(db, t.id);
    const { mergeCommit } = await mergeAndCloseAsync(db, cfgOf(repo), t.id);
    expect(mergeCommit).toBeTruthy();
    expect(readFileSync(path.join(repo, 'roles.ts'), 'utf8')).toContain('SELF_HEAL'); // 合并真落了
    const notes = (await listEvents(db, t.id)).filter(e => e.kind === 'transition_note');
    expect(notes.some(e => String((e.payload as any).note).includes('不相交'))).toBe(true); // 日志说明
  }, 60_000);
});

// —— 合并链路池 checkout 纪律（2026-11-17 挂死案收口）——————————————————————————————
// mergeWithRetry / retryTaskMerge / mergeAndCloseAsync 全链：DB 语句进泄漏仪表观测面
// （reserve 配对事件），重试环/退避 sleep/异常分支不持 checkout，收尾配对归零。
import { pgLeaseStats } from '../db/pg.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function activeOf(schema: string): number {
  return pgLeaseStats().byPool[schema]?.active ?? 0;
}
function checkoutsOf(schema: string): number {
  return pgLeaseStats().byPool[schema]?.checkouts ?? 0;
}

describe('合并链路的池 checkout 纪律（mergeWithRetry / retryTaskMerge / mergeAndCloseAsync）', () => {
  beforeAll(() => { process.env.HARDESK_MERGE_RETRY_DELAY_MS = '0'; });
  afterAll(() => { delete process.env.HARDESK_MERGE_RETRY_DELAY_MS; });

  it('attempt 抛异常 → 异常穿透（不吞不升），且不持 checkout', async () => {
    const db = await openDb(':memory:');
    const t = await createTask(db, '异常分支', '验收');
    await expect(mergeWithRetry(db, t.id, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(activeOf(db.schema)).toBe(0);
  });

  it('env 失败烧满预算：重试环与退避 sleep 期间全程不持 checkout，升级收口后配对归零', async () => {
    const db = await openDb(':memory:');
    const t = await createTask(db, '重试环', '验收');
    await db.sql`UPDATE tasks SET status='awaiting_merge' WHERE id = ${t.id}`; // 合法迁移基线（awaiting_merge→escalated）
    const samples: number[] = [];
    const r = await mergeWithRetry(db, t.id, async () => ({ ok: false, stage: 'preflight' as const, detail: '模拟环境故障' }), {
      retryDelayMs: 40,
      onRetry: () => {
        samples.push(activeOf(db.schema)); // 重试决策点
        setTimeout(() => samples.push(activeOf(db.schema)), 20); // 退避 sleep 中段
      },
    });
    expect(r.outcome).toBe('escalated');
    await sleep(60); // 等最后一只 sleep 中段采样落地
    expect(samples.length).toBeGreaterThanOrEqual(4); // 两次重试 × 两个采样点
    expect(samples.every((a) => a === 0)).toBe(true); // 重试环/退避全程零持有
    expect(activeOf(db.schema)).toBe(0);
  });

  it('retryTaskMerge→mergeAndCloseAsync 全链：DB 语句进观测面（非空转），收尾无未还 checkout', async () => {
    const db = await openDb(':memory:');
    const t = await createTask(db, '链路任务', '验收');
    const branch = `hardesk/${t.id.slice(0, 8)}`;
    const { repo } = await makeSignRepo(branch, false);
    await greenAwaitingMerge(db, t.id);
    const before = checkoutsOf(db.schema);
    const r = await retryTaskMerge(db, cfgOf(repo), t.id);
    expect(r.mergeCommit).toBeTruthy();
    expect(checkoutsOf(db.schema)).toBeGreaterThan(before); // 租约取/放等语句进 reserve 观测面
    await sleep(80);
    expect(activeOf(db.schema)).toBe(0); // 全链收尾配对归零
    expect((await db.sql`SELECT status FROM tasks WHERE id = ${t.id}`)[0]).toMatchObject({ status: 'merged' });
  }, 60_000);
});

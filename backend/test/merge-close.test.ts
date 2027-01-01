// 签字合并（mergeAndCloseAsync）必须过合并闸预检（2026-11-13 双自愈 roles.ts 碰撞案为动机）：
// 冲突干跑拦截时签字人看到的是人话（两边分支名+冲突文件清单），不是裸 git 错误；
// 主工作树不相交放行时日志（transition_note）留说明。
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { openDb, insertEvent, listEvents, getTask } from '../db.js';
import { countRows, patchTask, taskField } from './db-fixture.js';
import { shutdownPool } from '../db/pg.js';
import { createTask, mergeAndCloseAsync, mergeWithRetry, realAdapter, retryTaskMerge } from '../engine.js';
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
  await patchTask(db, taskId, { status: 'awaiting_merge' });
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
    const task = (await getTask(db, t.id))!;
    expect(task.status).toBe('awaiting_merge'); // 状态迁移是调用方（签字轨/DAG 收口）的事，wrapper 只管重试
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
    const task = (await getTask(db, t.id))!;
    expect(task.status).toBe('awaiting_human'); // 烧满 3 次停下等人（不再升 P2）
    expect(task.merge_retries).toBe(3);
    const hold = (await listEvents(db, t.id)).filter(e => e.kind === 'hold').at(-1)!;
    expect(hold.payload.kind).toBe('merge_failed');
    const reason = String(hold.payload.reason);
    expect(reason).toContain('环境故障');
    expect(reason).toContain('主工作树');
    expect(reason).not.toMatch(/resume|打回/);
    expect((await exec('git', ['rev-parse', 'master'], { cwd: repo })).stdout.trim()).toBe(baseBefore); // base 分毫不动
  }, 60_000);

  it('retryTaskMerge：环境故障停下的单重跑——回 awaiting_merge（预算归零），合并成功 → merged', async () => {
    const db = await openDb(':memory:');
    const t = await createTask(db, '示例任务', '验收');
    const branch = `hardesk/${t.id.slice(0, 8)}`;
    const { repo } = await makeSignRepo(branch, false);
    const cfg = cfgOf(repo);
    await greenAwaitingMerge(db, t.id);
    writeFileSync(path.join(repo, 'roles.ts'), 'export const ROLES = ["pm"];\nexport const LOCAL_EDIT = 1;\n');
    await expect(mergeAndCloseAsync(db, cfg, t.id)).rejects.toThrow(); // 烧满 → 停下等人（merge_failed）
    expect((await getTask(db, t.id))!.status).toBe('awaiting_human');
    await exec('git', ['checkout', '--', 'roles.ts'], { cwd: repo }); // 环境复原（人处置）
    const { mergeCommit } = await retryTaskMerge(db, cfg, t.id); // 重试合并也收「合并失败停下的单」
    expect(mergeCommit).toBeTruthy();
    const task = (await getTask(db, t.id))!;
    expect(task.status).toBe('merged');
    expect(task.merge_retries).toBe(0); // 预算归零重跑
    expect(task.merge_commit).toBe(mergeCommit);
    expect(readFileSync(path.join(repo, 'roles.ts'), 'utf8')).toContain('SELF_HEAL'); // 合并真落了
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
    expect(await taskField(db, t.id, 'status')).toBe('awaiting_human'); // 内容冲突停下等人（不再升 P2）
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

  it('任务带合并附言（2027-01-01 Issue 当门）：合并提交正文照抄那一句（比如提单的 Agent 写的 Closes …）；没有就不带', async () => {
    const db = await openDb(':memory:');
    const withNote = await createTask(db, '从 Issue 来的单', '验收', null, [], undefined, null, { ref: 'github:octocat/hello#12', mergeNote: 'Closes octocat/hello#12' });
    const plain = await createTask(db, '手工提的单', '验收');
    const a = await makeSignRepo(`hardesk/${withNote.id.slice(0, 8)}`, false);
    const b = await makeSignRepo(`hardesk/${plain.id.slice(0, 8)}`, false);
    await greenAwaitingMerge(db, withNote.id);
    await greenAwaitingMerge(db, plain.id);
    const bodyOf = async (repo: string, sha: string) => (await exec('git', ['log', '-1', '--format=%B', sha], { cwd: repo })).stdout;
    const { mergeCommit } = await mergeAndCloseAsync(db, cfgOf(a.repo), withNote.id);
    const body = await bodyOf(a.repo, mergeCommit);
    expect(body).toContain('Closes octocat/hello#12'); // Hardesk 只是照抄：这句话能不能让 GitHub 关单，是写它的 Agent 自己的事
    expect(body).toContain(`[task:${withNote.id}]`);
    const plainMerge = await mergeAndCloseAsync(db, cfgOf(b.repo), plain.id);
    expect(await bodyOf(b.repo, plainMerge.mergeCommit)).not.toContain('Closes');
  }, 120_000);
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
    await patchTask(db, t.id, { status: 'awaiting_merge' }); // 合法迁移基线（awaiting_merge→escalated）
    const samples: number[] = [];
    const r = await mergeWithRetry(db, t.id, async () => ({ ok: false, stage: 'preflight' as const, detail: '模拟环境故障' }), {
      retryDelayMs: 40,
      onRetry: () => {
        samples.push(activeOf(db.schema)); // 重试决策点
        setTimeout(() => samples.push(activeOf(db.schema)), 20); // 退避 sleep 中段
      },
    });
    expect(r.outcome).toBe('held'); // 烧满预算停下等人（不再升级）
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
    expect(await taskField(db, t.id, 'status')).toBe('merged');
  }, 60_000);
});

// —— merge_finished 事件带失败原因（2026-12 案：重试成功后第一次为什么失败再也查不回来）————
// 失败时事件带 detail（截 2000，与 merge_conflict 同口径）与 kind（返回没有就不带键）；成功事件形状不变。

describe('merge_finished 事件：失败带原因（detail/kind），成功不带', () => {
  beforeAll(() => { process.env.HARDESK_MERGE_RETRY_DELAY_MS = '0'; });
  afterAll(() => { delete process.env.HARDESK_MERGE_RETRY_DELAY_MS; });

  it('自动轨：realAdapter.mergeTask 合并失败（任务分支缺失，env）→ 事件 ok=false，stage/detail/kind 与返回一致', async () => {
    const db = await openDb(':memory:');
    const t = await createTask(db, '自动轨任务', '验收');
    const { repo } = await makeSignRepo('hardesk/other', false); // 干净仓，但没有这条任务分支→干跑非冲突失败（env）
    const cfg = cfgOf(repo);
    const r = await realAdapter({ db, cfg }).mergeTask!(t.id);
    expect(r.ok).toBe(false); // 失败路径确认（分支缺失=env，重试预算逻辑在 mergeWithRetry 另测）
    expect(r.kind).toBe('env');
    const evts = (await listEvents(db, t.id)).filter(e => e.kind === 'merge_finished');
    expect(evts).toHaveLength(1);
    const p = evts[0]!.payload as Record<string, unknown>;
    expect(p.auto).toBe(true);
    expect(p.ok).toBe(false);
    expect(p.stage).toBe(r.stage);
    expect(p.detail).toBe(r.detail); // 人话原因进事件
    expect(p.kind).toBe(r.kind); // content/env 二分进事件（引擎重试策略的依据）
  }, 60_000);

  it('人签轨：mergeAndCloseAsync 合并失败（主树脏，烧满预算停下）→ 事件 ok=false 且带 detail/kind', async () => {
    const db = await openDb(':memory:');
    const t = await createTask(db, '人签轨任务', '验收');
    const branch = `hardesk/${t.id.slice(0, 8)}`;
    const { repo } = await makeSignRepo(branch, false);
    await greenAwaitingMerge(db, t.id);
    writeFileSync(path.join(repo, 'roles.ts'), 'export const ROLES = ["pm"];\nexport const LOCAL_EDIT = 1;\n');
    await expect(mergeAndCloseAsync(db, cfgOf(repo), t.id)).rejects.toThrow();
    const evts = (await listEvents(db, t.id)).filter(e => e.kind === 'merge_finished');
    expect(evts.length).toBeGreaterThan(0);
    const p = evts.at(-1)!.payload as Record<string, unknown>;
    expect(p.auto).toBe(false);
    expect(p.ok).toBe(false);
    expect(p.stage).toBe('preflight');
    expect(String(p.detail)).toContain('主工作树有未提交改动'); // 预检人话原因随事件留档
    expect(p.kind).toBe('env');
  }, 60_000);

  it('合并成功：merge_finished 只有 auto/ok/stage/mergeCommit，没有 detail/kind 键', async () => {
    const db = await openDb(':memory:');
    const t = await createTask(db, '成功任务', '验收');
    const branch = `hardesk/${t.id.slice(0, 8)}`;
    const { repo } = await makeSignRepo(branch, false);
    await greenAwaitingMerge(db, t.id);
    const { mergeCommit } = await mergeAndCloseAsync(db, cfgOf(repo), t.id);
    expect(mergeCommit).toBeTruthy();
    const evts = (await listEvents(db, t.id)).filter(e => e.kind === 'merge_finished');
    expect(evts).toHaveLength(1);
    const p = evts[0]!.payload as Record<string, unknown>;
    expect(p.ok).toBe(true);
    expect(p.mergeCommit).toBe(mergeCommit);
    expect('detail' in p).toBe(false);
    expect('kind' in p).toBe(false);
  }, 60_000);
});

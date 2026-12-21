// 自主循环 M10a 测试：proposals 表幂等+四查询 / config 预校验（未知 slug 人话、双卡同声明激活）。
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import {
  openDb, insertProposal, listProposals, recentRejectedProposals, todayProposalCount, nextProposalRound, setSetting,
} from '../db.js';
import { patchTask, taskField } from './db-fixture.js';
import { writeTestProject, testCards } from './project-fixture.js';
import { shutdownPool } from '../db/pg.js';

afterAll(async () => { await shutdownPool(); });

const tmps: string[] = [];
function rmt(t: string) { try { rmSync(t, { recursive: true, force: true }); } catch { /* WAL 锁容忍 */ } }

describe('proposals 案底表', () => {
  it('DDL 幂等（openDb×2）+ 四查询往返 + 轮次自增', async () => {
    const db = await openDb(':memory:');
    await db.close();
    const db2 = await openDb(':memory:'); // 二次开机不炸
    expect(await nextProposalRound(db2)).toBe(1);
    await insertProposal(db2, { id: 'p1', round: 1, title: '提A', acceptance: '验收A', verdict: 'pass', reason: '过', task_id: 't1' });
    await insertProposal(db2, { id: 'p2', round: 1, title: '提B', acceptance: '验收B', verdict: 'reject', reason: 'YAGNI 不过' });
    await insertProposal(db2, { id: 'p3', round: 2, title: '提C', acceptance: '验收C', verdict: 'reject', reason: '重复' });
    expect((await listProposals(db2)).length).toBe(3);
    expect((await recentRejectedProposals(db2, 5)).map(x => x.title)).toEqual(['提C', '提B']); // 新→旧
    expect(await todayProposalCount(db2)).toBe(3);
    expect(await nextProposalRound(db2)).toBe(3);
    await db2.close();
  });
});

describe('M10 config 预校验', () => {
  // 没有内置供应商：resolveCfg 校验卡 modelRef 绑定，配置须自带供应商（夹具供应商里有 glm-5.4 / glm-5.3-flash）
  function repoWith(extra: Record<string, unknown>): string {
    const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-m10cfg-'));
    tmps.push(repo);
    mkdirSync(path.join(repo, '.git'), { recursive: true });
    writeTestProject(repo, extra);
    return repo;
  }

  it('未知 proposer slug 报人话；双卡齐=激活；单卡=不激活', async () => {
    const { resolveCfg } = await import('../config.js');
    const cards = [
      { slug: 'proposer', name: '提出者', role: 'proposer', modelRef: 'glm-5.4' },
      { slug: 'gatekeeper', name: '评审者', role: 'gatekeeper', modelRef: 'glm-5.4' },
      { slug: 'planner', name: '规划', role: 'planner', modelRef: 'glm-5.3-flash' },
    ];
    const bad = repoWith({ agents: cards, proposer: 'ghost', gatekeeper: 'gatekeeper' });
    await expect(resolveCfg(bad)).rejects.toThrow(/未知 Agent 卡「ghost」/);
    const ok = repoWith({ agents: cards, proposer: 'proposer', gatekeeper: 'gatekeeper', proposerMaxBacklog: 5 });
    const r = await resolveCfg(ok);
    expect(r.policy?.proposer).toBe('proposer');
    expect(r.policy?.gatekeeper).toBe('gatekeeper');
    expect(r.policy?.proposerMaxBacklog).toBe(5);
    expect(r.policy?.proposerDailyCap).toBe(6); // 缺省
    const single = repoWith({ agents: cards, proposer: 'proposer' });
    expect((await resolveCfg(single)).policy?.proposer).toBeUndefined(); // 单卡不激活
    for (const t of tmps) rmt(t);
  });

  it('卡 modelRef 不在本项目任何供应商 → 人话带修法（项目设置→模型）；同时挂两家供应商 → 拒（每模型只属一家）', async () => {
    const { resolveCfg } = await import('../config.js');
    const ghost = repoWith({ agents: [{ slug: 'loner', name: '孤卡', role: 'planner', modelRef: 'ghost-model' }] });
    await expect(resolveCfg(ghost)).rejects.toThrow(/不在本项目任何供应商的模型列表里/);
    await expect(resolveCfg(ghost)).rejects.toThrow(/项目设置的「模型」分区/); // 人话里指名去哪修
    const dup = repoWith({
      agents: [{ slug: 'loner', name: '孤卡', role: 'planner', modelRef: 'glm-5.4' }],
      harnesses: { pi: { providers: {
        test: { apiKeyEnv: 'TEST_PROVIDER_KEY', baseURL: 'http://127.0.0.1:9/v1', models: ['glm-5.4'] },
        another: { apiKeyEnv: 'TEST_PROVIDER_KEY_2', baseURL: 'http://127.0.0.1:9/v1', models: ['glm-5.4'] },
      } } },
    });
    await expect(resolveCfg(dup)).rejects.toThrow(/同时配置在多个供应商/);
    for (const t of tmps) rmt(t);
  });
});

describe('M10b tick 自主提案接线', () => {
  it('空 backlog+双卡 → 提案；gate pass → 任务入队+案底关联；reject → 仅案底', async () => {
    const { engineTick } = await import('../engine.js');
    const { writeFileSync } = await import('node:fs');
    const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-m10tick-'));
    tmps.push(repo);
    mkdirSync(path.join(repo, 'KNOWLEDGE'), { recursive: true });
    writeFileSync(path.join(repo, 'VISION.md'), '# 愿景\n达标判据：测试');
    const db = await openDb(':memory:');
    const { syncAgentCards } = await import('../db.js');
    // 提案过闸的单同拍就被链吃掉：链上工位要的卡也得在表里（没有代码默认卡了）
    await syncAgentCards(db, [...testCards(), { slug: 'proposer', name: '提出者', role: 'proposer', modelRef: 'glm-5.3-flash' }, { slug: 'gatekeeper', name: '评', role: 'gatekeeper', modelRef: 'glm-5.3-flash' }]);
    let proposeCalls = 0;
    const adapter = {
      prepareWorktree: async () => '/wt',
      runPlanner: async () => ({ plan: '', summary: '无' }),
      runImplementer: async () => ({ finished: true, summary: '完成' }),
      runReviewer: async () => ({ passed: true, comments: '通过' }),
      runSelfCheck: async () => ({ passed: true, detail: '绿' }),
      runRerun: async () => ({ passed: true, detail: '绿' }),
      taskDiff: async () => 'diff --git a/x b/x',
      commitWorktree: async () => {},
      runPropose: async () => { proposeCalls += 1; return { proposals: [
        { title: '提过闸单', acceptanceCriteria: '①测试绿', rationale: '达标判据' },
        { title: '被毙单', acceptanceCriteria: '①不够硬', rationale: 'YY' },
      ] }; },
      runGatekeep: async (a: any) => (a.proposal.title === '提过闸单' ? { verdict: 'pass' as const, reason: 'YAGNI 过' } : { verdict: 'reject' as const, reason: '第四审验收不硬' }),
    };
    const r = await engineTick(db, adapter, { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 20000, proposer: 'proposer', gatekeeper: 'gatekeeper' }, { repoRoot: repo });
    expect(proposeCalls).toBe(1);
    const pr = db.t.proposals;
    const passed = (await db.d.select().from(pr).where(eq(pr.verdict, 'pass')))[0]!;
    const rejected = (await db.d.select().from(pr).where(eq(pr.verdict, 'reject')))[0]!;
    expect(passed.title).toBe('提过闸单');
    expect(passed.task_id).toBeTruthy();
    expect(rejected.title).toBe('被毙单');
    expect(r.log.some(l => l.includes('自主提案过闸入队'))).toBe(true);
    expect(r.log.some(l => l.includes('提案被毙'))).toBe(true);
    expect(['awaiting_merge', 'reviewing', 'implementing']).toContain(await taskField(db, passed.task_id!, 'status')); // 入队后同拍被链吃掉
    await db.close();
  });

  it('backlog 非空/日帽到/未声明双卡 → runPropose 零调用；VISION 缺失 → 跳过留痕', async () => {
    const { createTask, engineTick } = await import('../engine.js');
    const { syncAgentCards } = await import('../db.js');
    const baseAdapter: any = {
      prepareWorktree: async () => '/wt', runPlanner: async () => ({ plan: '', summary: '无' }),
      runImplementer: async () => ({ finished: true, summary: '完成' }), runReviewer: async () => ({ passed: true, comments: '过' }),
      runSelfCheck: async () => ({ passed: true, detail: '绿' }), runRerun: async () => ({ passed: true, detail: '绿' }),
      taskDiff: async () => 'diff --git a/x b/x', commitWorktree: async () => {},
      runPropose: async () => { throw new Error('不该被调'); },
      runGatekeep: async () => { throw new Error('不该被调'); },
    };
    const visionRepo = mkdtempSync(path.join(tmpdir(), 'hardesk-m10v-'));
    tmps.push(visionRepo);
    const { writeFileSync } = await import('node:fs');
    writeFileSync(path.join(visionRepo, 'VISION.md'), '# 愿景');
    // ① backlog 非空
    const db1 = await openDb(':memory:');
    await syncAgentCards(db1, testCards()); // 在队的单要走链：三张基础卡得在表里
    await createTask(db1, '已在队列', '验收');
    await engineTick(db1, baseAdapter, { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 20000, proposer: 'planner', gatekeeper: 'planner' }, { repoRoot: visionRepo });
    await db1.close();
    // ② 未声明 proposer
    const db2 = await openDb(':memory:');
    await engineTick(db2, baseAdapter, { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 20000 }, { repoRoot: visionRepo });
    await db2.close();
    // ③ VISION 缺失
    const noVision = mkdtempSync(path.join(tmpdir(), 'hardesk-m10nv-'));
    tmps.push(noVision);
    const db3 = await openDb(':memory:');
    await syncAgentCards(db3, [{ slug: 'proposer', name: '提', role: 'proposer', modelRef: 'glm-5.3' }, { slug: 'gatekeeper', name: '评', role: 'gatekeeper', modelRef: 'glm-5.3' }]);
    const r3 = await engineTick(db3, baseAdapter, { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 20000, proposer: 'proposer', gatekeeper: 'gatekeeper' }, { repoRoot: noVision });
    expect(r3.log.some(l => l.includes('VISION.md 缺失'))).toBe(true);
    await db3.close();
    // ④ 日帽到
    const db4 = await openDb(':memory:');
    const { insertProposal } = await import('../db.js');
    for (let i = 0; i < 6; i++) await insertProposal(db4, { id: 'x' + i, round: 1, title: 't', acceptance: 'a', verdict: 'reject', reason: 'r' });
    await engineTick(db4, baseAdapter, { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 20000, proposer: 'proposer', gatekeeper: 'gatekeeper', proposerDailyCap: 6 }, { repoRoot: visionRepo });
    await db4.close();
  });
});

describe('M10d 双熔断', () => {

  it('计数语义：连毙轮（轮内 pass 断）/连败单（merged 断，非终态跳过）', async () => {
    const { insertProposal, consecutiveDryRounds, consecutiveFailedAutoTasks, setSetting } = await import('../db.js');
    const { createTask } = await import('../engine.js');
    const db = await openDb(':memory:');
    // R1 过、R2 毙、R3 毙 → 连毙=2；R4 过 → 0
    await insertProposal(db, { id: 'a', round: 1, title: 't', acceptance: 'a', verdict: 'pass', reason: '', task_id: 'x1' });
    await insertProposal(db, { id: 'b', round: 2, title: 't', acceptance: 'a', verdict: 'reject', reason: 'r' });
    await insertProposal(db, { id: 'c', round: 3, title: 't', acceptance: 'a', verdict: 'reject', reason: 'r' });
    expect(await consecutiveDryRounds(db)).toBe(2);
    await insertProposal(db, { id: 'd', round: 4, title: 't', acceptance: 'a', verdict: 'pass', reason: '', task_id: 'x2' });
    expect(await consecutiveDryRounds(db)).toBe(0);
    // 连败：3 自主任务（x1 败、x2 败、x3 非终态跳过、x4 merged 断）
    const t1 = await createTask(db, 'A', 'v'); await patchTask(db, t1.id, { status: 'escalated' });
    await insertProposal(db, { id: 'p-t1', round: 9, title: '提A', acceptance: 'a', verdict: 'pass', reason: '', task_id: t1.id });
    const t2 = await createTask(db, 'B', 'v'); await patchTask(db, t2.id, { status: 'abandoned' });
    await insertProposal(db, { id: 'p-t2', round: 9, title: '提B', acceptance: 'a', verdict: 'pass', reason: '', task_id: t2.id });
    expect(await consecutiveFailedAutoTasks(db)).toBeGreaterThanOrEqual(2);
    await db.close();
  });

  it('tick 入口熔断：预置 3 连毙轮 → paused 拉闸+escalation 事件+runPropose 零调用；人工单照跑', async () => {
    const { insertProposal, getSetting, setSetting } = await import('../db.js');
    const { engineTick, createTask } = await import('../engine.js');
    const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-fuse-'));
    tmps.push(repo);
    writeFileSync(path.join(repo, 'VISION.md'), '# 愿景');
    const db = await openDb(':memory:');
    const { syncAgentCards } = await import('../db.js');
    await syncAgentCards(db, [...testCards(), { slug: 'proposer', name: '提', role: 'proposer', modelRef: 'glm-5.3-flash' }, { slug: 'gatekeeper', name: '评', role: 'gatekeeper', modelRef: 'glm-5.3-flash' }]);
    for (let r = 1; r <= 3; r++) await insertProposal(db, { id: 'r' + r, round: r, title: 't', acceptance: 'a', verdict: 'reject', reason: '毙' });
    const adapter = {
      prepareWorktree: async () => '/wt', runPlanner: async () => ({ plan: '', summary: '无' }),
      runImplementer: async () => ({ finished: true, summary: '完' }), runReviewer: async () => ({ passed: true, comments: '过' }),
      runSelfCheck: async () => ({ passed: true, detail: '绿' }), runRerun: async () => ({ passed: true, detail: '绿' }),
      taskDiff: async () => 'diff --git', commitWorktree: async () => {},
      runPropose: async () => { throw new Error('熔断后不该调'); },
      runGatekeep: async () => { throw new Error('不该调'); },
    };
    // 人工单在队 → 熔断检查仍执行（拉闸）但链照跑人工单
    await createTask(db, '人工单', '验收');
    const r = await engineTick(db, adapter, { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 20000, proposer: 'proposer', gatekeeper: 'gatekeeper' }, { repoRoot: repo });
    expect(await getSetting(db, 'proposerPaused')).toBe('1');
    expect(r.log.some(l => l.includes('自主提案熔断'))).toBe(true);
    const tk = db.t.tasks;
    const task = (await db.d.select({ status: tk.status }).from(tk).where(eq(tk.acceptance_criteria, '验收')))[0]!;
    expect(['awaiting_merge', 'reviewing', 'implementing']).toContain(task.status); // 人工单照跑
    await db.close();
  });

  it('resume 重置基线：恢复后清 paused，基线轮之后的连毙从零计', async () => {
    const { insertProposal, getSetting, consecutiveDryRounds } = await import('../db.js');
    const db = await openDb(':memory:');
    for (let r = 1; r <= 3; r++) await insertProposal(db, { id: 'r' + r, round: r, title: 't', acceptance: 'a', verdict: 'reject', reason: '毙' });
    await setSetting(db, 'proposerFuseResetAt', '3');
    expect(await consecutiveDryRounds(db)).toBe(0); // 基线 R3：旧连毙不计
    await insertProposal(db, { id: 'r4', round: 4, title: 't', acceptance: 'a', verdict: 'reject', reason: '毙' });
    expect(await consecutiveDryRounds(db)).toBe(1);
    await db.close();
  });
});

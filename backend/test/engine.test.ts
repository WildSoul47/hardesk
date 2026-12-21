import { describe, expect, it, afterAll, beforeAll, afterEach } from 'vitest';
import { and, asc, desc, eq, isNotNull, like } from 'drizzle-orm';
import { openDb, DB, syncAgentCards, insertEvent, listEvents, getTask, type AgentCardDecl } from '../db.js';
import { countRows, patchTask } from './db-fixture.js';
import { testCards } from './project-fixture.js';
import { createTask, engineTick, transitionTask, resolveSlot, DEFAULT_WORKFLOW_SLOTS, resolveDecompose, latestDecomposeDraft, mergeAndCloseAsync, mergeWithRetry, MAX_MERGE_RETRIES, realAdapter, type EngineAdapter } from '../engine.js';
import { acquireMergeLease, MergeInProgressError } from '../merge-lock.js';
import { shutdownPool } from '../db/pg.js';

afterAll(async () => { await shutdownPool(); });

async function memDb(): Promise<DB> {
  return openDb(':memory:');
}

/** 基础三卡（planner/implementer/reviewer）：没有内置默认卡了，链上工位解析全靠表里声明的卡 */
async function seedBasics(db: DB, extra: AgentCardDecl[] = []): Promise<void> {
  await syncAgentCards(db, [...testCards(), ...extra]);
}

function fakeAdapter(over: Partial<EngineAdapter> = {}): EngineAdapter {
  return {
    prepareWorktree: async () => '/wt/task',
    runPlanner: async () => ({ plan: '', summary: '无' }),
    runImplementer: async () => ({ finished: true, summary: '完成' }),
    runReviewer: async () => ({ passed: true, comments: '通过' }),
    runSelfCheck: async () => ({ passed: true, detail: '绿' }),
    runRerun: async () => ({ passed: true, detail: '绿' }),
    taskDiff: async () => 'diff --git a/x b/x',
    commitWorktree: async () => {},
    ...over,
  };
}

describe('hardesk 引擎（内存 SQLite 全链）', () => {
  it('happy path：进件→规划落 plan→三闸全绿→awaiting_merge', async () => {
    const db = await memDb();
    await seedBasics(db); // 没有内置默认卡：链上三工位的卡先声明
    const plan = '## 目标\n做A\n## 实施步骤\n1. 改 x';
    const implArgs: any[] = [];
    const adapter = fakeAdapter({ runPlanner: async () => ({ plan, summary: '完成' }) });
    // 包一层记录实现者入参
    const wrapped: EngineAdapter = { ...adapter, runImplementer: async a => { implArgs.push(a); return adapter.runImplementer(a); } };
    const t = await createTask(db, '示例任务', '验收标准');
    const r = await engineTick(db, wrapped);
    expect(r.transitions).toBeGreaterThanOrEqual(3);
    const task = (await getTask(db, t.id))!;
    expect(task.status).toBe('awaiting_merge');
    expect(task.plan).toContain('做A');
    expect(implArgs[0].plan).toContain('做A'); // plan 真喂给了实现者
    expect(task.implementer_profile_id).toBeTruthy();
  });

  it('评审反馈线：打回意见写 transition_note，下拍实现者收到', async () => {
    const db = await memDb();
    await seedBasics(db);
    const implArgs: any[] = [];
    const adapter = fakeAdapter({
      runReviewer: async () => ({ passed: false, comments: '测试覆盖不足：缺边界用例 X' }),
    });
    const wrapped: EngineAdapter = { ...adapter, runImplementer: async a => { implArgs.push(a); return adapter.runImplementer(a); } };
    const t = await createTask(db, '示例', '验收');
    await engineTick(db, wrapped); // 打回
    const note = (await db.d.select({ payload: db.t.events.payload }).from(db.t.events).where(eq(db.t.events.kind, 'transition_note')))[0]!;
    expect(JSON.parse(note.payload).note).toContain('缺边界用例 X');
    expect(JSON.parse(note.payload).note).toContain('连续第 1 轮');
    await engineTick(db, wrapped); // 重做
    expect(implArgs[1].feedback).toContain('缺边界用例 X');
  });

  it('连续 3 轮打回帽：升 P1 停机叫人；resume 后重新计数', async () => {
    const db = await memDb();
    await seedBasics(db);
    let rejectCount = 0;
    const adapter = fakeAdapter({
      runReviewer: async () => ({ passed: false, comments: `第${++rejectCount}轮意见` }),
    });
    const t = await createTask(db, '示例', '验收');
    await engineTick(db, adapter); // 第1轮打回
    await engineTick(db, adapter); // 第2轮打回
    let task = (await getTask(db, t.id))!;
    expect(task.status).toBe('implementing');
    await engineTick(db, adapter); // 第3轮 → 升级
    task = (await getTask(db, t.id))!;
    expect(task.status).toBe('escalated');
    const esc = (await db.d.select().from(db.t.escalations))[0]!;
    expect(esc.severity).toBe('P1');
    expect(esc.reason).toContain('连续 3 轮');
    // 人工打回（新循环基线）→ 第 4、5 次拒绝不再立刻升级
    await transitionTask(db, t.id, 'implementing', '人工定向：只补 X');
    rejectCount = 10;
    const adapter2 = fakeAdapter({ runReviewer: async () => ({ passed: false, comments: `新循环第${++rejectCount}轮` }) });
    await engineTick(db, adapter2);
    await engineTick(db, adapter2);
    task = (await getTask(db, t.id))!;
    expect(task.status).toBe('implementing'); // 未再升级
  });

  it('自检两连败升 P1', async () => {
    const db = await memDb();
    await seedBasics(db);
    const adapter = fakeAdapter({ runSelfCheck: async () => ({ passed: false, detail: 'typecheck error' }) });
    const t = await createTask(db, '示例', '验收');
    await engineTick(db, adapter);
    let task = (await getTask(db, t.id))!;
    expect(task.status).toBe('implementing');
    expect(task.retries).toBe(1);
    await engineTick(db, adapter);
    task = (await getTask(db, t.id))!;
    expect(task.status).toBe('escalated');
  });

  it('空 diff 直升 P1 不叫评审', async () => {
    const db = await memDb();
    let reviewerCalled = false;
    const adapter = fakeAdapter({
      taskDiff: async () => '  \n ',
      runReviewer: async () => { reviewerCalled = true; return { passed: true, comments: '' }; },
    });
    const t = await createTask(db, '示例', '验收');
    // 直接置 reviewing 测该分支
    await patchTask(db, t.id, { status: 'reviewing' });
    await engineTick(db, adapter);
    const task = (await getTask(db, t.id))!;
    expect(task.status).toBe('escalated');
    expect(reviewerCalled).toBe(false);
  });

  it('tick 单飞：并发两拍同一 promise、实现者只跑一次', async () => {
    const db = await memDb();
    await seedBasics(db);
    let implRuns = 0;
    const adapter = fakeAdapter({
      runImplementer: async () => { implRuns += 1; await new Promise(r => setTimeout(r, 40)); return { finished: true, summary: '慢工' }; },
    });
    await createTask(db, '示例', '验收');
    const p1 = engineTick(db, adapter);
    const p2 = engineTick(db, adapter);
    expect(p2).toBe(p1);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(implRuns).toBe(1);
    expect(r1).toEqual(r2);
  });

  it('T0 自动档：低风险 diff 三闸绿后引擎直合并并记 auto 事件', async () => {
    const db = await memDb();
    await seedBasics(db);
    const merges: string[] = [];
    const adapter = fakeAdapter({
      mergeTask: async id => { merges.push(id); return { ok: true, stage: 'merge', detail: 'ok', mergeCommit: 'abc123def456' }; },
    });
    const t = await createTask(db, '小改动', '验收');
    const r = await engineTick(db, adapter, { autoMerge: true, sensitivePaths: [], maxAutoDiffChars: 20_000 });
    const task = (await getTask(db, t.id))!;
    expect(task.status).toBe('merged');
    expect(task.merge_commit).toBe('abc123def456');
    expect(merges).toHaveLength(1);
    const ev = (await db.d.select({ payload: db.t.events.payload }).from(db.t.events)
      .where(and(eq(db.t.events.kind, 'state_change'), like(db.t.events.payload, '%"auto":true%'))))[0]!;
    expect(ev).toBeTruthy();
    expect(r.log.some(l => l.includes('T0 自动合并'))).toBe(true);
  });

  it('T0 自动合并：预检放行说明进 result.log（不相交放行要有日志）', async () => {
    const db = await memDb();
    await seedBasics(db);
    const adapter = fakeAdapter({
      mergeTask: async () => ({ ok: true, stage: 'merge', detail: 'ok', mergeCommit: 'abc123def456', notes: ['主工作树有未提交改动但与合并路径不相交，放行（x.md）'] }),
    });
    await createTask(db, '小改动', '验收');
    const r = await engineTick(db, adapter, { autoMerge: true, sensitivePaths: [], maxAutoDiffChars: 20_000 });
    expect(r.log.some(l => l.includes('合并预检') && l.includes('不相交'))).toBe(true);
  });

  it('T0 自动合并：预检拦截（冲突/脏树相交）升级 P2，升级 reason 带人话关键字与分支名，不透裸 git 错', async () => {
    const db = await memDb();
    await seedBasics(db);
    const adapter = fakeAdapter({
      mergeTask: async () => ({ ok: false, stage: 'merge', detail: '预检发现合并冲突（master ← hardesk/aaaaaaaa）：\n- roles.ts\n两边改了同一些文件，请打回任务重做，或人工解决冲突后再签。' }),
    });
    const t = await createTask(db, '双自愈改 roles', '验收');
    await engineTick(db, adapter, { autoMerge: true, sensitivePaths: [], maxAutoDiffChars: 20_000 });
    const task = (await getTask(db, t.id))!;
    expect(task.status).toBe('escalated'); // P2 叫人
    const esc = (await db.d.select().from(db.t.escalations))[0]!;
    expect(esc.severity).toBe('P2');
    const reason = String(esc.reason);
    expect(reason).toContain('预检发现合并冲突'); // 人话直达升级流
    expect(reason).toContain('master ← hardesk/aaaaaaaa');
    expect(reason).toContain('roles.ts');
    expect(reason).not.toContain('Command failed');
  });

  it('T1：政策关或触碰敏感路径 → 停人审口不自动合并', async () => {
    const db = await memDb();
    await seedBasics(db);
    const adapter = fakeAdapter({
      taskDiff: async () => 'diff --git a/package.json b/package.json',
      mergeTask: async id => ({ ok: true, stage: 'merge', detail: 'ok', mergeCommit: 'fff' }),
    });
    const t = await createTask(db, '依赖变更', '验收');
    await engineTick(db, adapter, { autoMerge: true, sensitivePaths: ['package.json'], maxAutoDiffChars: 20_000 });
    const task = (await getTask(db, t.id))!;
    expect(task.status).toBe('awaiting_merge'); // 敏感路径 → 人签
  });
});

describe('瞬态合并失败重试（环境故障≠打回施工：MAX_MERGE_RETRIES 内自动重跑，超限才升 P2）', () => {
  const ENV_DIRTY_DETAIL = 'base 推进失败（主工作树不干净或 base 已移动）：error: Your local changes to the following files would be overwritten by merge: roles.ts';
  const CONFLICT_DETAIL = '预检发现合并冲突（master ← hardesk/aaaaaaaa）：\n- roles.ts\n两边改了同一些文件，请打回任务重做，或人工解决冲突后再签。';

  beforeAll(() => { process.env.HARDESK_MERGE_RETRY_DELAY_MS = '0'; });
  afterAll(() => { delete process.env.HARDESK_MERGE_RETRY_DELAY_MS; });

  function failThenOkAdapter(details: string[]): EngineAdapter {
    let n = 0;
    return fakeAdapter({
      mergeTask: async () => {
        const d = details[n];
        n += 1;
        if (d === 'OK') return { ok: true, stage: 'merge', detail: 'ok', mergeCommit: 'retrymerge01' };
        return d === 'CONFLICT'
          ? { ok: false, stage: 'merge', detail: CONFLICT_DETAIL } // 冲突来自干跑拦截（stage=merge）
          : { ok: false, stage: 'advance', detail: ENV_DIRTY_DETAIL }; // 主树脏挡 base 推进（stage=advance，2026-11-13 家族）
      },
    });
  }

  async function taskOf(db: DB, id: string) {
    return (await getTask(db, id))!;
  }

  it(`T0 环境性失败（主树脏/EOF 假脏家族）自动重试：第 1-${MAX_MERGE_RETRIES} 次失败不升级，期间任务保持原态，重试中成功即 merged 且计数归零`, async () => {
    const db = await memDb();
    await seedBasics(db);
    const adapter = failThenOkAdapter([ENV_DIRTY_DETAIL, ENV_DIRTY_DETAIL, 'OK']); // 败 2 次后第 3 次成功
    const t = await createTask(db, '小改动', '验收');
    const r = await engineTick(db, adapter, { autoMerge: true, sensitivePaths: [], maxAutoDiffChars: 20_000 });
    const task = await taskOf(db, t.id);
    expect(task.status).toBe('merged'); // 第 1/2 次失败被自动重试消化，未升级
    expect(task.merge_commit).toBe('retrymerge01');
    expect(task.merge_retries).toBe(0); // 成功归零
    expect(await countRows(db, db.t.escalations)).toBe(0);
    expect(r.escalated).toBe(0);
    expect(r.log.some(l => l.includes('环境故障') && l.includes('自动重试'))).toBe(true); // 重试留痕
  });

  it(`第 ${MAX_MERGE_RETRIES + 1} 次环境性失败才升 P2：reason 标「环境故障」+处置建议（检查主树后重试合并），不叫人 resume 打回`, async () => {
    const db = await memDb();
    await seedBasics(db);
    const adapter = failThenOkAdapter([ENV_DIRTY_DETAIL, ENV_DIRTY_DETAIL, ENV_DIRTY_DETAIL]); // 败满 3 次
    const t = await createTask(db, '小改动', '验收');
    await engineTick(db, adapter, { autoMerge: true, sensitivePaths: [], maxAutoDiffChars: 20_000 });
    const task = await taskOf(db, t.id);
    expect(task.status).toBe('escalated');
    expect(task.merge_retries).toBe(3); // 预算烧满才升级
    const esc = (await db.d.select().from(db.t.escalations))[0]!;
    expect(esc.severity).toBe('P2');
    const reason = String(esc.reason);
    expect(reason).toContain('环境故障'); // 验收口径：升级理由标环境故障
    expect(reason).toContain('重试合并');
    expect(reason).toContain('主工作树');
    expect(reason).not.toMatch(/resume|打回/); // 不是叫人打回施工
    const brief = (await db.d.select({ actions: db.t.briefs.actions }).from(db.t.briefs)
      .where(and(like(db.t.briefs.title, '[P2]%'), isNotNull(db.t.briefs.actions))))[0]!;
    expect(String(brief.actions)).toContain('重试合并'); // 战报处置指向重试合并
    expect(String(brief.actions)).not.toMatch(/resume|打回/);
  });

  it('内容性失败（合并冲突）立即升 P2：不烧重试预算（merge_retries 不增）', async () => {
    const db = await memDb();
    await seedBasics(db);
    const adapter = failThenOkAdapter(['CONFLICT']);
    const t = await createTask(db, '双自愈改 roles', '验收');
    await engineTick(db, adapter, { autoMerge: true, sensitivePaths: [], maxAutoDiffChars: 20_000 });
    const task = await taskOf(db, t.id);
    expect(task.status).toBe('escalated'); // 冲突无重试意义，直达升级
    expect(task.merge_retries).toBe(0); // 预算未烧
    const esc = (await db.d.select().from(db.t.escalations))[0]!;
    expect(String(esc.reason)).toContain('内容冲突');
    expect(String(esc.reason)).toContain('roles.ts');
    expect(String(esc.reason)).not.toContain('Command failed');
  });

  it('mergeWithRetry 中间态：签字轨（awaiting_merge）两次 env 失败后仍停原态，重试点不迁移不升级', async () => {
    const db = await memDb();
    const t = await createTask(db, '示例', '验收');
    await patchTask(db, t.id, { status: 'awaiting_merge' });
    const seenStatuses: string[] = [];
    let calls = 0;
    const r = await mergeWithRetry(db, t.id, async () => {
      calls += 1;
      if (calls <= 2) return { ok: false, stage: 'advance', detail: ENV_DIRTY_DETAIL };
      return { ok: true, stage: 'merge', detail: 'ok', mergeCommit: 'midretry99' };
    }, {
      retryDelayMs: 0,
      onRetry: async () => { seenStatuses.push((await taskOf(db, t.id)).status); },
    });
    expect(r.outcome).toBe('merged');
    expect(calls).toBe(3);
    expect(seenStatuses).toEqual(['awaiting_merge', 'awaiting_merge']); // 失败间隙不升级不迁移
    expect((await taskOf(db, t.id)).merge_retries).toBe(0);
    expect(await countRows(db, db.t.escalations)).toBe(0);
  });
});

describe('军团化 M1：工作流换装', () => {
  it('默认工作流：声明了基础三卡就按 slug 绑卡（slug 落任务三列）', async () => {
    const db = await memDb();
    await seedBasics(db); // 没有内置默认卡：默认工位 slug 解析的是表里声明的卡
    const t = await createTask(db, '示例', '验收');
    await engineTick(db, fakeAdapter());
    const task = (await getTask(db, t.id))!;
    expect(task.planner_profile_id).toBe('planner');
    expect(task.implementer_profile_id).toBe('implementer');
    expect(task.reviewer_profile_id).toBe('reviewer');
  });

  it('空白项目没有工位卡：resolveSlot 直说「这个项目里没有这张卡」，不再静默兜底默认模型', async () => {
    const db = await memDb(); // 不声明任何卡：新项目空白起步
    for (const slug of ['implementer', 'reviewer', 'planner']) {
      await expect(resolveSlot(db, slug)).rejects.toThrow(/这个项目里没有这张卡/);
    }
    // 全链拍：解析失败的异常进拍日志，任务停在半路——绝不拿着兜底模型硬跑
    const t = await createTask(db, '空白仓的单', '验收');
    const r = await engineTick(db, fakeAdapter(), { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 20_000 });
    const task = (await getTask(db, t.id))!;
    expect(task.status).toBe('planning'); // 卡解析不了：链走不动，原地等人
    expect(r.log.some(l => l.includes('异常') && l.includes('这个项目里没有这张卡'))).toBe(true);
  });

  it('resolveSlot：声明卡命中表；未声明（含昔日默认 slug）抛人话指路', async () => {
    const db = await memDb();
    await syncAgentCards(db, [{ slug: 'red-team', name: '红队', role: 'reviewer', modelRef: 'glm-5.3-flash', props: { systemPrompt: '对抗式评审' } }]);
    expect((await resolveSlot(db, 'red-team')).systemPrompt).toBe('对抗式评审');
    // 没有代码默认卡兜底了：planner 这个 slug 不再凭空可解析，报错带去哪配
    await expect(resolveSlot(db, 'planner')).rejects.toThrow(/这个项目里没有这张卡/);
    await expect(resolveSlot(db, 'no-such-card')).rejects.toThrow(/未知 Agent 卡/);
  });

  it('reviewRejectCap 覆写：cap=1 时一轮打回即升 P1', async () => {
    const db = await memDb();
    await seedBasics(db);
    const adapter = fakeAdapter({ runReviewer: async () => ({ passed: false, comments: '不行' }) });
    const t = await createTask(db, '示例', '验收');
    await engineTick(db, adapter, { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 20_000, workflow: { ...DEFAULT_WORKFLOW_SLOTS, reviewRejectCap: 1 } });
    const task = (await getTask(db, t.id))!;
    expect(task.status).toBe('escalated');
    const esc = (await db.d.select().from(db.t.escalations))[0]!;
    expect(esc.reason).toContain('连续 1 轮');
  });

  it('人闸 post_review：三闸绿+低风险+autoMerge 开也强制待人审', async () => {
    const db = await memDb();
    await seedBasics(db);
    let merged = 0;
    const adapter = fakeAdapter({
      mergeTask: async id => { merged += 1; return { ok: true, stage: 'merge', detail: 'ok', mergeCommit: 'abc' }; },
    });
    const t = await createTask(db, '部署类', '验收');
    const r = await engineTick(db, adapter, {
      autoMerge: true, sensitivePaths: [], maxAutoDiffChars: 20_000,
      workflow: { ...DEFAULT_WORKFLOW_SLOTS, humanGates: ['post_review'] },
    });
    const task = (await getTask(db, t.id))!;
    expect(task.status).toBe('awaiting_merge');
    expect(merged).toBe(0); // T0 被人闸硬断，mergeTask 根本没被调
    expect(r.log.some(l => l.includes('人闸 post_review'))).toBe(true);
  });
});

describe('军团化 M1.5：scout 侦察段', () => {
  it('声明 scout：先侦察后规划，简报真喂给了规划者', async () => {
    const db = await memDb();
    await seedBasics(db, [{ slug: 'scout', name: '侦察员', role: 'scout', modelRef: 'glm-5.3-flash' }]);
    const plannerArgs: any[] = [];
    const adapter = fakeAdapter({
      runScout: async () => ({ brief: '## 相关文件与机制\nsrc/db.ts 的 agents 表' }),
      runPlanner: async a => { plannerArgs.push(a); return { plan: '计划', summary: '完' }; },
    });
    const t = await createTask(db, '示例', '验收');
    const r = await engineTick(db, adapter, { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 20_000, workflow: { ...DEFAULT_WORKFLOW_SLOTS, scout: 'scout' } });
    expect(plannerArgs[0].scoutBrief).toContain('agents 表');
    expect(r.log.some(l => l.includes('规划完成'))).toBe(true);
    // 侦察留痕（cost stage=scout）由 realAdapter 生产轨写入，引擎层契约=简报真喂规划者（上方断言）
  });

  it('未声明 scout：runPlanner 不带 scoutBrief（链路零变化）', async () => {
    const db = await memDb();
    await seedBasics(db);
    const plannerArgs: any[] = [];
    const adapter = fakeAdapter({ runPlanner: async a => { plannerArgs.push(a); return { plan: '计划', summary: '完' }; } });
    await createTask(db, '示例', '验收');
    await engineTick(db, adapter); // 无 policy=默认 workflow，无 scout
    expect(plannerArgs[0].scoutBrief).toBeNull();
  });
});

describe('军团化 M2：PM 初审+拆单+父单聚合', () => {
  function pmPolicy(over: any = {}) {
    return { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 20_000, pm: 'pm-01', ...over };
  }
  async function seedPm(db: any) {
    // PM 之外链上三工位也要卡（没有内置默认卡了）；PM 卡本身在 autoAssign 后按 slug 解析
    await syncAgentCards(db, [...testCards(), { slug: 'pm-01', name: '项目大脑', role: 'pm', modelRef: 'glm-5.3-flash' }]);
  }

  it('PM split 两段化：先落草案（awaiting_decompose+事件，不建子单），人审放行后才建子单+父单转容器', async () => {
    const db = await memDb();
    await seedPm(db);
    const adapter = fakeAdapter({
      runDecompose: async () => ({
        action: 'split', reason: '任务过大',
        subtasks: [
          { title: '子A', acceptanceCriteria: '验收A' },
          { title: '子B', acceptanceCriteria: '验收B' },
        ],
      }),
    });
    const parent = await createTask(db, '大任务', '粗验收');
    const r = await engineTick(db, adapter, pmPolicy());
    // 第一段：草案落档，不建子单
    let p = (await getTask(db, parent.id))!;
    expect(p.status).toBe('awaiting_decompose');
    expect(await countRows(db, db.t.tasks, eq(db.t.tasks.parent_task_id, parent.id))).toBe(0);
    const draft = (await latestDecomposeDraft(db, parent.id))!;
    expect(draft.reason).toContain('任务过大');
    expect(draft.subtasks).toHaveLength(2);
    expect(r.log.some(l => l.includes('草案落档'))).toBe(true);
    // 空子单父单不会被 closeFinishedParents 误关（awaiting_decompose 不在其扫描范围）
    await engineTick(db, adapter, pmPolicy());
    p = (await getTask(db, parent.id))!;
    expect(p.status).toBe('awaiting_decompose');
    // 第二段：人审放行 → 子单落地 + 父单转容器
    const res = await resolveDecompose(db, parent.id, 'approve');
    expect(res.outcome).toBe('approved');
    expect(res.children).toHaveLength(2);
    p = (await getTask(db, parent.id))!;
    expect(p.status).toBe('blocked');
    const kids = await db.d.select().from(db.t.tasks).where(eq(db.t.tasks.parent_task_id, parent.id)).orderBy(asc(db.t.tasks.title));
    expect(kids[0].parent_task_id).toBe(parent.id);
  });

  it('人审改稿放行：以修改稿为准（增删改子单生效），留 gate_result 痕', async () => {
    const db = await memDb();
    await seedPm(db);
    const parent = await createTask(db, '大任务', '粗验收');
    await insertEvent(db, parent.id, 'decompose_draft', {
      reason: '草案',
      subtasks: [
        { title: '子A', acceptanceCriteria: '验收A' },
        { title: '子B', acceptanceCriteria: '验收B' },
      ],
    });
    await transitionTask(db, parent.id, 'planning'); // intake→planning
    await transitionTask(db, parent.id, 'awaiting_decompose');
    const res = await resolveDecompose(db, parent.id, 'approve', [
      { title: '子A（人改）', acceptanceCriteria: '验收A-改' },
      { title: '子C（人加）', acceptanceCriteria: '验收C' },
    ]);
    expect(res.children).toHaveLength(2);
    const kids = await db.d.select({ title: db.t.tasks.title }).from(db.t.tasks).where(eq(db.t.tasks.parent_task_id, parent.id)).orderBy(asc(db.t.tasks.title));
    expect(kids.map(k => k.title)).toEqual(['子A（人改）', '子C（人加）']);
    expect((await listEvents(db, parent.id)).some(e => e.kind === 'gate_result' && String((e.payload as any).gate) === 'decompose_review')).toBe(true);
  });

  it('人毙草案：父单升 P1 escalated，不建子单', async () => {
    const db = await memDb();
    await seedPm(db);
    const parent = await createTask(db, '大任务', '粗验收');
    await insertEvent(db, parent.id, 'decompose_draft', { reason: '草案', subtasks: [{ title: '子A', acceptanceCriteria: '验收A' }] });
    await transitionTask(db, parent.id, 'planning');
    await transitionTask(db, parent.id, 'awaiting_decompose');
    const res = await resolveDecompose(db, parent.id, 'reject');
    expect(res.outcome).toBe('rejected');
    const p = (await getTask(db, parent.id))!;
    expect(p.status).toBe('escalated');
    expect(await countRows(db, db.t.tasks, eq(db.t.tasks.parent_task_id, parent.id))).toBe(0);
  });

  it('裁决幂等守卫：非 awaiting_decompose 态调 resolveDecompose 抛人话', async () => {
    const db = await memDb();
    await seedPm(db);
    const t = await createTask(db, '普通单', '验收');
    await expect(resolveDecompose(db, t.id, 'approve')).rejects.toThrow(/仅「等拆解」态可裁决/);
  });

  it('放行守卫：草案全空壳时拒绝放行', async () => {
    const db = await memDb();
    await seedPm(db);
    const parent = await createTask(db, '大任务', '粗验收');
    await insertEvent(db, parent.id, 'decompose_draft', { reason: '草案', subtasks: [{ title: ' ', acceptanceCriteria: '' }] });
    await transitionTask(db, parent.id, 'planning');
    await transitionTask(db, parent.id, 'awaiting_decompose');
    await expect(resolveDecompose(db, parent.id, 'approve')).rejects.toThrow(/无有效子单/);
  });

  it('PM reject：升 P1 等人补规格', async () => {
    const db = await memDb();
    await seedPm(db);
    const adapter = fakeAdapter({ runDecompose: async () => ({ action: 'reject', reason: '验收标准无边界不可验证', subtasks: [] }) });
    const t = await createTask(db, '软任务', '做好一点');
    const r = await engineTick(db, adapter, pmPolicy());
    const task = (await getTask(db, t.id))!;
    expect(task.status).toBe('escalated');
    const esc = (await db.d.select().from(db.t.escalations))[0]!;
    expect(esc.reason).toContain('PM 初审打回');
    expect(r.escalated).toBe(1);
  });

  it('父单聚合：子单全 merged → 父单收官；部分完成保持 blocked', async () => {
    const db = await memDb();
    await seedPm(db);
    const adapter = fakeAdapter({
      runDecompose: async () => ({ action: 'split', reason: '拆', subtasks: [{ title: '子A', acceptanceCriteria: '验收A' }, { title: '子B', acceptanceCriteria: '验收B' }] }),
    });
    const parent = await createTask(db, '大任务', '粗验收');
    await engineTick(db, adapter, pmPolicy()); // 草案落档
    await resolveDecompose(db, parent.id, 'approve'); // 人审放行 → 2 子单，父单 blocked
    // 子A 子B 走完链路到 awaiting_merge，人工直书 merged（绕过 git，测试只关心聚合语义）
    await db.d.update(db.t.tasks).set({ status: 'merged' }).where(and(eq(db.t.tasks.parent_task_id, parent.id), eq(db.t.tasks.title, '子A')));
    let r = await engineTick(db, adapter, pmPolicy()); // 只有一半 → 不收官
    let p = (await getTask(db, parent.id))!;
    expect(p.status).toBe('blocked');
    await db.d.update(db.t.tasks).set({ status: 'merged' }).where(and(eq(db.t.tasks.parent_task_id, parent.id), eq(db.t.tasks.title, '子B')));
    r = await engineTick(db, adapter, pmPolicy()); // 全合入 → 收官
    p = (await getTask(db, parent.id))!;
    expect(p.status).toBe('merged');
    expect(r.log.some(l => l.includes('父单收官：子单 2/2'))).toBe(true);
  });

  it('子单不再拆单：PM 只审根单（防递归爆炸）', async () => {
    const db = await memDb();
    await seedPm(db);
    const decomposeCalls: string[] = [];
    const adapter = fakeAdapter({
      runDecompose: async a => {
        decomposeCalls.push(a.taskId);
        return { action: 'split', reason: '拆', subtasks: [{ title: '子A', acceptanceCriteria: '验收A' }] };
      },
    });
    const parent = await createTask(db, '大任务', '粗验收');
    await engineTick(db, adapter, pmPolicy()); // 草案落档
    await resolveDecompose(db, parent.id, 'approve'); // 放行 → 拆出子A
    const child = (await db.d.select({ id: db.t.tasks.id }).from(db.t.tasks).where(eq(db.t.tasks.parent_task_id, parent.id)))[0]!;
    await engineTick(db, adapter, pmPolicy()); // 子A 进 planning——PM 不再介入
    expect(decomposeCalls).toEqual([parent.id]); // 只有父单被 PM 审过
    const c = (await getTask(db, child.id))!;
    expect(c.status).toBe('awaiting_merge'); // 子A 正常走完链
  });

  it('无 PM 声明：runDecompose 从不被调（行为零变化）', async () => {
    const db = await memDb();
    await seedBasics(db);
    let called = false;
    const adapter = fakeAdapter({ runDecompose: async () => { called = true; return { action: 'pass', reason: '', subtasks: [] }; } });
    const t = await createTask(db, '示例', '验收');
    await engineTick(db, adapter, { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 20_000 }); // 无 pm
    expect(called).toBe(false);
    const task = (await getTask(db, t.id))!;
    expect(task.status).toBe('awaiting_merge');
  });
});

describe('父单收官本地轨（桥退役）：子单全终态 → 父单纯本地聚合关闭', () => {
  function pmPolicy(over: any = {}) {
    return { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 20_000, pm: 'pm-01', ...over };
  }

  function splitAdapter() {
    return fakeAdapter({
      runDecompose: async () => ({
        action: 'split', reason: '拆',
        subtasks: [
          { title: '子A', acceptanceCriteria: '验收A' },
          { title: '子B', acceptanceCriteria: '验收B' },
        ],
      }),
    });
  }

  /** 拆解放行后的 blocked 父单 + 2 本地子单；parentLegacy=true 时给父单挂旧桥遗留 external_ref（存量行溯源位） */
  async function seedSplitParent(db: DB, adapter: EngineAdapter, parentLegacy: boolean) {
    await syncAgentCards(db, [...testCards(), { slug: 'pm-01', name: '项目大脑', role: 'pm', modelRef: 'glm-5.3-flash' }]);
    const parent = await createTask(db, '大任务', '粗验收');
    if (parentLegacy) await patchTask(db, parent.id, { external_ref: 'plane:i1' });
    await engineTick(db, adapter, pmPolicy()); // PM 草案落档
    await resolveDecompose(db, parent.id, 'approve'); // 放行 → 2 子单，父单 blocked
    return parent;
  }

  it('拆解放行建的是本地子单：external_ref 全空（无外部回灌）', async () => {
    const db = await memDb();
    const parent = await seedSplitParent(db, splitAdapter(), false);
    const kids = await db.d.select({ external_ref: db.t.tasks.external_ref }).from(db.t.tasks).where(eq(db.t.tasks.parent_task_id, parent.id));
    expect(kids).toHaveLength(2);
    expect(kids.every(k => k.external_ref === null)).toBe(true); // 本地单不带外部指针
    const p = (await getTask(db, parent.id))!;
    expect(p.status).toBe('blocked');
  });

  it('子单全终态 → 父单收官（纯本地，无外部回写步）；带旧桥遗留 external_ref 的父单照常收官', async () => {
    const db = await memDb();
    const adapter = splitAdapter();
    const parent = await seedSplitParent(db, adapter, true); // 存量 plane: 行——收官不得因遗留指针外呼/报错
    await db.d.update(db.t.tasks).set({ status: 'merged' }).where(eq(db.t.tasks.parent_task_id, parent.id)); // 人工直书终态（只关心聚合语义）
    const r = await engineTick(db, adapter, pmPolicy());
    const p = (await getTask(db, parent.id))!;
    expect(p.status).toBe('merged'); // 引擎关单照旧
    expect(r.log.some(l => l.includes('父单收官：子单 2/2'))).toBe(true);
    expect(r.log.some(l => l.includes('Plane'))).toBe(false); // 无回写留痕（轨已删）
  });

  it('子单未全终态 → 父单保持 blocked', async () => {
    const db = await memDb();
    const adapter = splitAdapter();
    const parent = await seedSplitParent(db, adapter, false);
    await db.d.update(db.t.tasks).set({ status: 'merged' }).where(and(eq(db.t.tasks.parent_task_id, parent.id), eq(db.t.tasks.title, '子A')));
    const r = await engineTick(db, adapter, pmPolicy());
    const p = (await getTask(db, parent.id))!;
    expect(p.status).toBe('blocked');
    expect(r.log.some(l => l.includes('父单收官'))).toBe(false);
  });
});

describe('军团化 M8b：知识 brief 注入', () => {
  it('adapter 提供知识能力位时，规划者与 PM 都收到 brief', async () => {
    const db = await memDb();
    await seedBasics(db); // pm 工位绑的是 planner 卡：表里得有
    const plannerArgs: any[] = [];
    const pmArgs: any[] = [];
    const adapter = fakeAdapter({
      runPlanner: async a => { plannerArgs.push(a); return { plan: '计划', summary: '完' }; },
      runDecompose: async a => { pmArgs.push(a); return { action: 'pass' as const, reason: '', subtasks: [] }; },
    });
    const withKb: EngineAdapter = { ...adapter, knowledgeBrief: (q: string) => `KB[${q.slice(0, 10)}] D-001 SQLite 不切 PG` };
    const t = await createTask(db, '数据库选型复核', 'SQLite 相关验收');
    await engineTick(db, withKb, { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 20_000, pm: 'planner' });
    expect(plannerArgs[0].knowledgeBrief).toContain('D-001');
    expect(pmArgs[0]?.knowledgeBrief).toContain('D-001');
  });

  it('无知识能力位（老 adapter/无知识库）= brief 为 null，链路零变化', async () => {
    const db = await memDb();
    await seedBasics(db);
    const plannerArgs: any[] = [];
    const adapter = fakeAdapter({ runPlanner: async a => { plannerArgs.push(a); return { plan: '计划', summary: '完' }; } });
    const t = await createTask(db, '示例', '验收');
    await engineTick(db, adapter);
    expect(plannerArgs[0].knowledgeBrief).toBeNull();
  });
});

describe('M13：设计评审闸（可选第四闸，前端 diff 命中触发）', () => {
  async function designDb() {
    const db = await memDb();
    // 设计闸任务同样要过 autoAssign（planning/implementing 段）：基础三卡一并声明
    await syncAgentCards(db, [...testCards(), { slug: 'designer', name: '设计师', role: 'designer', modelRef: 'glm-5.3-flash' }]);
    return db;
  }
  const designPolicy = (over: Record<string, unknown> = {}) => ({
    autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 20_000,
    workflow: { ...DEFAULT_WORKFLOW_SLOTS, designer: 'designer' },
    ...over,
  });

  it('diff 命中 web/：设计闸跑，不过→打回 implementing 且意见进反馈线', async () => {
    const db = await designDb();
    const t = await createTask(db, '前端单', '验收');
    await transitionTask(db, t.id, 'planning');
    await transitionTask(db, t.id, 'implementing');
    await transitionTask(db, t.id, 'reviewing');
    const calls: any[] = [];
    const adapter = fakeAdapter({
      taskDiff: async () => 'diff --git a/web/src/x.vue b/web/src/x.vue\n+1',
      runDesignReview: async a => { calls.push(a); return { passed: false, comments: '菜单文案有 i18n 键裸奔，补词条后重提' }; },
    });
    const r = await engineTick(db, adapter, designPolicy() as never);
    expect(calls).toHaveLength(1);
    expect(calls[0].profile.slug).toBe('designer');
    const gates = (await import('../engine.js')).foldGateStatus(await (await import('../db.js')).listEvents(db, t.id));
    expect(gates.design_review).toBe('fail');
    const task = await (await import('../db.js')).getTask(db, t.id);
    expect(task?.status).toBe('implementing'); // 打回
    const { latestRejectNote } = await import('../engine.js');
    expect(await latestRejectNote(db, t.id)).toContain('设计评审打回');
    expect(await latestRejectNote(db, t.id)).toContain('i18n 键裸奔'); // 意见进反馈线
    expect(r.log.some(l => l.includes('设计评审打回'))).toBe(true);
  });

  it('diff 不命中 designPaths：免审直通（无 design_review 事件，无设计工位调用）', async () => {
    const db = await designDb();
    const t = await createTask(db, '后端单', '验收');
    await transitionTask(db, t.id, 'planning');
    await transitionTask(db, t.id, 'implementing');
    await transitionTask(db, t.id, 'reviewing');
    let called = 0;
    const adapter = fakeAdapter({
      taskDiff: async () => 'diff --git a/src/x.ts b/src/x.ts\n+1',
      runDesignReview: async () => { called += 1; return { passed: true, comments: 'x' }; },
    });
    await engineTick(db, adapter, designPolicy() as never);
    expect(called).toBe(0); // 未触发
    const gates = (await import('../engine.js')).foldGateStatus(await (await import('../db.js')).listEvents(db, t.id));
    expect(gates.design_review).toBeUndefined(); // 动态闸不出现
    const task = await (await import('../db.js')).getTask(db, t.id);
    expect(task?.status).toBe('awaiting_merge'); // 直通人审口
  });

  it('T0 政策下命中前端 diff 且设计不过：不自动合并（R1 回归锚）', async () => {
    const db = await designDb();
    const t = await createTask(db, '前端单 T0', '验收');
    await transitionTask(db, t.id, 'planning');
    await transitionTask(db, t.id, 'implementing');
    await transitionTask(db, t.id, 'reviewing');
    let merged = 0;
    const adapter = fakeAdapter({
      taskDiff: async () => 'diff --git a/web/y.vue b/web/y.vue\n+1',
      runDesignReview: async () => ({ passed: false, comments: '交互不可达' }),
      mergeTask: async () => { merged += 1; return { ok: true, stage: 'merge', detail: '', mergeCommit: 'abc' }; },
    });
    await engineTick(db, adapter, designPolicy({ autoMerge: true }) as never);
    expect(merged).toBe(0); // 设计不过，T0 不得合并
    const task = await (await import('../db.js')).getTask(db, t.id);
    expect(task?.status).toBe('implementing');
  });

  it('声明 designer 但 adapter 无 runDesignReview：升级 P1（闸不可虚设）', async () => {
    const db = await designDb();
    const t = await createTask(db, '前端单', '验收');
    await transitionTask(db, t.id, 'planning');
    await transitionTask(db, t.id, 'implementing');
    await transitionTask(db, t.id, 'reviewing');
    const adapter = fakeAdapter({ taskDiff: async () => 'diff --git a/web/z.vue b/web/z.vue\n+1' }); // 无 runDesignReview
    const r = await engineTick(db, adapter, designPolicy() as never);
    const task = await (await import('../db.js')).getTask(db, t.id);
    expect(task?.status).toBe('escalated');
    expect(r.log.some(l => l.includes('设计闸缺工位'))).toBe(true);
  });
});

describe('M13b：设计闸截图送审', () => {
  it('预放 .hardesk/design/<taskId>.png → screenshotPath 传到设计工位并随 attachFiles 送执行原语', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const pathMod = await import('node:path');
    const { makeRoles } = await import('../harness/roles.js');
    const repo = mkdtempSync(pathMod.join(tmpdir(), 'm13b-shot-'));
    const db = await memDb();
    await syncAgentCards(db, [{ slug: 'designer', name: '设计师', role: 'designer', modelRef: 'glm-5.3-flash' }]);
    const t = await createTask(db, '前端单', '验收');
    mkdirSync(pathMod.join(repo, '.hardesk', 'design'), { recursive: true });
    const shot = pathMod.join(repo, '.hardesk', 'design', `${t.id}.png`);
    writeFileSync(shot, 'fake-png');

    // 角色层：fake run 捕获 attachFiles 与 prompt
    const seen: any[] = [];
    const roles = makeRoles({ pi: async (prompt, opts) => { seen.push({ prompt, opts }); return { text: '{"passed": true, "comments": "过"}', usage: { input: 1, output: 1 } }; } }, 'pi');
    const r = await roles.designer({ task: { id: t.id, title: '前端单', acceptanceCriteria: '验收' }, profile: { name: '设计师', role: 'designer', domain: 'general', modelRef: 'glm-5.3-flash' }, diff: 'diff --git a/web/a.vue b/web/a.vue', screenshotPath: shot });
    expect(r.passed).toBe(true);
    expect(seen[0].opts.attachFiles).toEqual([shot]);
    expect(seen[0].prompt).toContain('截图所见');

    // 引擎层：设计闸发现图并传 screenshotPath
    await transitionTask(db, t.id, 'planning');
    await transitionTask(db, t.id, 'implementing');
    await transitionTask(db, t.id, 'reviewing');
    const designArgs: any[] = [];
    const adapter = fakeAdapter({
      taskDiff: async () => 'diff --git a/web/src/x.vue b/web/src/x.vue\n+1',
      runDesignReview: async a => { designArgs.push(a); return { passed: true, comments: '过' }; },
    });
    await engineTick(db, adapter, { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 20_000, workflow: { ...DEFAULT_WORKFLOW_SLOTS, designer: 'designer' } } as never, { repoRoot: repo });
    expect(designArgs[0]?.screenshotPath).toBe(shot);
  });

  it('无截图：screenshotPath 不传（纯 diff 审），prompt 标注无图模式', async () => {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const pathMod = await import('node:path');
    const repo = mkdtempSync(pathMod.join(tmpdir(), 'm13b-noshot-'));
    const db = await memDb();
    await syncAgentCards(db, [{ slug: 'designer', name: '设计师', role: 'designer', modelRef: 'glm-5.3-flash' }]);
    const t = await createTask(db, '前端单', '验收');
    await transitionTask(db, t.id, 'planning');
    await transitionTask(db, t.id, 'implementing');
    await transitionTask(db, t.id, 'reviewing');
    const designArgs: any[] = [];
    const adapter = fakeAdapter({
      taskDiff: async () => 'diff --git a/web/src/y.vue b/web/src/y.vue\n+1',
      runDesignReview: async a => { designArgs.push(a); return { passed: true, comments: '过' }; },
    });
    await engineTick(db, adapter, { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 20_000, workflow: { ...DEFAULT_WORKFLOW_SLOTS, designer: 'designer' } } as never, { repoRoot: repo });
    expect(designArgs[0]?.screenshotPath).toBeUndefined();
  });
});

// —— 合并幂等闸（2026-11-13 案）：五入口收口（mergeAndCloseAsync / T0 直调旁路 / REST / tRPC / 桥）——
describe('合并幂等闸（任务级并发保护）', () => {
  const noCfg = { repoRoot: '/nonexistent', baseBranch: 'master', checks: [] } as never;

  async function greenAwaitingMerge(db: DB, title = '示例'): Promise<string> {
    const t = await createTask(db, title, '验收');
    for (const g of ['self_check', 'rerun', 'review']) {
      await insertEvent(db, t.id, 'gate_result', { gate: g, passed: true });
    }
    await patchTask(db, t.id, { status: 'awaiting_merge' });
    return t.id;
  }

  it('mergeAndCloseAsync：撞闸 → 人话「合并中」异常；不 P2、状态原地、锁仍在（finally 由持有方释放）', async () => {
    const db = await memDb();
    const id = await greenAwaitingMerge(db);
    const release = await acquireMergeLease(db, id); // 模拟 CLI 进程正在合并该任务
    await expect(mergeAndCloseAsync(db, noCfg, id)).rejects.toBeInstanceOf(MergeInProgressError);
    await expect(mergeAndCloseAsync(db, noCfg, id)).rejects.toThrow(/合并中/);
    const task = (await getTask(db, id))!;
    expect(task.status).toBe('awaiting_merge');
    expect(await countRows(db, db.t.escalations)).toBe(0);
    await release();
  });

  it('mergeAndCloseAsync：真失败（分支不存在）→ 仍 C-004 P2；finally 释放锁（随后可再拿）', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { execFileSync } = await import('node:child_process');
    const dir = mkdtempSync(join(tmpdir(), 'hardesk-true-fail-'));
    const git = (s: string) => execFileSync('git', s.split(' '), { cwd: dir, encoding: 'utf8' });
    git('init -b master');
    writeFileSync(join(dir, 'a.txt'), 'a');
    git('add .');
    git('-c user.email=t@t -c user.name=t commit -m base');
    const db = await memDb();
    const id = await greenAwaitingMerge(db, '无分支任务');
    const cfg = { repoRoot: dir, baseBranch: 'master', checks: [] } as never;
    await expect(mergeAndCloseAsync(db, cfg, id)).rejects.toThrow(); // 真失败：git merge 无 hardesk/ 分支
    const row = (await getTask(db, id))!;
    expect(row.status).toBe('escalated'); // 真失败仍走 C-004 升级，不被 409 闸吞掉
    const esc = (await db.d.select({ severity: db.t.escalations.severity }).from(db.t.escalations).orderBy(desc(db.t.escalations.created_at)).limit(1))[0]!;
    expect(esc.severity).toBe('P2');
    const release2 = await acquireMergeLease(db, id); // finally 已放锁：可再拿
    await release2();
  }, 60_000); // 真仓 git 合并＋重试全程，慢机器上 5 秒兜不住（实测约 6 秒），与同文件其它真跑用例同档

  it('T0 直调旁路（realAdapter.mergeTask）：撞闸 → MergeInProgressError（不碰 git 即拒）', async () => {
    const db = await memDb();
    const t = await createTask(db, '示例', '验收');
    const release = await acquireMergeLease(db, t.id);
    const adapter = realAdapter({ db, cfg: noCfg });
    await expect(adapter.mergeTask!(t.id)).rejects.toBeInstanceOf(MergeInProgressError);
    await release();
  });

  it('tick T0 自动合并撞闸：本拍跳过不升 P2，任务原地等下一拍', async () => {
    const db = await memDb();
    await seedBasics(db);
    const adapter = fakeAdapter({
      mergeTask: async () => { throw new MergeInProgressError(new Date().toISOString()); },
    });
    const t = await createTask(db, '小改动', '验收');
    const r = await engineTick(db, adapter, { autoMerge: true, sensitivePaths: [], maxAutoDiffChars: 20_000 });
    const task = (await getTask(db, t.id))!;
    expect(task.status).toBe('reviewing'); // 未 merged、未 escalated：hold 等下一拍
    expect(await countRows(db, db.t.escalations)).toBe(0); // 撞闸 ≠ 合并失败，绝不假 P2
    expect(r.log.some(l => l.includes('合并中'))).toBe(true); // 看板可分辨「在合并」
  });
});

// Slice 3a 测试：DAG 驱动执行（workflows/*.json 为执行真相）。
// 六景：迷你图全链推进 / reject 走 main[1] 回施工 / 拆解 hold+放行 /
// PM 选管线落库+走所选图 / 坏工作流 legacy 回退 / 无 station 存量单自初始化。
import { describe, it, expect, afterEach, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb, syncAgentCards, listBriefs, getTask, listEvents, type AgentCardDecl } from '../db.js';
import { patchTask } from './db-fixture.js';
import { testCards } from './project-fixture.js';
import { createTask, engineTick, resolveDecompose, resolveNovel, latestDecomposeDraft, resumeTask, type EngineAdapter, type TickPolicy } from '../engine.js';
import { shutdownPool } from '../db/pg.js';

/** 基础三卡（planner/implementer/reviewer）：没有内置默认卡，图上 PM/施工工位的 autoAssign 全靠表里声明的卡 */
async function seedBasics(db: Awaited<ReturnType<typeof openDb>>, extra: AgentCardDecl[] = []): Promise<void> {
  await syncAgentCards(db, [...testCards(), ...extra]);
}

const tmps: string[] = [];
function repoWithWorkflow(files: Record<string, unknown>): string {
  const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-dag-'));
  tmps.push(repo);
  mkdirSync(path.join(repo, '.git'), { recursive: true });
  mkdirSync(path.join(repo, 'workflows'), { recursive: true });
  for (const [name, doc] of Object.entries(files)) writeFileSync(path.join(repo, 'workflows', `${name}.json`), JSON.stringify(doc));
  return repo;
}
afterEach(() => { for (const t of tmps.splice(0)) { try { rmSync(t, { recursive: true, force: true }); } catch { /* WAL 锁容忍 */ } } });
afterAll(async () => { await shutdownPool(); });

/** 迷你图：进件→PM→规划→施工→自检(闸)→编审(双出口)→复验→合并→完成 */
function miniDoc(name = 'dev') {
  const N = (name_: string, type: string, parameters: Record<string, unknown> = {}, position: [number, number] = [0, 0]) =>
    ({ name: name_, type, typeVersion: 1, position, parameters });
  return {
    name,
    description: '测试迷你管线',
    nodes: [
      N('进件', 'hardesk.station.intake', {}, [0, 0]),
      N('PM', 'hardesk.station.pm', { card: 'pm' }, [200, 0]),
      N('规划', 'hardesk.station.planner', { card: 'planner' }, [400, 0]),
      N('施工', 'hardesk.station.implementer', { card: 'implementer' }, [600, 0]),
      N('自检', 'hardesk.gate.selfcheck', { gate: 'self_check' }, [800, 0]),
      N('编审', 'hardesk.station.reviewer', { card: 'reviewer', outputs: ['flow:通过', 'reject:打回'] }, [1000, 0]),
      N('复验', 'hardesk.gate.rerun', { gate: 'rerun' }, [1200, 0]),
      N('合并', 'hardesk.gate.merge', {}, [1400, 0]),
      N('完成', 'hardesk.station.done', {}, [1600, 0]),
    ],
    connections: {
      进件: { main: [[{ node: 'PM', type: 'main', index: 0 }]] },
      PM: { main: [[{ node: '规划', type: 'main', index: 0 }]] },
      规划: { main: [[{ node: '施工', type: 'main', index: 0 }]] },
      施工: { main: [[{ node: '自检', type: 'main', index: 0 }]] },
      自检: { main: [[{ node: '编审', type: 'main', index: 0 }]] },
      编审: { main: [[{ node: '复验', type: 'main', index: 0 }], [{ node: '施工', type: 'main', index: 0 }]] },
      复验: { main: [[{ node: '合并', type: 'main', index: 0 }]] },
      合并: { main: [[{ node: '完成', type: 'main', index: 0 }]] },
    },
  };
}

function fakeAdapter(over: Record<string, unknown> = {}): EngineAdapter {
  return {
    prepareWorktree: async () => '/wt/task',
    runPlanner: async () => ({ plan: '## 计划\n做', summary: '完成' }),
    runImplementer: async () => ({ finished: true, summary: '完成' }),
    runReviewer: async () => ({ passed: true, comments: '通过' }),
    runSelfCheck: async () => ({ passed: true, detail: '绿' }),
    runRerun: async () => ({ passed: true, detail: '绿' }),
    taskDiff: async () => 'diff --git a/x b/x',
    commitWorktree: async () => {},
    mergeTask: async () => ({ ok: true, mergeCommit: 'abc123def456', stage: '', detail: '' }),
    ...over,
  } as unknown as EngineAdapter;
}

const noAutoPolicy: TickPolicy = { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 1 };
const autoPolicy: TickPolicy = { autoMerge: true, sensitivePaths: [], maxAutoDiffChars: 999_999 };

describe('Slice 3a：DAG 驱动执行', () => {
  it('①迷你图全链：intake→…→T0 自动合并，station 沿图推进到终点', async () => {
    const repo = repoWithWorkflow({ dev: miniDoc() });
    const db = await openDb(':memory:');
    await seedBasics(db);
    const t = await createTask(db, '示例单', '验收');
    const r = await engineTick(db, fakeAdapter(), autoPolicy, { repoRoot: repo });
    const row = (await getTask(db, t.id))!;
    expect(row.status).toBe('merged');
    expect(row.station).toBe('完成');
    expect(r.log.some(l => l.includes('T0 自动合并'))).toBe(true);
  });

  it('②评审 reject：走 main[1] 回施工节点；重做过审后停在合并闸（T1）', async () => {
    const repo = repoWithWorkflow({ dev: miniDoc() });
    const db = await openDb(':memory:');
    await seedBasics(db);
    const t = await createTask(db, '打回单', '验收');
    let call = 0;
    const adapter = fakeAdapter({ runReviewer: async () => (call++ === 0 ? { passed: false, comments: '第一轮打回：X 不对' } : { passed: true, comments: '改好了' }) });
    await engineTick(db, adapter, noAutoPolicy, { repoRoot: repo });
    const mid = (await getTask(db, t.id))!;
    expect(mid.status).toBe('implementing');
    expect(mid.station).toBe('施工');
    await engineTick(db, adapter, noAutoPolicy, { repoRoot: repo });
    const end = (await getTask(db, t.id))!;
    expect(end.status).toBe('awaiting_merge');
    expect(end.station).toBe('合并');
  });

  it.each(['graph', 'legacy'])('评审超时只重试一次，不打回或合并（%s）', async (mode) => {
    const cfg = mode === 'graph' ? { repoRoot: repoWithWorkflow({ dev: miniDoc() }) } : undefined;
    const db = await openDb(':memory:');
    await seedBasics(db);
    const t = await createTask(db, '评审超时', '验收');
    let implements_ = 0, reviews = 0, merges = 0;
    const adapter = fakeAdapter({
      runImplementer: async () => { implements_ += 1; return { finished: true, summary: '好了' }; },
      runReviewer: async () => {
        reviews += 1;
        if (mode === 'legacy') throw Object.assign(new Error('超时'), { code: 'ETIMEDOUT' });
        return { passed: null, comments: '超时', retryable: true };
      },
      mergeTask: async () => { merges += 1; throw new Error('不应合并'); },
    });
    await engineTick(db, adapter, autoPolicy, cfg);
    expect(await getTask(db, t.id)).toMatchObject({ status: 'reviewing', station: mode === 'graph' ? '编审' : null });
    await engineTick(db, adapter, autoPolicy, cfg);
    expect(await getTask(db, t.id)).toMatchObject({ status: 'escalated', station: mode === 'graph' ? '编审' : null });
    await engineTick(db, adapter, autoPolicy, cfg);
    expect({ implements_, reviews, merges }).toEqual({ implements_: 1, reviews: 2, merges: 0 });
    const events = await listEvents(db, t.id);
    expect(events.filter(e => e.kind === 'review_execution_failed')).toHaveLength(2);
    expect(events.some(e => e.kind === 'gate_result' && e.payload.gate === 'review')).toBe(false);
    expect(events.some(e => e.kind === 'transition_note' && e.payload.to === 'implementing')).toBe(false);
  });

  it.each(['graph', 'legacy'])('无设计结论不通过旧评审结果放行（%s）', async (mode) => {
    const doc = miniDoc();
    doc.nodes.push({ name: '设计评审', type: 'hardesk.station.designer', typeVersion: 1, position: [0, 0], parameters: { card: 'ux-review' } });
    const target = doc.connections.编审.main[0][0];
    target.node = '设计评审';
    Object.assign(doc.connections, { 设计评审: { main: [[{ ...target, node: '复验' }]] } });
    const cfg = mode === 'graph' ? { repoRoot: repoWithWorkflow({ dev: doc }) } : undefined;
    const db = await openDb(':memory:');
    await seedBasics(db, [{ slug: 'ux-review', name: '专用设计卡', role: 'designer', modelRef: 'glm-5.3-flash' }]);
    const t = await createTask(db, '设计评审无输出', '验收');
    const adapter = fakeAdapter({
      taskDiff: async () => 'diff --git a/web/x b/web/x',
      runDesignReview: async ({ profile }: { profile: { slug: string } }) => {
        expect(profile.slug).toBe('ux-review');
        return { passed: null, comments: '结论不可解析' };
      },
      mergeTask: async () => { throw new Error('不应合并'); },
    });
    await engineTick(db, adapter, { ...autoPolicy, workflow: { planner: 'planner', implementer: 'implementer', reviewer: 'reviewer', designer: 'ux-review' } }, cfg);
    expect(await getTask(db, t.id)).toMatchObject({ status: 'escalated', station: mode === 'graph' ? '设计评审' : null });
    const events = await listEvents(db, t.id);
    expect(events.find(e => e.kind === 'review_execution_failed')?.payload.gate).toBe('design_review');
    expect(events.some(e => e.kind === 'gate_result' && e.payload.gate === 'design_review')).toBe(false);
  });

  it('侦察调用画布绑定的卡，而不是任务默认卡', async () => {
    const doc = miniDoc();
    doc.nodes.push({ name: '侦察', type: 'hardesk.station.scout', typeVersion: 1, position: [0, 0], parameters: { card: 'scout-special' } });
    doc.connections.进件.main[0][0].node = '侦察';
    Object.assign(doc.connections, { 侦察: { main: [[{ node: 'PM', type: 'main', index: 0 }]] } });
    const db = await openDb(':memory:');
    await seedBasics(db, [{ slug: 'scout-special', name: '指定侦察卡', role: 'scout', modelRef: 'glm-5.3-flash' }]);
    const t = await createTask(db, '侦察换卡', '验收');
    const called: string[] = [];
    await engineTick(db, fakeAdapter({ runScout: async ({ profile }: { profile: { slug: string } }) => {
      called.push(profile.slug);
      return { brief: '侦察完成' };
    } }), autoPolicy, { repoRoot: repoWithWorkflow({ dev: doc }) });
    expect(called).toEqual(['scout-special']);
    expect(await getTask(db, t.id)).toMatchObject({ status: 'merged' });
  });

  it('直连「合并」不绕过门禁写成已合并', async () => {
    const doc = miniDoc();
    doc.connections.进件.main[0][0].node = '合并';
    const db = await openDb(':memory:');
    const t = await createTask(db, '测试错误连线', '验收');
    await engineTick(db, fakeAdapter({ mergeTask: async () => { throw new Error('不应调用合并'); } }), autoPolicy,
      { repoRoot: repoWithWorkflow({ dev: doc }) });
    expect(await getTask(db, t.id)).toMatchObject({ status: 'escalated', station: '合并', merge_commit: null });
  });

  it('直连「完成」：没合并就到终点 → 停下等人（2026-12-04 手搭管线：不再升 P1，也不写成已合并）', async () => {
    const doc = miniDoc();
    doc.connections.进件.main[0][0].node = '完成';
    const db = await openDb(':memory:');
    const t = await createTask(db, '测试错误连线', '验收');
    await engineTick(db, fakeAdapter({ mergeTask: async () => { throw new Error('不应调用合并'); } }), autoPolicy,
      { repoRoot: repoWithWorkflow({ dev: doc }) });
    expect(await getTask(db, t.id)).toMatchObject({ status: 'awaiting_human', station: '完成', merge_commit: null });
    expect((await listEvents(db, t.id, 'hold')).at(-1)?.payload).toMatchObject({ kind: 'unmerged', station: '完成' });
  });

  it('③拆解 hold：split 草案等人审（状态与图位停对），放行转容器语义不变', async () => {
    const repo = repoWithWorkflow({ dev: miniDoc() });
    const db = await openDb(':memory:');
    await seedBasics(db, [{ slug: 'pm', name: 'PM', role: 'pm', modelRef: 'glm-5.3-flash' }]);
    const t = await createTask(db, '大任务', '粗验收');
    const adapter = fakeAdapter({
      runDecompose: async () => ({ action: 'split', reason: '过大', subtasks: [{ title: '子A', acceptanceCriteria: '验收A' }] }),
    });
    await engineTick(db, adapter, { ...noAutoPolicy, pm: 'pm' }, { repoRoot: repo });
    let row = (await getTask(db, t.id))!;
    expect(row.status).toBe('awaiting_decompose');
    await resolveDecompose(db, t.id, 'approve', undefined, repo);
    row = (await getTask(db, t.id))!;
    expect(row.status).toBe('blocked');
  });

  it('④PM 选管线：双管线清单注入，decision.workflow 落库且该单走所选图', async () => {
    const copyDoc = miniDoc('copy');
    copyDoc.description = '内容线：文案类单据';
    const repo = repoWithWorkflow({ dev: miniDoc(), copy: copyDoc });
    const db = await openDb(':memory:');
    await seedBasics(db, [{ slug: 'pm', name: 'PM', role: 'pm', modelRef: 'glm-5.3-flash' }]);
    const seen: unknown[] = [];
    const adapter = fakeAdapter({
      runDecompose: async (args: any) => {
        seen.push(args.workflows);
        return { action: 'pass', reason: '内容单走 copy', subtasks: [], workflow: 'copy' };
      },
    });
    const t = await createTask(db, '写产品文案', '①改 README 语气');
    await engineTick(db, adapter, { ...autoPolicy, pm: 'pm' }, { repoRoot: repo }); // 第一拍：PM 选 copy 即停（不跨图串门）
    expect((seen[0] as any[]).map((w: any) => w.file)).toEqual(['copy', 'dev']);
    let row = (await getTask(db, t.id))!;
    expect(row.workflow).toBe('copy');
    expect(row.status).toBe('planning'); // 换线停拍
    await engineTick(db, adapter, autoPolicy, { repoRoot: repo }); // 第二拍：按 copy 图走完
    row = (await getTask(db, t.id))!;
    expect(row.status).toBe('merged');
    expect(row.station).toBe('完成');
  });

  it('⑤坏工作流文件：整拍 legacy 回退+警告日志，行为与无文件一致', async () => {
    const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-badwf-'));
    tmps.push(repo);
    mkdirSync(path.join(repo, '.git'), { recursive: true });
    mkdirSync(path.join(repo, 'workflows'), { recursive: true });
    writeFileSync(path.join(repo, 'workflows', 'dev.json'), JSON.stringify({ name: 'dev', nodes: [], connections: { 幽灵: { main: [[{ node: '不存在' }]] } } }));
    const db = await openDb(':memory:');
    await seedBasics(db);
    const t = await createTask(db, '回退单', '验收');
    const r = await engineTick(db, fakeAdapter(), noAutoPolicy, { repoRoot: repo });
    expect(r.log.some(l => l.includes('解析失败'))).toBe(true);
    const row = (await getTask(db, t.id))!;
    expect(row.status).toBe('awaiting_merge');
    expect(row.station).toBe(null);
  });

  it('⑥无 station 存量单：DAG 拍自初始化从入口后继起步走完全程', async () => {
    const repo = repoWithWorkflow({ dev: miniDoc() });
    const db = await openDb(':memory:');
    await seedBasics(db);
    const t = await createTask(db, '存量单', '验收');
    await patchTask(db, t.id, { status: 'planning' });
    await engineTick(db, fakeAdapter(), noAutoPolicy, { repoRoot: repo });
    const row = (await getTask(db, t.id))!;
    expect(row.status).toBe('awaiting_merge');
    expect(row.station).toBe('合并');
  });
});

// 阵列分诊（2026-11-17）：PM 初审 fit=novel（清单内无适配）→ 不硬塞现成管线，
// 带「需阵列组装」标记转 awaiting_decompose 人审（复用拆解闸模式），
// 人可处置=强行路由指定管线 / 起草新阵列（编排官单落地后自动衔接）/ 废弃。
// routine 单（缺 fit/显式 routed）路由行为零变化。
describe('阵列分诊：novel 单需组装进人审，routine 单路由零变化', () => {
  const novelReason = '清单内两线均不适配：需新阵列（视频剪辑无现成管线）';

  function twoPipeRepo() {
    const copyDoc = miniDoc('copy');
    copyDoc.description = '内容线：文案类单据';
    return repoWithWorkflow({ dev: miniDoc(), copy: copyDoc });
  }

  it('⑦novel 标记路径：PM 判 novel → awaiting_decompose+事件 fit:novel+brief 带标记，不进规划不选管线', async () => {
    const repo = twoPipeRepo();
    const db = await openDb(':memory:');
    await seedBasics(db, [{ slug: 'pm', name: 'PM', role: 'pm', modelRef: 'glm-5.3-flash' }]);
    let plannerCalls = 0;
    const adapter = fakeAdapter({
      runDecompose: async () => ({ action: 'pass', fit: 'novel', reason: novelReason, subtasks: [] }),
      runPlanner: async () => { plannerCalls += 1; return { plan: '## 计划\n做', summary: '完成' }; },
    });
    const t = await createTask(db, '搭视频剪辑阵列', '验收');
    await engineTick(db, adapter, { ...noAutoPolicy, pm: 'pm' }, { repoRoot: repo });
    const row = (await getTask(db, t.id))!;
    expect(row.status).toBe('awaiting_decompose'); // 复用拆解闸人审 hold 位
    expect(row.workflow).toBe(null); // 不硬塞管线：workflow 不落库
    const draft = await latestDecomposeDraft(db, t.id);
    expect(draft?.fit).toBe('novel');
    expect(draft?.reason).toContain('需新阵列');
    const brief = (await listBriefs(db, { status: 'open' })).find(b => b.task_id === t.id);
    expect(brief?.title).toContain('需阵列组装');
    expect(plannerCalls).toBe(0); // 不进规划——没被硬塞进任何管线执行
  });

  it('⑧novel 处置一：人审强行路由 copy → 跳过 PM 重审直走该线到完', async () => {
    const repo = twoPipeRepo();
    const db = await openDb(':memory:');
    await seedBasics(db, [{ slug: 'pm', name: 'PM', role: 'pm', modelRef: 'glm-5.3-flash' }]);
    let decomposeCalls = 0;
    const adapter = fakeAdapter({
      runDecompose: async () => { decomposeCalls += 1; return { action: 'pass', fit: 'novel', reason: novelReason, subtasks: [] }; },
    });
    const t = await createTask(db, '搭视频剪辑阵列', '验收');
    await engineTick(db, adapter, { ...noAutoPolicy, pm: 'pm' }, { repoRoot: repo }); // novel hold
    const r = await resolveNovel(db, t.id, { kind: 'route', workflow: 'copy' }, repo);
    expect(r.outcome).toBe('routed');
    let row = (await getTask(db, t.id))!;
    expect(row.status).toBe('planning');
    expect(row.workflow).toBe('copy');
    await engineTick(db, adapter, { ...autoPolicy, pm: 'pm' }, { repoRoot: repo }); // 强行路由后走完
    row = (await getTask(db, t.id))!;
    expect(row.status).toBe('merged');
    expect(row.station).toBe('完成');
    expect(decomposeCalls).toBe(1); // 强行路由=人拍板，PM 不重审（novel 判定不再拦截）
  });

  it('⑨novel 处置二：起草新阵列 → 编排官单落地（子单指向原需求），原单保持等人审衔接', async () => {
    const repo = twoPipeRepo();
    const db = await openDb(':memory:');
    await seedBasics(db, [{ slug: 'pm', name: 'PM', role: 'pm', modelRef: 'glm-5.3-flash' }]);
    const adapter = fakeAdapter({
      runDecompose: async () => ({ action: 'pass', fit: 'novel', reason: novelReason, subtasks: [] }),
    });
    const t = await createTask(db, '搭视频剪辑阵列', '验收');
    await engineTick(db, adapter, { ...noAutoPolicy, pm: 'pm' }, { repoRoot: repo });
    const r = await resolveNovel(db, t.id, { kind: 'assemble' }, repo);
    expect(r.outcome).toBe('assembling');
    const row = (await getTask(db, t.id))!;
    expect(row.status).toBe('awaiting_decompose'); // 原单保持 hold：新阵列落地后回此强行路由
    expect(r.childTaskId).toBeTruthy();
    const kid = (await getTask(db, r.childTaskId!))!;
    expect(kid.title).toContain('起草新阵列');
    expect(kid.acceptance_criteria).toContain(t.title); // 编排官单带原单需求
    expect(kid.acceptance_criteria).toContain(t.id.slice(0, 8)); // 落地后回强行路由的衔接锚
  });

  it('⑩novel 处置三：废弃 → abandoned 终态，战报闭环', async () => {
    const repo = twoPipeRepo();
    const db = await openDb(':memory:');
    await seedBasics(db, [{ slug: 'pm', name: 'PM', role: 'pm', modelRef: 'glm-5.3-flash' }]);
    const adapter = fakeAdapter({
      runDecompose: async () => ({ action: 'pass', fit: 'novel', reason: novelReason, subtasks: [] }),
    });
    const t = await createTask(db, '搭视频剪辑阵列', '验收');
    await engineTick(db, adapter, { ...noAutoPolicy, pm: 'pm' }, { repoRoot: repo });
    const r = await resolveNovel(db, t.id, { kind: 'discard' }, repo);
    expect(r.outcome).toBe('discarded');
    const row = (await getTask(db, t.id))!;
    expect(row.status).toBe('abandoned');
    expect((await listBriefs(db, { status: 'open' })).some(b => b.task_id === t.id)).toBe(false); // 需阵列组装战报随处置闭环
  });

  it('⑪novel 裁决幂等守卫：非 awaiting_decompose 态调 resolveNovel 抛人话；拆解裁决器不碰 novel 单', async () => {
    const repo = twoPipeRepo();
    const db = await openDb(':memory:');
    await seedBasics(db, [{ slug: 'pm', name: 'PM', role: 'pm', modelRef: 'glm-5.3-flash' }]);
    const adapter = fakeAdapter({
      runDecompose: async () => ({ action: 'pass', fit: 'novel', reason: novelReason, subtasks: [] }),
    });
    const t = await createTask(db, '搭视频剪辑阵列', '验收');
    await engineTick(db, adapter, { ...noAutoPolicy, pm: 'pm' }, { repoRoot: repo });
    await expect(resolveNovel(db, t.id, { kind: 'discard' }, repo)).resolves.toMatchObject({ outcome: 'discarded' });
    await expect(resolveNovel(db, t.id, { kind: 'discard' }, repo)).rejects.toThrow(/仅「等拆解」态/); // 幂等守卫
    const t2 = await createTask(db, '又一张 novel 单', '验收');
    await engineTick(db, adapter, { ...noAutoPolicy, pm: 'pm' }, { repoRoot: repo });
    await expect(resolveDecompose(db, t2.id, 'approve')).rejects.toThrow(/novel/); // 拆解裁决器指路 novel 处置面
    await expect(resolveNovel(db, t2.id, { kind: 'route', workflow: 'ghost' }, repo)).rejects.toThrow(/管线/); // 强行路由只认清单内管线
  });

  it('⑫routine 零变化：显式 fit:routed+选线 → 与既有选线路径行为一致（换线停拍→走完，无 hold 无 novel 事件）', async () => {
    const repo = twoPipeRepo();
    const db = await openDb(':memory:');
    await seedBasics(db, [{ slug: 'pm', name: 'PM', role: 'pm', modelRef: 'glm-5.3-flash' }]);
    const adapter = fakeAdapter({
      runDecompose: async () => ({ action: 'pass', fit: 'routed', reason: '内容单走 copy', subtasks: [], workflow: 'copy' }),
    });
    const t = await createTask(db, '写产品文案', '①改 README 语气');
    await engineTick(db, adapter, { ...autoPolicy, pm: 'pm' }, { repoRoot: repo }); // 第一拍：选 copy 即停（不跨图串门）
    let row = (await getTask(db, t.id))!;
    expect(row.workflow).toBe('copy');
    expect(row.status).toBe('planning'); // 换线停拍（与无 fit 旧形态同拍）
    await engineTick(db, adapter, autoPolicy, { repoRoot: repo }); // 第二拍：按 copy 图走完
    row = (await getTask(db, t.id))!;
    expect(row.status).toBe('merged');
    expect(row.station).toBe('完成');
  });
});

// 2026-12-19 夜复查抓到的缺口：军团卡上的运行上限在手搭节点上生效了，但老工位线（copy / dev 这类用卡片的流程）上
// 施工没出结果只会 throw——异常被拍级兜底记一行日志，任务原地留在工位，下一拍再跑、再撞预算，每拍重花一遍、没有尽头；
// 规划／侦察／PM 撞了预算则按「无规划直进／空简报／pass 放行」悄悄降级。现在：没跑完就停下等人，原因带执行器原话。
describe('老工位线：执行器没跑完（预算耗尽、重试耗尽）→ 停下等人', () => {
  const BUDGET = '预算耗尽：这次调用已用 1980 credits，超过上限 1500，已终止';
  const lastHold = async (db: Awaited<ReturnType<typeof openDb>>, id: string) => {
    const payload = (await listEvents(db, id, 'hold')).at(-1)?.payload as { kind?: string; reason?: string } | undefined;
    return payload ? { kind: payload.kind, reason: payload.reason } : null;
  };
  const cfgFor = (mode: string, doc = miniDoc()) => (mode === 'graph' ? { repoRoot: repoWithWorkflow({ dev: doc }) } : undefined);

  it.each(['graph', 'legacy'])('施工没出结果：停下等人并带上原因；下一拍不重跑（%s）', async (mode) => {
    const cfg = cfgFor(mode);
    const db = await openDb(':memory:');
    await seedBasics(db);
    const t = await createTask(db, '预算设小了', '验收');
    let implements_ = 0;
    const adapter = fakeAdapter({
      runImplementer: async () => { implements_ += 1; return { finished: false, summary: BUDGET }; },
      runReviewer: async () => { throw new Error('没跑完不该走到评审'); },
    });
    await engineTick(db, adapter, noAutoPolicy, cfg);
    expect(await getTask(db, t.id)).toMatchObject({ status: 'awaiting_human' });
    expect(await lastHold(db, t.id)).toEqual({ kind: 'run_failed', reason: `「施工」没有跑完：${BUDGET}` });
    await engineTick(db, adapter, noAutoPolicy, cfg);
    expect(implements_).toBe(1);
    // 人调高卡上的预算后点「继续」：回施工重跑，这回跑完了就照常往下走
    await resumeTask(db, cfg?.repoRoot, t.id, '');
    await engineTick(db, fakeAdapter(), noAutoPolicy, cfg);
    expect(await getTask(db, t.id)).toMatchObject({ status: 'awaiting_merge' });
  });

  it.each(['graph', 'legacy'])('规划没跑完：不再按「无规划直进」降级；继续后回规划重跑（%s）', async (mode) => {
    const cfg = cfgFor(mode);
    const db = await openDb(':memory:');
    await seedBasics(db);
    const t = await createTask(db, '规划撞预算', '验收');
    let plans = 0;
    let implements_ = 0;
    const adapter = fakeAdapter({
      runPlanner: async () => { plans += 1; return plans === 1 ? { plan: '', summary: '规划无产出', halt: BUDGET } : { plan: '## 计划\n做', summary: '完成' }; },
      runImplementer: async () => { implements_ += 1; return { finished: true, summary: '好了' }; },
    });
    await engineTick(db, adapter, noAutoPolicy, cfg);
    expect(await getTask(db, t.id)).toMatchObject({ status: 'awaiting_human' });
    expect(await lastHold(db, t.id)).toEqual({ kind: 'run_failed', reason: `「规划」没有跑完：${BUDGET}` });
    expect(implements_).toBe(0);
    await resumeTask(db, cfg?.repoRoot, t.id, '');
    await engineTick(db, adapter, noAutoPolicy, cfg);
    expect({ plans, implements_ }).toEqual({ plans: 2, implements_: 1 }); // 续跑时规划重跑了一次，不是跳过它直进施工
    expect((await getTask(db, t.id))!.plan).toContain('做');
  });

  it.each(['pm', 'scout'])('图上的 %s 工位没跑完：同样停下等人，不按 pass 放行／空简报降级', async (station) => {
    const doc = miniDoc();
    if (station === 'scout') {
      doc.nodes.push({ name: '侦察', type: 'hardesk.station.scout', typeVersion: 1, position: [0, 0], parameters: { card: 'scout' } });
      const wires = doc.connections as Record<string, { main: { node: string; type: string; index: number }[][] }>;
      wires.进件.main[0][0]!.node = '侦察';
      wires.侦察 = { main: [[{ node: 'PM', type: 'main', index: 0 }]] };
    }
    const repo = repoWithWorkflow({ dev: doc });
    const db = await openDb(':memory:');
    await seedBasics(db, [{ slug: 'pm', name: 'PM', role: 'pm', modelRef: 'glm-5.3-flash' }, { slug: 'scout', name: '侦察', role: 'scout', modelRef: 'glm-5.3-flash' }]);
    const t = await createTask(db, '撞预算', '验收');
    const adapter = fakeAdapter({
      runDecompose: async () => ({ action: 'pass', fit: 'routed', reason: '', subtasks: [], halt: BUDGET }),
      runScout: async () => ({ brief: '', halt: BUDGET }),
      runPlanner: async () => { throw new Error(`${station} 没跑完不该走到规划`); },
    });
    await engineTick(db, adapter, { ...noAutoPolicy, pm: 'pm' }, { repoRoot: repo });
    expect(await getTask(db, t.id)).toMatchObject({ status: 'awaiting_human' });
    expect(await lastHold(db, t.id)).toEqual({ kind: 'run_failed', reason: `「${station === 'pm' ? 'PM' : '侦察'}」没有跑完：${BUDGET}` });
  });

  it('合并后的知识沉淀用 PM 卡跑：卡上的运行上限也要带上（以前这一处手拼档案，漏了 limits）', async () => {
    const repo = repoWithWorkflow({ dev: miniDoc() });
    const db = await openDb(':memory:');
    await seedBasics(db, [{ slug: 'pm', name: 'PM', role: 'pm', modelRef: 'glm-5.3-flash', props: { limits: { maxCredits: 50000, maxRetries: 1 } } }]);
    const seen: unknown[] = [];
    const adapter = fakeAdapter({
      runDecompose: async () => ({ action: 'pass', fit: 'routed', reason: '', subtasks: [] }),
      knowledgeBrief: () => null,
      knowledgeDraft: async (a: { profile: unknown }) => { seen.push(a.profile); return { draft: { file: '' as const, scope: 'project' as const, title: '', body: '' }, usage: { input: 0, output: 0 } }; },
    });
    const t = await createTask(db, '要沉淀的单', '验收');
    await engineTick(db, adapter, { ...autoPolicy, pm: 'pm' }, { repoRoot: repo });
    expect(await getTask(db, t.id)).toMatchObject({ status: 'merged' });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ name: 'PM', modelRef: 'glm-5.3-flash', limits: { maxCredits: 50000, maxRetries: 1 } });
  });
});

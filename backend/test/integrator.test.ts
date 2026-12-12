// 整合工位（2026-11-13 双自愈 roles.ts 碰撞案的执行层）：合并闸冲突沿 main[1] 恢复边
// 路由进整合工位 → 消化两边产出产结构化判定书（union|pick|escalate）→ 验证全绿回合并闸重合。
// 铁律：意图打架=升级人审带判定书，禁静默并集；判定书必落事件流（integration_verdict）。
import { describe, it, expect, afterEach, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb, syncAgentCards } from '../db.js';
import { createTask, engineTick, type EngineAdapter, type TickPolicy } from '../engine.js';
import { shutdownPool } from '../db/pg.js';

const tmps: string[] = [];
function repoWithWorkflow(files: Record<string, unknown>): string {
  const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-int-'));
  tmps.push(repo);
  mkdirSync(path.join(repo, '.git'), { recursive: true });
  mkdirSync(path.join(repo, 'workflows'), { recursive: true });
  for (const [name, doc] of Object.entries(files)) writeFileSync(path.join(repo, 'workflows', `${name}.json`), JSON.stringify(doc));
  return repo;
}
afterEach(() => { for (const t of tmps.splice(0)) { try { rmSync(t, { recursive: true, force: true }); } catch { /* WAL 锁容忍 */ } } });
afterAll(async () => { await shutdownPool(); });

/** 迷你图（带冲突恢复边）：进件→规划→施工→自检→编审→复验→合并→完成；合并 main[1]=冲突→整合→回合并 */
function integratorDoc(name = 'dev', withEdge = true) {
  const N = (name_: string, type: string, parameters: Record<string, unknown> = {}, position: [number, number] = [0, 0]) =>
    ({ name: name_, type, typeVersion: 1, position, parameters });
  return {
    name,
    description: '整合测试迷你管线',
    nodes: [
      N('进件', 'hardesk.station.intake', {}, [0, 0]),
      N('规划', 'hardesk.station.planner', { card: 'planner' }, [200, 0]),
      N('施工', 'hardesk.station.implementer', { card: 'implementer' }, [400, 0]),
      N('自检', 'hardesk.gate.selfcheck', { gate: 'self_check' }, [600, 0]),
      N('编审', 'hardesk.station.reviewer', { card: 'reviewer', outputs: ['flow:通过', 'reject:打回'] }, [800, 0]),
      N('复验', 'hardesk.gate.rerun', { gate: 'rerun' }, [1000, 0]),
      N('合并', 'hardesk.gate.merge', { outputs: ['flow:合并成功', 'flow:冲突恢复'] }, [1200, 0]),
      N('整合', 'hardesk.station.integrator', { card: 'integrator' }, [1200, 180]),
      N('完成', 'hardesk.station.done', {}, [1400, 0]),
      N('毙单退回', 'hardesk.station.escalated', {}, [600, 180]),
    ],
    connections: {
      进件: { main: [[{ node: '规划', type: 'main', index: 0 }]] },
      规划: { main: [[{ node: '施工', type: 'main', index: 0 }]] },
      施工: { main: [[{ node: '自检', type: 'main', index: 0 }]] },
      自检: { main: [[{ node: '编审', type: 'main', index: 0 }]] },
      编审: { main: [[{ node: '复验', type: 'main', index: 0 }], [{ node: '施工', type: 'main', index: 0 }]] },
      复验: { main: [[{ node: '合并', type: 'main', index: 0 }]] },
      合并: withEdge
        ? { main: [[{ node: '完成', type: 'main', index: 0 }], [{ node: '整合', type: 'main', index: 0 }]] }
        : { main: [[{ node: '完成', type: 'main', index: 0 }]] },
      整合: { main: [[{ node: '合并', type: 'main', index: 0 }]] },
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
    taskDiff: async () => 'diff --git a/roles.ts b/roles.ts',
    commitWorktree: async () => {},
    mergeTask: async () => ({ ok: true, mergeCommit: 'abc123def456', stage: '', detail: '' }),
    ...over,
  } as unknown as EngineAdapter;
}

const autoPolicy: TickPolicy = { autoMerge: true, sensitivePaths: [], maxAutoDiffChars: 999_999 };

const unionVerdict = {
  strategy: 'union' as const,
  intents: { base: '主线已合入 roles.ts 解析修正（任务A：修 reviewer 解析）', branch: '本支持有 roles.ts 另一处解析修正（任务B：修 pm 解析）' },
  safety: '①任务A验收：reviewer 解析回归绿——并集保留；②任务B验收：pm 解析回归绿——并集保留；两修正不同函数不互斥',
  verification: '双分支测试基线各绿→并集后 pnpm test 全绿（240 基线+新增 6 用例）',
  resolution: '取两边超集：A 的 reviewer 守卫 + B 的 pm 守卫都在',
};

async function eventsOf(db: any, taskId: string) {
  const rows = await db.sql`SELECT kind, payload FROM events WHERE task_id = ${taskId} ORDER BY id`;
  return (rows as unknown as any[]).map(r => ({ kind: r.kind, payload: JSON.parse(r.payload) }));
}

describe('合并闸冲突恢复边→整合工位（DAG 执行）', () => {
  it('①union 全链：冲突路由整合→判定书落流→验证绿→回合并闸重合→T0 合入', async () => {
    const doc = integratorDoc();
    doc.nodes.find(n => n.name === '整合')!.parameters.card = 'integrator-special';
    const repo = repoWithWorkflow({ dev: doc });
    const db = await openDb(':memory:');
    await syncAgentCards(db, [
      { slug: 'integrator-special', name: '专用整合卡', role: 'integrator', modelRef: 'glm-5.3' },
      { slug: 'planner', name: '规划', role: 'planner', modelRef: 'glm-5.3-flash' },
      { slug: 'implementer', name: '施工', role: 'implementer', modelRef: 'glm-5.3' },
      { slug: 'reviewer', name: '评审', role: 'reviewer', modelRef: 'glm-5.3-flash' },
      { slug: 'integrator', name: '整合者', role: 'integrator', modelRef: 'glm-5.3' },
    ]);
    const t = await createTask(db, '双自愈 roles.ts 碰撞', '①两修正并集②pnpm test 全绿');
    let mergeCalls = 0;
    const integrateCalls: any[] = [];
    const adapter = fakeAdapter({
      mergeTask: async () => (++mergeCalls === 1
        ? { ok: false, stage: 'merge', detail: 'Auto-merging backend/harness/roles.ts\nCONFLICT (content): Merge conflict in backend/harness/roles.ts' }
        : { ok: true, stage: 'merge', detail: '', mergeCommit: 'union99sha' }),
      runIntegrate: async (args: any) => { integrateCalls.push(args); return unionVerdict; },
    });
    // 拍 1：全链走到合并闸→git 冲突→沿 main[1] 进整合工位（hold）
    let r = await engineTick(db, adapter, autoPolicy, { repoRoot: repo });
    let row = (await db.sql`SELECT status, station FROM tasks WHERE id = ${t.id}`)[0] as any;
    expect(row.status).toBe('reviewing');
    expect(row.station).toBe('整合');
    expect(r.log.some(l => l.includes('冲突恢复') || l.includes('整合'))).toBe(true);
    let evs = await eventsOf(db, t.id);
    const conflict = evs.find(e => e.kind === 'merge_conflict');
    expect(conflict, 'merge_conflict 事件必落流（整合工位的输入材料）').toBeTruthy();
    expect(String(conflict!.payload.detail)).toContain('roles.ts');
    expect(evs.some(e => e.kind === 'escalation')).toBe(false);
    // 拍 2：整合工位跑判定→union 判定书落流→引擎侧验证复核→回合并闸（hold）
    await engineTick(db, adapter, autoPolicy, { repoRoot: repo });
    row = (await db.sql`SELECT status, station FROM tasks WHERE id = ${t.id}`)[0] as any;
    expect(row.station).toBe('合并');
    expect(integrateCalls).toHaveLength(1);
    expect(integrateCalls[0].profile.slug).toBe('integrator-special');
    expect(String(integrateCalls[0].conflictDetail)).toContain('roles.ts');
    expect(integrateCalls[0].acceptanceCriteria).toContain('并集');
    evs = await eventsOf(db, t.id);
    const verdict = evs.find(e => e.kind === 'integration_verdict');
    expect(verdict, '判定书事件必落流').toBeTruthy();
    expect(verdict!.payload.strategy).toBe('union');
    expect(verdict!.payload.intents).toEqual(unionVerdict.intents);
    expect(String(verdict!.payload.safety)).toContain('任务A验收');
    expect(String(verdict!.payload.verification)).toContain('pnpm test');
    // 拍 3：合并闸重试→T0 合入→完成
    r = await engineTick(db, adapter, autoPolicy, { repoRoot: repo });
    row = (await db.sql`SELECT status, station FROM tasks WHERE id = ${t.id}`)[0] as any;
    expect(row.status).toBe('merged');
    expect(row.station).toBe('完成');
    expect(mergeCalls).toBe(2);
    expect(r.log.some(l => l.includes('T0 自动合并'))).toBe(true);
    // 禁静默并集的反向锁：union 必须伴随判定书（无判定书的合并不存在）
    evs = await eventsOf(db, t.id);
    expect(evs.filter(e => e.kind === 'integration_verdict')).toHaveLength(1);
    expect(evs.some(e => e.kind === 'escalation')).toBe(false);
  });

  it('②escalate：意图打架→判定书=escalate 升级人审，不重试合并不静默并集', async () => {
    const repo = repoWithWorkflow({ dev: integratorDoc() });
    const db = await openDb(':memory:');
    await syncAgentCards(db, [{ slug: 'integrator', name: '整合者', role: 'integrator', modelRef: 'glm-5.3' }]);
    const t = await createTask(db, '同函数对拍', '①X 生效②Y 生效（互斥）');
    let mergeCalls = 0;
    const adapter = fakeAdapter({
      mergeTask: async () => (++mergeCalls === 1
        ? { ok: false, stage: 'merge', detail: 'CONFLICT (content): Merge conflict in roles.ts' }
        : { ok: true, stage: '', detail: '', mergeCommit: 'x' }),
      runIntegrate: async () => ({ ...unionVerdict, strategy: 'escalate' as const, safety: '两边意图互斥（同一守卫对拍），禁静默并集，升级人审' }),
    });
    await engineTick(db, adapter, autoPolicy, { repoRoot: repo }); // 冲突→整合
    await engineTick(db, adapter, autoPolicy, { repoRoot: repo }); // 整合→escalate
    const row = (await db.sql`SELECT status, station FROM tasks WHERE id = ${t.id}`)[0] as any;
    expect(row.status).toBe('escalated');
    expect(row.station).toBe('毙单退回');
    const evs = await eventsOf(db, t.id);
    const verdict = evs.find(e => e.kind === 'integration_verdict');
    expect(verdict!.payload.strategy).toBe('escalate');
    const esc = evs.find(e => e.kind === 'escalation');
    expect(esc, '升级事件带判定书').toBeTruthy();
    expect(String(esc!.payload.reason)).toContain('禁静默并集');
    expect(mergeCalls).toBe(1); // 不重试合并
  });

  it('③union 后验证不绿：不推进，升 P1 带验证尾巴', async () => {
    const repo = repoWithWorkflow({ dev: integratorDoc() });
    const db = await openDb(':memory:');
    await syncAgentCards(db, [{ slug: 'integrator', name: '整合者', role: 'integrator', modelRef: 'glm-5.3' }]);
    const t = await createTask(db, '解坏了', '①并集②测试全绿');
    let checkCalls = 0;
    const adapter = fakeAdapter({
      mergeTask: async () => ({ ok: false, stage: 'merge', detail: 'CONFLICT in roles.ts' }),
      runIntegrate: async () => unionVerdict,
      runSelfCheck: async () => (++checkCalls <= 1
        ? { passed: true, detail: '绿' } // 自检闸那一次
        : { passed: false, detail: '✗ pnpm test\nFAIL roles 解析 2 例' }), // 整合后复核红
    });
    await engineTick(db, adapter, autoPolicy, { repoRoot: repo });
    await engineTick(db, adapter, autoPolicy, { repoRoot: repo });
    const row = (await db.sql`SELECT status, station FROM tasks WHERE id = ${t.id}`)[0] as any;
    expect(row.status).toBe('escalated');
    const evs = await eventsOf(db, t.id);
    const esc = evs.find(e => e.kind === 'escalation');
    expect(String(esc!.payload.reason)).toContain('整合后验证');
    expect(evs.find(e => e.kind === 'integration_verdict')!.payload.strategy).toBe('union');
  });

  it('④adapter 缺 runIntegrate（闸不可虚设）：冲突→升 P1 人话', async () => {
    const repo = repoWithWorkflow({ dev: integratorDoc() });
    const db = await openDb(':memory:');
    await syncAgentCards(db, [{ slug: 'integrator', name: '整合者', role: 'integrator', modelRef: 'glm-5.3' }]);
    const t = await createTask(db, '无执行器', '验收');
    const adapter = fakeAdapter({ mergeTask: async () => ({ ok: false, stage: 'merge', detail: 'CONFLICT in x.ts' }) });
    await engineTick(db, adapter, autoPolicy, { repoRoot: repo }); // 冲突→整合
    await engineTick(db, adapter, autoPolicy, { repoRoot: repo }); // 整合位发现无执行器
    const row = (await db.sql`SELECT status FROM tasks WHERE id = ${t.id}`)[0] as any;
    expect(row.status).toBe('escalated');
    const evs = await eventsOf(db, t.id);
    const esc = evs.find(e => e.kind === 'escalation');
    expect(esc!.payload.severity).toBe('P1');
    expect(String(esc!.payload.reason)).toMatch(/runIntegrate|整合执行器/);
  });

  it('⑤整合卡解析失败（未声明卡）：冲突→升 P1 人话（闸不可虚设）', async () => {
    const repo = repoWithWorkflow({ dev: integratorDoc() });
    const db = await openDb(':memory:'); // 不种 integrator 卡
    const t = await createTask(db, '无卡', '验收');
    const adapter = fakeAdapter({
      mergeTask: async () => ({ ok: false, stage: 'merge', detail: 'CONFLICT in x.ts' }),
      runIntegrate: async () => unionVerdict,
    });
    await engineTick(db, adapter, autoPolicy, { repoRoot: repo });
    await engineTick(db, adapter, autoPolicy, { repoRoot: repo });
    const row = (await db.sql`SELECT status FROM tasks WHERE id = ${t.id}`)[0] as any;
    expect(row.status).toBe('escalated');
    const evs = await eventsOf(db, t.id);
    expect(String(evs.find(e => e.kind === 'escalation')!.payload.reason)).toContain('integrator');
  });

  it('⑥无冲突恢复边的图（旧管线语义）：冲突照旧升 P2，行为零变化', async () => {
    const repo = repoWithWorkflow({ dev: integratorDoc('dev', false) });
    const db = await openDb(':memory:');
    const t = await createTask(db, '旧图', '验收');
    const adapter = fakeAdapter({
      mergeTask: async () => ({ ok: false, stage: 'merge', detail: 'CONFLICT in x.ts' }),
      runIntegrate: async () => { throw new Error('不应被调'); },
    });
    await engineTick(db, adapter, autoPolicy, { repoRoot: repo });
    const row = (await db.sql`SELECT status FROM tasks WHERE id = ${t.id}`)[0] as any;
    expect(row.status).toBe('escalated');
    const evs = await eventsOf(db, t.id);
    expect(evs.find(e => e.kind === 'escalation')!.payload.severity).toBe('P2');
    expect(evs.some(e => e.kind === 'merge_conflict')).toBe(false);
  });

  it('⑦整合尝试熔断帽：两轮 union 后再冲突→第三轮不跑直接升 P1（防 ping-pong 死循环）', async () => {
    const repo = repoWithWorkflow({ dev: integratorDoc() });
    const db = await openDb(':memory:');
    await syncAgentCards(db, [{ slug: 'integrator', name: '整合者', role: 'integrator', modelRef: 'glm-5.3' }]);
    const t = await createTask(db, '反复冲突', '验收');
    let integrateCalls = 0;
    const adapter = fakeAdapter({
      mergeTask: async () => ({ ok: false, stage: 'merge', detail: 'CONFLICT in roles.ts' }),
      runIntegrate: async () => { integrateCalls += 1; return unionVerdict; },
    });
    for (let i = 0; i < 7; i++) await engineTick(db, adapter, autoPolicy, { repoRoot: repo });
    const row = (await db.sql`SELECT status FROM tasks WHERE id = ${t.id}`)[0] as any;
    expect(row.status).toBe('escalated');
    expect(integrateCalls).toBe(2);
    const evs = await eventsOf(db, t.id);
    expect(evs.filter(e => e.kind === 'integration_verdict')).toHaveLength(2);
    expect(String(evs.find(e => e.kind === 'escalation')!.payload.reason)).toMatch(/熔断|轮/);
  });
});

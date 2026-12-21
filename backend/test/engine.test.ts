// 引擎测试（2026-12-21 重写）：老开发线退役后，引擎只吃手搭管线（workflows/*.json 为执行真相）。
// 场景：通用节点全链（T0/T1）/ 合并闸与终点解耦（出口 0→done 与 →收尾节点）/ 冲突恢复边 /
// 自检 2 次帽与复跑 2 次帽（bug 修）/ 合并重试预算（环境故障 vs 内容冲突）/ 流程缺失停下等人 / tick 单飞。
import { describe, expect, it, afterAll, afterEach } from 'vitest';
import { and, eq, like } from 'drizzle-orm';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb, DB, getTask, listEvents, listBriefs } from '../db.js';
import { countRows, patchTask } from './db-fixture.js';
import { createTask, engineTick, resetTickSingleFlightForTest, mergeWithRetry, MAX_MERGE_RETRIES, MAX_RERUN_RETRIES, type EngineAdapter, type TickPolicy } from '../engine.js';
import { agentSpecOf, type WorkflowDoc } from '../workflow.js';
import type { AgentNodeArgs } from '../pipeline.js';
import { shutdownPool } from '../db/pg.js';

afterAll(async () => { await shutdownPool(); });

async function memDb(): Promise<DB> {
  return openDb(':memory:');
}

const tmps: string[] = [];
afterEach(() => { resetTickSingleFlightForTest(); for (const t of tmps.splice(0)) { try { rmSync(t, { recursive: true, force: true }); } catch { /* WAL 锁容忍 */ } } });

/** 临时仓：workflows/ 里落给定的流程文件（引擎只认文件，测试不 git init——引擎不碰 git，合并走 fake adapter） */
function repoWithWorkflow(files: Record<string, unknown>): string {
  const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-engine-'));
  tmps.push(repo);
  mkdirSync(path.join(repo, '.git'), { recursive: true });
  mkdirSync(path.join(repo, 'workflows'), { recursive: true });
  for (const [name, doc] of Object.entries(files)) writeFileSync(path.join(repo, 'workflows', `${name}.json`), JSON.stringify(doc));
  return repo;
}

/** 内联 Agent（写工作区）：模型用测试供应商列表里的 */
const inlineAgent = {
  type: 'inline', name: '施工', model: { id: 'glm-5.4', effort: 'low' }, harness: 'pi', mode: 'implement',
  tools: [{ type: 'builtin' }], system: '你是施工。', skills: [], memory: [], description: '', metadata: {}, limits: {},
};
/** 不改工作区的内联 Agent（收尾/恢复用）：没带内置工具集 */
const readerAgent = { ...inlineAgent, name: '收尾', tools: [] };

function agentNode(name: string, parameters: Record<string, unknown> = {}): Record<string, unknown> {
  return { name, type: 'hardesk.station.agent', typeVersion: 1, position: [0, 0], parameters: { agent: inlineAgent, instruction: '干活', delivers: [{ name: `${name}产物`, kind: 'doc' }], ...parameters } };
}
function readerNode(name: string, parameters: Record<string, unknown> = {}): Record<string, unknown> {
  return { name, type: 'hardesk.station.agent', typeVersion: 1, position: [0, 0], parameters: { agent: readerAgent, instruction: '收尾', delivers: [{ name: `${name}纪要`, kind: 'doc' }], ...parameters } };
}
const N = (name: string, type: string, parameters: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ name, type, typeVersion: 1, position: [0, 0], parameters });

/** 直线流程：进件 → 干活 → [自检] → [复跑] → 合并 → 出口0(完成|收尾) [＋出口1(恢复)] */
function flowDoc(name: string, opts: { selfcheck?: boolean; rerun?: boolean; postMerge?: 'done' | 'agent'; recovery?: boolean } = {}): WorkflowDoc {
  const nodes: Record<string, unknown>[] = [N('进件', 'hardesk.station.intake'), agentNode('干活')];
  const chain: string[] = ['进件', '干活'];
  if (opts.selfcheck) { nodes.push(N('自检', 'hardesk.gate.selfcheck')); chain.push('自检'); }
  if (opts.rerun) { nodes.push(N('复跑', 'hardesk.gate.rerun')); chain.push('复跑'); }
  nodes.push(N('合并', 'hardesk.gate.merge', opts.recovery ? { outputs: ['flow:通过', 'flow:冲突恢复'] } : {}));
  chain.push('合并');
  const end = opts.postMerge === 'agent' ? '收尾' : '完成';
  if (opts.postMerge === 'agent') nodes.push(readerNode('收尾'));
  nodes.push(N('完成', 'hardesk.station.done'));
  const connections: Record<string, unknown> = {};
  for (let i = 0; i < chain.length - 1; i++) connections[chain[i]!] = { main: [[{ node: chain[i + 1]!, type: 'main', index: 0 }]] };
  connections['合并'] = { main: [[{ node: end, type: 'main', index: 0 }], ...(opts.recovery ? [[{ node: '恢复', type: 'main', index: 0 }]] : [])] };
  if (opts.postMerge === 'agent') connections['收尾'] = { main: [[{ node: '完成', type: 'main', index: 0 }]] };
  if (opts.recovery) {
    nodes.push(readerNode('恢复', { instruction: '消化冲突' }));
    connections['恢复'] = { main: [[{ node: '完成', type: 'main', index: 0 }]] };
  }
  return { name, description: '测试流程', nodes: nodes as unknown as WorkflowDoc['nodes'], connections: connections as unknown as WorkflowDoc['connections'] };
}

function fakeAdapter(over: Record<string, unknown> = {}): EngineAdapter {
  return {
    prepareWorktree: async () => '/wt/task',
    taskDiff: async () => 'diff --git a/x b/x',
    runSelfCheck: async () => ({ passed: true, detail: '绿' }),
    runRerun: async () => ({ passed: true, detail: '绿' }),
    mergeTask: async () => ({ ok: true, mergeCommit: 'abc123def456', stage: '', detail: '' }),
    // 通用 Agent 节点：按节点声明的交付物交齐，出口选第一个
    runAgentNode: async (args: AgentNodeArgs) => ({
      outcome: {
        kind: 'deliver',
        ...(args.outlets.length > 1 ? { outlet: args.outlets[0]! } : {}),
        summary: '交付',
        artifacts: agentSpecOf(args.node).delivers.map(d => (d.kind === 'file' ? { name: d.name, files: ['a.txt'] } : { name: d.name, content: `${d.name} 内容` })),
      },
      usage: { input: 10, output: 10 },
    }),
    stepBegin: async () => null,
    stepEnd: async () => null,
    ...over,
  } as unknown as EngineAdapter;
}

const noAuto: TickPolicy = { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 1 };
const auto: TickPolicy = { autoMerge: true, sensitivePaths: [], maxAutoDiffChars: 999_999 };

describe('引擎：通用节点全链', () => {
  it('进件→Agent→自检→合并（T0）：merged 终态落在 done 节点上', async () => {
    const repo = repoWithWorkflow({ dev: flowDoc('dev', { selfcheck: true }) });
    const db = await memDb();
    const t = await createTask(db, '示例单', '验收', 'dev');
    const r = await engineTick(db, fakeAdapter(), auto, { repoRoot: repo });
    const row = (await getTask(db, t.id))!;
    expect(row.status).toBe('merged');
    expect(row.station).toBe('完成');
    expect(row.merge_commit).toBe('abc123def456');
    expect(r.log.some(l => l.includes('T0 自动合并'))).toBe(true);
    const merged = (await db.d.select({ payload: db.t.events.payload }).from(db.t.events)
      .where(and(eq(db.t.events.kind, 'state_change'), like(db.t.events.payload, '%"auto":true%'))))[0]!;
    expect(merged).toBeTruthy();
  });

  it('T1：政策关 → 停在合并闸等人签（awaiting_merge）', async () => {
    const repo = repoWithWorkflow({ dev: flowDoc('dev') });
    const db = await memDb();
    const t = await createTask(db, '签字单', '验收', 'dev');
    await engineTick(db, fakeAdapter(), noAuto, { repoRoot: repo });
    const row = (await getTask(db, t.id))!;
    expect(row.status).toBe('awaiting_merge');
    expect(row.station).toBe('合并');
  });

  it('T1：敏感路径 → 即使 autoMerge 开也停人审口', async () => {
    const repo = repoWithWorkflow({ dev: flowDoc('dev') });
    const db = await memDb();
    const t = await createTask(db, '依赖变更', '验收', 'dev');
    await engineTick(db, fakeAdapter({ taskDiff: async () => 'diff --git a/package.json b/package.json' }), { autoMerge: true, sensitivePaths: ['package.json'], maxAutoDiffChars: 999_999 }, { repoRoot: repo });
    expect((await getTask(db, t.id))!.status).toBe('awaiting_merge');
  });

  it('任务没有点名流程（workflow）→ 停下等人（flow_broken）', async () => {
    const repo = repoWithWorkflow({ dev: flowDoc('dev') });
    const db = await memDb();
    const t = await createTask(db, '老单', '验收'); // 没带 workflow（存量直插）
    await engineTick(db, fakeAdapter(), noAuto, { repoRoot: repo });
    const row = (await getTask(db, t.id))!;
    expect(row.status).toBe('awaiting_human');
    const hold = (await listEvents(db, t.id)).filter(e => e.kind === 'hold').pop()!;
    expect(hold.payload.kind).toBe('flow_broken');
    expect(String(hold.payload.reason)).toContain('流程');
  });

  it('流程文件缺失或不合法 → 停下等人，不悄悄改道', async () => {
    const repo = repoWithWorkflow({ dev: flowDoc('dev') });
    const db = await memDb();
    const t = await createTask(db, '断线单', '验收', 'nope');
    await engineTick(db, fakeAdapter(), noAuto, { repoRoot: repo });
    const row = (await getTask(db, t.id))!;
    expect(row.status).toBe('awaiting_human');
    const hold = (await listEvents(db, t.id)).filter(e => e.kind === 'hold').pop()!;
    expect(hold.payload.kind).toBe('flow_broken');
    expect(String(hold.payload.reason)).toContain('nope');
  });
});

describe('引擎：合并闸与终点解耦', () => {
  it('合并闸出口 0 直指 done：T0 合并后终态 merged 收官', async () => {
    const repo = repoWithWorkflow({ dev: flowDoc('dev', { postMerge: 'done' }) });
    const db = await memDb();
    const t = await createTask(db, '直线单', '验收', 'dev');
    await engineTick(db, fakeAdapter(), auto, { repoRoot: repo });
    const row = (await getTask(db, t.id))!;
    expect(row.status).toBe('merged');
    expect(row.station).toBe('完成');
  });

  it('合并闸出口 0 指向 Agent 节点（收尾）：T0 合并后保持 merged 状态跑收尾，到 done 才结束', async () => {
    const repo = repoWithWorkflow({ dev: flowDoc('dev', { postMerge: 'agent' }) });
    const db = await memDb();
    const t = await createTask(db, '带收尾的单', '验收', 'dev');
    const runs: string[] = [];
    const adapter = fakeAdapter({ runAgentNode: async (args: AgentNodeArgs) => { runs.push(args.node.name); return fakeAdapter().runAgentNode!(args, { id: 'x' } as never); } });
    await engineTick(db, adapter, auto, { repoRoot: repo });
    let row = (await getTask(db, t.id))!;
    expect(row.status).toBe('merged'); // 合并已成功：状态恒 merged
    expect(row.merge_commit).toBe('abc123def456');
    expect(row.station).toBe('收尾'); // 停在收尾节点，下一拍继续
    expect(runs).toEqual(['干活']); // 收尾还没跑
    await engineTick(db, adapter, auto, { repoRoot: repo });
    row = (await getTask(db, t.id))!;
    expect(runs).toEqual(['干活', '收尾']); // 收尾跑过了（不转回 implementing）
    expect(row.status).toBe('merged');
    expect(row.station).toBe('完成'); // 到 done 才结束
  });

  it('收尾节点（status=merged）停下等人也能继续：合并后收尾节点提问 → 等人 → 继续 → 跑完收官', async () => {
    const repo = repoWithWorkflow({ dev: flowDoc('dev', { postMerge: 'agent' }) });
    const db = await memDb();
    const t = await createTask(db, '收尾提问单', '验收', 'dev');
    let calls = 0;
    const adapter = fakeAdapter({ runAgentNode: async (args: AgentNodeArgs) => {
      calls += 1;
      if (args.node.name === '收尾' && calls === 2) return { outcome: { kind: 'ask', question: '纪要给谁？' }, usage: { input: 1, output: 1 } };
      return fakeAdapter().runAgentNode!(args, { id: 'x' } as never);
    } });
    await engineTick(db, adapter, auto, { repoRoot: repo }); // 合并成功
    await engineTick(db, adapter, auto, { repoRoot: repo }); // 收尾提问 → 等人
    let row = (await getTask(db, t.id))!;
    expect(row.status).toBe('awaiting_human'); // merged → awaiting_human（引擎直转）
    const hold = (await listEvents(db, t.id)).filter(e => e.kind === 'hold').pop()!;
    expect(hold.payload.kind).toBe('ask');
    // 人点「继续」（resumeTask 语义：转回执行、停在原节点）
    await patchTask(db, t.id, { status: 'implementing' });
    await engineTick(db, adapter, auto, { repoRoot: repo });
    row = (await getTask(db, t.id))!;
    expect(row.status).toBe('merged');
    expect(row.station).toBe('完成');
  });

  it('冲突恢复边（出口 1 → Agent 节点）：内容冲突不烧预算，沿边交给恢复节点，消化后到 done 收官', async () => {
    const repo = repoWithWorkflow({ dev: flowDoc('dev', { recovery: true }) });
    const db = await memDb();
    const t = await createTask(db, '冲突单', '验收', 'dev');
    const CONFLICT = '预检发现合并冲突（master ← hardesk/aaaaaaaa）：\n- roles.ts';
    let n = 0;
    const adapter = fakeAdapter({ mergeTask: async () => { n += 1; return { ok: false, stage: 'merge', detail: CONFLICT }; } });
    await engineTick(db, adapter, auto, { repoRoot: repo });
    let row = (await getTask(db, t.id))!;
    expect(row.station).toBe('恢复'); // 沿恢复边进驻恢复节点
    expect(row.merge_retries).toBe(0); // 内容冲突不烧预算
    expect(row.status).toBe('implementing');
    await engineTick(db, adapter, auto, { repoRoot: repo });
    row = (await getTask(db, t.id))!;
    // 恢复节点消化完沿出口走到 done；merge_commit 还没落（合并没成功过）——done 处「没合并就走完」停下等人
    expect(row.station).toBe('完成');
    expect(row.status).toBe('awaiting_human');
    const hold = (await listEvents(db, t.id)).filter(e => e.kind === 'hold').pop()!;
    expect(hold.payload.kind).toBe('unmerged');
    expect(n).toBe(1); // 没有无限重试合并
  });
});

describe('引擎：闸帽（自检 2 次、复跑 2 次停下等人）', () => {
  it('自检两连败：第 2 次停下等人（gate_failed），不再升级表', async () => {
    const repo = repoWithWorkflow({ dev: flowDoc('dev', { selfcheck: true }) });
    const db = await memDb();
    const t = await createTask(db, '自检红单', '验收', 'dev');
    const adapter = fakeAdapter({ runSelfCheck: async () => ({ passed: false, detail: 'typecheck error' }) });
    await engineTick(db, adapter, noAuto, { repoRoot: repo });
    expect((await getTask(db, t.id))!.retries).toBe(1);
    expect((await getTask(db, t.id))!.status).toBe('implementing'); // Agent 节点已转执行态，闸失败原地重试
    await engineTick(db, adapter, noAuto, { repoRoot: repo });
    const row = (await getTask(db, t.id))!;
    expect(row.status).toBe('awaiting_human');
    expect(row.retries).toBe(2);
    const hold = (await listEvents(db, t.id)).filter(e => e.kind === 'hold').pop()!;
    expect(hold.payload.kind).toBe('gate_failed');
    expect(String(hold.payload.reason)).toContain('自检');
    expect(await countRows(db, db.t.briefs)).toBeGreaterThanOrEqual(0);
  });

  it(`复跑帽（bug 修）：失败 ${MAX_RERUN_RETRIES} 次后停下等人，不再无限重试`, async () => {
    const repo = repoWithWorkflow({ dev: flowDoc('dev', { rerun: true }) });
    const db = await memDb();
    const t = await createTask(db, '复跑紅单', '验收', 'dev');
    let reruns = 0;
    const adapter = fakeAdapter({ runRerun: async () => { reruns += 1; return { passed: false, detail: 'test timeout' }; } });
    await engineTick(db, adapter, noAuto, { repoRoot: repo });
    await engineTick(db, adapter, noAuto, { repoRoot: repo });
    const row = (await getTask(db, t.id))!;
    expect(row.status).toBe('awaiting_human');
    expect(reruns).toBe(2);
    const hold = (await listEvents(db, t.id)).filter(e => e.kind === 'hold').pop()!;
    expect(hold.payload.kind).toBe('gate_failed');
    expect(String(hold.payload.reason)).toContain('复跑');
    // 停下之后不再重跑（等人处置）
    await engineTick(db, adapter, noAuto, { repoRoot: repo });
    expect(reruns).toBe(2);
  });
});

describe('瞬态合并失败重试（环境故障≠打回施工：MAX_MERGE_RETRIES 内自动重跑，超限停下等人）', () => {
  const ENV_DIRTY_DETAIL = 'base 推进失败（主工作树不干净或 base 已移动）：error: Your local changes to the following files would be overwritten by merge: roles.ts';
  const CONFLICT_DETAIL = '预检发现合并冲突（master ← hardesk/aaaaaaaa）：\n- roles.ts\n两边改了同一些文件，请人工解决冲突。';

  function failThenOkAdapter(details: string[]): EngineAdapter {
    let n = 0;
    return fakeAdapter({
      mergeTask: async () => {
        const d = details[n];
        n += 1;
        if (d === 'OK') return { ok: true, stage: 'merge', detail: 'ok', mergeCommit: 'retrymerge01' };
        return d === 'CONFLICT'
          ? { ok: false, stage: 'merge', detail: CONFLICT_DETAIL }
          : { ok: false, stage: 'advance', detail: ENV_DIRTY_DETAIL };
      },
    }) as EngineAdapter;
  }

  it(`T0 环境性失败自动重试：第 1-${MAX_MERGE_RETRIES} 次失败不停下，重试中成功即 merged 且计数归零`, async () => {
    const repo = repoWithWorkflow({ dev: flowDoc('dev') });
    const db = await memDb();
    const t = await createTask(db, '小改动', '验收', 'dev');
    const r = await engineTick(db, failThenOkAdapter([ENV_DIRTY_DETAIL, ENV_DIRTY_DETAIL, 'OK']), auto, { repoRoot: repo });
    const task = (await getTask(db, t.id))!;
    expect(task.status).toBe('merged'); // 第 1/2 次失败被自动重试消化
    expect(task.merge_commit).toBe('retrymerge01');
    expect(task.merge_retries).toBe(0); // 成功归零
    expect(r.log.some(l => l.includes('环境故障') && l.includes('自动重试'))).toBe(true); // 重试留痕
  });

  it(`第 ${MAX_MERGE_RETRIES + 1} 次环境性失败才停下等人：hold 标「环境故障」+处置建议（检查主树后继续），不叫人打回施工`, async () => {
    const repo = repoWithWorkflow({ dev: flowDoc('dev') });
    const db = await memDb();
    const t = await createTask(db, '小改动', '验收', 'dev');
    await engineTick(db, failThenOkAdapter([ENV_DIRTY_DETAIL, ENV_DIRTY_DETAIL, ENV_DIRTY_DETAIL]), auto, { repoRoot: repo });
    const task = (await getTask(db, t.id))!;
    expect(task.status).toBe('awaiting_human');
    expect(task.merge_retries).toBe(3); // 预算烧满才停
    const hold = (await listEvents(db, t.id)).filter(e => e.kind === 'hold').pop()!;
    expect(hold.payload.kind).toBe('merge_failed');
    const reason = String(hold.payload.reason);
    expect(reason).toContain('环境故障');
    expect(reason).toContain('主工作树');
    expect(reason).not.toMatch(/resume|打回/); // 不是叫人打回施工
    const brief = (await listBriefs(db)).find(b => b.title.includes('已合') || b.type === 'result');
    expect(brief).toBeUndefined(); // 没合成功就没有合并战报
  });

  it('内容性失败（无恢复边）立即停下等人：不烧重试预算（merge_retries 不增）', async () => {
    const repo = repoWithWorkflow({ dev: flowDoc('dev') });
    const db = await memDb();
    const t = await createTask(db, '冲突单', '验收', 'dev');
    await engineTick(db, failThenOkAdapter(['CONFLICT']), auto, { repoRoot: repo });
    const task = (await getTask(db, t.id))!;
    expect(task.status).toBe('awaiting_human'); // 冲突无重试意义，停下等人
    expect(task.merge_retries).toBe(0); // 预算未烧
    const hold = (await listEvents(db, t.id)).filter(e => e.kind === 'hold').pop()!;
    expect(String(hold.payload.reason)).toContain('内容冲突');
    expect(String(hold.payload.reason)).toContain('roles.ts');
  });

  it('mergeWithRetry 中间态：签字轨（awaiting_merge）两次 env 失败后仍停原态，重试点不迁移不停下', async () => {
    const db = await memDb();
    const t = await createTask(db, '示例', '验收', 'dev');
    await patchTask(db, t.id, { status: 'awaiting_merge' });
    const seenStatuses: string[] = [];
    let calls = 0;
    const r = await mergeWithRetry(db, t.id, async () => {
      calls += 1;
      if (calls <= 2) return { ok: false, stage: 'advance', detail: ENV_DIRTY_DETAIL };
      return { ok: true, stage: 'merge', detail: 'ok', mergeCommit: 'midretry99' };
    }, {
      retryDelayMs: 0,
      onRetry: async () => { seenStatuses.push((await getTask(db, t.id))!.status); },
    });
    expect(r.outcome).toBe('merged');
    expect(calls).toBe(3);
    expect(seenStatuses).toEqual(['awaiting_merge', 'awaiting_merge']); // 失败间隙不迁移
    expect((await getTask(db, t.id))!.merge_retries).toBe(0);
  });
});

describe('tick 单飞与拍级预算', () => {
  it('tick 单飞：并发两拍同一 promise、Agent 节点只跑一次', async () => {
    const repo = repoWithWorkflow({ dev: flowDoc('dev') });
    const db = await memDb();
    const t = await createTask(db, '示例单', '验收', 'dev');
    let runs = 0;
    const adapter = fakeAdapter({ runAgentNode: async (args: AgentNodeArgs) => {
      runs += 1;
      await new Promise(r => setTimeout(r, 40));
      return fakeAdapter().runAgentNode!(args, { id: 'x' } as never);
    } });
    const p1 = engineTick(db, adapter, noAuto, { repoRoot: repo });
    const p2 = engineTick(db, adapter, noAuto, { repoRoot: repo });
    expect(p2).toBe(p1);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(runs).toBe(1);
    expect(r1).toEqual(r2);
    expect((await getTask(db, t.id))!.status).toBe('awaiting_merge');
  });
});

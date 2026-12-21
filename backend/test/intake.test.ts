// 进件产物（2026-12-11）：任务单一创建就自带一份「任务单」；提单时可附命名的文本材料。
// 二者都是产物：节点在 receives 里接收任务单、在 materials 里点名要哪些材料；缺材料停下等人，任务页可补交。
// 规则来源：用户 2026-12-10 答复（任务单交付为产物、材料首版只支持粘贴文本、三个入口都能带）。
import { describe, it, expect, afterEach, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb, getTask, listEvents, listArtifacts, getArtifact, insertArtifact, parseIntakeMaterials, TASK_SHEET_ARTIFACT, INTAKE_PRODUCER, INTAKE_MATERIALS_MAX, ARTIFACT_MAX_CHARS } from '../db.js';
import { createTask, engineTick, resumeTask, type EngineAdapter, type TickPolicy } from '../engine.js';
import type { AgentNodeArgs } from '../pipeline.js';
import { collectWorkflowIssues, agentSpecOf, deliverablesOf, type WorkflowNode } from '../workflow.js';
import { facts } from '../ar.js';
import { shutdownPool } from '../db/pg.js';

const tmps: string[] = [];
afterEach(() => { for (const t of tmps.splice(0)) { try { rmSync(t, { recursive: true, force: true }); } catch { /* 锁容忍 */ } } });
afterAll(async () => { await shutdownPool(); });

function repo(files: Record<string, unknown>): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'hardesk-intake-'));
  tmps.push(dir);
  mkdirSync(path.join(dir, '.git'));
  mkdirSync(path.join(dir, 'workflows'));
  for (const [name, doc] of Object.entries(files)) writeFileSync(path.join(dir, 'workflows', `${name}.json`), JSON.stringify(doc));
  writeFileSync(path.join(dir, 'hardesk.json'), JSON.stringify({ commands: [] }));
  return dir;
}
const N = (name: string, type: string, parameters: Record<string, unknown> = {}): WorkflowNode => ({ name, type, typeVersion: 1, position: [0, 0], parameters });
const INTAKE = () => N('进件', 'hardesk.station.intake');
const DONE = () => N('完成', 'hardesk.station.done');
/** 一个不带工具的 Agent：交一份文档《<名>稿》（旧的平铺字段已归 Agent 定义：内联写法，行为档 ask＝只读不带工具） */
const agent = (name: string, extra: Record<string, unknown> = {}) => N(name, 'hardesk.station.agent', {
  instruction: `做 ${name}`, delivers: [{ name: `${name}稿`, kind: 'doc' }],
  agent: { type: 'inline', name, model: { id: 'm1' }, harness: 'pi', mode: 'ask', tools: [] }, ...extra,
});
const to = (...names: string[]) => ({ main: names.map(node => [{ node, type: 'main', index: 0 }]) });
const doc = (nodes: WorkflowNode[], connections: Record<string, unknown>) => ({ name: 'p', nodes, connections });

const noAuto: TickPolicy = { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 1 };
const ok = (name: string, outlet: string | null = null) => ({ outcome: { kind: 'deliver', outlet, summary: '好了', artifacts: [{ name, content: `${name} 正文` }] }, usage: undefined });
function fake(seen: AgentNodeArgs[]): EngineAdapter {
  return {
    prepareWorktree: async () => '/wt/task', taskDiff: async () => '', commitWorktree: async () => {},
    runSelfCheck: async () => ({ passed: true, detail: '绿' }), runRerun: async () => ({ passed: true, detail: '绿' }),
    unmergedChanges: async () => false, missingPaths: async () => [], stepBegin: async () => 'base', stepEnd: async () => null,
    runAgentNode: async (a: AgentNodeArgs, _agent: unknown) => { seen.push(a); return ok(`${a.node.name}稿`); },
    runScript: async () => ({ passed: true, log: 'ok' }),
    runPlanner: async () => { throw new Error('不应走老开发线'); },
    runImplementer: async () => { throw new Error('不应走老开发线'); },
    runReviewer: async () => ({ passed: true, comments: '' }),
  } as unknown as EngineAdapter;
}
/** 最近一次「停下等人」的事件内容（各用例都先确认任务确实停下了再读） */
const holdOf = async (db: Awaited<ReturnType<typeof openDb>>, id: string) => (await listEvents(db, id, 'hold')).at(-1)?.payload as unknown as Record<string, unknown>;

describe('进件产物：任务单与材料', () => {
  it('创建任务即自带「任务单」（标题＋验收标准），材料各成一份产物；不附材料时只有任务单', async () => {
    const db = await openDb(':memory:');
    const t = await createTask(db, '规划第一批选题', '1. 十个选题\n2. 带目标词', undefined, 'p', [{ name: '站点事实卡', content: '42 篇' }, { name: '种子主题', content: 'CDU 选型' }]);
    const rows = await listArtifacts(db, t.id);
    expect(rows.map(a => [a.name, a.kind, a.producer, a.version])).toEqual([
      [TASK_SHEET_ARTIFACT, 'doc', '进件', 1], ['站点事实卡', 'doc', '进件', 1], ['种子主题', 'doc', '进件', 1],
    ]);
    expect((await getArtifact(db, rows[0].id))?.content).toBe('# 规划第一批选题\n\n## 验收标准\n\n1. 十个选题\n2. 带目标词');
    expect((await getArtifact(db, rows[1].id))?.content).toBe('42 篇');
    const bare = await createTask(db, '没带材料', '验收', undefined, 'p');
    expect((await listArtifacts(db, bare.id)).map(a => a.name)).toEqual([TASK_SHEET_ARTIFACT]);
  });

  it('材料校验：空名、重名、叫「任务单」、空正文、超限、超份数都拦下并说人话；缺省与空数组等于没附', () => {
    const err = (raw: unknown): string => { const r = parseIntakeMaterials(raw); return r.ok ? '' : r.error; };
    expect(parseIntakeMaterials(undefined)).toEqual({ ok: true, materials: [] });
    expect(parseIntakeMaterials([])).toEqual({ ok: true, materials: [] });
    expect(parseIntakeMaterials([{ name: '甲', content: '文' }])).toEqual({ ok: true, materials: [{ name: '甲', content: '文' }] });
    expect(parseIntakeMaterials([{ name: '  甲  ', content: ' 文 ' }])).toEqual({ ok: true, materials: [{ name: '甲', content: ' 文 ' }] }); // 名称去首尾空白，正文原样
    expect(err('x')).toContain('须为数组');
    expect(err([{ name: ' ', content: 'x' }])).toBe('materials[0].name 缺名称');
    expect(err([{ name: '甲', content: '1' }, { name: '甲', content: '2' }])).toContain('和另一份材料重名');
    expect(err([{ name: TASK_SHEET_ARTIFACT, content: 'x' }])).toContain('任务自带的那份产物');
    expect(err([{ name: '甲', content: '  ' }])).toBe('materials[0].content 正文是空的');
    expect(err([{ name: '乙', content: '字'.repeat(ARTIFACT_MAX_CHARS / 3 + 10) }])).toContain('超过 64KB 上限');
    expect(err([{ name: '丙' }])).toContain('缺正文');
    expect(err([{ content: 'x' }])).toBe('materials[0].name 缺名称');
    expect(err([{ name: '长'.repeat(201), content: 'x' }])).toBe('materials[0].name 名称过长（≤200 字）');
    expect(err(Array.from({ length: INTAKE_MATERIALS_MAX + 1 }, (_, i) => ({ name: `m${i}`, content: 'x' })))).toBe('材料最多 20 份');
    // 批 8：一次列全（原先只报第一条），每条带位置，分号隔开
    expect(err([{ name: ' ', content: 'x' }, { name: '丁', content: ' ' }])).toBe('materials[0].name 缺名称；materials[1].content 正文是空的');
  });

  it('带父单的任务（PM 拆出的子单走同一函数）同样自带任务单', async () => {
    const r = repo({});
    const db = await openDb(':memory:');
    const parent = await createTask(db, '父单', '父验收', undefined, null);
    const child = await createTask(db, '子单', '子验收', parent.id, null);
    expect((await listArtifacts(db, child.id)).map(a => a.name)).toEqual([TASK_SHEET_ARTIFACT]);
  });
});

describe('节点怎么接进件产物', () => {
  it('进件节点交付「任务单」；第一站在 receives 里接收它，开放校验通过', () => {
    expect(deliverablesOf(INTAKE())).toEqual([{ name: TASK_SHEET_ARTIFACT, kind: 'doc' }]);
    const d = doc([INTAKE(), agent('规格化', { receives: [TASK_SHEET_ARTIFACT] }), DONE()], { 进件: to('规格化'), 规格化: to('完成') });
    expect(collectWorkflowIssues(d)).toEqual([]);
  });

  it('「需要的进件材料」自由填名、不要求有人交付；重复、叫「任务单」、类型不对都拦下', () => {
    expect(agentSpecOf(agent('甲', { materials: ['站点事实卡'] })).materials).toEqual(['站点事实卡']);
    expect(agentSpecOf(agent('甲')).materials).toEqual([]); // 没填就是空
    const good = doc([INTAKE(), agent('甲', { materials: ['站点事实卡', '种子主题'] }), DONE()], { 进件: to('甲'), 甲: to('完成') });
    expect(collectWorkflowIssues(good)).toEqual([]);
    const dup = doc([INTAKE(), agent('甲', { materials: ['站点事实卡', '站点事实卡'] }), DONE()], { 进件: to('甲'), 甲: to('完成') });
    expect(collectWorkflowIssues(dup).some(i => i.includes('「站点事实卡」重复了'))).toBe(true);
    const sheet = doc([INTAKE(), agent('甲', { materials: [TASK_SHEET_ARTIFACT] }), DONE()], { 进件: to('甲'), 甲: to('完成') });
    expect(collectWorkflowIssues(sheet).some(i => i.includes('是任务自带的产物'))).toBe(true);
    const badType = doc([INTAKE(), agent('甲', { materials: '站点事实卡' }), DONE()], { 进件: to('甲'), 甲: to('完成') });
    expect(collectWorkflowIssues(badType).some(i => i.includes('materials 须为材料名数组'))).toBe(true);
  });

  it('节点的交付物不能也叫「任务单」', () => {
    const d = doc([INTAKE(), agent('甲', { delivers: [{ name: TASK_SHEET_ARTIFACT, kind: 'doc' }] }), DONE()], { 进件: to('甲'), 甲: to('完成') });
    expect(collectWorkflowIssues(d).some(i => i.includes('的重名'))).toBe(true);
  });

  it('AR 的事实里有「进件交付任务单」', async () => {
    const dir = repo({});
    // MCP 登记归项目：事实清单查的是本项目自己的库
    expect((await facts(dir, await openDb(':memory:'))).taskSheet).toBe(TASK_SHEET_ARTIFACT);
  });
});

describe('运行时：收到任务单与材料；缺材料停下、补交后继续', () => {
  it('节点收到任务单和提单附的材料，正文原样进输入', async () => {
    const r = repo({ p: doc([INTAKE(), agent('甲', { receives: [TASK_SHEET_ARTIFACT], materials: ['种子主题'] }), DONE()], { 进件: to('甲'), 甲: to('完成') }) });
    const db = await openDb(':memory:');
    await createTask(db, '做选题', '两个选题', undefined, 'p', [{ name: '种子主题', content: 'CDU 选型' }]);
    const seen: AgentNodeArgs[] = [];
    await engineTick(db, fake(seen), noAuto, { repoRoot: r });
    expect(seen[0].inputs.map(i => [i.name, i.producer, i.content])).toEqual([[TASK_SHEET_ARTIFACT, '进件', '# 做选题\n\n## 验收标准\n\n两个选题'], ['种子主题', '进件', 'CDU 选型']]);
  });

  it('提单时没附材料 → 停在这一点等人，点名缺哪份；补交后从同一节点继续', async () => {
    const r = repo({ p: doc([INTAKE(), agent('甲', { materials: ['种子主题'] }), DONE()], { 进件: to('甲'), 甲: to('完成') }) });
    const db = await openDb(':memory:');
    const t = await createTask(db, '做选题', '两个选题', undefined, 'p');
    const seen: AgentNodeArgs[] = [];
    await engineTick(db, fake(seen), noAuto, { repoRoot: r });
    expect(seen).toHaveLength(0);
    expect(await getTask(db, t.id)).toMatchObject({ status: 'awaiting_human', station: '甲' });
    const hold = await holdOf(db, t.id);
    expect(hold).toMatchObject({ kind: 'input_missing', missing: ['种子主题'], missingMaterials: ['种子主题'] });
    expect(String(hold.reason)).toContain('提单时没有附带材料：《种子主题》');
    expect(String(hold.reason)).not.toContain('请在画布上检查连线');
    // 补交：材料落产物，人工继续后从「甲」接着跑；这个节点没勾任务单，所以只收到材料
    await insertArtifact(db, { taskId: t.id, name: '种子主题', kind: 'doc', producer: INTAKE_PRODUCER, content: 'CDU 选型' });
    await resumeTask(db, r, t.id, '');
    await engineTick(db, fake(seen), noAuto, { repoRoot: r });
    expect(seen).toHaveLength(1);
    expect(seen[0].inputs.map(i => [i.name, i.content])).toEqual([['种子主题', 'CDU 选型']]);
    expect(await getTask(db, t.id)).toMatchObject({ status: 'completed' });
  });

  it('既缺产物又缺材料时，提示把两类分开说清', async () => {
    const r = repo({ p: doc([INTAKE(), agent('甲', { receives: ['乙稿'], materials: ['种子主题'] }), agent('乙'), DONE()], { 进件: to('甲'), 甲: to('完成'), 乙: to('完成') }) });
    const db = await openDb(':memory:');
    const t = await createTask(db, '两样都缺', '验收', undefined, 'p');
    await engineTick(db, fake([]), noAuto, { repoRoot: r });
    const hold = await holdOf(db, t.id);
    expect(hold).toMatchObject({ kind: 'input_missing', missing: ['乙稿', '种子主题'], missingMaterials: ['种子主题'] });
    expect(String(hold.reason)).toContain('要接收的产物还没有人交：《乙稿》');
    expect(String(hold.reason)).toContain('提单时没有附带材料：《种子主题》');
  });
});

// 定时任务（2026-12-22 丁档，规格 08「定时任务（Deployment）」）：cron 校验的人话、下次触发的推算与时区、
// tickSchedules（到点触发一次且只一次、过点不补跑、暂停/恢复/归档）、手动触发、触发两条路（提单进件 /
// 建会话跑一轮）、开机自愈（超 24h 的 started 收尸）、接口权限（成员能读不能存）。
// 执行器一律注入假的（不依赖真模型）；时刻用固定 now（croner 的推算是纯函数）。
import { describe, it, expect, afterEach, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { eq } from 'drizzle-orm';
import { getIdentityDb } from '../db/pg.js';
import { getTask, getArtifact, listArtifacts, openDb, type DB } from '../db.js';
import { shutdownPool } from '../db/pg.js';
import { ContractError } from '../contract-error.js';
import { saveLibraryAgent, archiveLibraryAgent } from '../agents-library.js';
import { getSession, listSessionEvents, type SessionRow } from '../sessions.js';
import type { RoleRun } from '../harness/roles.js';
import type { RunOpts } from '../harness/runner.js';
import {
  DEFAULT_TIMEZONE, archiveSchedule, getScheduleWithRuns, listSchedules, localStamp, manualTrigger,
  nextRunAtOf, parseCron, pauseSchedule, previewCron, resumeSchedule, saveSchedule, tickSchedules,
  toRunWire, toScheduleWire, type ScheduleSaveInput,
} from '../schedules.js';
import { snapshotOf } from '../snapshots.js';
import { createHardeskServer } from '../serve.js';
import { authSchema, instanceSchema } from '../db/project-schema.js';
import { makeIdentity, type Viewer } from '../auth.js';
import { callerOf, rest } from './serve-fixture.js';
import { readyArConfig } from './ar-config-fixture.js';
import { writeTestProject } from './project-fixture.js';
import type { WorkflowDoc } from '../workflow.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
afterAll(async () => { await shutdownPool(); });

/** 固定「现在」：2026-12-22 10:30:20 上海（= 02:30:20Z）——之后 30 9 * * * 的下一次是 12-23 09:30 上海 */
const NOW = new Date('2026-12-22T10:30:20+08:00');
const FIRST_FIRE = '2026-12-23T01:30:00.000Z'; // 12-23 09:30 上海
const SECOND_FIRE = '2026-12-24T01:30:00.000Z';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
/** 等一个异步条件成立（触发是 void 出去的，收尾在后面几拍微任务里完成） */
async function until(fn: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 60; i++) { if (await fn()) return; await sleep(50); }
  expect(await fn(), '等异步收尾超时').toBe(true);
}
/** 等到某条运行记录收尾（finished/failed），返回收尾后的那一行 */
async function waitRun(db: DB, scheduleId: string): Promise<ReturnType<typeof toRunWire>> {
  let wire: ReturnType<typeof toRunWire> | undefined;
  await until(async () => {
    const run = (await runsOf(db, scheduleId))[0];
    wire = run ? toRunWire(run) : undefined;
    return wire !== undefined && wire.status !== 'started';
  });
  return wire!;
}

async function runsOf(db: DB, scheduleId: string) {
  const { runs } = await getScheduleWithRuns(db, scheduleId);
  return runs;
}

/** 抛错的人话（顺便把 ContractError 的 status 一并验了） */
async function messageOf(fn: () => Promise<unknown> | unknown, status?: number): Promise<string> {
  try {
    await fn();
  } catch (err) {
    if (status !== undefined) expect((err as ContractError).status, 'HTTP 状态').toBe(status);
    return err instanceof Error ? err.message : String(err);
  }
  return '(没有抛错)';
}

// —— 环境夹具：临时主仓（测试供应商 + 一条最简流程）+ 库里一份 Agent ——

const SIMPLE_WF: WorkflowDoc = {
  name: 'p',
  nodes: [
    { name: '进件', type: 'hardesk.station.intake', typeVersion: 1, position: [0, 0], parameters: {} },
    { name: '甲', type: 'hardesk.station.agent', typeVersion: 1, position: [320, 0], parameters: {
      instruction: '按材料做', delivers: [{ name: '稿', kind: 'doc' }],
      agent: { type: 'inline', name: '甲', model: { id: 'glm-5.4' }, harness: 'pi', mode: 'ask', tools: [], system: '', skills: [], memory: [], limits: {} },
    } },
    { name: '完成', type: 'hardesk.station.done', typeVersion: 1, position: [640, 0], parameters: {} },
  ],
  connections: { 进件: { main: [[{ node: '甲', type: 'main', index: 0 }]] }, 甲: { main: [[{ node: '完成', type: 'main', index: 0 }]] } },
};

async function makeRepo(): Promise<{ repo: string; db: DB }> {
  const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-schedules-'));
  dirs.push(repo);
  writeTestProject(repo);
  mkdirSync(path.join(repo, 'workflows'), { recursive: true });
  writeFileSync(path.join(repo, 'workflows', 'p.json'), JSON.stringify(SIMPLE_WF));
  const db = await openDb(':memory:');
  return { repo, db };
}

async function makeAgent(repo: string, db: DB, id = 'nightly', over: Record<string, unknown> = {}) {
  const { agent } = await saveLibraryAgent({
    repoRoot: repo, db,
    patch: { id, name: '夜间巡检', model: { id: 'glm-5.4' }, harness: 'pi', mode: 'ask', tools: [], system: '你是定时巡检的 Agent。', skills: [], memory: [], limits: {}, ...over },
    actor: 'tester', via: 'test',
  });
  return agent;
}

const baseInput = (over: Partial<ScheduleSaveInput> = {}): ScheduleSaveInput => ({
  name: '夜间巡检', agent: { id: 'nightly' }, instruction: '巡检一遍并把结论说清楚。', ...over,
});

/** 假执行器：把收到的提示词与选项存下来，回一句固定话 */
function fakeExecutor(reply = '定时回复。'): RoleRun & { seen: Array<{ prompt: string; opts: RunOpts & { timeoutMs: number } }> } {
  const seen: Array<{ prompt: string; opts: RunOpts & { timeoutMs: number } }> = [];
  const run: RoleRun = async (prompt, opts) => {
    seen.push({ prompt, opts });
    return { text: reply, usage: { input: 11, output: 7 } };
  };
  return Object.assign(run, { seen });
}

// —— 1. cron 校验的人话 ——

describe('cron 校验', () => {
  it('段数：必须五段（分 时 日 月 周），多一段少一段都点名', async () => {
    expect(await messageOf(() => parseCron('0 9 * *', DEFAULT_TIMEZONE, NOW), 400)).toContain('五段');
    expect(await messageOf(() => parseCron('0 9 * * * *', DEFAULT_TIMEZONE, NOW), 400)).toContain('6 段');
    expect(await messageOf(() => parseCron('30 9 * *', DEFAULT_TIMEZONE, NOW), 400)).toContain('4 段');
  });
  it('段值：指出是哪一段、写的什么', async () => {
    const m = await messageOf(() => parseCron('0 9 32 * *', DEFAULT_TIMEZONE, NOW), 400);
    expect(m).toContain('「日」');
    expect(m).toContain('32');
    const w = await messageOf(() => parseCron('* 25 * * *', DEFAULT_TIMEZONE, NOW), 400);
    expect(w).toContain('「时」');
    expect(w).toContain('25');
  });
  it('时区：必须是合法的 IANA 名字', async () => {
    expect(await messageOf(() => parseCron('30 9 * * *', 'Mars/Olympus', NOW), 400)).toContain('IANA');
  });
  it('最小间隔：相邻两次 ≥5 分钟，写出那两次的时间', async () => {
    const m = await messageOf(() => parseCron('*/2 * * * *', DEFAULT_TIMEZONE, NOW), 400);
    expect(m).toContain('相邻触发间隔');
    expect(m).toContain('5 分钟');
    expect(m).toContain('2026-12-22 10:32');
    expect(m).toContain('2026-12-22 10:34');
  });
  it('合法：解出 croner 实例，fires 是严格晚于 now 的后续触发', () => {
    const { cron, fires } = parseCron('30 9 * * *', DEFAULT_TIMEZONE, NOW);
    expect(cron.nextRun(NOW)?.toISOString()).toBe(FIRST_FIRE);
    expect(fires.map(d => d.toISOString())).toEqual([FIRST_FIRE, SECOND_FIRE, '2026-12-25T01:30:00.000Z']);
    expect(nextRunAtOf('30 9 * * *', DEFAULT_TIMEZONE, NOW)?.toISOString()).toBe(FIRST_FIRE);
  });
});

describe('下次触发的推算与时区', () => {
  it('上海：今天 09:30 已过 → 明天 09:30（= 01:30Z）', () => {
    expect(nextRunAtOf('30 9 * * *', 'Asia/Shanghai', NOW)?.toISOString()).toBe(FIRST_FIRE);
  });
  it('纽约：9:30 EST 今天还没到 → 今天 14:30Z', () => {
    expect(nextRunAtOf('30 9 * * *', 'America/New_York', NOW)?.toISOString()).toBe('2026-12-22T14:30:00.000Z');
  });
  it('预览：合法给 5 次 ISO；非法给 problem 人话不抛错；空＝只能手动（没有接下来）', () => {
    const ok = previewCron('30 9 * * *', 'Asia/Shanghai', NOW);
    expect(ok.fires).toHaveLength(5);
    expect(ok.fires[0]).toBe(FIRST_FIRE);
    expect(ok.problem).toBeUndefined();
    const bad = previewCron('*/2 * * * *', DEFAULT_TIMEZONE, NOW);
    expect(bad.fires).toEqual([]);
    expect(bad.problem).toContain('相邻触发间隔');
    expect(previewCron(undefined, DEFAULT_TIMEZONE, NOW)).toEqual({ fires: [] });
  });
  it('localStamp：按调度自己的时区摆人话（标题与报错共用）', () => {
    expect(localStamp(new Date('2026-12-23T01:30:00.000Z'), 'Asia/Shanghai')).toBe('2026-12-23 09:30');
    expect(localStamp(new Date('2026-12-23T01:30:00.000Z'), 'UTC')).toBe('2026-12-23 01:30');
  });
});

// —— 2. 保存：钉版、快照、状态 ——

describe('保存', () => {
  it('新建：恒 active；钉住最新版并把完整定义存进快照；有 cron 算出 next_run_at，没有＝只能手动', async () => {
    const { repo, db } = await makeRepo();
    await makeAgent(repo, db);
    const row = await saveSchedule({ db, repoRoot: repo, input: baseInput({ schedule: '30 9 * * *' }), now: NOW });
    expect(row.status).toBe('active');
    expect(row.agent_version).toBe(1);
    expect((row.agent_snapshot as { agent: { id: string; system: string } }).agent.id).toBe('nightly');
    expect((row.agent_snapshot as { agent: { system: string } }).agent.system).toContain('定时巡检');
    expect(row.next_run_at?.toISOString()).toBe(FIRST_FIRE);
    expect(row.timezone).toBe('Asia/Shanghai'); // 缺省时区

    const manual = await saveSchedule({ db, repoRoot: repo, input: baseInput({ name: '手动一次', schedule: '  ' }), now: NOW });
    expect(manual.schedule).toBeNull(); // 空白＝只能手动触发
    expect(manual.next_run_at).toBeNull();
  });
  it('钉版：点名了旧版就用那一版（之后升级 Agent 不影响已存的定时任务）；版本不存在 404', async () => {
    const { repo, db } = await makeRepo();
    await makeAgent(repo, db);
    await makeAgent(repo, db, 'nightly', { system: '第二版的人设。' }); // 升到第 2 版
    const v1 = await saveSchedule({ db, repoRoot: repo, input: baseInput({ agent: { id: 'nightly', version: 1 } }), now: NOW });
    expect(v1.agent_version).toBe(1);
    expect((v1.agent_snapshot as { agent: { system: string } }).agent.system).toContain('定时巡检');
    const latest = await saveSchedule({ db, repoRoot: repo, input: baseInput(), now: NOW });
    expect(latest.agent_version).toBe(2);
    expect((latest.agent_snapshot as { agent: { system: string } }).agent.system).toContain('第二版');
    expect(await messageOf(() => saveSchedule({ db, repoRoot: repo, input: baseInput({ agent: { id: 'nightly', version: 3 } }), now: NOW }), 404)).toContain('第 3 版');
  });
  it('引用已归档的 Agent 不给存（409）；流程文件名必须是清单里的（400）', async () => {
    const { repo, db } = await makeRepo();
    await makeAgent(repo, db);
    await archiveLibraryAgent({ repoRoot: repo, db, id: 'nightly', actor: 'tester', via: 'test' });
    expect(await messageOf(() => saveSchedule({ db, repoRoot: repo, input: baseInput() }), 409)).toContain('已归档');
    // 换一份没归档的 Agent 再验流程文件名的两半：不在清单里 400、在清单里放行
    await makeAgent(repo, db, 'second');
    expect(await messageOf(() => saveSchedule({ db, repoRoot: repo, input: baseInput({ agent: { id: 'second' }, workflow: 'nope' }), now: NOW }), 400)).toContain('nope');
    await saveSchedule({ db, repoRoot: repo, input: baseInput({ name: '走流程的', agent: { id: 'second' }, workflow: 'p' }), now: NOW });
  });
  it('编辑：不动状态；归档的不能改；active 的重算下次触发，paused 保持空', async () => {
    const { repo, db } = await makeRepo();
    await makeAgent(repo, db);
    const row = await saveSchedule({ db, repoRoot: repo, input: baseInput({ schedule: '30 9 * * *' }), now: NOW });
    await pauseSchedule(db, row.id, NOW);
    const edited = await saveSchedule({ db, repoRoot: repo, input: { ...baseInput({ id: row.id, schedule: '0 8 * * *' }) }, now: NOW });
    expect(edited.status).toBe('paused'); // 状态没动
    expect(edited.next_run_at).toBeNull(); // 暂停的没有下次触发
    expect(edited.schedule).toBe('0 8 * * *');
    await resumeSchedule(db, row.id, NOW);
    const again = await saveSchedule({ db, repoRoot: repo, input: { ...baseInput({ id: row.id }), schedule: '0 6 * * 1' }, now: NOW });
    expect(again.status).toBe('active');
    expect(again.next_run_at?.toISOString()).toBe('2026-12-27T22:00:00.000Z'); // 周一 06:00 上海，重算了
    await archiveSchedule(db, row.id, NOW);
    expect(await messageOf(() => saveSchedule({ db, repoRoot: repo, input: { ...baseInput({ id: row.id }), schedule: '0 6 * * 1' }, now: NOW }), 400)).toContain('终态');
    expect(await messageOf(() => saveSchedule({ db, repoRoot: repo, input: { ...baseInput({ id: 'nope' }) }, now: NOW }), 404)).toContain('nope');
  });
});

// —— 3. tickSchedules ——

describe('tickSchedules', () => {
  it('到点的触发一次且只一次：留运行记录、建会话跑完、next_run_at 往后推；同一拍再 tick 不重复', async () => {
    const { repo, db } = await makeRepo();
    await makeAgent(repo, db);
    const fake = fakeExecutor();
    const row = await saveSchedule({ db, repoRoot: repo, input: baseInput({ schedule: '30 9 * * *' }), now: NOW });
    const first = await tickSchedules({ db, repoRoot: repo, now: new Date(FIRST_FIRE), deps: { executor: fake } });
    expect(first.triggered).toEqual([row.id]);
    const started = (await runsOf(db, row.id))[0]!;
    expect(started.trigger).toBe('cron');
    expect(started.status).toBe('started');
    const run = await waitRun(db, row.id);
    expect(run.status).toBe('finished');
    // next_run_at 往后推了一天；同一时刻再拍不会重复触发
    const after = (await listSchedules(db)).find(s => s.id === row.id)!;
    expect(after.next_run_at?.toISOString()).toBe(SECOND_FIRE);
    expect(after.last_triggered_at?.toISOString()).toBe(FIRST_FIRE);
    const again = await tickSchedules({ db, repoRoot: repo, now: new Date(FIRST_FIRE), deps: { executor: fake } });
    expect(again.triggered).toEqual([]);
    expect(await runsOf(db, row.id)).toHaveLength(1);
    // 会话收口：running → idle(end_turn)，最后一条完整回复进会话
    const session = await getSession(db, run.sessionId!) as SessionRow;
    expect(session.kind).toBe('node');
    expect(session.task_id).toBeNull();
    expect(session.node_name).toBe('定时 · 夜间巡检');
    expect(session.status).toBe('idle');
    expect(session.stop_reason).toEqual({ type: 'end_turn' });
    expect((session.metadata as { scheduleId: string }).scheduleId).toBe(row.id);
    expect(session.title).toBe('夜间巡检 · 2026-12-23 09:30'); // 名字 · 本地时间（调度时区）
    const { events } = await listSessionEvents(db, session.id, { names: ['agent.message'] });
    const finals = events.filter(e => e.payload.delta !== true);
    expect(finals).toHaveLength(1);
    expect(finals[0]!.payload.text).toBe('定时回复。');
    expect(fake.seen).toHaveLength(1);
    // 人设前置（2026-12-22 验收修正）：执行器只收 prompt——prep.systemPrompt（定义 system＋行为档等）要跟着指令一起进
    expect(fake.seen[0]!.prompt).toBe('【人设】你是定时巡检的 Agent。\n\n【行为模式：ask】问答模式：答疑与咨询为主，不主动改任何东西\n\n巡检一遍并把结论说清楚。');
    expect(fake.seen[0]!.opts.cwd).toBe(repo); // 在主仓根目录跑
    expect(Array.isArray(fake.seen[0]!.opts.tools)).toBe(true);
  });
  it('过点了不补跑：漏掉的那次只触发当下这一次，下次从「现在」往后算', async () => {
    const { repo, db } = await makeRepo();
    await makeAgent(repo, db);
    const row = await saveSchedule({ db, repoRoot: repo, input: baseInput({ schedule: '30 9 * * *' }), now: NOW });
    // 停机一周后开机：next_run_at 已过点一周——只触发一次，下次是明天，不补中间漏掉的
    await tickSchedules({ db, repoRoot: repo, now: new Date('2026-12-30T12:00:00.000Z'), deps: { executor: fakeExecutor() } });
    const after = (await listSchedules(db)).find(s => s.id === row.id)!;
    expect(after.next_run_at?.toISOString()).toBe('2026-12-31T01:30:00.000Z'); // 12-31 09:30 上海
    expect(await runsOf(db, row.id)).toHaveLength(1);
  });
  it('暂停的不触发；恢复后从「现在」重算（漏掉的不补）', async () => {
    const { repo, db } = await makeRepo();
    await makeAgent(repo, db);
    const row = await saveSchedule({ db, repoRoot: repo, input: baseInput({ schedule: '30 9 * * *' }), now: NOW });
    await pauseSchedule(db, row.id, NOW);
    expect((await tickSchedules({ db, repoRoot: repo, now: new Date(FIRST_FIRE) })).triggered).toEqual([]);
    // 暂停了一周再恢复：下次触发是恢复时刻之后的那一次，不是暂停期间漏掉的那些
    const resumed = await resumeSchedule(db, row.id, new Date('2026-12-29T12:00:00.000Z'));
    expect(resumed.status).toBe('active');
    expect(resumed.next_run_at?.toISOString()).toBe('2026-12-30T01:30:00.000Z');
    await pauseSchedule(db, row.id, NOW); // active → paused 照常可用
    expect(await messageOf(() => pauseSchedule(db, row.id, NOW), 400)).toContain('启用中'); // 已暂停再暂停 → 400
    await resumeSchedule(db, row.id, NOW); // paused → active 照常可用
    expect(await messageOf(() => resumeSchedule(db, row.id, NOW), 400)).toContain('已暂停'); // 启用中再恢复 → 400
  });
  it('归档是终态：不再触发、不能手动触发、不能再改、不能再归档', async () => {
    const { repo, db } = await makeRepo();
    await makeAgent(repo, db);
    const row = await saveSchedule({ db, repoRoot: repo, input: baseInput({ schedule: '30 9 * * *' }), now: NOW });
    const archived = await archiveSchedule(db, row.id, NOW);
    expect(archived.status).toBe('archived');
    expect(archived.next_run_at).toBeNull();
    expect((await tickSchedules({ db, repoRoot: repo, now: new Date(FIRST_FIRE) })).triggered).toEqual([]);
    expect(await messageOf(() => manualTrigger({ db, repoRoot: repo, id: row.id, now: NOW }), 400)).toContain('归档');
    expect(await messageOf(() => saveSchedule({ db, repoRoot: repo, input: { ...baseInput({ id: row.id }) }, now: NOW }), 400)).toContain('终态');
    expect(await messageOf(() => archiveSchedule(db, row.id, NOW), 400)).toContain('终态');
  });
});

// —— 4. 手动触发 ——

describe('手动触发', () => {
  it('paused 时也能手动触发；手动不动 next_run_at，上次触发时间照实更新', async () => {
    const { repo, db } = await makeRepo();
    await makeAgent(repo, db);
    const row = await saveSchedule({ db, repoRoot: repo, input: baseInput({ schedule: '30 9 * * *' }), now: NOW });
    await pauseSchedule(db, row.id, NOW);
    const run = toRunWire(await manualTrigger({ db, repoRoot: repo, id: row.id, now: NOW, deps: { executor: fakeExecutor() } }));
    expect(run.trigger).toBe('manual');
    expect(run.status).toBe('started');
    const done = await waitRun(db, row.id);
    expect(done.status).toBe('finished');
    expect(done.sessionId).not.toBeNull();
    const after = (await listSchedules(db)).find(s => s.id === row.id)!;
    expect(after.status).toBe('paused');
    expect(after.next_run_at).toBeNull(); // 手动触发不排下次
    expect(after.last_triggered_at).not.toBeNull();
  });
  it('没有 cron（只能手动）的也能手动触发', async () => {
    const { repo, db } = await makeRepo();
    await makeAgent(repo, db);
    const row = await saveSchedule({ db, repoRoot: repo, input: baseInput(), now: NOW });
    await manualTrigger({ db, repoRoot: repo, id: row.id, now: NOW, deps: { executor: fakeExecutor() } });
    expect((await waitRun(db, row.id)).status).toBe('finished');
  });
});

// —— 5. 触发两条路 ——

describe('触发：点名流程 → 提一单进件', () => {
  it('标题、验收标准、材料「定时指令」、冻结快照、运行记录都对', async () => {
    const { repo, db } = await makeRepo();
    await makeAgent(repo, db);
    const row = await saveSchedule({ db, repoRoot: repo, input: baseInput({ schedule: '30 9 * * *', workflow: 'p', instruction: '把新收到的反馈整理成工单。' }), now: NOW });
    await tickSchedules({ db, repoRoot: repo, now: new Date(FIRST_FIRE), deps: { executor: fakeExecutor() } });
    const run = await waitRun(db, row.id);
    expect(run.status).toBe('finished');
    expect(run.taskId).not.toBeNull();
    expect(run.sessionId).toBeNull(); // 点了流程不建会话——会话由引擎的节点会话负责
    const task = await getTask(db, run.taskId!);
    expect(task!.title).toBe('夜间巡检 · 2026-12-23 09:30'); // 名字 · 本地时间（调度时区）
    expect(task!.acceptance_criteria).toBe('把新收到的反馈整理成工单。'); // 初始指令就是验收标准
    expect(task!.workflow).toBe('p');
    const snap = snapshotOf(task!, '甲');
    expect(snap?.agent.model.id).toBe('glm-5.4'); // 冻结快照进任务（之后改库不影响这一单）
    const arts = await listArtifacts(db, task!.id);
    const sheet = arts.find(a => a.name === '定时指令');
    expect(sheet).toBeDefined();
    expect((await getArtifact(db, sheet!.id))?.content).toBe('把新收到的反馈整理成工单。');
  });
});

describe('触发：没点流程 → 建会话跑一轮', () => {
  it('运行器抛错 → 运行记录 failed＋人话、会话 idle(retries_exhausted) 并记 session.error', async () => {
    const { repo, db } = await makeRepo();
    await makeAgent(repo, db);
    const row = await saveSchedule({ db, repoRoot: repo, input: baseInput({ schedule: '30 9 * * *' }), now: NOW });
    const boom: RoleRun = async () => { throw new Error('模型供应商连不上'); };
    await tickSchedules({ db, repoRoot: repo, now: new Date(FIRST_FIRE), deps: { executor: boom } });
    const run = await waitRun(db, row.id);
    expect(run.status).toBe('failed');
    expect(run.error).toBe('模型供应商连不上');
    const session = await getSession(db, run.sessionId!) as SessionRow;
    expect(session.status).toBe('idle');
    expect(session.stop_reason).toEqual({ type: 'retries_exhausted' });
    const { events } = await listSessionEvents(db, session.id, { names: ['session.error'] });
    expect(events.some(e => String(e.payload.message).includes('模型供应商连不上'))).toBe(true);
  });
  it('被人打断（PI_ABORTED）→ 运行记录 failed「被人打断」、会话 idle(end_turn)，不记 session.error', async () => {
    const { repo, db } = await makeRepo();
    await makeAgent(repo, db);
    const row = await saveSchedule({ db, repoRoot: repo, input: baseInput({ schedule: '30 9 * * *' }), now: NOW });
    const abort: RoleRun = async () => { throw Object.assign(new Error('中止'), { code: 'PI_ABORTED', usage: { input: 3, output: 1 } }); };
    await tickSchedules({ db, repoRoot: repo, now: new Date(FIRST_FIRE), deps: { executor: abort } });
    const run = await waitRun(db, row.id);
    expect(run.status).toBe('failed');
    expect(run.error).toBe('被人打断');
    const session = await getSession(db, run.sessionId!) as SessionRow;
    expect(session.status).toBe('idle');
    expect(session.stop_reason).toEqual({ type: 'end_turn' });
    const { events } = await listSessionEvents(db, session.id, { names: ['session.error'] });
    expect(events).toHaveLength(0);
  });
});

// —— 6. 开机自愈 ——

describe('开机自愈', () => {
  it('started 超过 24 小时的运行记录被标成 failed（执行引擎重启没收尾）；新的 started 不动', async () => {
    const { repo, db } = await makeRepo();
    await makeAgent(repo, db);
    const row = await saveSchedule({ db, repoRoot: repo, input: baseInput({ schedule: '30 9 * * *' }), now: NOW });
    const runs = db.t.schedule_runs;
    const staleId = crypto.randomUUID();
    const freshId = crypto.randomUUID();
    await db.d.insert(runs).values([
      { id: staleId, schedule_id: row.id, trigger: 'cron', status: 'started', agent_version: 1, created_at: new Date(new Date(FIRST_FIRE).getTime() - 25 * 3600_000) },
      { id: freshId, schedule_id: row.id, trigger: 'manual', status: 'started', agent_version: 1, created_at: new Date(new Date(FIRST_FIRE).getTime() - 1 * 3600_000) },
    ]);
    await tickSchedules({ db, repoRoot: repo, now: new Date(FIRST_FIRE), deps: { executor: fakeExecutor() } });
    const after = await db.d.select().from(runs).where(eq(runs.schedule_id, row.id));
    const stale = after.find(r => r.id === staleId)!;
    expect(stale.status).toBe('failed');
    expect(stale.error).toBe('执行引擎重启，这次运行没有收尾');
    expect(stale.finished_at).not.toBeNull();
    expect(after.find(r => r.id === freshId)!.status).toBe('started');
  });
});

// —— 7. 接口权限与线格式 ——

describe('tRPC 接口', () => {
  const servers: Server[] = [];
  afterEach(async () => {
    for (const s of servers.splice(0)) await new Promise<void>(resolve => s.close(() => resolve()));
  });

  /** 真 identity 需要账号行（better-auth 的 user 表）＋身份行＋项目成员行：caller 的 read 闸查成员表 */
  async function seedUser(project: string, id: string, role: 'member' | 'approver') {
    const idb = getIdentityDb();
    const now = new Date();
    await idb.insert(authSchema.user).values({ id, name: id, email: `${id}@example.test`, createdAt: now, updatedAt: now }).onConflictDoNothing();
    await idb.insert(instanceSchema.hardesk_identity).values({ user_id: id }).onConflictDoNothing();
    await idb.insert(instanceSchema.hardesk_membership).values({ user_id: id, project, role }).onConflictDoNothing();
  }

  it('成员能读不能存（403）；管理员存/暂停/恢复全通；回包时刻一律 ISO', async () => {
    const { repo, db } = await makeRepo();
    await makeAgent(repo, db);
    const server = await createHardeskServer({
      db,
      cfg: { repoRoot: repo, baseBranch: 'master', checks: [] },
      arConfig: () => readyArConfig(),
      identity: makeIdentity({ secret: 'fake-test-only-schedules-session-secret-0123456789' }),
    });
    servers.push(server);
    // 成员：挂在项目成员表上（读走项目域），不是管理员；管理员（夹具 TEST_VIEWER）也要有成员行才能读
    await seedUser(db.schema, 'u-member', 'member');
    await seedUser(db.schema, 'test-operator', 'approver');
    const member: Viewer = { id: 'u-member', name: '成员', email: 'u-member@example.test', isAdmin: false };
    const memberCaller = callerOf(server, member);

    // 存与动作 403（写=manage）
    expect((await rest(memberCaller.scheduleSave(baseInput({ schedule: '30 9 * * *' })))).status).toBe(403);
    // 读 200：先存一份（服务层直存，与身份无关），成员能看清单、详情、预览
    const row = await saveSchedule({ db, repoRoot: repo, input: baseInput({ schedule: '30 9 * * *' }), now: NOW });
    const list = await memberCaller.schedulesList({});
    expect(list.schedules).toHaveLength(1);
    expect(list.schedules[0]).toEqual(toScheduleWire((await listSchedules(db)).find(s => s.id === row.id)!));
    expect(typeof list.schedules[0]!.nextRunAt).toBe('string');
    const got = await memberCaller.scheduleGet({ id: row.id });
    expect(got.schedule.id).toBe(row.id);
    expect(got.runs).toEqual([]);
    // 预览按设计用真实时钟（「从现在起接下来 5 次」），断言不能写死日期：原先写死 12-23 09:30，过了那个触发点必败
    // （2026-12-23 起单独跑就败，CI 2026-12-24 也败）。精确日期的推算由上面用固定时钟的纯函数用例盖着；
    // 这里只验路由给的是同一个东西：都在调用之后、一天一次、都是上海 09:30。
    const before = Date.now();
    const preview = await memberCaller.schedulePreview({ schedule: '30 9 * * *', timezone: 'Asia/Shanghai' });
    const after = Date.now();
    expect(preview.problem).toBeUndefined();
    expect(preview.fires).toHaveLength(5);
    const [first, ...later] = preview.fires.map(f => new Date(f).getTime());
    expect(first!).toBeGreaterThan(before);
    expect(first!).toBeLessThanOrEqual(after + 24 * 3600_000);
    for (const [i, t] of later.entries()) expect(t).toBe(first! + (i + 1) * 24 * 3600_000); // 上海没有夏令时，间隔正好一天
    for (const f of preview.fires) expect(localStamp(new Date(f), 'Asia/Shanghai').slice(11)).toBe('09:30');
    expect((await rest(memberCaller.scheduleAction({ id: row.id, action: 'pause' }))).status).toBe(403);

    // 管理员：存 → 暂停 → 恢复全通；触发走假执行器（服务层注入——路由本身就是薄薄一层转发）
    const admin = callerOf(server);
    const saved = await admin.scheduleSave(baseInput({ name: '界面建的', schedule: '0 8 * * *' }));
    expect(saved.schedule.status).toBe('active');
    expect(typeof saved.schedule.nextRunAt).toBe('string');
    const paused = await admin.scheduleAction({ id: saved.schedule.id, action: 'pause' });
    expect(paused.schedule?.status).toBe('paused');
    expect(paused.schedule?.nextRunAt).toBeNull();
    const resumed = await admin.scheduleAction({ id: saved.schedule.id, action: 'resume' });
    expect(resumed.schedule?.status).toBe('active');
    expect(resumed.schedule?.nextRunAt).not.toBeNull();
    const triggered = await manualTrigger({ db, repoRoot: repo, id: saved.schedule.id, deps: { executor: fakeExecutor() } });
    expect(triggered.trigger).toBe('manual');
    expect((await waitRun(db, saved.schedule.id)).status).toBe('finished');
    const gotWithRuns = await admin.scheduleGet({ id: saved.schedule.id });
    expect(gotWithRuns.runs).toHaveLength(1);
    expect(gotWithRuns.runs[0]!.status).toBe('finished');
  });

  it('找不到的定时任务：404 人话；归档的触发 400 人话（不执行，安全路径）', async () => {
    const { repo, db } = await makeRepo();
    await makeAgent(repo, db);
    const server = await createHardeskServer({
      db,
      cfg: { repoRoot: repo, baseBranch: 'master', checks: [] },
      arConfig: () => readyArConfig(),
      identity: makeIdentity({ secret: 'fake-test-only-schedules-session-secret-0123456789' }),
    });
    servers.push(server);
    await seedUser(db.schema, 'test-operator', 'approver');
    const admin = callerOf(server);
    const missing = await rest(admin.scheduleGet({ id: 'missing-id' }));
    expect(missing.status).toBe(404);
    expect((await missing.json()).error).toContain('missing-id');
    const row = await saveSchedule({ db, repoRoot: repo, input: baseInput({ schedule: '30 9 * * *' }), now: NOW });
    await archiveSchedule(db, row.id, NOW);
    const archivedTrigger = await rest(admin.scheduleAction({ id: row.id, action: 'trigger' }));
    expect(archivedTrigger.status).toBe(400);
    expect((await archivedTrigger.json()).error).toContain('归档');
    expect(await runsOf(db, row.id)).toHaveLength(0); // 400 的路径不留运行记录
  });
});

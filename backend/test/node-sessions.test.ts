// 节点会话 × 引擎（2026-12-21 乙档，规格 05）：Agent 节点每跑一次就是一个会话——开跑前建会话置 running，
// 收口回到 idle 并按执行结果带停止原因；这一轮的结果记成一条人话 agent.message。真适配器（会话库是真的）＋假执行器。
// 执行器事件流的翻译（agent.message 增量、工具调用、span.model_request_end）在 pi-rpc.test.ts 与 session-run 的用例里。
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb, getTask, listEvents } from '../db.js';
import { engineTick, realAdapter, resumeTask, createTask, type TickPolicy } from '../engine.js';
import { appendUserEvents, latestNodeSession, listSessionEvents, getSession } from '../sessions.js';
import { makeRoles, type RoleRunnerSet } from '../harness/roles.js';
import { shutdownPool } from '../db/pg.js';
import { writeTestProject } from './project-fixture.js';
import type { AgentInline } from '../../shared/schemas/agentDef.js';
import type { WorkflowDoc } from '../workflow.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
afterAll(async () => { await shutdownPool(); });

const git = (args: string[], cwd: string) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const noAuto: TickPolicy = { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 1 };

async function project(extraAgent: Partial<AgentInline> = {}) {
  const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-node-sessions-'));
  dirs.push(repo);
  git(['init', '-b', 'master'], repo);
  git(['config', 'user.email', 't@t'], repo);
  git(['config', 'user.name', 't'], repo);
  git(['config', 'core.autocrlf', 'false'], repo);
  writeTestProject(repo);
  const inline = {
    type: 'inline', name: '甲', model: { id: 'glm-5.4' }, harness: 'pi', mode: 'ask', tools: [],
    system: '', skills: [], memory: [], limits: {}, ...extraAgent,
  } as unknown as AgentInline;
  const wf: WorkflowDoc = {
    name: 'p',
    nodes: [
      { name: '进件', type: 'hardesk.station.intake', typeVersion: 1, position: [0, 0], parameters: {} },
      { name: '甲', type: 'hardesk.station.agent', typeVersion: 1, position: [320, 0], parameters: {
        instruction: '做', delivers: [{ name: '稿', kind: 'doc' }], agent: inline } },
      { name: '完成', type: 'hardesk.station.done', typeVersion: 1, position: [640, 0], parameters: {} },
    ],
    connections: { 进件: { main: [[{ node: '甲', type: 'main', index: 0 }]] }, 甲: { main: [[{ node: '完成', type: 'main', index: 0 }]] } },
  };
  mkdirSync(path.join(repo, 'workflows'));
  writeFileSync(path.join(repo, 'workflows', 'p.json'), JSON.stringify(wf));
  git(['add', '-A'], repo);
  git(['commit', '-m', 'base'], repo);
  const db = await openDb(':memory:');
  return { repo, cfg: { repoRoot: repo, baseBranch: 'master', checks: [] }, db };
}

const fence = (json: string) => ({ text: `\`\`\`hardesk-deliver\n${json}\n\`\`\``, usage: { input: 12, output: 7 } });
const rolesReturning = (text: () => string): RoleRunnerSet => ({ pi: async () => ({ ...fence(text()), usage: { input: 12, output: 7 } }) });

describe('节点会话：每跑一个 Agent 节点一个会话，开跑 running、收口 idle 带停止原因', () => {
  it('交付：会话 idle、end_turn；事件有 status_running、一条人话 agent.message（摘要）、session.usage、status_idle；快照是这次的 Agent 定义', async () => {
    const { repo, cfg, db } = await project();
    const t = await createTask(db, '一件事', '做完', 'p');
    await engineTick(db, realAdapter({ db, cfg, roles: makeRoles(rolesReturning(() => '{"summary":"写好了","artifacts":[{"name":"稿","content":"正文"}]}'), 'pi') }), noAuto, { repoRoot: repo });
    const s = (await latestNodeSession(db, t.id, '甲'))!;
    expect(s).toMatchObject({ kind: 'node', task_id: t.id, node_name: '甲', status: 'idle', stop_reason: { type: 'end_turn' }, title: '一件事 · 甲' });
    expect((s.snapshot as { agent: { system: string; mode: string } }).agent).toMatchObject({ system: '', mode: 'ask' });
    const { events } = await listSessionEvents(db, s.id, {});
    // 假执行器没有事件流：这一轮的总用量由适配器补记一条 span.model_request_end，所以累计用量对得上
    expect(events.map(e => e.name)).toEqual(['session.status_running', 'span.model_request_end', 'agent.message', 'session.usage', 'session.status_idle']);
    expect(events[1]!.payload).toEqual({ usage: { input: 12, output: 7 } });
    expect(events[2]!.payload).toEqual({ text: '写好了', delta: false });
    expect(events[4]!.payload).toEqual({ stop_reason: { type: 'end_turn' } });
    expect(s.usage).toMatchObject({ input: 12, output: 7 });
  });

  it('发起自定义工具调用：停止原因 requires_action，event_ids 指向那条 agent.custom_tool_use；任务停在等待回传', async () => {
    const { repo, cfg, db } = await project({ tools: [{ type: 'custom', name: '查库存', description: '查', input_schema: { type: 'object', properties: { sku: { type: 'string' } } } }] });
    const t = await createTask(db, '查库存', '做完', 'p');
    await engineTick(db, realAdapter({ db, cfg, roles: makeRoles(rolesReturning(() => '{"custom_tool":"查库存","input":{"sku":"A-1"}}'), 'pi') }), noAuto, { repoRoot: repo });
    const s = (await latestNodeSession(db, t.id, '甲'))!;
    const { events } = await listSessionEvents(db, s.id, {});
    const call = events.find(e => e.name === 'agent.custom_tool_use')!;
    expect(call.payload).toEqual({ tool: '查库存', input: { sku: 'A-1' } });
    expect((await getSession(db, s.id))?.stop_reason).toEqual({ type: 'requires_action', event_ids: [call.id] });
    expect(events.at(-1)!.payload).toEqual({ stop_reason: { type: 'requires_action', event_ids: [call.id] } });
    expect((await getTask(db, t.id))?.status).toBe('awaiting_human');
  });

  it('没跑完：retries_exhausted 并记一条 session.error；提问：requires_action', async () => {
    const { repo, cfg, db } = await project();
    const t = await createTask(db, '会失败', '做完', 'p');
    const failing: RoleRunnerSet = { pi: async () => { throw Object.assign(new Error('模型调用未完成'), { code: 'PI_STOP_REASON' }); } };
    await engineTick(db, realAdapter({ db, cfg, roles: makeRoles(failing, 'pi') }), noAuto, { repoRoot: repo });
    const s = (await latestNodeSession(db, t.id, '甲'))!;
    const { events } = await listSessionEvents(db, s.id, {});
    expect((await getSession(db, s.id))?.stop_reason).toEqual({ type: 'retries_exhausted' });
    expect(events.find(e => e.name === 'session.error')?.payload).toEqual({ message: expect.stringContaining('模型调用未完成') });
    const t2 = await createTask(db, '要问一句', '做完', 'p');
    await engineTick(db, realAdapter({ db, cfg, roles: makeRoles(rolesReturning(() => '{"ask":"先确认目录？"}'), 'pi') }), noAuto, { repoRoot: repo });
    expect((await getSession(db, (await latestNodeSession(db, t2.id, '甲'))!.id))?.stop_reason).toEqual({ type: 'requires_action' });
  });

  it('被打断：执行器带着 PI_ABORTED 回来——任务停在「被打断」（不提醒重跑），会话以 end_turn 收口', async () => {
    const { repo, cfg, db } = await project();
    const t = await createTask(db, '被打断', '做完', 'p');
    const aborted: RoleRunnerSet = { pi: async () => { throw Object.assign(new Error('这一步被人打断'), { code: 'PI_ABORTED', usage: { input: 5, output: 1 } }); } };
    await engineTick(db, realAdapter({ db, cfg, roles: makeRoles(aborted, 'pi') }), noAuto, { repoRoot: repo });
    expect((await getTask(db, t.id))?.status).toBe('awaiting_human');
    expect((await listEvents(db, t.id, 'hold')).at(-1)?.payload).toMatchObject({ kind: 'interrupted', station: '甲' });
    const s = (await latestNodeSession(db, t.id, '甲'))!;
    expect((await getSession(db, s.id))?.stop_reason).toEqual({ type: 'end_turn' });
    expect((await listSessionEvents(db, s.id, {})).events.some(e => e.name === 'session.error')).toBe(false);
    // 人点「继续」＝这一步从头重跑：又是一个新会话
    await resumeTask(db, repo, t.id, '');
    await engineTick(db, realAdapter({ db, cfg, roles: makeRoles(rolesReturning(() => '{"summary":"好了","artifacts":[{"name":"稿","content":"正文"}]}'), 'pi') }), noAuto, { repoRoot: repo });
    expect((await getTask(db, t.id))?.status).toBe('completed');
    const again = (await latestNodeSession(db, t.id, '甲'))!;
    expect(again.id).not.toBe(s.id);
    expect(again.stop_reason).toEqual({ type: 'end_turn' });
  });

  it('收口时还没人消费的追加指令／打断（到得太晚，没送进执行器）：标掉，并在任务里说明没有生效', async () => {
    const { repo, cfg, db } = await project();
    const t = await createTask(db, '追加没赶上', '做完', 'p');
    // 假执行器没有读表那一拍：运行中发到会话上的事件没人送——模拟「运行末尾才到」
    const late: RoleRunnerSet = { pi: async () => {
      const s = (await latestNodeSession(db, t.id, '甲'))!;
      const appended = await appendUserEvents(db, s.id, [{ name: 'user.message', payload: { text: '追加：标题改成「海豚」' } }, { name: 'user.interrupt', payload: {} }]);
      expect(appended.errors).toEqual([]);
      return { ...fence('{"summary":"写好了","artifacts":[{"name":"稿","content":"正文"}]}'), usage: { input: 12, output: 7 } };
    } };
    await engineTick(db, realAdapter({ db, cfg, roles: makeRoles(late, 'pi') }), noAuto, { repoRoot: repo });
    expect((await getTask(db, t.id))?.status).toBe('completed');
    const s = (await latestNodeSession(db, t.id, '甲'))!;
    const userEvents = (await listSessionEvents(db, s.id, { names: ['user.message', 'user.interrupt'] })).events;
    expect(userEvents).toHaveLength(2);
    expect(userEvents.every(e => e.processed_at !== null)).toBe(true);
    const notes = (await listEvents(db, t.id, 'transition_note')).map(e => String(e.payload?.note));
    expect(notes.some(n => n.includes('追加说明到达时这一步已经收口，没有生效：「追加：标题改成「海豚」」'))).toBe(true);
    expect(notes.some(n => n.includes('打断到达时这一步已经收口，没有生效'))).toBe(true);
  });
});

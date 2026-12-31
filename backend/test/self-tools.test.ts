// Hardesk 自带工具（2027-01-01，Issue 当门；backend/self-tools.ts）：Agent 经保留 id「hardesk」拿到 file_task / list_tasks。
// 验这里的东西：提单规则与人提单同一份（engine.ts 的 fileCheckedTask）、来源指针落库、提单人记在任务上、
// 查单行与最近一次合并闸结果、逐工具放行、审计留痕、入参不合法被拒、规则没过回人话不抛；
// 与登记表的服务器并装时编号连续、各走各的路；保留 id 不能被登记、用前验证跳过它、Agent 库保存时引用它不算「没登记」。
// 不跑真模型；登记表服务器用本机的一个 MCP 端点（与 mcp-runtime.test.ts 同做法）。
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { afterAll, describe, expect, it } from 'vitest';
import { openDb, getTask, insertEvent, listEvents, listTasks } from '../db.js';
import { shutdownPool } from '../db/pg.js';
import { fileCheckedTask } from '../engine.js';
import { projectChildEnv } from '../child-env.js';
import { mergeRuns, openAgentToolsRun, openSelfToolsRun } from '../self-tools.js';
import { approveMcpTool, createMcpServer, discoverMcpServer, verifyMcpBeforeRun, type McpCallEvidence } from '../mcp.js';
import { saveLibraryAgent } from '../agents-library.js';
import { SELF_MCP_ID } from '../../shared/schemas/mcp.js';
import { externalRefOfShorthand, githubIssueOf, githubIssueUrl } from '../../shared/schemas/tasks.js';
import { writeTestProject } from './project-fixture.js';
import type { WorkflowDoc } from '../workflow.js';

const dirs: string[] = [];
afterAll(async () => { await shutdownPool(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

// 一条最简流程（进件 → 内联 Agent → 完成）：提单前的项目检查与冻结快照都要它过得去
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

async function project() {
  const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-self-tools-'));
  dirs.push(repo);
  writeTestProject(repo);
  mkdirSync(path.join(repo, 'workflows'), { recursive: true });
  writeFileSync(path.join(repo, 'workflows', 'p.json'), JSON.stringify(SIMPLE_WF)); // 提单时点名的是不带扩展名的「p」
  const db = await openDb(':memory:');
  return { repo, db };
}

const collect = () => { const evidence: McpCallEvidence[] = []; return { evidence, audit: (e: McpCallEvidence) => { evidence.push(e); } }; };

describe('file_task：Agent 提单', () => {
  it('提单成功：任务落库、来源指针记上、冻结快照在、提单人记在任务上、审计留痕', async () => {
    const { repo, db } = await project();
    const { evidence, audit } = collect();
    const run = openSelfToolsRun({ db, repoRoot: repo, by: 'agent:clerk', audit });
    expect(run.tools.map(t => [t.name, t.label])).toEqual([['hardesk_mcp_1', 'file_task'], ['hardesk_mcp_2', 'list_tasks']]);
    const out = JSON.parse(await run.call('hardesk_mcp_1', {
      title: '  #12 示例  ', acceptance_criteria: '跑得通', workflow: 'p',
      materials: [{ name: 'issue.md', content: '正文' }], external_ref: 'github:octocat/hello#12',
    })) as { filed: string; title: string; workflow: string; external_ref: string };
    expect(out).toEqual({ filed: out.filed, title: '#12 示例', workflow: 'p', external_ref: 'github:octocat/hello#12' });
    const task = (await getTask(db, out.filed))!;
    expect(task.external_ref).toBe('github:octocat/hello#12');
    expect(task.status).toBe('intake');
    expect(task.snapshots).toBeTruthy(); // 与人提单同一条路：冻结快照在提单那一刻算好了
    const notes = (await listEvents(db, task.id, 'transition_note')).map(e => e.payload as Record<string, unknown>);
    expect(notes.some(p => p.filed_by === 'agent:clerk' && p.external_ref === 'github:octocat/hello#12')).toBe(true);
    expect(evidence).toEqual([
      { connectionId: SELF_MCP_ID, tool: 'file_task', outcome: 'success', reason: undefined, durationMs: expect.any(Number) },
    ]);
  });

  it('规则没过：人话回给模型、不抛、不落任务（流程不存在／来源写法不对）', async () => {
    const { repo, db } = await project();
    const { evidence, audit } = collect();
    const run = openSelfToolsRun({ db, repoRoot: repo, audit });
    const noFlow = await run.call('hardesk_mcp_1', { title: 'x', acceptance_criteria: 'y', workflow: 'nope' });
    expect(noFlow).toContain('没有提单');
    expect(noFlow).toContain('不存在');
    const badRef = await run.call('hardesk_mcp_1', { title: 'x', acceptance_criteria: 'y', workflow: 'p', external_ref: 'plane:1' });
    expect(badRef).toContain('github:');
    expect(await listTasks(db, false)).toEqual([]);
    expect(evidence.map(e => [e.tool, e.outcome, e.reason])).toEqual([['file_task', 'failed', 'rejected'], ['file_task', 'failed', 'rejected']]);
  });

  it('入参不合 schema 被拒（invalid_arguments）、没给的工具名被拒（not_granted）——与登记表服务器同一套代码', async () => {
    const { repo, db } = await project();
    const { evidence, audit } = collect();
    const run = openSelfToolsRun({ db, repoRoot: repo, audit });
    await expect(run.call('hardesk_mcp_1', { acceptance_criteria: 'y', workflow: 'p' })).rejects.toThrow('invalid_arguments'); // 缺 title
    await expect(run.call('hardesk_mcp_9', {})).rejects.toThrow('not_granted');
    expect(evidence.map(e => [e.outcome, e.reason])).toEqual([['denied', 'invalid_arguments'], ['denied', 'not_granted']]);
    expect(await listTasks(db, false)).toEqual([]);
  });

  it('逐工具放行：allow 说不要的就不在清单里，留下的从 1 起编号', () => {
    const run = openSelfToolsRun({ db: null as never, repoRoot: '.', audit: () => {}, allow: (_server, tool) => tool.name === 'list_tasks' });
    expect(run.tools.map(t => [t.name, t.label])).toEqual([['hardesk_mcp_1', 'list_tasks']]);
  });
});

describe('list_tasks：查单', () => {
  it('按来源指针／id 前缀／状态筛；每行带合并提交与最近一次合并闸结果', async () => {
    const { repo, db } = await project();
    const a = await fileCheckedTask(db, repo, { title: 'a', acceptanceCriteria: 'A', workflow: 'p', externalRef: 'github:octocat/hello#1' });
    const b = await fileCheckedTask(db, repo, { title: 'b', acceptanceCriteria: 'B', workflow: 'p' });
    await insertEvent(db, a.id, 'merge_finished', { auto: true, ok: false, stage: 'gate', detail: '合并后复验失败：typecheck 红' });
    const run = openSelfToolsRun({ db, repoRoot: repo, audit: () => {} });
    const list = async (args: Record<string, unknown>) => JSON.parse(await run.call('hardesk_mcp_2', args)) as Array<Record<string, unknown>>;
    expect((await list({ external_ref: 'github:octocat/hello#1' })).map(r => r.id)).toEqual([a.id]);
    expect((await list({ id: b.id.slice(0, 8) })).map(r => r.id)).toEqual([b.id]);
    expect(await list({ status: 'intake' })).toHaveLength(2);
    expect(await list({ external_ref: 'github:octocat/hello#9' })).toEqual([]);
    expect((await list({ external_ref: 'github:octocat/hello#1' }))[0]).toMatchObject({
      status: 'intake', title: 'a', workflow: 'p', external_ref: 'github:octocat/hello#1', merge_commit: null,
      last_merge: { ok: false, stage: 'gate', detail: '合并后复验失败：typecheck 红', at: expect.any(String) },
    });
    expect((await list({ id: b.id }))[0]).not.toHaveProperty('last_merge');
  });
});

describe('openAgentToolsRun：自带工具与登记表服务器并装', () => {
  it('条目引用了保留 id 才给自带工具；没登记的服务器不参与也不拦；并装后编号从 1 起连续', async () => {
    const { repo, db } = await project();
    const none = await openAgentToolsRun({ db, repoRoot: repo, readPicks: async () => ['not-registered'], audit: () => {} });
    expect(none.tools).toEqual([]);
    await expect(none.call('hardesk_mcp_1', {})).rejects.toThrow('not_granted');
    const self = await openAgentToolsRun({ db, repoRoot: repo, readPicks: async () => [SELF_MCP_ID, 'not-registered', SELF_MCP_ID], audit: () => {} });
    expect(self.tools.map(t => [t.name, t.label])).toEqual([['hardesk_mcp_1', 'file_task'], ['hardesk_mcp_2', 'list_tasks']]);
    expect(mergeRuns([]).tools).toEqual([]);
  });

  it('与核实过的登记表服务器并装：工具各走各的路，审计里 connectionId 分得清', async () => {
    const { repo, db } = await project();
    let calls = 0;
    const endpoint = createServer(async (req, res) => {
      const mcp = new McpServer({ name: 'fixture', version: '1' });
      const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
      mcp.registerTool('read_report', { description: 'Read sample report' }, async () => {
        calls++;
        return { content: [{ type: 'text', text: 'SAMPLE REPORT' }] };
      });
      res.on('close', () => { void mcp.close(); });
      await mcp.connect(transport);
      await transport.handleRequest(req, res);
    });
    await new Promise<void>(resolve => endpoint.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(endpoint.address() as { port: number }).port}/mcp`;
    const id = `test-${randomUUID()}`;
    try {
      await createMcpServer(db, { id, name: 'Test MCP', url, enabled: true });
      const tool = (await discoverMcpServer(db, id)).find(t => t.name === 'read_report')!;
      await approveMcpTool(db, id, { name: tool.name, fingerprint: tool.fingerprint, verifiedReadOnly: true }, 'test-admin');
      const { evidence, audit } = collect();
      const run = await openAgentToolsRun({
        db, repoRoot: repo, by: 'schedule:r1', readPicks: async () => [id, SELF_MCP_ID], audit,
        allow: (serverId, t) => serverId === SELF_MCP_ID ? t.name === 'file_task' : true, // 登记表的全给；自带的只要 file_task
      });
      expect(run.tools.map(t => [t.name, t.label])).toEqual([['hardesk_mcp_1', 'read_report'], ['hardesk_mcp_2', 'file_task']]);
      expect(await run.call('hardesk_mcp_1', {})).toBe('SAMPLE REPORT');
      const filed = JSON.parse(await run.call('hardesk_mcp_2', { title: 't', acceptance_criteria: 'a', workflow: 'p' })) as { filed: string };
      const notes = (await listEvents(db, filed.filed, 'transition_note')).map(e => (e.payload as Record<string, unknown>).filed_by);
      expect(notes).toEqual(['schedule:r1']); // 谁提的记在任务上
      expect(calls).toBe(1);
      expect(evidence.map(e => [e.connectionId, e.tool, e.outcome])).toEqual([[id, 'read_report', 'success'], [SELF_MCP_ID, 'file_task', 'success']]);
    } finally {
      await new Promise<void>(resolve => endpoint.close(() => resolve()));
    }
  });
});

describe('保留 id', () => {
  it('登记表不许占这个 id；用前验证跳过它，不去探任何服务器', async () => {
    const { db } = await project();
    await expect(createMcpServer(db, { id: SELF_MCP_ID, name: '冒充', url: 'https://example.com/mcp', enabled: true })).rejects.toMatchObject({ status: 400 });
    expect(await verifyMcpBeforeRun(db, [SELF_MCP_ID])).toEqual({ ok: true });
    expect(await verifyMcpBeforeRun(db, [SELF_MCP_ID, 'not-registered'])).toEqual({ ok: true });
  });

  it('Agent 库保存：引用保留 id 不算「没登记」，条目原样存下', async () => {
    const { repo, db } = await project();
    const tools = [{ type: 'mcp' as const, server: SELF_MCP_ID, configs: [{ name: 'file_task' }] }];
    const { agent } = await saveLibraryAgent({
      repoRoot: repo, db, actor: 'tester', via: 'test',
      patch: { id: 'clerk', name: '进件员', model: { id: 'glm-5.3-flash', effort: 'low' }, harness: 'pi', mode: 'ask', tools, system: '提单', skills: [], memory: [], limits: {} },
    });
    expect(agent.tools).toEqual(tools);
  });
});

describe('fileCheckedTask：来源指针的规则（人提单与 Agent 提单共用）', () => {
  it('合法就存（两端的空白去掉）、非法报规则原文且不落任务、不带就是空', async () => {
    const { repo, db } = await project();
    const ok = await fileCheckedTask(db, repo, { title: 'a', acceptanceCriteria: 'A', workflow: 'p', externalRef: ' github:octocat/hello#12 ' });
    expect(ok.external_ref).toBe('github:octocat/hello#12');
    const bad = await fileCheckedTask(db, repo, { title: 'a', acceptanceCriteria: 'A', workflow: 'p', externalRef: 'plane:1' }).catch((err: unknown) => err);
    expect(bad).toMatchObject({ status: 400, message: expect.stringContaining('github:') });
    expect(await listTasks(db, false)).toHaveLength(1);
  });
});

describe('来源指针的纯函数', () => {
  it('githubIssueOf / githubIssueUrl / externalRefOfShorthand', () => {
    expect(githubIssueOf('github:octocat/hello-world#12')).toEqual({ owner: 'octocat', repo: 'hello-world', number: 12 });
    expect(githubIssueOf('plane:1')).toBeNull();
    expect(githubIssueOf(null)).toBeNull();
    expect(githubIssueOf('github:octocat/hello-world#12x')).toBeNull();
    expect(githubIssueUrl({ owner: 'octocat', repo: 'hello-world', number: 12 })).toBe('https://github.com/octocat/hello-world/issues/12');
    expect(externalRefOfShorthand(' octocat/hello-world#12 ')).toBe('github:octocat/hello-world#12');
    expect(externalRefOfShorthand('octocat/hello-world')).toBeUndefined(); // 缺 Issue 号
    expect(externalRefOfShorthand('https://github.com/octocat/hello-world/issues/12')).toBeUndefined(); // 要的是简写，不是网址
  });
});

describe('子进程环境', () => {
  it('数据库连接仍然不交给子进程——自带工具走的是进程内调用，不是把连接递出去', () => {
    process.env.PGHOST = 'must-not-leak';
    try {
      expect(projectChildEnv()).not.toHaveProperty('PGHOST');
    } finally {
      delete process.env.PGHOST;
    }
  });
});

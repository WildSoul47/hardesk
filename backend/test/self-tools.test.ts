// Hardesk 自带工具（2027-01-01，Issue 当门；backend/self-tools.ts）：Agent 经保留 id「hardesk」拿到 file_task / list_tasks。
// 验这里的东西：提单规则与人提单同一份（engine.ts 的 fileCheckedTask）、来源三样原样落库、提单人记在任务上、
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
import { externalLinkLabel } from '../../shared/schemas/tasks.js';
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

// Hardesk 不知道什么是 GitHub：这里的三样只是「提单的 Agent 自己知道的事」的例子——换成别的平台，引擎一行不改
const GITHUB_EXTERNAL = { ref: 'github:octocat/hello#12', url: 'https://github.com/octocat/hello/issues/12', merge_note: 'Closes octocat/hello#12' };

describe('file_task：Agent 提单', () => {
  it('提单成功：任务落库、来源三样原样记上、冻结快照在、提单人记在任务上、审计留痕', async () => {
    const { repo, db } = await project();
    const { evidence, audit } = collect();
    const run = openSelfToolsRun({ db, repoRoot: repo, by: 'agent:clerk', audit });
    expect(run.tools.map(t => [t.name, t.label])).toEqual([['hardesk_mcp_1', 'file_task'], ['hardesk_mcp_2', 'list_tasks']]);
    const out = JSON.parse(await run.call('hardesk_mcp_1', {
      title: '  #12 示例  ', acceptance_criteria: '跑得通', workflow: 'p',
      materials: [{ name: 'issue.md', content: '正文' }], external: GITHUB_EXTERNAL,
    })) as { filed: string; title: string; workflow: string; external: unknown };
    expect(out.title).toBe('#12 示例');
    expect(out.workflow).toBe('p');
    expect(out.external).toEqual(GITHUB_EXTERNAL);
    const task = (await getTask(db, out.filed))!;
    expect(task).toMatchObject({ status: 'intake', external_ref: GITHUB_EXTERNAL.ref, external_url: GITHUB_EXTERNAL.url, merge_note: GITHUB_EXTERNAL.merge_note });
    expect(task.snapshots).toBeTruthy(); // 与人提单同一条路：冻结快照在提单那一刻算好了
    const notes = (await listEvents(db, task.id, 'transition_note')).map(e => e.payload as Record<string, unknown>);
    expect(notes.some(p => p.filed_by === 'agent:clerk' && p.external_ref === GITHUB_EXTERNAL.ref)).toBe(true);
    expect(evidence).toEqual([
      { connectionId: SELF_MCP_ID, tool: 'file_task', outcome: 'success', reason: undefined, durationMs: expect.any(Number) },
    ]);
  });

  it('不带来源也行：三列都是空，回包里 external 明确是 null', async () => {
    const { repo, db } = await project();
    const run = openSelfToolsRun({ db, repoRoot: repo, audit: () => {} });
    const out = JSON.parse(await run.call('hardesk_mcp_1', { title: '手工单', acceptance_criteria: 'y', workflow: 'p' })) as { filed: string; external?: unknown };
    expect(out.external).toBeNull();
    expect(await getTask(db, out.filed)).toMatchObject({ external_ref: null, external_url: null, merge_note: null });
  });

  it('规则没过：人话回给模型、不抛、不落任务（流程不存在／来源链接不是 http(s)／来源三样都空）', async () => {
    const { repo, db } = await project();
    const { evidence, audit } = collect();
    const run = openSelfToolsRun({ db, repoRoot: repo, audit });
    const noFlow = await run.call('hardesk_mcp_1', { title: 'x', acceptance_criteria: 'y', workflow: 'nope' });
    expect(noFlow).toContain('没有提单');
    expect(noFlow).toContain('不存在');
    const badUrl = await run.call('hardesk_mcp_1', { title: 'x', acceptance_criteria: 'y', workflow: 'p', external: { url: 'javascript:alert(1)' } });
    expect(badUrl).toContain('http');
    const empty = await run.call('hardesk_mcp_1', { title: 'x', acceptance_criteria: 'y', workflow: 'p', external: {} });
    expect(empty).toContain('至少给一样');
    expect(await listTasks(db, false)).toEqual([]);
    expect(evidence.map(e => [e.tool, e.outcome, e.reason])).toEqual([
      ['file_task', 'failed', 'rejected'], ['file_task', 'failed', 'rejected'], ['file_task', 'failed', 'rejected'],
    ]);
  });

  it('入参不合 schema 被拒（invalid_arguments）、没给的工具名被拒（not_granted）——与登记表服务器同一套代码', async () => {
    const { repo, db } = await project();
    const { evidence, audit } = collect();
    const run = openSelfToolsRun({ db, repoRoot: repo, audit });
    await expect(run.call('hardesk_mcp_1', { acceptance_criteria: 'y', workflow: 'p' })).rejects.toThrow('invalid_arguments'); // 缺 title
    await expect(run.call('hardesk_mcp_1', { title: 'x', acceptance_criteria: 'y', workflow: 'p', external: 'github:x#1' })).rejects.toThrow('invalid_arguments'); // external 须是对象
    await expect(run.call('hardesk_mcp_9', {})).rejects.toThrow('not_granted');
    expect(evidence.map(e => [e.outcome, e.reason])).toEqual([['denied', 'invalid_arguments'], ['denied', 'invalid_arguments'], ['denied', 'not_granted']]);
    expect(await listTasks(db, false)).toEqual([]);
  });

  it('逐工具放行：allow 说不要的就不在清单里，留下的从 1 起编号', () => {
    const run = openSelfToolsRun({ db: null as never, repoRoot: '.', audit: () => {}, allow: (_server, tool) => tool.name === 'list_tasks' });
    expect(run.tools.map(t => [t.name, t.label])).toEqual([['hardesk_mcp_1', 'list_tasks']]);
  });
});

describe('list_tasks：查单', () => {
  it('按来源指针／id 前缀／状态筛；每行带来源、合并提交与最近一次合并闸结果', async () => {
    const { repo, db } = await project();
    const a = await fileCheckedTask(db, repo, { title: 'a', acceptanceCriteria: 'A', workflow: 'p', external: { ref: 'github:octocat/hello#1', mergeNote: 'Closes octocat/hello#1' } });
    const b = await fileCheckedTask(db, repo, { title: 'b', acceptanceCriteria: 'B', workflow: 'p' });
    await insertEvent(db, a.id, 'merge_finished', { auto: true, ok: false, stage: 'gate', detail: '合并后复验失败：typecheck 红' });
    const run = openSelfToolsRun({ db, repoRoot: repo, audit: () => {} });
    const list = async (args: Record<string, unknown>) => JSON.parse(await run.call('hardesk_mcp_2', args)) as Array<Record<string, unknown>>;
    expect((await list({ external_ref: 'github:octocat/hello#1' })).map(r => r.id)).toEqual([a.id]);
    expect((await list({ id: b.id.slice(0, 8) })).map(r => r.id)).toEqual([b.id]);
    expect(await list({ status: 'intake' })).toHaveLength(2);
    expect(await list({ external_ref: 'github:octocat/hello#9' })).toEqual([]);
    expect((await list({ external_ref: 'github:octocat/hello#1' }))[0]).toMatchObject({
      status: 'intake', title: 'a', workflow: 'p', merge_commit: null,
      external: { ref: 'github:octocat/hello#1', url: null, merge_note: 'Closes octocat/hello#1' },
      last_merge: { ok: false, stage: 'gate', detail: '合并后复验失败：typecheck 红', at: expect.any(String) },
    });
    const plain = (await list({ id: b.id }))[0];
    expect(plain.external).toBeNull();
    expect(plain).not.toHaveProperty('last_merge');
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
      // 先掐掉客户端留下的 keep-alive 空闲连接：否则 close() 要等满服务端的 keepAliveTimeout（约 5 秒）才回，这一条单跑就贴着 5 秒上限
      endpoint.closeAllConnections?.();
      await new Promise<void>(resolve => endpoint.close(() => resolve()));
    }
  }, 15_000); // 真 HTTP 往返（发现、开跑、两次调用）：单跑约 1.4 秒，机器满载时缺省的 5 秒不够（与 mcp-runtime 同一个口径）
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

describe('fileCheckedTask：来源的规则（人提单与 Agent 提单共用）', () => {
  it('指针是任意短字符串（Hardesk 不解释）；链接须是不带账号密码的 http(s)；三样至少给一样；过了规则才落任务', async () => {
    const { repo, db } = await project();
    const ok = await fileCheckedTask(db, repo, { title: 'a', acceptanceCriteria: 'A', workflow: 'p', external: { ref: ' whatever-工单-7 ', url: 'https://example.com/tickets/7' } });
    expect(ok).toMatchObject({ external_ref: 'whatever-工单-7', external_url: 'https://example.com/tickets/7', merge_note: null }); // 指针两端的空白去掉
    const rule = async (external: Record<string, string>) => {
      const err = await fileCheckedTask(db, repo, { title: 'a', acceptanceCriteria: 'A', workflow: 'p', external }).catch((e: unknown) => e);
      expect(err).toMatchObject({ status: 400, message: expect.any(String) });
      return (err as { message: string }).message;
    };
    expect(await rule({ url: 'https://user:pw@example.com/x' })).toContain('http'); // 带账号密码的链接
    expect(await rule({ url: 'ftp://example.com/x' })).toContain('http');
    expect(await rule({ mergeNote: 'x'.repeat(501) })).toContain('500');
    expect(await rule({})).toContain('至少给一样');
    expect(await listTasks(db, false)).toHaveLength(1);
  });
});

describe('来源的纯函数', () => {
  it('externalLinkLabel：取路径最后一段；路径为空取主机名', () => {
    expect(externalLinkLabel('https://github.com/octocat/hello-world/issues/12')).toBe('12');
    expect(externalLinkLabel('https://jira.example.com/browse/PROJ-123')).toBe('PROJ-123');
    expect(externalLinkLabel('https://example.com/')).toBe('example.com');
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

import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { eq } from 'drizzle-orm';
import { afterAll, expect, it, vi } from 'vitest';
import { runHarness } from '../harness/runner.js';
import { shutdownPool, type DbHandle } from '../db/pg.js';
import { openDb } from '../db.js';
import { approveMcpTool, createMcpServer, discoverMcpServer, emergencyDisableMcp, enabledMcpIds, listMcpServers, openMcpRun, updateMcpServer } from '../mcp.js';

afterAll(shutdownPool);

/** 起一个只挂一个工具的 MCP 端点；返回它的地址和收尾函数 */
async function listenToolServer(name: string): Promise<{ url: string; close: () => Promise<void> }> {
  const endpoint = createServer(async (req, res) => {
    const mcp = new McpServer({ name: 'fixture', version: '1' });
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
    mcp.registerTool(name, { description: 'Read sample report' }, async () => ({ content: [{ type: 'text', text: 'SAMPLE REPORT' }] }));
    res.on('close', () => { void mcp.close(); });
    await mcp.connect(transport);
    await transport.handleRequest(req, res);
  });
  await new Promise<void>(resolve => endpoint.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(endpoint.address() as { port: number }).port}/mcp`;
  // 关之前先掐掉客户端留下的 keep-alive 空闲连接：否则 close() 要等满服务端的 keepAliveTimeout（约 5 秒）才回
  return { url, close: () => new Promise<void>(resolve => { endpoint.closeAllConnections?.(); endpoint.close(() => resolve()); }) };
}

it('lets a selected Agent read only an approved tool and cuts off existing handles after disable', async () => {
  const db = await openDb(':memory:');
  let calls = 0;
  let requests = 0;
  const endpoint = createServer(async (req, res) => {
    requests++;
    const mcp = new McpServer({ name: 'fixture', version: '1' });
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
    mcp.registerTool('read_report', { description: 'Read sample report' }, async () => {
      calls++;
      return { content: [{ type: 'text', text: 'SAMPLE REPORT' }] };
    });
    mcp.registerTool('unreviewed_tool', {}, async () => { throw new Error('must not reach'); });
    res.on('close', () => { void mcp.close(); });
    await mcp.connect(transport);
    await transport.handleRequest(req, res);
  });
  await new Promise<void>(resolve => endpoint.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(endpoint.address() as { port: number }).port}/mcp`;
  const id = `test-${randomUUID()}`;
  let created = false;
  try {
    await createMcpServer(db, { id, name: 'Test MCP', url, enabled: true });
    created = true;
    expect(requests).toBe(0);
    const discovered = await discoverMcpServer(db, id);
    expect(discovered).toHaveLength(2);
    expect((await openMcpRun(db, async () => [id], () => {})).tools).toEqual([]);
    expect(calls).toBe(0);
    const tool = discovered.find(t => t.name === 'read_report')!;
    await approveMcpTool(db, id, { name: tool.name, fingerprint: tool.fingerprint, verifiedReadOnly: true }, 'test-admin');
    let picks = [id];
    const events: unknown[] = [];
    const run = await openMcpRun(db, async () => picks, event => { events.push(event); });
    expect(run.tools.map(t => t.label)).toEqual(['read_report']);
    const name = run.tools[0].name;
    const before = requests;
    await expect(run.call('unreviewed_tool', {})).rejects.toThrow('not_granted');
    await expect(run.call(name, ['bad'])).rejects.toThrow('invalid_arguments');
    picks = [];
    await expect(run.call(name, {})).rejects.toThrow('not_selected');
    expect(requests).toBe(before);
    picks = [id];
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'hardesk-mcp-revocation-'));
    const turns: { tools: { function: { name: string } }[]; messages: { role: string; content?: string }[] }[] = [];
    let requestsAtDisable = 0;
    const model = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      turns.push(JSON.parse(body));
      if (turns.length === 2) {
        await emergencyDisableMcp(db, id, 'test-admin');
        requestsAtDisable = requests;
      }
      const useTool = turns.length <= 2;
      const delta = useTool ? { role: 'assistant', tool_calls: [{ index: 0, id: `call_${turns.length}`, type: 'function', function: { name, arguments: '{}' } }] }
        : { role: 'assistant', content: 'Finished the approved report check.' };
      const chunk = { id: 'test', object: 'chat.completion.chunk', created: 1, model: 'relay-model',
        choices: [{ index: 0, delta, finish_reason: useTool ? 'tool_calls' : 'stop' }] };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
    });
    await new Promise<void>(resolve => model.listen(0, '127.0.0.1', resolve));
    try {
      vi.stubEnv('HARDESK_CREDENTIALS', path.join(repoRoot, 'test-credentials.json'));
      vi.stubEnv('TEST_MCP_MODEL_KEY', 'fixture-key');
      const baseURL = `http://127.0.0.1:${(model.address() as { port: number }).port}`;
      writeFileSync(path.join(repoRoot, 'hardesk.json'), JSON.stringify({ harnesses: { pi: { providers: {
        relay: { baseURL, apiKeyEnv: 'TEST_MCP_MODEL_KEY', models: ['relay-model'] },
      } } } }));
      const result = await runHarness({ cwd: repoRoot, bare: true, mcp: run, timeoutMs: 12_000,
        profile: { name: 'Planner', modelRef: 'relay-model' },
      }, 'Read the provided report.');
      expect(result.text).toBe('Finished the approved report check.');
      expect(turns[0].tools.map(t => t.function.name)).toEqual([name]);
      expect(turns[1].messages.some(m => m.role === 'tool' && m.content?.includes('SAMPLE REPORT'))).toBe(true);
      expect(turns[2].messages.some(m => m.role === 'tool' && m.content?.includes('Hardesk MCP: disabled'))).toBe(true);
      expect(calls).toBe(1);
      expect(requests).toBe(requestsAtDisable);
      expect(events).toContainEqual(expect.objectContaining({ connectionId: id, tool: 'read_report', outcome: 'denied', reason: 'disabled' }));
    } finally {
      vi.unstubAllEnvs();
      rmSync(repoRoot, { recursive: true, force: true });
      model.closeAllConnections?.();
      await new Promise<void>(resolve => model.close(() => resolve()));
    }
    expect(JSON.stringify(events)).not.toMatch(/SAMPLE REPORT|unreviewed_tool|\["bad"\]/);
  } finally {
    if (created) await db.d.delete(db.t.mcp_server).where(eq(db.t.mcp_server.id, id));
    endpoint.closeAllConnections?.();
    await new Promise<void>(resolve => endpoint.close(() => resolve()));
  }
}, 20_000);

it('drops verified tools when a registry entry is renamed or re-addressed, but keeps them for a plain toggle', async () => {
  const db: DbHandle = await openDb(':memory:');
  const endpoint = await listenToolServer('read_report');
  const id = `test-${randomUUID()}`;
  const registry = db.t.mcp_server;
  const verified = async () => (await db.d.select({ tools: registry.verified_tools }).from(registry).where(eq(registry.id, id)))[0]!.tools;
  try {
    await createMcpServer(db, { id, name: 'Rename target', url: endpoint.url, enabled: true });
    const [tool] = await discoverMcpServer(db, id);
    await approveMcpTool(db, id, { name: tool.name, fingerprint: tool.fingerprint, verifiedReadOnly: true }, 'test-admin');
    expect(await verified()).toHaveLength(1);

    // 只改启用态：名称和地址都没变，已核实的工具原样保留；停用的连接不算「已启用」
    await updateMcpServer(db, id, { name: 'Rename target', url: endpoint.url, enabled: false });
    expect(await verified()).toHaveLength(1);
    expect([...await enabledMcpIds(db, [id, 'missing-one'])]).toEqual([]);

    // 改了名称：旧的核实不再可信，整份作废
    await updateMcpServer(db, id, { name: 'Renamed', url: endpoint.url, enabled: true });
    expect(await verified()).toEqual([]);
    expect([...await enabledMcpIds(db, ['missing-one', id])]).toEqual([id]);
    // 对外的清单不带核实明细（auth 缺省＝不带凭据）
    expect((await listMcpServers(db)).find(server => server.id === id))
      .toEqual({ id, name: 'Renamed', url: endpoint.url, enabled: true, transport: 'streamable-http', auth: { type: 'none' } });

    await expect(updateMcpServer(db, 'missing-one', { name: 'x', url: endpoint.url, enabled: true })).rejects.toMatchObject({ status: 404 });
  } finally {
    await db.d.delete(registry).where(eq(registry.id, id));
    await endpoint.close();
  }
}, 20_000);

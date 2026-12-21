import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { runHarness } from '../harness/runner.js';

it('real Pi sees only Hardesk tools and sends a tool result back to the model', async () => {
  const seen: any[] = [];
  const calls: unknown[] = [];
  const model = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    seen.push(JSON.parse(body));
    const delta = seen.length === 1 ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call_report', type: 'function', function: { name: 'hardesk_mcp_1', arguments: '{}' } }] }
      : { role: 'assistant', content: 'Audited sample report.' };
    const message = { id: 'test', object: 'chat.completion.chunk', created: 1, model: 'relay-model',
      choices: [{ index: 0, delta, finish_reason: seen.length === 1 ? 'tool_calls' : 'stop' }] };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify(message)}\n\ndata: [DONE]\n\n`);
  });
  const repoRoot = mkdtempSync(path.join(tmpdir(), 'hardesk-pi-mcp-'));
  await new Promise<void>(resolve => model.listen(0, '127.0.0.1', resolve));
  try {
    const baseURL = `http://127.0.0.1:${(model.address() as { port: number }).port}`;
    vi.stubEnv('HARDESK_CREDENTIALS', path.join(repoRoot, 'credentials.json'));
    vi.stubEnv('TEST_RELAY_KEY', 'fixture-key');
    writeFileSync(path.join(repoRoot, 'hardesk.json'), JSON.stringify({ harnesses: { pi: { providers: {
      relay: { baseURL, apiKeyEnv: 'TEST_RELAY_KEY', models: ['relay-model'] },
    } } } }));
    const result = await runHarness({ cwd: repoRoot, bare: true, timeoutMs: 15_000,
      profile: { name: 'Planner', modelRef: 'relay-model' },
      mcp: { tools: [{ name: 'hardesk_mcp_1', label: 'read_report', description: 'Read report', parameters: { type: 'object', additionalProperties: false } }],
        async call(name, args) { calls.push({ name, args }); return 'SAMPLE REPORT'; } },
    }, 'Read the sample report before answering.');
    expect(result.text).toBe('Audited sample report.');
    expect(seen[0].tools.map((tool: any) => tool.function.name)).toEqual(['hardesk_mcp_1']);
    expect(calls).toEqual([{ name: 'hardesk_mcp_1', args: {} }]);
    expect(seen[1].messages.some((message: any) => message.role === 'tool' && JSON.stringify(message.content).includes('SAMPLE REPORT'))).toBe(true);
  } finally {
    vi.unstubAllEnvs();
    rmSync(repoRoot, { recursive: true, force: true });
    await new Promise<void>(resolve => model.close(() => resolve()));
  }
}, 25_000);

it('built-in tools and MCP tools coexist: a --tools allowlist keeps the MCP tools', async () => {
  const seen: any[] = [];
  const model = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    seen.push(JSON.parse(body));
    const delta = { role: 'assistant', content: 'Done.' };
    const message = { id: 'test', object: 'chat.completion.chunk', created: 1, model: 'relay-model', choices: [{ index: 0, delta, finish_reason: 'stop' }] };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify(message)}\n\ndata: [DONE]\n\n`);
  });
  const repoRoot = mkdtempSync(path.join(tmpdir(), 'hardesk-pi-mcp-mixed-'));
  await new Promise<void>(resolve => model.listen(0, '127.0.0.1', resolve));
  try {
    const baseURL = `http://127.0.0.1:${(model.address() as { port: number }).port}`;
    vi.stubEnv('HARDESK_CREDENTIALS', path.join(repoRoot, 'credentials.json'));
    vi.stubEnv('TEST_RELAY_KEY', 'fixture-key');
    writeFileSync(path.join(repoRoot, 'hardesk.json'), JSON.stringify({ harnesses: { pi: { providers: {
      relay: { baseURL, apiKeyEnv: 'TEST_RELAY_KEY', models: ['relay-model'] },
    } } } }));
    const mcp = { tools: [{ name: 'hardesk_mcp_1', label: 'read_report', description: 'Read report', parameters: { type: 'object' as const, additionalProperties: false } }],
      async call() { return 'SAMPLE REPORT'; } };
    await runHarness({ cwd: repoRoot, timeoutMs: 15_000, tools: ['read', 'write'],
      profile: { name: 'Worker', modelRef: 'relay-model' }, mcp }, 'Read, then answer.');
    expect([...seen[0].tools.map((tool: any) => tool.function.name)].sort()).toEqual(['hardesk_mcp_1', 'read', 'write']);
    // 白名单是空的时候：只有 MCP 工具，没有内建工具
    seen.length = 0;
    await runHarness({ cwd: repoRoot, timeoutMs: 15_000, tools: [],
      profile: { name: 'Worker', modelRef: 'relay-model' }, mcp }, 'Answer without touching files.');
    expect(seen[0].tools.map((tool: any) => tool.function.name)).toEqual(['hardesk_mcp_1']);
  } finally {
    vi.unstubAllEnvs();
    rmSync(repoRoot, { recursive: true, force: true });
    await new Promise<void>(resolve => model.close(() => resolve()));
  }
}, 40_000);

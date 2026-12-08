import { createServer } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { expect, it } from 'vitest';
import { withMcpClient, discoverTools, matchesTool, validToolArgs } from '../mcp-http.js';

it('discovers without calling, verifies the tool contract, and makes one real read', async () => {
  const calls: unknown[] = [];
  const server = createServer(async (req, res) => {
    const mcp = new McpServer({ name: 'test-report', version: '1' });
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
    mcp.registerTool('read_report', { description: 'Read a fixed sample report' }, async args => {
      calls.push(args);
      return { content: [{ type: 'text', text: 'REPORT: missing canonical on /about' }] };
    });
    res.on('close', () => { void mcp.close(); });
    await mcp.connect(transport);
    await transport.handleRequest(req, res);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`;
  try {
    const [tool] = await withMcpClient(url, discoverTools);
    expect(tool.name).toBe('read_report');
    expect(calls).toHaveLength(0);
    expect(validToolArgs(tool.inputSchema, {})).toBe(true);
    expect(validToolArgs(tool.inputSchema, ['invalid'])).toBe(false);
    expect(matchesTool(tool, { ...tool, description: 'changed' })).toBe(false);
    const result = await withMcpClient(url, client => client.callTool({ name: tool.name, arguments: {} }));
    expect(result.content).toEqual([{ type: 'text', text: 'REPORT: missing canonical on /about' }]);
    expect(calls).toHaveLength(1);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('rejects redirects instead of following a URL returned by the server', async () => {
  let followed = false;
  const server = createServer((req, res) => {
    if (req.url !== '/mcp') followed = true;
    res.writeHead(302, { location: '/elsewhere' }).end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`;
    await expect(withMcpClient(url, discoverTools)).rejects.toThrow();
    expect(followed).toBe(false);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

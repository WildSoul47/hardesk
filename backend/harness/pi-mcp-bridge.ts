import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import type { McpRun } from '../mcp.js';

export async function startPiMcpBridge(run: McpRun) {
  const token = randomBytes(32).toString('hex');
  const server = createServer(async (req, res) => {
    const respond = (status: number, body: object) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body));
    };
    if (req.method !== 'POST' || req.url !== '/call' || req.headers.authorization !== `Bearer ${token}`) {
      respond(403, { code: 'not_granted' });
      return;
    }
    try {
      let body = '';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        body += chunk;
        if (Buffer.byteLength(body) > 64 * 1024) {
          respond(413, { code: 'invalid_arguments' });
          return;
        }
      }
      const { name, args } = JSON.parse(body);
      if (typeof name !== 'string') {
        respond(400, { code: 'invalid_arguments' });
        return;
      }
      try { respond(200, { text: await run.call(name, args) }); }
      catch (err) {
        const message = (err as Error).message;
        const code = ['not_granted', 'invalid_arguments', 'not_selected', 'disabled', 'not_approved', 'tool_changed'].includes(message) ? message : 'mcp_request_failed';
        respond(409, { code });
      }
    } catch { respond(400, { code: 'invalid_arguments' }); }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as { port: number };
  return {
    manifest: { url: `http://127.0.0.1:${port}/call`, token, tools: run.tools },
    close: () => { server.close(); server.closeAllConnections(); },
  };
}

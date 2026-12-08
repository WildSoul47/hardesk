import { readFileSync } from 'node:fs';
import { defineTool, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { McpRunTool } from '../mcp.js';

export default function (pi: ExtensionAPI) {
  const manifestPath = process.env.HARDESK_PI_MCP_MANIFEST;
  if (!manifestPath) throw new Error('Missing Hardesk MCP manifest');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { url: string; token: string; tools: McpRunTool[] };
  for (const tool of manifest.tools) {
    pi.registerTool(defineTool({
      ...tool,
      // The parent validates against the exact reviewed JSON Schema before dispatch.
      parameters: tool.parameters as Parameters<typeof defineTool>[0]['parameters'],
      async execute(_callId, args, signal) {
        const timeout = AbortSignal.timeout(45_000);
        const response = await fetch(manifest.url, {
          method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          headers: { authorization: `Bearer ${manifest.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ name: tool.name, args }),
        });
        const data = await response.json() as { text?: string; code?: string };
        if (!response.ok || typeof data.text !== 'string') throw new Error(`Hardesk MCP: ${data.code ?? 'mcp_request_failed'}`);
        return { content: [{ type: 'text', text: data.text }], details: {} };
      },
    }));
  }
}

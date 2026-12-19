import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Ajv } from 'ajv';
import { mcpTextBlockSchema, mcpToolSchema, type McpToolSpec } from '../shared/schemas/mcp.js';

/** Hardesk 内部转手的工具：服务器报上的那一条（形状在 shared/schemas/mcp.ts）+ 按原文算的指纹 */
export interface McpTool extends McpToolSpec {
  fingerprint: string;
}

const MAX_BYTES = 512 * 1024;
const TIMEOUT_MS = 8_000;
const ajv = new Ajv({ strict: false, validateFormats: false });

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, val]) => `${JSON.stringify(key)}:${stableJson(val)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function validToolArgs(schema: McpTool['inputSchema'], args: unknown): boolean {
  try {
    if (!args || typeof args !== 'object' || Array.isArray(args)) return false;
    const validate = ajv.compile(schema);
    try { return validate(args) === true; } finally { ajv.removeSchema(schema); }
  } catch { return false; }
}

export function matchesTool(approved: McpTool, discovered: McpTool): boolean {
  return approved.name === discovered.name && approved.fingerprint === discovered.fingerprint &&
    approved.description === discovered.description && stableJson(approved.inputSchema) === stableJson(discovered.inputSchema);
}

export async function withMcpClient<T>(address: string, work: (client: Client) => Promise<T>): Promise<T> {
  const url = new URL(address);
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) || url.username || url.password || url.search || url.hash) {
    throw new Error('unsupported_endpoint');
  }
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const transport = new StreamableHTTPClientTransport(url, {
    fetch: async (input, init) => {
      const target = new URL(input instanceof Request ? input.url : input);
      if (target.href !== url.href) throw new Error('unexpected_endpoint');
      const response = await fetch(input, {
        ...init, redirect: 'error', signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
      });
      if (!response.body) return response;
      let size = 0;
      const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          size += chunk.byteLength;
          if (size > MAX_BYTES) throw new Error('mcp_response_limit');
          controller.enqueue(chunk);
        },
      }));
      return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    },
  });
  const client = new Client({ name: 'Hardesk', version: '1' });
  try {
    await client.connect(transport, { signal, timeout: TIMEOUT_MS });
    return await work(client);
  } finally {
    await client.close();
  }
}

export async function discoverTools(client: Client): Promise<McpTool[]> {
  const tools: McpTool[] = [];
  const names = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 4; page++) {
    const result = await client.listTools(cursor ? { cursor } : undefined, { timeout: TIMEOUT_MS });
    for (const tool of result.tools) {
      // 服务器报上来的每一条先过 schema（名字的字符集、入参必须是 object 型 JSON Schema）；指纹仍按原文算
      const parsed = mcpToolSchema.safeParse(tool);
      if (tools.length >= 100 || !parsed.success || names.has(parsed.data.name)) {
        throw new Error('unsupported_tool_list');
      }
      names.add(parsed.data.name);
      tools.push({ ...parsed.data, fingerprint: createHash('sha256').update(stableJson(tool)).digest('hex') });
    }
    if (!result.nextCursor) return tools;
    cursor = result.nextCursor;
  }
  throw new Error('unsupported_tool_list');
}

export async function readTool(client: Client, tool: string, args: Record<string, unknown>): Promise<string> {
  const result = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: TIMEOUT_MS });
  if (result.isError || !Array.isArray(result.content) || result.content.length === 0) throw new Error('mcp_tool_failed');
  const blocks = mcpTextBlockSchema.array().safeParse(result.content);
  if (!blocks.success) throw new Error('unsupported_tool_content');
  const text = blocks.data.map(item => item.text).join('\n');
  if (Buffer.byteLength(text) > 64 * 1024) throw new Error('mcp_result_limit');
  return text;
}

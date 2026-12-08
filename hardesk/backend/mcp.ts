// A saved endpoint is neither verified nor a runtime tool grant.
import { randomUUID } from 'node:crypto';
import { getIdentitySql } from './db/pg.js';
import { discoverTools, matchesTool, readTool, validToolArgs, withMcpClient, type McpTool } from './mcp-http.js';

interface McpSettings {
  name: string;
  url: string;
  enabled: boolean;
}

export interface McpServer extends McpSettings {
  id: string;
  transport: 'streamable-http';
}

type ServerRow = McpSettings & { id: string };
const publicServer = ({ id, name, url, enabled }: ServerRow): McpServer => ({ id, name, url, enabled, transport: 'streamable-http' });

export class McpRegistryError extends Error {
  constructor(readonly status: 400 | 404 | 409, message: string) { super(message); }
}

export function isMcpId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(id);
}

function validateId(id: unknown): string {
  if (!isMcpId(id)) throw new McpRegistryError(400, 'MCP ID 须为 1–64 个小写英文字母、数字、短横线或下划线，并以字母或数字开头');
  return id;
}

function settingsOf(body: unknown, create = false): McpSettings {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new McpRegistryError(400, 'MCP 设置须为 JSON 对象');
  const allowed = create ? ['id', 'name', 'url', 'enabled'] : ['name', 'url', 'enabled'];
  if (Object.keys(body).some(key => !allowed.includes(key))) throw new McpRegistryError(400, '存在不支持的 MCP 设置字段');
  const { name, url, enabled } = body as Record<string, unknown>;
  if (typeof name !== 'string' || name.length > 100 || !name.trim() || /[\x00-\x1f\x7f]/.test(name)) {
    throw new McpRegistryError(400, 'MCP 名称须为 1–100 个字符，不含控制字符');
  }
  if (typeof enabled !== 'boolean') throw new McpRegistryError(400, 'MCP enabled 须为布尔值');
  const addressError = () => new McpRegistryError(400, 'MCP 地址须为长度不超过 2048 的 HTTP(S) URL，且不含凭据、查询参数或片段');
  if (typeof url !== 'string' || url.length > 2048 || /[\s\x00-\x1f\x7f\\?#]/.test(url)
      || !/^https?:\/\/[^/@]+(?:\/|$)/i.test(url)) throw addressError();
  let address: URL;
  try { address = new URL(url); } catch { throw addressError(); }
  if (address.username || address.password || address.href.length > 2048) throw addressError();
  return { name: name.trim(), url: address.href, enabled };
}

export async function listMcpServers(): Promise<McpServer[]> {
  const rows = await getIdentitySql()<ServerRow[]>`SELECT id, name, url, enabled FROM public.hardesk_mcp_server ORDER BY id`;
  return rows.map(publicServer);
}

export async function createMcpServer(body: unknown): Promise<McpServer> {
  const { name, url, enabled } = settingsOf(body, true);
  const id = validateId((body as { id?: unknown }).id);
  const [row] = await getIdentitySql()<ServerRow[]>`
    INSERT INTO public.hardesk_mcp_server (id, name, url, enabled) VALUES (${id}, ${name}, ${url}, ${enabled})
    ON CONFLICT (id) DO NOTHING RETURNING id, name, url, enabled`;
  if (!row) throw new McpRegistryError(409, 'MCP ID 已存在');
  return publicServer(row);
}

export async function updateMcpServer(id: string, body: unknown): Promise<McpServer> {
  validateId(id);
  const { name, url, enabled } = settingsOf(body);
  const [row] = await getIdentitySql()<ServerRow[]>`
    UPDATE public.hardesk_mcp_server SET name = ${name}, url = ${url}, enabled = ${enabled},
      verified_tools = CASE WHEN name <> ${name} OR url <> ${url} THEN '[]'::jsonb ELSE verified_tools END
    WHERE id = ${id} RETURNING id, name, url, enabled`;
  if (!row) throw new McpRegistryError(404, '未找到该 MCP 连接');
  return publicServer(row);
}

export async function enabledMcpIds(ids: string[]): Promise<Set<string>> {
  const rows = await getIdentitySql()<{ id: string }[]>`
    SELECT id FROM public.hardesk_mcp_server WHERE enabled AND id = ANY(${ids}::text[])`;
  return new Set(rows.map(row => row.id));
}

interface VerifiedTool extends McpTool {
  approvedBy: string;
  approvedAt: string;
  grantId: string;
}

type RuntimeRow = ServerRow & { verified: unknown };
function verifiedTools(row: RuntimeRow): VerifiedTool[] {
  if (!Array.isArray(row.verified)) return [];
  return row.verified.filter((entry): entry is VerifiedTool => entry && typeof entry === 'object' &&
    typeof entry.name === 'string' && /^[a-zA-Z0-9_.-]{1,128}$/.test(entry.name) &&
    typeof entry.fingerprint === 'string' && /^[a-f0-9]{64}$/.test(entry.fingerprint) &&
    typeof entry.grantId === 'string' && typeof entry.approvedBy === 'string' &&
    typeof entry.approvedAt === 'string' && entry.inputSchema?.type === 'object');
}

async function findServer(id: string): Promise<RuntimeRow | undefined> {
  const [row] = await getIdentitySql()<RuntimeRow[]>`
    SELECT id, name, url, enabled, verified_tools AS verified FROM public.hardesk_mcp_server WHERE id = ${id}`;
  return row;
}

async function listRemote(row: RuntimeRow): Promise<McpTool[]> {
  try { return await withMcpClient(row.url, discoverTools); }
  catch { throw new McpRegistryError(400, '无法读取 MCP 工具：请检查端点、协议和服务状态'); }
}

export async function discoverMcpServer(id: string) {
  const row = await findServer(validateId(id));
  if (!row) throw new McpRegistryError(404, '未找到该 MCP 连接');
  if (!row.enabled) throw new McpRegistryError(409, 'MCP 已停用');
  const tools = await listRemote(row);
  const verified = verifiedTools(row);
  const retained = verified.filter(tool => tools.some(discovered => matchesTool(tool, discovered)));
  if (retained.length !== verified.length) {
    const sql = getIdentitySql();
    await sql`UPDATE public.hardesk_mcp_server SET verified_tools = ${JSON.stringify(retained)}::text::jsonb
      WHERE id = ${id} AND url = ${row.url} AND verified_tools = ${JSON.stringify(row.verified)}::text::jsonb`;
  }
  return tools.map(tool => ({ ...tool, approved: retained.some(item => matchesTool(item, tool)) }));
}

export async function approveMcpTool(id: string, body: unknown, actor: string): Promise<void> {
  const { name, fingerprint, verifiedReadOnly } = (body ?? {}) as Record<string, unknown>;
  if (typeof name !== 'string' || typeof fingerprint !== 'string' || verifiedReadOnly !== true) {
    throw new McpRegistryError(400, '必须明确核实只读行为并选择发现的工具');
  }
  const row = await findServer(validateId(id));
  if (!row) throw new McpRegistryError(404, '未找到该 MCP 连接');
  if (!row.enabled) throw new McpRegistryError(409, 'MCP 已停用');
  const tool = (await listRemote(row)).find(t => t.name === name && t.fingerprint === fingerprint);
  if (!tool) throw new McpRegistryError(409, '工具已变化，请重新发现和核实');
  const approved = { ...tool, approvedBy: actor, approvedAt: new Date().toISOString(), grantId: randomUUID() };
  const sql = getIdentitySql();
  const result = await sql`UPDATE public.hardesk_mcp_server SET verified_tools =
      (SELECT COALESCE(jsonb_agg(item), '[]'::jsonb) FROM jsonb_array_elements(verified_tools) AS entries(item)
        WHERE item->>'name' <> ${name}) || ${JSON.stringify([approved])}::text::jsonb
    WHERE id = ${id} AND name = ${row.name} AND url = ${row.url} AND enabled RETURNING id`;
  if (!result.length) throw new McpRegistryError(409, '连接已变化，请重新发现和核实');
}

export async function emergencyDisableMcp(id: string, actor: string): Promise<void> {
  const sql = getIdentitySql();
  const result = await sql`UPDATE public.hardesk_mcp_server SET enabled = false, verified_tools = '[]'::jsonb,
    emergency_disabled_by = ${actor}, emergency_disabled_at = now() WHERE id = ${validateId(id)} RETURNING id`;
  if (!result.length) throw new McpRegistryError(404, '未找到该 MCP 连接');
}

export interface McpRunTool {
  name: string;
  label: string;
  description: string;
  parameters: McpTool['inputSchema'];
}

export interface McpCallEvidence {
  connectionId?: string;
  tool?: string;
  outcome: 'denied' | 'failed' | 'success';
  reason?: string;
  durationMs: number;
}

export interface McpRun {
  tools: McpRunTool[];
  call(name: string, args: unknown): Promise<string>;
}

export async function openMcpRun(readPicks: () => Promise<string[]>, audit: (evidence: McpCallEvidence) => void | Promise<void>): Promise<McpRun> {
  const ids = (await readPicks()).filter(isMcpId);
  const rows = ids.length ? await getIdentitySql()<RuntimeRow[]>`
    SELECT id, name, url, enabled, verified_tools AS verified FROM public.hardesk_mcp_server
    WHERE enabled AND id = ANY(${ids}::text[]) ORDER BY id` : [];
  const grants = new Map<string, { row: RuntimeRow; tool: VerifiedTool }>();
  const tools: McpRunTool[] = [];
  for (const row of rows) for (const tool of verifiedTools(row)) {
    const name = `hardesk_mcp_${tools.length + 1}`;
    grants.set(name, { row, tool });
    tools.push({ name, label: tool.name, description: `${tool.name}: ${tool.description ?? 'Read-only MCP query'}`, parameters: tool.inputSchema });
  }
  return { tools, async call(name, args) {
    const started = Date.now();
    const grant = grants.get(name);
    const evidence = (outcome: McpCallEvidence['outcome'], reason?: string) => audit({
      ...(grant ? { connectionId: grant.row.id, tool: grant.tool.name } : {}), outcome, reason, durationMs: Date.now() - started,
    });
    const deny = (reason: string): never => { throw new McpDenied(reason); };
    try {
      if (!grant) return deny('not_granted');
      const { row, tool } = grant;
      if (!validToolArgs(tool.inputSchema, args)) return deny('invalid_arguments');
      const check = async () => {
        if (!(await readPicks()).includes(row.id)) deny('not_selected');
        const current = await findServer(row.id);
        if (!current?.enabled) return deny('disabled');
        if (current.url !== row.url || !verifiedTools(current).some(t => t.grantId === tool.grantId && matchesTool(tool, t))) deny('not_approved');
      };
      await check();
      const result = await withMcpClient(row.url, async client => {
        const discovered = (await discoverTools(client)).find(t => t.name === tool.name);
        if (!discovered || !matchesTool(tool, discovered)) {
          const sql = getIdentitySql();
          await sql`UPDATE public.hardesk_mcp_server SET verified_tools =
            (SELECT COALESCE(jsonb_agg(item), '[]'::jsonb) FROM jsonb_array_elements(verified_tools) AS entries(item)
              WHERE item->>'grantId' <> ${tool.grantId}) WHERE id = ${row.id}`;
          return deny('tool_changed');
        }
        await check();
        return readTool(client, tool.name, args as Record<string, unknown>);
      });
      await evidence('success');
      return result;
    } catch (err) {
      const code = err instanceof McpDenied ? err.message : 'mcp_request_failed';
      await evidence(err instanceof McpDenied ? 'denied' : 'failed', code);
      throw new Error(code);
    }
  } };
}

class McpDenied extends Error {}

// A saved endpoint is neither verified nor a runtime tool grant.
import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { getIdentityDb } from './db/pg.js';
import { identitySchema } from './db/project-schema.js';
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

/** 登记表（public.hardesk_mcp_server，实例级、admin 池）：批 6 起读写走 Drizzle 构造器；
 *  JSONB 的拼装与比较（verified_tools）用 sql 片段嵌在构造器调用里。 */
const registry = identitySchema.hardesk_mcp_server;
const serverCols = { id: registry.id, name: registry.name, url: registry.url, enabled: registry.enabled };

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
  const rows = await getIdentityDb().select(serverCols).from(registry).orderBy(asc(registry.id));
  return rows.map(publicServer);
}

export async function createMcpServer(body: unknown): Promise<McpServer> {
  const { name, url, enabled } = settingsOf(body, true);
  const id = validateId((body as { id?: unknown }).id);
  const [row] = await getIdentityDb().insert(registry).values({ id, name, url, enabled })
    .onConflictDoNothing().returning(serverCols);
  if (!row) throw new McpRegistryError(409, 'MCP ID 已存在');
  return publicServer(row);
}

export async function updateMcpServer(id: string, body: unknown): Promise<McpServer> {
  validateId(id);
  const { name, url, enabled } = settingsOf(body);
  const [row] = await getIdentityDb().update(registry).set({
    name, url, enabled,
    // 换了名称或地址：已核实的工具作废（CASE 里的 registry.name/url 取的是更新前的旧值）
    verified_tools: sql`case when ${registry.name} <> ${name} or ${registry.url} <> ${url} then '[]'::jsonb else ${registry.verified_tools} end`,
  }).where(eq(registry.id, id)).returning(serverCols);
  if (!row) throw new McpRegistryError(404, '未找到该 MCP 连接');
  return publicServer(row);
}

export async function enabledMcpIds(ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set(); // 原生 `= ANY('{}')` 的空集语义（构造器的 inArray 不收空数组）
  const rows = await getIdentityDb().select({ id: registry.id }).from(registry)
    .where(and(eq(registry.enabled, true), inArray(registry.id, ids)));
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
  const [row] = await getIdentityDb().select({ ...serverCols, verified: registry.verified_tools }).from(registry).where(eq(registry.id, id));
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
    // 乐观并发：仅当核实清单仍是读到的那份才写回（jsonb 比较是语义相等，不依赖文本序列化）
    await getIdentityDb().update(registry).set({ verified_tools: sql`${JSON.stringify(retained)}::text::jsonb` })
      .where(and(eq(registry.id, id), eq(registry.url, row.url), sql`${registry.verified_tools} = ${JSON.stringify(row.verified)}::text::jsonb`));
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
  // 去掉同名旧条目再并入新核实（jsonb 聚合保留为 sql 片段）；乐观并发：名称/地址/启用态仍是读到的那份才写
  const result = await getIdentityDb().update(registry).set({
    verified_tools: sql`(select coalesce(jsonb_agg(item), '[]'::jsonb) from jsonb_array_elements(${registry.verified_tools}) as entries(item)
      where item->>'name' <> ${name}) || ${JSON.stringify([approved])}::text::jsonb`,
  }).where(and(eq(registry.id, id), eq(registry.name, row.name), eq(registry.url, row.url), eq(registry.enabled, true)))
    .returning({ id: registry.id });
  if (!result.length) throw new McpRegistryError(409, '连接已变化，请重新发现和核实');
}

export async function emergencyDisableMcp(id: string, actor: string): Promise<void> {
  const result = await getIdentityDb().update(registry).set({
    enabled: false, verified_tools: sql`'[]'::jsonb`, emergency_disabled_by: actor, emergency_disabled_at: sql`now()`,
  }).where(eq(registry.id, validateId(id))).returning({ id: registry.id });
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
  const rows = ids.length ? await getIdentityDb().select({ ...serverCols, verified: registry.verified_tools }).from(registry)
    .where(and(eq(registry.enabled, true), inArray(registry.id, ids))).orderBy(asc(registry.id)) : [];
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
          // 工具在远端变了：撤掉这一条授权（jsonb 聚合保留为 sql 片段）
          await getIdentityDb().update(registry).set({
            verified_tools: sql`(select coalesce(jsonb_agg(item), '[]'::jsonb) from jsonb_array_elements(${registry.verified_tools}) as entries(item)
              where item->>'grantId' <> ${tool.grantId})`,
          }).where(eq(registry.id, row.id));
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

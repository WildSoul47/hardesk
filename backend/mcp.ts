// A saved endpoint is neither verified nor a runtime tool grant.
// 登记表已项目化（2026-12-20）：每个项目自己的 mcp_server 表（proj_<name> schema），全部函数收该项目的
// db 句柄（db.d 查询构造器 + db.t.mcp_server 表对象）——不再有实例级登记，也不碰 admin 池。
import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { DbHandle } from './db/pg.js';
import { discoverTools, matchesTool, readTool, validToolArgs, withMcpClient, type McpTool } from './mcp-http.js';
import { verifiedToolSchema, mcpApproveBodySchema, mcpCreateBodySchema, mcpIdSchema, mcpSettingsSchema, MCP_ID_RULE, type McpSettings, type VerifiedTool } from '../shared/schemas/mcp.js';

export type { McpSettings };

export interface McpServer extends McpSettings {
  id: string;
  transport: 'streamable-http';
}

type ServerRow = McpSettings & { id: string };
const publicServer = ({ id, name, url, enabled }: ServerRow): McpServer => ({ id, name, url, enabled, transport: 'streamable-http' });

/** 登记表（项目 schema 的 mcp_server）：读写走 Drizzle 构造器；
 *  JSONB 的拼装与比较（verified_tools）用 sql 片段嵌在构造器调用里。 */
const serverCols = (t: DbHandle['t']) => ({ id: t.mcp_server.id, name: t.mcp_server.name, url: t.mcp_server.url, enabled: t.mcp_server.enabled });

export class McpRegistryError extends Error {
  constructor(readonly status: 400 | 404 | 409, message: string) { super(message); }
}

export function isMcpId(id: unknown): id is string {
  return mcpIdSchema.safeParse(id).success;
}

function validateId(id: unknown): string {
  if (!isMcpId(id)) throw new McpRegistryError(400, MCP_ID_RULE);
  return id;
}

/** 一条连接的设置：规则在仓库根 shared/schemas/mcp.ts（tRPC 入参用同一份）。这里报第一条——服务层的调用方一次只看一句话 */
function settingsOf(body: unknown, create = false): McpSettings {
  const parsed = (create ? mcpCreateBodySchema : mcpSettingsSchema).safeParse(body);
  if (!parsed.success) throw new McpRegistryError(400, parsed.error.issues[0]?.message ?? 'MCP 设置无效');
  const { name, url, enabled } = parsed.data;
  return { name, url, enabled };
}

export async function listMcpServers(db: DbHandle): Promise<McpServer[]> {
  const rows = await db.d.select(serverCols(db.t)).from(db.t.mcp_server).orderBy(asc(db.t.mcp_server.id));
  return rows.map(publicServer);
}

export async function createMcpServer(db: DbHandle, body: unknown): Promise<McpServer> {
  const { name, url, enabled } = settingsOf(body, true);
  const id = validateId((body as { id?: unknown }).id);
  const [row] = await db.d.insert(db.t.mcp_server).values({ id, name, url, enabled })
    .onConflictDoNothing().returning(serverCols(db.t));
  if (!row) throw new McpRegistryError(409, 'MCP ID 已存在');
  return publicServer(row);
}

export async function updateMcpServer(db: DbHandle, id: string, body: unknown): Promise<McpServer> {
  validateId(id);
  const { name, url, enabled } = settingsOf(body);
  const registry = db.t.mcp_server;
  const [row] = await db.d.update(registry).set({
    name, url, enabled,
    // 换了名称或地址：已核实的工具作废（CASE 里的 registry.name/url 取的是更新前的旧值）
    verified_tools: sql`case when ${registry.name} <> ${name} or ${registry.url} <> ${url} then '[]'::jsonb else ${registry.verified_tools} end`,
  }).where(eq(registry.id, id)).returning(serverCols(db.t));
  if (!row) throw new McpRegistryError(404, '未找到该 MCP 连接');
  return publicServer(row);
}

export async function enabledMcpIds(db: DbHandle, ids: string[]): Promise<Set<string>> {  if (ids.length === 0) return new Set(); // 原生 `= ANY('{}')` 的空集语义（构造器的 inArray 不收空数组）
  const registry = db.t.mcp_server;
  const rows = await db.d.select({ id: registry.id }).from(registry)
    .where(and(eq(registry.enabled, true), inArray(registry.id, ids)));
  return new Set(rows.map(row => row.id));
}

type RuntimeRow = ServerRow & { verified: unknown };
/** 登记表里核实过的工具：逐条过 shared 的 schema，不合规范的条目不认（整列不是数组=一条都没核实过） */
function verifiedTools(row: RuntimeRow): VerifiedTool[] {
  if (!Array.isArray(row.verified)) return [];
  return row.verified.flatMap((entry) => {
    const parsed = verifiedToolSchema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
}

async function findServer(db: DbHandle, id: string): Promise<RuntimeRow | undefined> {
  const registry = db.t.mcp_server;
  const [row] = await db.d.select({ ...serverCols(db.t), verified: registry.verified_tools }).from(registry).where(eq(registry.id, id));
  return row;
}

async function listRemote(row: RuntimeRow): Promise<McpTool[]> {
  try { return await withMcpClient(row.url, discoverTools); }
  catch { throw new McpRegistryError(400, '无法读取 MCP 工具：请检查端点、协议和服务状态'); }
}

export async function discoverMcpServer(db: DbHandle, id: string) {
  const registry = db.t.mcp_server;
  const row = await findServer(db, validateId(id));
  if (!row) throw new McpRegistryError(404, '未找到该 MCP 连接');
  if (!row.enabled) throw new McpRegistryError(409, 'MCP 已停用');
  const tools = await listRemote(row);
  const verified = verifiedTools(row);
  const retained = verified.filter(tool => tools.some(discovered => matchesTool(tool, discovered)));
  if (retained.length !== verified.length) {
    // 乐观并发：仅当核实清单仍是读到的那份才写回（jsonb 比较是语义相等，不依赖文本序列化）
    await db.d.update(registry).set({ verified_tools: sql`${JSON.stringify(retained)}::text::jsonb` })
      .where(and(eq(registry.id, id), eq(registry.url, row.url), sql`${registry.verified_tools} = ${JSON.stringify(row.verified)}::text::jsonb`));
  }
  return tools.map(tool => ({ ...tool, approved: retained.some(item => matchesTool(item, tool)) }));
}

export async function approveMcpTool(db: DbHandle, id: string, body: unknown, actor: string): Promise<void> {
  const parsed = mcpApproveBodySchema.safeParse(body);
  if (!parsed.success) throw new McpRegistryError(400, '必须明确核实只读行为并选择发现的工具');
  const { name, fingerprint } = parsed.data;
  const registry = db.t.mcp_server;
  const row = await findServer(db, validateId(id));
  if (!row) throw new McpRegistryError(404, '未找到该 MCP 连接');
  if (!row.enabled) throw new McpRegistryError(409, 'MCP 已停用');
  const tool = (await listRemote(row)).find(t => t.name === name && t.fingerprint === fingerprint);
  if (!tool) throw new McpRegistryError(409, '工具已变化，请重新发现和核实');
  const approved = { ...tool, approvedBy: actor, approvedAt: new Date().toISOString(), grantId: randomUUID() };
  // 去掉同名旧条目再并入新核实（jsonb 聚合保留为 sql 片段）；乐观并发：名称/地址/启用态仍是读到的那份才写
  const result = await db.d.update(registry).set({
    verified_tools: sql`(select coalesce(jsonb_agg(item), '[]'::jsonb) from jsonb_array_elements(${registry.verified_tools}) as entries(item)
      where item->>'name' <> ${name}) || ${JSON.stringify([approved])}::text::jsonb`,
  }).where(and(eq(registry.id, id), eq(registry.name, row.name), eq(registry.url, row.url), eq(registry.enabled, true)))
    .returning({ id: registry.id });
  if (!result.length) throw new McpRegistryError(409, '连接已变化，请重新发现和核实');
}

export async function emergencyDisableMcp(db: DbHandle, id: string, actor: string): Promise<void> {
  const result = await db.d.update(db.t.mcp_server).set({
    enabled: false, verified_tools: sql`'[]'::jsonb`, emergency_disabled_by: actor, emergency_disabled_at: sql`now()`,
  }).where(eq(db.t.mcp_server.id, validateId(id))).returning({ id: db.t.mcp_server.id });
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

export async function openMcpRun(db: DbHandle, readPicks: () => Promise<string[]>, audit: (evidence: McpCallEvidence) => void | Promise<void>, allow?: (serverId: string, tool: { name: string }) => boolean): Promise<McpRun> {
  const registry = db.t.mcp_server;
  const ids = (await readPicks()).filter(isMcpId);
  const rows = ids.length ? await db.d.select({ ...serverCols(db.t), verified: registry.verified_tools }).from(registry)
    .where(and(eq(registry.enabled, true), inArray(registry.id, ids))).orderBy(asc(registry.id)) : [];
  const grants = new Map<string, { row: RuntimeRow; tool: VerifiedTool }>();
  const tools: McpRunTool[] = [];
  // allow：Agent 工具条目里逐工具的开关与审批（关掉的和「每次先问」的这次不给执行器；待批的由 Agent 申请、人批准后放行那一个）
  for (const row of rows) for (const tool of verifiedTools(row)) {
    if (allow && !allow(row.id, tool)) continue;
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
        const current = await findServer(db, row.id);
        if (!current?.enabled) return deny('disabled');
        if (current.url !== row.url || !verifiedTools(current).some(t => t.grantId === tool.grantId && matchesTool(tool, t))) deny('not_approved');
      };
      await check();
      const result = await withMcpClient(row.url, async client => {
        const discovered = (await discoverTools(client)).find(t => t.name === tool.name);
        if (!discovered || !matchesTool(tool, discovered)) {
          // 工具在远端变了：撤掉这一条授权（jsonb 聚合保留为 sql 片段）
          await db.d.update(registry).set({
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

// A saved endpoint is neither verified nor a runtime tool grant.
// 登记表已项目化（2026-12-20）：每个项目自己的 mcp_server 表（proj_<name> schema），全部函数收该项目的
// db 句柄（db.d 查询构造器 + db.t.mcp_server 表对象）——不再有实例级登记，也不碰 admin 池。
// 凭据（2026-12-21 丙档）：auth 列（null={type:'none'} | {type:'group', group:凭据组id}）——
// openMcpRun 每次调用按登记解析凭据头（key 条目→HTTP 头；OAuth 条目→到期先刷），401 刷新重试一次；
// verifyMcpBeforeRun 供引擎在节点跑前做「用前验证」（解析凭据 + initialize 探测），失败给人话、任务先挂起。
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { DbHandle } from './db/pg.js';
import { discoverTools, matchesTool, readTool, validToolArgs, type McpTool } from './mcp-http.js';
import { ensureVaultOAuthEntry, listVaultGroups, resolveKey, saveVaultGroup } from './credentials.js';
import { beginOAuth, oauthEntryForServer, refreshOAuthEntry } from './mcp-oauth.js';
import { verifiedToolSchema, mcpApproveBodySchema, mcpCreateBodySchema, mcpIdSchema, mcpAuthSchema, mcpSettingsSchema, MCP_ID_RULE, SELF_MCP_ID, type McpAuth, type McpSettings, type VerifiedTool } from '../shared/schemas/mcp.js';

export type { McpSettings };

export interface McpServer extends McpSettings {
  id: string;
  transport: 'streamable-http';
}

/** DB 行：auth 列是 jsonb（unknown），出门前统一过 schema（坏形状按不带凭据处理） */
type ServerRow = { id: string; name: string; url: string; enabled: boolean; auth?: unknown };

/** auth 列的出门形状：null/坏形状一律 { type: 'none' } */
function authOf(raw: unknown): McpAuth {
  const parsed = mcpAuthSchema.safeParse(raw);
  return parsed.success ? parsed.data : { type: 'none' };
}

const publicServer = ({ id, name, url, enabled, auth }: ServerRow): McpServer =>
  ({ id, name, url, enabled, transport: 'streamable-http', auth: authOf(auth) });

/** 登记表（项目 schema 的 mcp_server）：读写走 Drizzle 构造器；
 *  JSONB 的拼装与比较（verified_tools）用 sql 片段嵌在构造器调用里。 */
const serverCols = (t: DbHandle['t']) => ({ id: t.mcp_server.id, name: t.mcp_server.name, url: t.mcp_server.url, enabled: t.mcp_server.enabled, auth: t.mcp_server.auth });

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

/** auth 引用的凭据组必须真实存在（保存时校验——组后被删除的登记，在解析凭据/用前验证时人话报错） */
function assertAuthGroup(auth: McpAuth): void {
  if (auth.type === 'group' && !listVaultGroups().some(g => g.id === auth.group)) {
    throw new McpRegistryError(400, '引用的凭据组不存在——请到设置的「凭据组」分区检查或重新选择');
  }
}

/** 一条连接的设置：规则在仓库根 shared/schemas/mcp.ts（tRPC 入参用同一份）。这里报第一条——服务层的调用方一次只看一句话 */
function settingsOf(body: unknown, create = false): McpSettings {
  const parsed = (create ? mcpCreateBodySchema : mcpSettingsSchema).safeParse(body);
  if (!parsed.success) throw new McpRegistryError(400, parsed.error.issues[0]?.message ?? 'MCP 设置无效');
  return parsed.data;
}

export async function listMcpServers(db: DbHandle): Promise<McpServer[]> {
  const rows = await db.d.select(serverCols(db.t)).from(db.t.mcp_server).orderBy(asc(db.t.mcp_server.id));
  return rows.map(publicServer);
}

export async function createMcpServer(db: DbHandle, body: unknown): Promise<McpServer> {
  const { name, url, enabled, auth } = settingsOf(body, true);
  assertAuthGroup(auth);
  const id = validateId((body as { id?: unknown }).id);
  const [row] = await db.d.insert(db.t.mcp_server).values({ id, name, url, enabled, auth: auth.type === 'none' ? null : auth })
    .onConflictDoNothing().returning(serverCols(db.t));
  if (!row) throw new McpRegistryError(409, 'MCP ID 已存在');
  return publicServer(row);
}

export async function updateMcpServer(db: DbHandle, id: string, body: unknown): Promise<McpServer> {
  validateId(id);
  const { name, url, enabled, auth } = settingsOf(body);
  assertAuthGroup(auth);
  const registry = db.t.mcp_server;
  const [row] = await db.d.update(registry).set({
    name, url, enabled,
    auth: auth.type === 'none' ? null : auth,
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

async function listRemote(db: DbHandle, row: RuntimeRow): Promise<McpTool[]> {
  const auth = await resolveMcpHeaders(db, row.id);
  if (!auth.ok) throw new McpRegistryError(400, auth.problem);
  try { return await withMcpAuthClient(row.url, auth.headers, discoverTools); }
  catch (err) {
    if (err instanceof McpAuthRejected) throw new McpRegistryError(400, mcpRejectedProblem(row.name));
    throw new McpRegistryError(400, '无法读取 MCP 工具：请检查端点、协议和服务状态');
  }
}

export async function discoverMcpServer(db: DbHandle, id: string) {
  const registry = db.t.mcp_server;
  const row = await findServer(db, validateId(id));
  if (!row) throw new McpRegistryError(404, '未找到该 MCP 连接');
  if (!row.enabled) throw new McpRegistryError(409, 'MCP 已停用');
  const tools = await listRemote(db, row);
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
  const tool = (await listRemote(db, row)).find(t => t.name === name && t.fingerprint === fingerprint);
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
      // 每次调用都按登记解析凭据头（OAuth 到期前自动刷）；解析不出给人话、任务侧已由用前验证拦过
      const auth = await resolveMcpHeaders(db, row.id);
      if (!auth.ok) throw new McpAuthProblem(auth.problem);
      const runOnce = (headers: McpAuthHeaders) => withMcpAuthClient(row.url, headers, async client => {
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
      let result: string;
      try {
        result = await runOnce(auth.headers);
      } catch (err) {
        // 401：OAuth 刷新一次再试（只重试一次；仍 401 给人话，不重复打服务器）
        if (!(err instanceof McpAuthRejected)) throw err;
        const refreshed = await resolveMcpHeaders(db, row.id, { forceRefresh: true });
        if (!refreshed.ok) throw new McpAuthProblem(refreshed.problem);
        try {
          result = await runOnce(refreshed.headers);
        } catch (retryErr) {
          if (!(retryErr instanceof McpAuthRejected)) throw retryErr;
          throw new McpAuthProblem(`MCP「${row.name}」仍拒绝凭据（401）——请到设置的 MCP 分区重新授权或检查凭据组`);
        }
      }
      await evidence('success');
      return result;
    } catch (err) {
      if (err instanceof McpAuthProblem) {
        await evidence('failed', 'auth_problem');
        throw err; // 人话直出（不含任何令牌）
      }
      const code = err instanceof McpDenied ? err.message : 'mcp_request_failed';
      await evidence(err instanceof McpDenied ? 'denied' : 'failed', code);
      throw new Error(code);
    }
  } };
}

class McpDenied extends Error {}
/** 凭据解析/401 重试后仍不行：message 是给人看的人话（不含令牌），台账 reason=auth_problem */
class McpAuthProblem extends Error {}
/** MCP 服务器回 401（fetch 覆盖层打的标）：openMcpRun 据此刷新 OAuth 重试一次 */
class McpAuthRejected extends Error {}

// —— 凭据解析与用前验证（2026-12-21 丙档）——————————————

export interface McpAuthHeaders { [header: string]: string }

const MCP_TIMEOUT_MS = 8_000;
const PROBE_TIMEOUT_MS = 6_000;
const MCP_MAX_BYTES = 512 * 1024;

/** 与 mcp-http.withMcpClient 同款守卫（协议/本机限制/响应上限），但每次请求带凭据头，并把 401
 *  标成 McpAuthRejected（以「本次连接见过 401」为准——SDK 怎么包装传输层错误都不影响判定）。
 *  凭据头来自用户级保险箱，只在请求头里出现，不落日志。 */
async function withMcpAuthClient<T>(address: string, headers: McpAuthHeaders, work: (client: Client) => Promise<T>, timeoutMs = MCP_TIMEOUT_MS): Promise<T> {
  const url = new URL(address);
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) || url.username || url.password || url.search || url.hash) {
    throw new Error('unsupported_endpoint');
  }
  const signal = AbortSignal.timeout(timeoutMs);
  let saw401 = false;
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers },
    fetch: async (input, init) => {
      const target = new URL(input instanceof Request ? input.url : input);
      if (target.href !== url.href) throw new Error('unexpected_endpoint');
      const response = await fetch(input, {
        ...init, redirect: 'error', signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
      });
      if (response.status === 401) {
        saw401 = true;
        throw new McpAuthRejected('mcp_unauthorized');
      }
      if (!response.body) return response;
      let size = 0;
      const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          size += chunk.byteLength;
          if (size > MCP_MAX_BYTES) throw new Error('mcp_response_limit');
          controller.enqueue(chunk);
        },
      }));
      return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    },
  });
  const client = new Client({ name: 'Hardesk', version: '1' });
  try {
    await client.connect(transport, { signal, timeout: timeoutMs });
    return await work(client);
  } catch (err) {
    if (saw401) throw new McpAuthRejected('mcp_unauthorized');
    throw err;
  } finally {
    await client.close();
  }
}

/** 401 时的人话（不含令牌；指路设置分区） */
function mcpRejectedProblem(name: string): string {
  return `MCP「${name}」拒绝了凭据（401）——请到设置的 MCP 分区重新授权，或检查凭据组里的 key`;
}

/** 按登记解析一台服务器的凭据头：auth=none → 空头；group → 逐条目取值（key 条目按名字查保险箱、
 *  OAuth 条目到期前自动刷新）。任何一步走不通都回一句可执行的人话——不含任何令牌原文。 */
export async function resolveMcpHeaders(db: DbHandle, serverId: string, opts?: { forceRefresh?: boolean }): Promise<{ ok: true; headers: McpAuthHeaders } | { ok: false; problem: string }> {
  const row = await findServer(db, serverId);
  if (!row) return { ok: false, problem: `MCP「${serverId}」未登记——到设置的 MCP 分区检查登记表` };
  if (!row.enabled) return { ok: false, problem: `MCP「${row.name}」已停用——到设置的 MCP 分区重新启用后再试` };
  const auth = authOf(row.auth);
  if (auth.type === 'none') return { ok: true, headers: {} };
  const group = listVaultGroups().find(g => g.id === auth.group);
  if (!group) return { ok: false, problem: `MCP「${row.name}」引用的凭据组已被删除——到设置的 MCP 分区重新选择凭据组` };
  const headers: McpAuthHeaders = {};
  for (const entry of group.entries) {
    if (entry.kind === 'key') {
      const value = resolveKey(entry.keyName);
      if (value === undefined) return { ok: false, problem: `凭据组「${group.name}」里的 key「${entry.keyName}」还没有配置——到设置的模型分区或凭据组补上密钥` };
      const header = entry.header ?? 'Authorization';
      const scheme = entry.scheme === undefined ? 'Bearer' : entry.scheme;
      headers[header] = scheme === '' ? value : `${scheme} ${value}`;
    } else {
      // OAuth 条目按绑定地址对号：登记表改过 URL = 授权绑的还是旧地址，重新授权
      if (entry.serverUrl !== row.url) return { ok: false, problem: `MCP「${row.name}」的 OAuth 授权绑定的还是旧地址——到设置的 MCP 分区重新授权` };
      if (entry.accessToken === '') return { ok: false, problem: `MCP「${row.name}」的 OAuth 还没有完成授权——到设置的 MCP 分区点击「授权」` };
      try {
        const fresh = await refreshOAuthEntry(entry.id, { force: opts?.forceRefresh === true });
        headers.Authorization = `Bearer ${fresh.accessToken}`;
      } catch (err) {
        return { ok: false, problem: `MCP「${row.name}」的 OAuth 授权已失效（${(err as Error).message}）——到设置的 MCP 分区重新授权` };
      }
    }
  }
  return { ok: true, headers };
}

/** 轻量连通性探测：一次 initialize 握手（带凭据头），成功即关。给 verifyMcpBeforeRun 与测试用。 */
export async function probeMcpServer(serverUrl: string, headers: McpAuthHeaders, timeoutMs = PROBE_TIMEOUT_MS): Promise<{ ok: true } | { ok: false; problem: string }> {
  try {
    await withMcpAuthClient(serverUrl, headers, async () => undefined, timeoutMs);
    return { ok: true };
  } catch (err) {
    if (err instanceof McpAuthRejected) {
      return { ok: false, problem: '连通性探测被拒（401）：凭据已失效或没有权限——请重新授权或检查凭据组' };
    }
    return { ok: false, problem: '连通性探测失败：initialize 握手没完成——请检查端点、协议和服务状态' };
  }
}

/** 引擎在节点跑前对 Agent 引用的 MCP 逐台「用前验证」：解析凭据（OAuth 到期先刷）+ initialize 探测；
 *  任何失败都汇成可执行的人话——引擎据此挂起任务等人处理。口径与 openMcpRun 一致：
 *  未登记/停用的服务器不参与运行，也不拦任务。自带工具（保留 id hardesk，见 self-tools.ts）随引擎版本走，不用验证。 */
export async function verifyMcpBeforeRun(db: DbHandle, mcpIds: string[]): Promise<{ ok: true } | { ok: false; problems: string[] }> {
  const ids = [...new Set(mcpIds)].filter(id => isMcpId(id) && id !== SELF_MCP_ID);
  if (ids.length === 0) return { ok: true };
  const problems: string[] = [];
  for (const id of ids) {
    const row = await findServer(db, id);
    if (!row || !row.enabled) continue;
    const auth = await resolveMcpHeaders(db, id);
    if (!auth.ok) { problems.push(auth.problem); continue; }
    const probe = await probeMcpServer(row.url, auth.headers);
    if (!probe.ok) problems.push(`MCP「${row.name}」${probe.problem}`);
  }
  return problems.length ? { ok: false, problems } : { ok: true };
}

/** MCP 分区「授权」：确保该服务器的 OAuth 条目（按 serverUrl 一条、id 稳定）与承载它的凭据组存在，
 *  把登记的 auth 指到这个组，然后发起 OAuth（用户浏览器打开返回的 url，回调落 /api/mcp-oauth/callback）。 */
export async function startMcpOAuth(db: DbHandle, serverId: string): Promise<{ url: string }> {
  const row = await findServer(db, validateId(serverId));
  if (!row) throw new McpRegistryError(404, '未找到该 MCP 连接');
  if (!row.enabled) throw new McpRegistryError(409, 'MCP 已停用——启用后再授权');
  const entry = ensureVaultOAuthEntry(row.url);
  let group = listVaultGroups().find(g => g.entries.some(e => e.kind === 'oauth' && e.id === entry.id));
  if (!group) {
    const name = [...`MCP ${row.name} 授权`].slice(0, 100).join('');
    group = saveVaultGroup({ name, entries: [{ kind: 'oauth', id: entry.id }] });
  }
  const current = authOf(row.auth);
  if (current.type !== 'group' || current.group !== group.id) {
    await updateMcpServer(db, row.id, { name: row.name, url: row.url, enabled: row.enabled, auth: { type: 'group', group: group.id } });
  }
  const { url } = await beginOAuth(row.url, { pendingKey: row.id });
  return { url };
}

/** 授权状态（mcpOAuthStatus）：这台服务器有没有可用的 OAuth 令牌、何时到期——只回元数据。 */
export async function mcpOAuthStateOf(db: DbHandle, serverId: string): Promise<{ connected: boolean; expiresAt: string | null }> {
  const row = await findServer(db, validateId(serverId));
  if (!row) throw new McpRegistryError(404, '未找到该 MCP 连接');
  const entry = oauthEntryForServer(row.url);
  return { connected: entry !== undefined && entry.accessToken !== '', expiresAt: entry?.expiresAt ?? null };
}

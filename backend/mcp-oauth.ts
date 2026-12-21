// MCP OAuth（2026-12-21 丙档）：授权码 + PKCE，按 MCP 授权规范（2025-06-18）两跳发现——
// 先取受保护资源元数据（/.well-known/oauth-protected-resource，路径插入后回落根路径）拿 authorization_servers，
// 再取授权服务器元数据（/.well-known/oauth-authorization-server，RFC 8414；回落 /.well-known/openid-configuration）；
// 没配置 client id 时走 RFC 7591 动态客户端注册（DCR）。用户在浏览器里完成授权，回调落在
// backend/mcp-oauth-routes.ts（GET /api/mcp-oauth/callback）。
// 令牌只写不读：access/refresh token 存用户级 vault 的 OAuth 池（backend/credentials.ts，按 serverUrl 一条、
// id 稳定，刷新原地覆盖）；任何返回值只带 entryId/serverUrl/expiresAt 这类元数据。
// 环境变量（自定项，均有缺省行为）：HARDESK_OAUTH_REDIRECT_URI 整条覆盖回调地址（OS 换口/反代时用）；
// HARDESK_MCP_OAUTH_CLIENT_ID / HARDESK_MCP_OAUTH_CLIENT_SECRET 静态注册兜底（授权服务器不支持 DCR 时用）。
import { createHash, randomBytes } from 'node:crypto';
import { DEFAULT_SERVE_PORT } from './ports.js';
import {
  ensureVaultOAuthEntry, findVaultOAuthEntry, getVaultOAuthEntry, saveVaultOAuthEntry, type VaultOAuthRecord,
} from './credentials.js';

const DISCOVERY_TIMEOUT_MS = 10_000;
const TOKEN_TIMEOUT_MS = 15_000;
const PENDING_TTL_MS = 10 * 60 * 1000; // 发起授权到回调完成的窗口
const REFRESH_SLACK_MS = 60_000;      // 到期前 1 分钟内就先刷（verifyMcpBeforeRun 的「到期前刷新」）

export class OAuthError extends Error {}

export interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
}

interface PendingOAuth {
  state: string;
  serverUrl: string;
  verifier: string;
  clientId: string;
  clientSecret?: string;
  tokenEndpoint: string;
  resource?: string;
  redirectUri: string;
  createdAt: number;
  /** 发起时的挂靠键（MCP 登记表 id）：同一台服务器再发起时作废上一轮 */
  pendingKey?: string;
}

/** state → 未完成的授权会话（module 级：进程内即可——发起与回调都落本实例） */
const pending = new Map<string, PendingOAuth>();
/** pendingKey（MCP 登记表 id）→ state：同一台服务器再点「授权」时作废上一轮 pending，不留堆积 */
const pendingByKey = new Map<string, string>();

function sweepPending(): void {
  const now = Date.now();
  for (const [state, p] of pending) {
    if (now - p.createdAt > PENDING_TTL_MS) {
      pending.delete(state);
      if (p.pendingKey && pendingByKey.get(p.pendingKey) === state) pendingByKey.delete(p.pendingKey);
    }
  }
}

function dropPendingByKey(key: string): void {
  const state = pendingByKey.get(key);
  if (state === undefined) return;
  pending.delete(state);
  pendingByKey.delete(key);
}

function dropPendingState(state: string): void {
  const p = pending.get(state);
  pending.delete(state);
  if (p?.pendingKey && pendingByKey.get(p.pendingKey) === state) pendingByKey.delete(p.pendingKey);
}

// —— 回调地址 ——

/** 本实例的 OAuth 回调地址（挂载点 /api/mcp-oauth/callback 由 serve.ts 承接——挂载由 lead 完成）：
 *  端口与 serve.ts 同一来源（HARDESK_PORT ?? 4319），bind 127.0.0.1 不对外。OS 换口或反代场景用
 *  HARDESK_OAUTH_REDIRECT_URI 整条覆盖——必须与发起授权时注册的 redirect_uri 一致，否则令牌端点会拒。 */
export function oauthRedirectUri(): string {
  const override = process.env.HARDESK_OAUTH_REDIRECT_URI?.trim();
  if (override) return override;
  const port = process.env.HARDESK_PORT?.trim() || String(DEFAULT_SERVE_PORT);
  return `http://127.0.0.1:${port}/api/mcp-oauth/callback`;
}

// —— 发现 ——

/** GET 一份 JSON 文档；非 2xx / 不是 JSON 对象 / 网络失败 = null（发现按候选逐个试，失败不算错） */
async function fetchJsonDoc(url: string): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS), headers: { accept: 'application/json' } });
    if (!res.ok) return null;
    const body = (await res.json()) as unknown;
    return body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : null;
  } catch { return null; }
}

/** 受保护资源元数据的候选地址（RFC 9762：路径插在 well-known 前缀之后，再回落根路径） */
function resourceMetadataCandidates(serverUrl: URL): string[] {
  const path = serverUrl.pathname.replace(/^\/+|\/+$/g, '');
  return [
    new URL(`/.well-known/oauth-protected-resource${path ? `/${path}` : ''}`, serverUrl.origin).href,
    new URL('/.well-known/oauth-protected-resource', serverUrl.origin).href,
  ];
}

/** 授权服务器元数据的候选地址（RFC 8414 路径插入 → 根路径 → OIDC 发现回落） */
function authServerMetadataCandidates(authServerUrl: string): string[] {
  const base = new URL(authServerUrl);
  const path = base.pathname.replace(/^\/+|\/+$/g, '');
  return [
    new URL(`/.well-known/oauth-authorization-server${path ? `/${path}` : ''}`, base.origin).href,
    new URL('/.well-known/oauth-authorization-server', base.origin).href,
    new URL('/.well-known/openid-configuration', base.origin).href,
  ];
}

function strField(meta: Record<string, unknown>, key: string): string | undefined {
  const v = meta[key];
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

/** 第一跳：受保护资源元数据。拿不到（404/不支持）=null——按规范回落「MCP 服务器自己就是授权服务器」。 */
async function discoverResourceMetadata(serverUrl: URL): Promise<{ authorizationServer?: string; resource?: string } | null> {
  for (const candidate of resourceMetadataCandidates(serverUrl)) {
    const meta = await fetchJsonDoc(candidate);
    if (!meta) continue;
    const servers = meta.authorization_servers;
    const first = Array.isArray(servers) && typeof servers[0] === 'string' ? servers[0] : undefined;
    return { authorizationServer: first, resource: strField(meta, 'resource') };
  }
  return null;
}

/** 第二跳：授权服务器元数据。三处候选全落空=这台授权服务器不合规范。 */
async function discoverAuthServerMetadata(authServerUrl: string): Promise<Record<string, unknown>> {
  for (const candidate of authServerMetadataCandidates(authServerUrl)) {
    const meta = await fetchJsonDoc(candidate);
    if (!meta) continue;
    if (strField(meta, 'authorization_endpoint') && strField(meta, 'token_endpoint')) return meta;
  }
  throw new OAuthError('无法从授权服务器取得 OAuth 元数据（authorization_endpoint / token_endpoint 缺失）——请确认该 MCP 服务器遵循 MCP 授权规范（2025-06-18）');
}

// —— 动态客户端注册（RFC 7591） ——

async function dynamicallyRegister(registrationEndpoint: string): Promise<{ clientId: string; clientSecret?: string }> {
  let res: Response;
  try {
    res = await fetch(registrationEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        client_name: 'Hardesk',
        redirect_uris: [oauthRedirectUri()],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }),
      signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
    });
  } catch {
    throw new OAuthError('动态客户端注册请求失败——请检查授权服务器可达性后重试');
  }
  if (!res.ok) throw new OAuthError(`动态客户端注册被拒（HTTP ${res.status}）——可在环境变量 HARDESK_MCP_OAUTH_CLIENT_ID 配置静态客户端`);
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  const clientId = body ? strField(body, 'client_id') : undefined;
  if (!clientId) throw new OAuthError('动态客户端注册没有返回 client_id——可在环境变量 HARDESK_MCP_OAUTH_CLIENT_ID 配置静态客户端');
  return { clientId, clientSecret: strField(body!, 'client_secret') };
}

// —— 令牌端点 ——

async function postToken(endpoint: string, params: Record<string, string>): Promise<TokenResponse> {
  let res: Response;
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams(params),
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
    });
  } catch {
    throw new OAuthError('OAuth 令牌端点请求失败——请检查授权服务器可达性后重试');
  }
  if (!res.ok) {
    const detail = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    const reason = strField(detail ?? {}, 'error_description') ?? strField(detail ?? {}, 'error');
    throw new OAuthError(reason ? `OAuth 令牌端点返回 HTTP ${res.status}（${reason}）——请重新授权` : `OAuth 令牌端点返回 HTTP ${res.status}——请重新授权`);
  }
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  const accessToken = body ? strField(body, 'access_token') : undefined;
  if (!accessToken) throw new OAuthError('OAuth 令牌端点没有返回 access_token——请重新授权');
  const expiresIn = typeof body?.expires_in === 'number' && body.expires_in > 0 ? body.expires_in : undefined;
  return {
    access_token: accessToken,
    ...(strField(body ?? {}, 'refresh_token') ? { refresh_token: strField(body ?? {}, 'refresh_token') } : {}),
    ...(expiresIn !== undefined ? { expires_in: expiresIn } : {}),
    ...(strField(body ?? {}, 'scope') ? { scope: strField(body ?? {}, 'scope') } : {}),
  };
}

function expiresAtOf(expiresIn: number | undefined): string | undefined {
  return expiresIn !== undefined ? new Date(Date.now() + expiresIn * 1000).toISOString() : undefined;
}

// —— 对外流程 ——

export interface BeginOptions {
  /** 以 MCP 登记表 id 记挂起的授权：同一台服务器再次发起时作废上一轮 */
  pendingKey?: string;
}

/** 发起授权：发现元数据 →（必要时）动态注册 → 生成 PKCE 与 state → 记挂起会话 → 返回授权页地址（用户浏览器打开）。 */
export async function beginOAuth(serverUrl: string, opts?: BeginOptions): Promise<{ url: string; state: string }> {
  sweepPending();
  if (opts?.pendingKey) dropPendingByKey(opts.pendingKey);
  const target = new URL(serverUrl);

  const resourceMeta = await discoverResourceMetadata(target);
  const authServer = resourceMeta?.authorizationServer ?? target.origin;
  const meta = await discoverAuthServerMetadata(authServer);
  const authorizationEndpoint = strField(meta, 'authorization_endpoint')!;
  const tokenEndpoint = strField(meta, 'token_endpoint')!;

  let clientId = process.env.HARDESK_MCP_OAUTH_CLIENT_ID?.trim();
  let clientSecret = process.env.HARDESK_MCP_OAUTH_CLIENT_SECRET?.trim() || undefined;
  if (!clientId) {
    const registrationEndpoint = strField(meta, 'registration_endpoint');
    if (!registrationEndpoint) throw new OAuthError('授权服务器不支持动态客户端注册（没有 registration_endpoint），也未配置 HARDESK_MCP_OAUTH_CLIENT_ID——无法发起 OAuth 授权');
    const registered = await dynamicallyRegister(registrationEndpoint);
    clientId = registered.clientId;
    clientSecret = registered.clientSecret;
  }

  // RFC 7636 PKCE（S256）：verifier 43+ 字符 base64url；state 24 字节防碰撞
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const state = randomBytes(24).toString('base64url');
  // RFC 8707 resource indicator：MCP 规范要求带上目标服务器地址（有元数据给 resource 就用元数据的）
  const resource = resourceMeta?.resource ?? target.href;

  const params = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: oauthRedirectUri(),
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource,
  });
  const scopes = meta.scopes_supported;
  if (Array.isArray(scopes) && scopes.every(s => typeof s === 'string') && scopes.length > 0) {
    params.set('scope', (scopes as string[]).join(' '));
  }

  pending.set(state, {
    state, serverUrl: target.href, verifier, clientId, ...(clientSecret ? { clientSecret } : {}),
    tokenEndpoint, resource, redirectUri: oauthRedirectUri(), createdAt: Date.now(),
    ...(opts?.pendingKey ? { pendingKey: opts.pendingKey } : {}),
  });
  if (opts?.pendingKey) pendingByKey.set(opts.pendingKey, state);
  const url = new URL(authorizationEndpoint);
  for (const [key, value] of params) url.searchParams.set(key, value);
  return { url: url.href, state };
}

/** 回调收尾：用 code + 保存的 verifier 换令牌，写入 vault 的 OAuth 池（同 serverUrl 一条、id 不变）。
 *  返回值不含任何令牌。 */
export async function finishOAuth(state: string, code: string): Promise<{ entryId: string; serverUrl: string; expiresAt: string | null }> {
  sweepPending();
  const session = pending.get(state);
  if (!session) throw new OAuthError('授权会话不存在或已过期——请回到设置的 MCP 分区重新点击「授权」');
  const token = await postToken(session.tokenEndpoint, {
    grant_type: 'authorization_code',
    code,
    redirect_uri: session.redirectUri,
    client_id: session.clientId,
    ...(session.clientSecret ? { client_secret: session.clientSecret } : {}),
    code_verifier: session.verifier,
    ...(session.resource ? { resource: session.resource } : {}),
  });
  // 池条目按 serverUrl 一条：先确保壳存在（拿稳定 id），再原地填令牌——引用它的凭据组自动拿到新令牌
  const shell = ensureVaultOAuthEntry(session.serverUrl);
  const expiresAt = expiresAtOf(token.expires_in);
  const record: VaultOAuthRecord = {
    id: shell.id,
    serverUrl: shell.serverUrl,
    accessToken: token.access_token,
    refreshToken: token.refresh_token ?? shell.refreshToken,
    clientId: session.clientId,
    tokenEndpoint: session.tokenEndpoint,
    ...(expiresAt ? { expiresAt } : {}),
    ...(token.scope ?? shell.scope ? { scope: token.scope ?? shell.scope } : {}),
    ...(session.clientSecret ? { clientSecret: session.clientSecret } : {}),
    ...(session.resource ? { resource: session.resource } : {}),
  };
  saveVaultOAuthEntry(record);
  dropPendingState(state);
  return { entryId: record.id, serverUrl: record.serverUrl, expiresAt: expiresAt ?? null };
}

/** 刷新一条授权（force=不等到期窗口直接刷，openMcpRun 遇 401 重试前用）。成功返回更新后的池记录。 */
export async function refreshOAuthEntry(entryId: string, opts?: { force?: boolean }): Promise<VaultOAuthRecord> {
  const entry = getVaultOAuthEntry(entryId);
  if (!entry || entry.accessToken === '') throw new OAuthError('还没有完成 OAuth 授权——请到设置的 MCP 分区点击「授权」');
  if (!entry.refreshToken) throw new OAuthError('没有可用的刷新令牌——请到设置的 MCP 分区重新授权');
  if (!entry.tokenEndpoint || !entry.clientId) throw new OAuthError('缺少 OAuth 客户端/端点记录——请到设置的 MCP 分区重新授权');
  if (!opts?.force) {
    const at = entry.expiresAt ? Date.parse(entry.expiresAt) : NaN;
    if (Number.isFinite(at) && at - Date.now() > REFRESH_SLACK_MS) return entry; // 还新鲜，不刷
  }
  const token = await postToken(entry.tokenEndpoint, {
    grant_type: 'refresh_token',
    refresh_token: entry.refreshToken,
    client_id: entry.clientId,
    ...(entry.clientSecret ? { client_secret: entry.clientSecret } : {}),
    ...(entry.resource ? { resource: entry.resource } : {}),
  });
  const updated: VaultOAuthRecord = {
    ...entry,
    accessToken: token.access_token,
    // 令牌端点可以不下发新的 refresh token：沿用旧值（RFC 6749 §6）
    refreshToken: token.refresh_token ?? entry.refreshToken,
    expiresAt: expiresAtOf(token.expires_in) ?? entry.expiresAt,
    scope: token.scope ?? entry.scope,
  };
  saveVaultOAuthEntry(updated);
  return updated;
}

/** 查一台服务器有没有授权条目（mcpOAuthStatus 用；只回元数据） */
export function oauthEntryForServer(serverUrl: string): VaultOAuthRecord | undefined {
  return findVaultOAuthEntry(serverUrl);
}

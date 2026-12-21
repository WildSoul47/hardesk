// MCP OAuth（丙档）测试：进程内起一台「授权服务器 + 受保护资源元数据 + MCP 端点」三合一桩——
// 发现文档（protected-resource → authorization-server）、DCR、/authorize（带 code_challenge 重定向）、
// /token（授权码换令牌并真验 PKCE S256；refresh_token 换新）、/mcp（按 Bearer 令牌放行/401）。
// 覆盖：beginOAuth 的 URL 组装与 pendingKey 作废、finishOAuth 换令牌入库且返回值无原文、
// resolveMcpHeaders 到期自动刷新、openMcpRun 401 刷新重试一次、probe/verify 人话、tRPC 权限闸与授权流程。
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { describe, it, expect, afterEach, afterAll } from 'vitest';
import { openDb, type DB } from '../db.js';
import { shutdownPool } from '../db/pg.js';
import { credentialsPath, saveVaultGroup, listVaultGroupsMasked, deleteVaultGroup, setKey } from '../credentials.js';
import { beginOAuth, finishOAuth, oauthEntryForServer } from '../mcp-oauth.js';
import {
  createMcpServer, discoverMcpServer, approveMcpTool, openMcpRun, resolveMcpHeaders, probeMcpServer, verifyMcpBeforeRun,
} from '../mcp.js';
import { createHardeskServer, testAppRouterOf } from '../serve.js';
import { makeIdentity, IdentityError, type Identity, type Viewer } from '../auth.js';
import { readyArConfig } from './ar-config-fixture.js';
import { eq } from 'drizzle-orm';

afterAll(shutdownPool);

// —— 桩：授权服务器 + 受保护资源 + MCP 三合一 ——

interface StubState {
  origin: string;
  mcpUrl: string;
  dcrCount: number;
  authorizeRequests: URLSearchParams[];
  authorizeRedirects: string[];
  tokenRequests: Array<Record<string, string>>;
  tokenFailures: number;
  mcpAuthHeaders: string[];
  rejectAccessTokens: Set<string>;
  latest: { access: string; refresh: string };
  challengeByCode: Map<string, string>;
}

interface Stub { state: StubState; close: () => Promise<void> }

function json(res: ServerResponse, body: unknown, status = 200): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function bodyOf(req: IncomingMessage): Promise<string> {
  let body = '';
  for await (const chunk of req) body += chunk;
  return body;
}

async function startStub(): Promise<Stub> {
  let state: StubState;
  const endpoint = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', state.origin);
    try {
      const wellKnownProtected = url.pathname === '/.well-known/oauth-protected-resource' || url.pathname.startsWith('/.well-known/oauth-protected-resource/');
      const wellKnownAuthServer = url.pathname === '/.well-known/oauth-authorization-server' || url.pathname.startsWith('/.well-known/oauth-authorization-server/');
      if (req.method === 'GET' && wellKnownProtected) {
        return json(res, { resource: state.mcpUrl, authorization_servers: [state.origin] });
      }
      if (req.method === 'GET' && wellKnownAuthServer) {
        return json(res, {
          issuer: state.origin,
          authorization_endpoint: `${state.origin}/authorize`,
          token_endpoint: `${state.origin}/token`,
          registration_endpoint: `${state.origin}/register`,
          scopes_supported: ['mcp:read'],
        });
      }
      if (req.method === 'POST' && url.pathname === '/register') {
        state.dcrCount++;
        return json(res, { client_id: 'stub-client-1' });
      }
      if (req.method === 'GET' && url.pathname === '/authorize') {
        state.authorizeRequests.push(url.searchParams);
        const code = `code-${state.authorizeRequests.length}`;
        state.challengeByCode.set(code, url.searchParams.get('code_challenge') ?? '');
        const back = new URL(url.searchParams.get('redirect_uri') ?? `${state.origin}/api/mcp-oauth/callback`);
        back.searchParams.set('code', code);
        back.searchParams.set('state', url.searchParams.get('state') ?? '');
        state.authorizeRedirects.push(back.href);
        res.writeHead(302, { location: back.href });
        return res.end();
      }
      if (req.method === 'POST' && url.pathname === '/token') {
        const record = Object.fromEntries(new URLSearchParams(await bodyOf(req)).entries());
        state.tokenRequests.push(record);
        if (record.grant_type === 'authorization_code') {
          const challenge = state.challengeByCode.get(record.code ?? '');
          const proven = challenge !== '' && challenge !== undefined &&
            createHash('sha256').update(record.code_verifier ?? '').digest('base64url') === challenge;
          if (!proven || record.client_id !== 'stub-client-1' || !record.redirect_uri || record.resource !== state.mcpUrl) {
            state.tokenFailures++;
            return json(res, { error: 'invalid_grant' }, 400);
          }
          state.latest = { access: `at-${state.tokenRequests.length}`, refresh: `rt-${state.tokenRequests.length}` };
          return json(res, { access_token: state.latest.access, refresh_token: state.latest.refresh, expires_in: 3600, scope: 'mcp:read' });
        }
        if (record.grant_type === 'refresh_token') {
          if (record.client_id !== 'stub-client-1' || !record.refresh_token) {
            state.tokenFailures++;
            return json(res, { error: 'invalid_grant' }, 400);
          }
          state.latest = { access: `at-${state.tokenRequests.length}`, refresh: `rt-${state.tokenRequests.length}` };
          return json(res, { access_token: state.latest.access, refresh_token: state.latest.refresh, expires_in: 3600 });
        }
        return json(res, { error: 'unsupported_grant_type' }, 400);
      }
      if (url.pathname === '/mcp') {
        const auth = String(req.headers.authorization ?? '');
        state.mcpAuthHeaders.push(auth);
        const token = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : '';
        if (token === '' || state.rejectAccessTokens.has(token)) {
          res.writeHead(401, { 'www-authenticate': `Bearer resource_metadata="${state.origin}/.well-known/oauth-protected-resource"` });
          return res.end();
        }
        const mcp = new McpServer({ name: 'fixture', version: '1' });
        const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
        mcp.registerTool('read_report', { description: 'Read sample report' }, async () => ({ content: [{ type: 'text', text: 'SAMPLE REPORT' }] }));
        res.on('close', () => { void mcp.close(); });
        await mcp.connect(transport);
        return await transport.handleRequest(req, res);
      }
      return json(res, { error: 'not_found' }, 404);
    } catch (err) {
      return json(res, { error: String((err as Error)?.message ?? err) }, 500);
    }
  });
  await new Promise<void>(resolve => endpoint.listen(0, '127.0.0.1', resolve));
  state = {
    origin: `http://127.0.0.1:${(endpoint.address() as { port: number }).port}`,
    mcpUrl: '',
    dcrCount: 0, authorizeRequests: [], authorizeRedirects: [], tokenRequests: [], tokenFailures: 0,
    mcpAuthHeaders: [], rejectAccessTokens: new Set(), latest: { access: '', refresh: '' },
    challengeByCode: new Map(),
  };
  state.mcpUrl = `${state.origin}/mcp`;
  return {
    state,
    close: () => new Promise<void>(resolve => endpoint.close(() => resolve())),
  };
}

/** 当一次浏览器：GET 授权页 → 拿 302 Location（redirect_uri?code&state）——/authorize 只有真的被访问才发 code */
async function authorize(stub: Stub, authUrl: string): Promise<{ code: string; state: string; redirectUrl: string }> {
  const res = await fetch(authUrl, { redirect: 'manual' });
  expect(res.status).toBe(302);
  const location = res.headers.get('location')!;
  const back = new URL(location);
  expect(back.searchParams.get('code')).toBeTruthy();
  expect(back.searchParams.get('state')).toBeTruthy();
  return { code: back.searchParams.get('code')!, state: back.searchParams.get('state')!, redirectUrl: location };
}

/** verifyMcpBeforeRun 的失败分支取问题清单（ok=false 在这里断言并收窄类型） */
function problemsOf(result: { ok: true } | { ok: false; problems: string[] }): string[] {
  if (result.ok) throw new Error('用例失败：verifyMcpBeforeRun 应返回 ok=false');
  return result.problems;
}

/** 直接改 vault 文件把令牌寿命拨到过去（只写不读的写字面没有“改寿命”的口子，测试从文件拨） */
function ageTokens(): void {
  const file = credentialsPath();
  const doc = JSON.parse(readFileSync(file, 'utf8')) as { __hardesk_groups?: { oauth?: Array<{ expiresAt?: string }> } };
  for (const entry of doc.__hardesk_groups?.oauth ?? []) entry.expiresAt = new Date(Date.now() - 5000).toISOString();
  writeFileSync(file, JSON.stringify(doc, null, 2));
}

const tmps: string[] = [];
afterEach(() => {
  for (const t of tmps) { try { rmSync(t, { recursive: true, force: true }); } catch { /* 容忍残留 */ } }
  tmps.length = 0;
  delete process.env.HARDESK_CREDENTIALS;
});

function stubVault(): void {
  const dir = mkdtempSync(path.join(tmpdir(), 'hardesk-mcp-oauth-'));
  tmps.push(dir);
  process.env.HARDESK_CREDENTIALS = path.join(dir, 'credentials.json');
}

describe('OAuth 流程（发现 → DCR → 授权码 + PKCE → 令牌）', () => {
  it('beginOAuth：两跳发现 + DCR + URL 带 PKCE(S256)/state/resource/scope/回调；同台服务器再发起作废上一轮', async () => {
    stubVault();
    const stub = await startStub();
    try {
      const first = await beginOAuth(stub.state.mcpUrl, { pendingKey: 'srv-1' });
      const url = new URL(first.url);
      expect(`${url.origin}${url.pathname}`).toBe(`${stub.state.origin}/authorize`);
      expect(url.searchParams.get('response_type')).toBe('code');
      expect(url.searchParams.get('client_id')).toBe('stub-client-1');
      expect(stub.state.dcrCount).toBe(1);
      expect(url.searchParams.get('code_challenge_method')).toBe('S256');
      expect(url.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43,128}$/);
      expect(url.searchParams.get('resource')).toBe(stub.state.mcpUrl);
      expect(url.searchParams.get('scope')).toBe('mcp:read');
      expect(url.searchParams.get('redirect_uri')).toContain('/api/mcp-oauth/callback');
      expect(url.searchParams.get('state')).toBe(first.state);

      // 同一台服务器再点「授权」：上一轮 pending 作废——旧 state 换不了令牌
      await beginOAuth(stub.state.mcpUrl, { pendingKey: 'srv-1' });
      await expect(finishOAuth(first.state, 'code-1')).rejects.toThrow(/授权会话不存在/);
      expect(stub.state.tokenRequests).toHaveLength(0);
    } finally {
      await stub.close();
    }
  }, 20_000);

  it('finishOAuth：令牌端点真验 PKCE 与 resource；令牌入池（重新授权同一条目）；返回值与掩码清单无原文', async () => {
    stubVault();
    const stub = await startStub();
    try {
      const first = await beginOAuth(stub.state.mcpUrl);
      const browser = await authorize(stub, first.url);
      expect(browser.state).toBe(first.state);
      expect(browser.redirectUrl).toBe(stub.state.authorizeRedirects[0]);
      const done = await finishOAuth(first.state, browser.code);
      expect(done.entryId).toMatch(/^oe-/);
      expect(done.serverUrl).toBe(stub.state.mcpUrl);
      expect(done.expiresAt).toBeTypeOf('string');
      expect(JSON.stringify(done)).not.toContain('at-');
      expect(stub.state.tokenFailures).toBe(0);
      const exchange = stub.state.tokenRequests[0]!;
      expect(exchange.grant_type).toBe('authorization_code');
      expect(exchange.client_id).toBe('stub-client-1');
      expect(exchange.resource).toBe(stub.state.mcpUrl);
      expect(exchange.code_verifier).toMatch(/^[A-Za-z0-9_-]{43,128}$/);

      const entry = oauthEntryForServer(stub.state.mcpUrl);
      expect(entry?.accessToken).toBe('at-1');
      expect(entry?.refreshToken).toBe('rt-1');
      expect(entry?.clientId).toBe('stub-client-1');

      // 挂进凭据组：掩码清单只有元数据，没有令牌
      const group = saveVaultGroup({ name: 'oauth 组', entries: [{ kind: 'oauth', id: done.entryId }] });
      const masked = listVaultGroupsMasked().find(g => g.id === group.id)!;
      const oauthEntry = masked.entries[0]!;
      expect(oauthEntry).toMatchObject({ kind: 'oauth', serverUrl: stub.state.mcpUrl, connected: true, expiresAt: done.expiresAt });
      expect(JSON.stringify(masked)).not.toContain('at-1');

      // 重新授权：同一条目原地换令牌（引用它的组自动拿到新令牌）
      const second = await beginOAuth(stub.state.mcpUrl);
      const again = await finishOAuth(second.state, (await authorize(stub, second.url)).code);
      expect(again.entryId).toBe(done.entryId);
      expect(oauthEntryForServer(stub.state.mcpUrl)?.accessToken).toBe('at-2');

      deleteVaultGroup(group.id);
      expect(oauthEntryForServer(stub.state.mcpUrl)).toBeDefined(); // 删组不删授权条目
    } finally {
      await stub.close();
    }
  }, 20_000);

  it('没有 OAuth 元数据的服务器：beginOAuth 人话报错，不半途而废', async () => {
    stubVault();
    const plain = createServer((req, res) => json(res, { error: 'nope' }, 404));
    await new Promise<void>(resolve => plain.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(plain.address() as { port: number }).port}`;
    try {
      await expect(beginOAuth(`${origin}/mcp`)).rejects.toThrow(/OAuth 元数据|授权服务器/);
    } finally {
      await new Promise<void>(resolve => plain.close(() => resolve()));
    }
  }, 20_000);
});

describe('凭据解析与运行面（resolveMcpHeaders / openMcpRun / probe / verify）', () => {
  it('resolveMcpHeaders：OAuth 条目带 Bearer 头；到期自动刷新；未完成授权给人话', async () => {
    stubVault();
    const stub = await startStub();
    const db: DB = await openDb(':memory:');
    const id = 'oauth-resolve';
    try {
      const started = await beginOAuth(stub.state.mcpUrl);
      const done = await finishOAuth(started.state, (await authorize(stub, started.url)).code);
      const group = saveVaultGroup({ name: '解析组', entries: [{ kind: 'oauth', id: done.entryId }] });
      await createMcpServer(db, { id, name: 'OAuth', url: stub.state.mcpUrl, enabled: true, auth: { type: 'group', group: group.id } });

      const fresh = await resolveMcpHeaders(db, id);
      expect(fresh).toEqual({ ok: true, headers: { Authorization: 'Bearer at-1' } });
      expect(stub.state.tokenRequests.filter(r => r.grant_type === 'refresh_token')).toHaveLength(0);

      // 拨到过期：resolve 先刷再带头（令牌端点收到 refresh_token grant，客户端 id 与旧 refresh 都带上）
      ageTokens();
      const refreshed = await resolveMcpHeaders(db, id);
      expect(refreshed).toEqual({ ok: true, headers: { Authorization: `Bearer ${stub.state.latest.access}` } });
      const refreshGrant = stub.state.tokenRequests.find(r => r.grant_type === 'refresh_token');
      expect(refreshGrant?.client_id).toBe('stub-client-1');
      expect(refreshGrant?.refresh_token).toBe('rt-1');

      // 另一台服务器没有自己的授权条目：auth 引同一个组但地址对不上 → 人话指路重新授权
      await createMcpServer(db, { id: 'oauth-mismatch', name: '换址', url: 'https://oauth-mismatch.invalid/mcp', enabled: true, auth: { type: 'group', group: group.id } });
      const mismatch = await resolveMcpHeaders(db, 'oauth-mismatch');
      expect(mismatch).toMatchObject({ ok: false, problem: /重新授权/ });
    } finally {
      await db.d.delete(db.t.mcp_server).where(eq(db.t.mcp_server.id, id));
      await db.d.delete(db.t.mcp_server).where(eq(db.t.mcp_server.id, 'oauth-mismatch'));
      await stub.close();
    }
  }, 20_000);

  it('openMcpRun：凭据头随调用发出；401 → 刷新 → 重试一次成功；台账 success', async () => {
    stubVault();
    const stub = await startStub();
    const db: DB = await openDb(':memory:');
    const id = 'oauth-run';
    try {
      const started = await beginOAuth(stub.state.mcpUrl);
      const done = await finishOAuth(started.state, (await authorize(stub, started.url)).code);
      const group = saveVaultGroup({ name: '运行组', entries: [{ kind: 'oauth', id: done.entryId }] });
      await createMcpServer(db, { id, name: '运行', url: stub.state.mcpUrl, enabled: true, auth: { type: 'group', group: group.id } });
      const [tool] = await discoverMcpServer(db, id);
      await approveMcpTool(db, id, { name: tool!.name, fingerprint: tool!.fingerprint, verifiedReadOnly: true }, 'test-admin');

      const before = stub.state.mcpAuthHeaders.length; // 发现那几次已带 Bearer at-1
      expect(stub.state.mcpAuthHeaders.slice(0, before).every(h => h === 'Bearer at-1')).toBe(true);

      // 只认旧令牌的窗口：at-1 被服务器拉黑 → 401 → 刷新出 at-2 → 重试成功
      stub.state.rejectAccessTokens.add('at-1');
      const events: unknown[] = [];
      const run = await openMcpRun(db, async () => [id], event => { events.push(event); });
      const result = await run.call(run.tools[0]!.name, {});
      expect(result).toBe('SAMPLE REPORT');
      const headers = stub.state.mcpAuthHeaders.slice(before);
      expect(headers[0]).toBe('Bearer at-1'); // 第一次尝试带着旧令牌
      expect(headers.filter(h => h === 'Bearer at-1')).toHaveLength(1); // 旧令牌只试一次（不拿旧令牌反复撞）
      expect(headers.slice(1).every(h => h === 'Bearer at-2')).toBe(true); // 重试后全是新令牌
      expect(stub.state.tokenRequests.filter(r => r.grant_type === 'refresh_token')).toHaveLength(1);
      expect(events).toContainEqual(expect.objectContaining({ connectionId: id, tool: 'read_report', outcome: 'success' }));
      expect(JSON.stringify(events)).not.toContain('at-2');
    } finally {
      await db.d.delete(db.t.mcp_server).where(eq(db.t.mcp_server.id, id));
      await stub.close();
    }
  }, 25_000);

  it('probeMcpServer / verifyMcpBeforeRun：可达+有效=ok；401 与不可达都是可执行人话', async () => {
    stubVault();
    const stub = await startStub();
    const db: DB = await openDb(':memory:');
    const id = 'oauth-verify';
    try {
      const started = await beginOAuth(stub.state.mcpUrl);
      const done = await finishOAuth(started.state, (await authorize(stub, started.url)).code);
      const group = saveVaultGroup({ name: '验证组', entries: [{ kind: 'oauth', id: done.entryId }] });
      await createMcpServer(db, { id, name: '验证', url: stub.state.mcpUrl, enabled: true, auth: { type: 'group', group: group.id } });

      expect(await probeMcpServer(stub.state.mcpUrl, { Authorization: 'Bearer at-1' })).toEqual({ ok: true });
      expect(await verifyMcpBeforeRun(db, [id])).toEqual({ ok: true });

      stub.state.rejectAccessTokens.add('at-1');
      const rejected = await probeMcpServer(stub.state.mcpUrl, { Authorization: 'Bearer at-1' });
      expect(rejected).toMatchObject({ ok: false, problem: /401/ });
      const text = problemsOf(await verifyMcpBeforeRun(db, [id])).join('\n');
      expect(text).toContain('验证');
      expect(text).toContain('401');
      expect(text).not.toContain('at-1');
    } finally {
      await db.d.delete(db.t.mcp_server).where(eq(db.t.mcp_server.id, id));
      await stub.close();
    }
  }, 20_000);
});

describe('tRPC 授权面（mcpOAuthStart / mcpOAuthStatus / vaultGroup*）', () => {
  const ADMIN: Viewer = { id: 'admin-1', name: 'admin-1', email: 'admin@example.test', isAdmin: true };
  const MEMBER: Viewer = { id: 'member-1', name: 'member-1', email: 'member@example.test', isAdmin: false };

  function identityOf(): Identity {
    return {
      ...makeIdentity(),
      viewer: async () => ADMIN,
      role: async () => 'member',
      require: async (viewer, action) => {
        if (!viewer) throw new IdentityError(401, '未登录');
        if (action === 'manage' && !viewer.isAdmin) throw new IdentityError(403, '权限不足');
        return viewer;
      },
    };
  }

  async function boot(db: DB) {
    const server = await createHardeskServer({
      db,
      cfg: { repoRoot: '/nonexistent', baseBranch: 'master', checks: [] },
      policy: { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 20000 },
      overrides: {},
      identity: identityOf(),
      arConfig: () => readyArConfig(),
    } as any);
    const router = testAppRouterOf(server);
    if (!router) throw new Error('测试环境应把 appRouter 挂在 server 上');
    return { admin: router.createCaller({ viewer: ADMIN }), member: router.createCaller({ viewer: MEMBER }) };
  }

  it('权限闸：清单 read 放行成员；保存/删除/授权 manage 只放管理员；授权流程走通（start → 回调 → status connected）', async () => {
    stubVault();
    setKey('TRPC_KEY', 'trpc-value-000');
    const stub = await startStub();
    const db: DB = await openDb(':memory:');
    const id = 'oauth-trpc';
    try {
      const { admin, member } = await boot(db);
      await createMcpServer(db, { id, name: '授权流程', url: stub.state.mcpUrl, enabled: true });

      // 清单（read）：成员可读；写（manage）：成员 403
      expect(await member.vaultGroupsList({})).toEqual({ groups: [] });
      await expect(member.vaultGroupSave({ name: '越权组', entries: [] })).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(member.mcpOAuthStart({ serverId: id })).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(member.vaultGroupDelete({ id: 'cg-nothing' })).rejects.toMatchObject({ code: 'FORBIDDEN' });

      // 管理员发起授权：服务端立好 OAuth 条目与凭据组、把 auth 指过去，返回授权页地址
      const started = await admin.mcpOAuthStart({ serverId: id });
      expect(new URL(started.url).pathname).toBe('/authorize');
      const groupsAfterStart = await admin.vaultGroupsList({});
      expect(groupsAfterStart.groups).toHaveLength(1);
      expect(groupsAfterStart.groups[0]!.entries[0]).toMatchObject({ kind: 'oauth', serverUrl: stub.state.mcpUrl, connected: false });
      const listed = await admin.mcp({});
      expect(listed.servers[0]!.auth).toEqual({ type: 'group', group: groupsAfterStart.groups[0]!.id });

      // 授权未完成时 status：待授权
      const pendingStatus = await admin.mcpOAuthStatus({ serverId: id });
      expect(pendingStatus).toEqual({ connected: false, expiresAt: null });

      // 浏览器带回 code：finishOAuth 落库 → status 轮到 connected + 到期
      const browser = await authorize(stub, started.url);
      await finishOAuth(browser.state, browser.code);
      const connected = await admin.mcpOAuthStatus({ serverId: id });
      expect(connected.connected).toBe(true);
      expect(connected.expiresAt).toBeTypeOf('string');

      // 管理员保存（掩码回包）/未知 key 400/删除与 404
      const group = await admin.vaultGroupSave({ name: 'tRPC 组', entries: [{ kind: 'key', keyName: 'TRPC_KEY' }] });
      expect(group.group.entries).toEqual([{ id: expect.any(String), kind: 'key', keyName: 'TRPC_KEY', header: 'Authorization', scheme: 'Bearer' }]);
      expect(JSON.stringify(group)).not.toContain('trpc-value-000');
      await expect(admin.vaultGroupSave({ id: group.group.id, name: 'tRPC 组', entries: [{ kind: 'key', keyName: 'NO_SUCH_KEY' }] }))
        .rejects.toMatchObject({ code: 'BAD_REQUEST', message: /保险箱里没有 key/ });
      expect(await admin.vaultGroupDelete({ id: group.group.id })).toEqual({ ok: true });
      await expect(admin.vaultGroupDelete({ id: 'cg-nothing' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    } finally {
      await db.d.delete(db.t.mcp_server).where(eq(db.t.mcp_server.id, id));
      await stub.close();
    }
  }, 30_000);
});

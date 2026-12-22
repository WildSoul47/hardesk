// 通用 HTTP 渠道端到端（2026-12-22 丁档）：登记校验、入站令牌、会话按范围复用、25 秒窗口与出站投递、
// 要人处理失败、删渠道不删会话且机密清掉、接口权限（成员能读不能存）。
// 执行器注入假的（setChannelRound），不依赖真模型；出站对着本机桩服务器。
import { describe, it, expect, afterEach, afterAll, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb } from '../db.js';
import { shutdownPool } from '../db/pg.js';
import { createTestServer, callerOf, rest } from './serve-fixture.js';
import { readyArConfig } from './ar-config-fixture.js';
import { createHardeskServer, type ServeOpts } from '../serve.js';
import { makeIdentity, type Identity, type Viewer } from '../auth.js';
import { resolveKey } from '../credentials.js';
import {
  INBOUND_WAIT_MS, channelDelete, setChannelRound, setChannelWaitMs,
} from '../channels.js';
import { channelVaultKey } from '../channels/index.js';
import { emitSessionEvent, pendingUserEvents, claimUserEvent, setSessionStatus } from '../sessions.js';
import { getLibraryAgent } from '../agents-library.js';
import type { DbHandle } from '../db/pg.js';
import type { ProjectRunContext } from '../session-runs.js';
import type { AgentDefinition } from '../../shared/schemas/agentDef.js';

const tmps: string[] = [];
const servers: Server[] = [];
const stubs: Server[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  setChannelRound(null);
  setChannelWaitMs(INBOUND_WAIT_MS);
  for (const t of tmps.splice(0)) rmSync(t, { recursive: true, force: true });
});
afterAll(async () => {
  for (const s of [...servers, ...stubs]) { s.closeAllConnections?.(); s.close(); }
  await shutdownPool();
});

const tmp = (prefix: string) => { const dir = mkdtempSync(path.join(tmpdir(), prefix)); tmps.push(dir); return dir; };
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** 一份最小合法的 Agent 定义（写进项目 agents/ 库，渠道钉它的版本） */
function agentOf(id = 'docent'): AgentDefinition {
  return { id, version: 1, name: '讲解员', description: '', metadata: {}, model: { id: 'm' }, harness: 'pi', mode: 'ask', tools: [], system: '你用一句话回答。', skills: [], memory: [], limits: {} } as unknown as AgentDefinition;
}

interface OutboundHit { path: string; headers: Record<string, string>; body: any }
/** 出站桩：收 POST、记请求、回 200 */
async function outboundStub(status = 200): Promise<{ url: string; hits: OutboundHit[]; close: () => void }> {
  const hits: OutboundHit[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    hits.push({ path: req.url ?? '', headers: req.headers as Record<string, string>, body: JSON.parse(body || 'null') });
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end('{}');
  });
  stubs.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}/hook`, hits, close: () => server.close() };
}

/** 一套渠道测试环境：临时仓（agents/ 里有一份 docent）、保险箱指到临时文件、隔离库、起好的服务器 */
async function boot(): Promise<{ db: DbHandle; repo: string; base: string; c: ReturnType<typeof callerOf>; ctx: ProjectRunContext }> {
  const repo = tmp('hardesk-channel-http-');
  mkdirSync(path.join(repo, 'agents'), { recursive: true });
  writeFileSync(path.join(repo, 'hardesk.json'), JSON.stringify({ commands: [] }));
  writeFileSync(path.join(repo, 'agents', 'docent.json'), JSON.stringify(agentOf()));
  vi.stubEnv('HARDESK_CREDENTIALS', path.join(tmp('hardesk-channel-vault-'), 'credentials.json'));
  const db = await openDb(':memory:');
  const server = await createTestServer({ db, cfg: { repoRoot: repo, baseBranch: 'master', checks: [] }, policy: { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 20000 } } as never);
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { db, repo, base, c: callerOf(server), ctx: { db, repoRoot: repo } };
}

/** 建一个 http 渠道（走 tRPC，快）：给 outboundUrl 就配出站；回保险箱里的令牌（生成的一次性令牌也行） */
async function saveHttpChannel(c: ReturnType<typeof callerOf>, opts: { outboundUrl?: string; token?: string; name?: string } = {}) {
  const result = await rest(c.channelSave({
    kind: 'http',
    name: opts.name ?? '通用渠道',
    agent: { id: 'docent' },
    config: opts.outboundUrl ? { outboundUrl: opts.outboundUrl } : {},
    secrets: opts.token ? { token: opts.token } : {},
  }));
  expect(result.status).toBe(200);
  const body = await result.json() as { channel: { id: string }; secrets?: { token?: string } };
  const token = opts.token ?? body.secrets?.token ?? '';
  expect(token).not.toBe('');
  return { id: body.channel.id, token };
}

/** 假一轮：置 running → 按行为给结局 → 回 idle（带停止原因），末尾把悬着的人发事件认领掉（生产由读表送达后标），
 *  与真一轮同一条状态链 */
function fakeRound(db: DbHandle, behavior: () => { reply?: string; reason?: string }) {
  return async (_ctx: ProjectRunContext, session: { id: string }) => {
    await setSessionStatus(db, session.id, 'running');
    const out = behavior();
    if (out.reply !== undefined) await emitSessionEvent(db, session.id, 'agent.message', { text: out.reply, delta: false });
    for (const e of await pendingUserEvents(db, session.id)) await claimUserEvent(db, e.id);
    await setSessionStatus(db, session.id, 'idle', { type: out.reason ? 'requires_action' : 'end_turn' });
    return out.reply !== undefined && !out.reason
      ? { reply: out.reply, failed: false }
      : { reply: null, failed: true, reason: out.reason ?? '要人处理' };
  };
}

const inbound = (base: string, id: string, body: unknown, token?: string) =>
  fetch(`${base}/api/channels/${id}/inbound`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { 'x-hardesk-channel-token': token } : {}) },
    body: JSON.stringify(body),
  });
const jsonOf = async (res: Response) => await res.json() as Record<string, unknown>;

describe('渠道登记（channelSave）', () => {
  it('校验：缺必填配置/机密给 400 人话；Agent 不存在 404；编辑不换类型', async () => {
    const { c } = await boot();
    const failOf = async (call: Promise<unknown>, status: number, contains: string) => {
      const r = await rest(call);
      expect(r.status, contains).toBe(status);
      expect(((await r.json()) as { error: string }).error, contains).toContain(contains);
    };
    await failOf(c.channelSave({ kind: 'feishu', name: '飞书', agent: { id: 'docent' }, config: {}, secrets: { appSecret: 's' } }), 400, '缺配置「appId」');
    await failOf(c.channelSave({ kind: 'feishu', name: '飞书', agent: { id: 'docent' }, config: { appId: 'cli_x' }, secrets: {} }), 400, '缺机密：appSecret');
    await failOf(c.channelSave({ kind: 'dingtalk', name: '钉钉', agent: { id: 'docent' }, config: { appKey: 'k' }, secrets: { appSecret: 's' } }), 400, '缺配置「robotCode」');
    await failOf(c.channelSave({ kind: 'wecom', name: '企微', agent: { id: 'docent' }, config: { corpId: 'c', agentId: '1' }, secrets: { token: 't' } }), 400, '缺机密：encodingAesKey');
    await failOf(c.channelSave({ kind: 'http', name: 'x', agent: { id: 'ghost' }, config: {}, secrets: { token: 't' } }), 404, 'ghost');
    const first = await rest(c.channelSave({ kind: 'http', name: '通用', agent: { id: 'docent' }, config: {}, secrets: { token: 't1' } }));
    const id = ((await first.json()) as { channel: { id: string } }).channel.id;
    await failOf(c.channelSave({ id, kind: 'feishu', name: '通用', agent: { id: 'docent' }, config: { appId: 'cli' }, secrets: { appSecret: 's' } }), 400, '编辑不换渠道类型');
  });

  it('http 新建没给令牌就生成且回包只给这一次；清单不回机密、只回 hasSecrets；编辑留空＝保留', async () => {
    const { c } = await boot();
    const created = await rest(c.channelSave({ kind: 'http', name: '通用', agent: { id: 'docent' }, config: {}, secrets: {} }));
    expect(created.status).toBe(200);
    const body = await created.json() as { channel: { id: string }; secrets?: { token?: string } };
    const id = body.channel.id;
    expect(body.secrets?.token).toMatch(/^chk-/); // 只此一次
    const list = await c.channelsList({});
    const item = list.channels.find(x => x.id === id)!;
    expect(item.hasSecrets).toBe(true);
    expect(JSON.stringify(item)).not.toContain(body.secrets!.token!); // 清单不回机密
    // 编辑（留空机密）：不回 token，且保险箱里还是那一个；入站地址按 kind 给相对路径
    const edited = await rest(c.channelSave({ id, kind: 'http', name: '改名', agent: { id: 'docent' }, config: {}, secrets: {} }));
    expect(edited.status).toBe(200);
    expect((await edited.json() as { secrets?: unknown }).secrets).toBeUndefined();
    expect(resolveKey(channelVaultKey(id, 'token'))).toBe(body.secrets!.token);
    const after = (await c.channelsList({})).channels.find(x => x.id === id)!;
    expect(after.name).toBe('改名');
    expect(after.inboundPaths).toEqual({ http: '/inbound' });
    expect(after.agent).toEqual({ id: 'docent', version: 1, name: '讲解员' });
  });

  it('编辑显式给版本才改绑；不给就保持原版本与快照（发布新版不影响已接入的渠道）', async () => {
    const { c, db, repo } = await boot();
    const saved = await rest(c.channelSave({ kind: 'http', name: '通用', agent: { id: 'docent' }, config: {}, secrets: { token: 't' } }));
    const id = ((await saved.json()) as { channel: { id: string } }).channel.id;
    // 出第二版：改 system 写回文件并经库读取记版（真实路径是库 API 保存，测试直写文件后读一次对账）
    writeFileSync(path.join(repo, 'agents', 'docent.json'), JSON.stringify({ ...agentOf(), version: 2, system: '二版' }));
    await getLibraryAgent(repo, db, 'docent');
    expect(((await c.channelsList({})).channels.find(x => x.id === id))!.agent.version).toBe(1); // 没显式给＝保持
    await rest(c.channelSave({ id, kind: 'http', name: '通用', agent: { id: 'docent', version: 2 }, config: {}, secrets: {} }));
    expect(((await c.channelsList({})).channels.find(x => x.id === id))!.agent.version).toBe(2);
    // Agent 已归档：不能再被渠道引用
    await rest(c.agentsArchive({ id: 'docent' }));
    await (async () => {
      const r = await rest(c.channelSave({ kind: 'http', name: '新渠道', agent: { id: 'docent' }, config: {}, secrets: { token: 't' } }));
      expect(r.status).toBe(409);
      expect(((await r.json()) as { error: string }).error).toContain('已归档');
    })();
  });
});

describe('通用 HTTP 入站', () => {
  it('令牌对才处理：对→replied；错/缺→401；渠道停用→409；id 不存在→404；坏入参→400', async () => {
    const { base, c, db } = await boot();
    const { id, token } = await saveHttpChannel(c, { token: 'sekret' });
    setChannelRound(fakeRound(db, () => ({ reply: '回复A' })));
    setChannelWaitMs(3000);
    const good = await inbound(base, id, { conversation: 'u1', user: { id: 'u1', name: '张三' }, text: '你好', messageId: 'm1' }, token);
    expect(good.status).toBe(200);
    expect(await jsonOf(good)).toEqual({ status: 'replied', sessionId: expect.any(String), reply: '回复A' });
    expect((await inbound(base, id, { conversation: 'u1', user: { id: 'u1' }, text: 'x' }, 'wrong')).status).toBe(401);
    expect((await inbound(base, id, { conversation: 'u1', user: { id: 'u1' }, text: 'x' })).status).toBe(401);
    await c.channelSetStatus({ id, status: 'disabled' });
    const disabled = await inbound(base, id, { conversation: 'u1', user: { id: 'u1' }, text: 'x' }, token);
    expect(disabled.status).toBe(409);
    expect((await jsonOf(disabled)).error).toContain('已停用');
    expect((await inbound(base, 'no-such', { conversation: 'u', user: { id: 'u' }, text: 'x' }, token)).status).toBe(404);
    await c.channelSetStatus({ id, status: 'active' });
    expect((await inbound(base, id, { user: { id: 'u1' }, text: 'x' }, token)).status).toBe(400);
    expect((await inbound(base, id, { conversation: 'u1', user: { id: 'u1' }, text: '' }, token)).status).toBe(400);
  });

  it('同一范围复用同一会话，两个人是两个会话；会话元数据带渠道与范围、标题写渠道名', async () => {
    const { base, c, db } = await boot();
    const { id, token } = await saveHttpChannel(c, { token: 't' });
    setChannelRound(fakeRound(db, () => ({ reply: '答' })));
    setChannelWaitMs(3000);
    const r1 = await jsonOf(await inbound(base, id, { conversation: 'u1', user: { id: 'u1' }, text: '一' }, token)) as { sessionId: string };
    const r2 = await jsonOf(await inbound(base, id, { conversation: 'u1', user: { id: 'u1' }, text: '二' }, token)) as { sessionId: string };
    const other = await jsonOf(await inbound(base, id, { conversation: 'u2', user: { id: 'u2' }, text: '三' }, token)) as { sessionId: string };
    expect(r2.sessionId).toBe(r1.sessionId);
    expect(other.sessionId).not.toBe(r1.sessionId);
    const s = db.t.sessions;
    const [row] = await db.d.select().from(s);
    expect(row!.metadata).toMatchObject({ channel: { id, kind: 'http', conversation: 'u1', userId: 'u1' } });
    expect(row!.title).toContain('通用渠道');
    expect(row!.snapshot).toMatchObject({ agent: { id: 'docent', version: 1 } });
    const sessions = (await c.channelSessions({ id })).sessions;
    expect(sessions.map(x => x.scope)).toEqual(['u2', 'u1']); // 新的在前
    expect(sessions[1]!.lastReply).toBe('答');
    expect(sessions[1]!.status).toBe('idle');
  });

  it('正在跑时来的消息按追加指令复用当前会话，两条都被消费', async () => {
    const { base, c, db } = await boot();
    const { id, token } = await saveHttpChannel(c, { token: 't' });
    let round: Promise<void> | null = null;
    setChannelRound(async (_ctx, session) => {
      await setSessionStatus(db, session.id, 'running');
      if (!round) {
        round = (async () => {
          await sleep(400); // 第一轮拖一会儿，让第二条撞上「正在跑」
          await emitSessionEvent(db, session.id, 'agent.message', { text: '一并回答', delta: false });
          for (const e of await pendingUserEvents(db, session.id)) await claimUserEvent(db, e.id); // 追加指令送达后标
          await setSessionStatus(db, session.id, 'idle', { type: 'end_turn' });
        })();
      }
      await round;
      return { reply: '一并回答', failed: false };
    });
    setChannelWaitMs(5000);
    const p1 = inbound(base, id, { conversation: 'u1', user: { id: 'u1' }, text: '一' }, token);
    await sleep(50);
    const p2 = inbound(base, id, { conversation: 'u1', user: { id: 'u1' }, text: '二' }, token);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(((await jsonOf(r1)) as { sessionId: string }).sessionId).toBe(((await jsonOf(r2)) as { sessionId: string }).sessionId);
    const sessions = (await c.channelSessions({ id })).sessions;
    expect(await pendingUserEvents(db, sessions[0]!.id)).toEqual([]);
    expect(sessions).toHaveLength(1); // 复用：没有开第二个会话
  });

  it('窗口内没答完回 running，最终回复稍后 POST 到 outboundUrl（带令牌头与 messageId）', async () => {
    const out = await outboundStub();
    try {
      const { base, c } = await boot();
      const { id, token } = await saveHttpChannel(c, { token: 't', outboundUrl: out.url });
      setChannelRound(async () => {
        await sleep(600);
        return { reply: '迟到回复', failed: false };
      });
      setChannelWaitMs(200);
      const res = await inbound(base, id, { conversation: 'u1', user: { id: 'u1' }, text: '慢问', messageId: 'mm-9' }, token);
      expect(await jsonOf(res)).toEqual({ status: 'running', sessionId: expect.any(String) });
      await sleep(1200);
      expect(out.hits).toHaveLength(1);
      expect(out.hits[0]).toMatchObject({ headers: { 'x-hardesk-channel-token': 't' } });
      expect(out.hits[0].body).toEqual({ conversation: 'u1', text: '迟到回复', sessionId: expect.any(String), messageId: 'mm-9' });
    } finally {
      out.close();
    }
  });

  it('Agent 要人处理：回 failed 与原因，会话回 idle 带 requires_action', async () => {
    const { base, c, db } = await boot();
    const { id, token } = await saveHttpChannel(c, { token: 't' });
    setChannelRound(fakeRound(db, () => ({ reason: '要人处理：要不要删掉旧分支？' })));
    setChannelWaitMs(3000);
    const body = await jsonOf(await inbound(base, id, { conversation: 'u1', user: { id: 'u1' }, text: '问' }, token));
    expect(body.status).toBe('failed');
    expect(body.reason).toContain('要人处理');
    const s = db.t.sessions;
    const [row] = await db.d.select().from(s);
    expect(row).toMatchObject({ status: 'idle', stop_reason: { type: 'requires_action' } });
  });

  it('删渠道：机密清掉、会话仍在', async () => {
    const { base, c, db } = await boot();
    const { id, token } = await saveHttpChannel(c, { token: 't' });
    setChannelRound(fakeRound(db, () => ({ reply: '答' })));
    setChannelWaitMs(3000);
    await inbound(base, id, { conversation: 'u1', user: { id: 'u1' }, text: '一' }, token);
    expect(resolveKey(channelVaultKey(id, 'token'))).toBe('t');
    await c.channelDelete({ id });
    expect(resolveKey(channelVaultKey(id, 'token'))).toBeUndefined();
    const rows = await db.d.select().from(db.t.sessions);
    expect(rows).toHaveLength(1); // 会话不删
    expect((rows[0]!.metadata as { channel?: { id?: string } }).channel?.id).toBe(id);
  });
});

describe('渠道接口权限', () => {
  it('成员能读不能存（403）；匿名 401', async () => {
    const repo = tmp('hardesk-channel-perm-');
    mkdirSync(path.join(repo, 'agents'), { recursive: true });
    writeFileSync(path.join(repo, 'hardesk.json'), JSON.stringify({ commands: [] }));
    writeFileSync(path.join(repo, 'agents', 'docent.json'), JSON.stringify(agentOf()));
    vi.stubEnv('HARDESK_CREDENTIALS', path.join(tmp('hardesk-channel-vault-'), 'credentials.json'));
    // 真闸形状的身份：成员（isAdmin=false、项目域有 read）可读不可存——require 语义照 auth.ts requireAccess 模拟
    const member: Viewer = { id: 'member-1', name: 'member', email: 'm@example.test', isAdmin: false };
    const admin: Viewer = { id: 'admin-1', name: 'admin', email: 'a@example.test', isAdmin: true };
    const identity: Identity = {
      ...makeIdentity({ secret: 'fake-test-only-channel-session-secret' }),
      viewer: async () => admin,
      require: async (user, action, schema) => {
        if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
        if (action === 'session' || (action === 'manage' && user.isAdmin)) return user;
        if (schema && (action === 'read' || action === 'file' || action === 'approve') && user.id === 'member-1') return user;
        throw Object.assign(new Error('权限不足'), { status: 403 });
      },
    };
    const db = await openDb(':memory:');
    const opts: ServeOpts = { db, cfg: { repoRoot: repo, baseBranch: 'master', checks: [] }, identity, arConfig: () => readyArConfig() } as never;
    const server = await createHardeskServer(opts); // NODE_ENV=test 允许注入 identity
    servers.push(server);
    expect((await rest(callerOf(server, member).channelsList({}))).status).toBe(200);
    expect((await rest(callerOf(server, member).channelSave({ kind: 'http', name: 'x', agent: { id: 'docent' }, config: {}, secrets: { token: 't' } }))).status).toBe(403);
    expect((await rest(callerOf(server, member).channelDelete({ id: 'whatever' }))).status).toBe(403);
    expect((await rest(callerOf(server, member).channelTest({ id: 'x', conversation: 'c', text: 't' }))).status).toBe(403);
    expect((await rest(callerOf(server, null).channelsList({}))).status).toBe(401);
  });
});

describe('渠道测试消息（channelTest）', () => {
  it('http 没配 outboundUrl → 400 人话；配了就 POST 到出站地址', async () => {
    const out = await outboundStub();
    try {
      const { c } = await boot();
      const missing = await rest(c.channelTest({ id: 'missing', conversation: 'u1', text: 'hi' }));
      expect(missing.status).toBe(404);
      const { id } = await saveHttpChannel(c, { token: 't' });
      const without = await rest(c.channelTest({ id, conversation: 'u1', text: 'hi' }));
      expect(without.status).toBe(400);
      expect(((await without.json()) as { error: string }).error).toContain('outboundUrl');
      const { id: withOut } = await saveHttpChannel(c, { token: 't', outboundUrl: out.url, name: '有出口' });
      expect((await rest(c.channelTest({ id: withOut, conversation: 'u1', text: '测试一条' }))).status).toBe(200);
      expect(out.hits).toHaveLength(1);
      expect(out.hits[0].body).toMatchObject({ conversation: 'u1', text: '测试一条' });
    } finally {
      out.close();
    }
  });

  it('同名渠道各存各的机密；删除不存在的渠道给 404 人话', async () => {
    const { c } = await boot();
    const a = await saveHttpChannel(c, { token: 't1', name: '同' });
    const b = await saveHttpChannel(c, { token: 't2', name: '同' });
    expect(a.id).not.toBe(b.id);
    expect(resolveKey(channelVaultKey(a.id, 'token'))).toBe('t1');
    expect(resolveKey(channelVaultKey(b.id, 'token'))).toBe('t2');
    const r = await rest(c.channelDelete({ id: 'nope' }));
    expect(r.status).toBe(404);
    expect(((await r.json()) as { error: string }).error).toContain('nope');
    void channelDelete; // 服务层直调的口由上面各用例覆盖
  });
});

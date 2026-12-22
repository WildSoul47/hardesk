// 飞书／企业微信／钉钉适配器（2026-12-22 丁档）：验签通过与否、加解密往返（同一套方案加密）、
// url_verification／URL 校验各回什么、出口对桩服务器核对 token 请求与发消息请求的形状。
// 不调真平台：API 基地址用 HARDESK_CHANNEL_<KIND>_BASE 指到本机桩；执行器注入假的。
import { describe, it, expect, afterEach, afterAll, vi } from 'vitest';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb } from '../db.js';
import { shutdownPool } from '../db/pg.js';
import { createTestServer, callerOf, rest } from './serve-fixture.js';
import { clearTokenCache } from '../channels/types.js';
import {
  constEq, dingtalkSign, dingtalkTimestampFresh, feishuDecrypt, feishuEncrypt, feishuSign,
  wecomAesKey, wecomDecrypt, wecomEncrypt, wecomSignature,
} from '../channels/crypto.js';
import { setChannelRound, setChannelWaitMs, INBOUND_WAIT_MS } from '../channels.js';
import { emitSessionEvent, pendingUserEvents, claimUserEvent, setSessionStatus } from '../sessions.js';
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
  clearTokenCache();
  for (const t of tmps.splice(0)) rmSync(t, { recursive: true, force: true });
});
afterAll(async () => {
  for (const s of [...servers, ...stubs]) { s.closeAllConnections?.(); s.close(); }
  await shutdownPool();
});

const tmp = (prefix: string) => { const dir = mkdtempSync(path.join(tmpdir(), prefix)); tmps.push(dir); return dir; };
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function agentOf(id = 'docent'): AgentDefinition {
  return { id, version: 1, name: '讲解员', description: '', metadata: {}, model: { id: 'm' }, harness: 'pi', mode: 'ask', tools: [], system: '', skills: [], memory: [], limits: {} } as unknown as AgentDefinition;
}

/** 假一轮（与真一轮同一条状态链：running → 完整回复 → idle） */
function fakeRound(db: DbHandle, reply: string) {
  return async (_ctx: ProjectRunContext, session: { id: string }) => {
    await setSessionStatus(db, session.id, 'running');
    await emitSessionEvent(db, session.id, 'agent.message', { text: reply, delta: false });
    for (const e of await pendingUserEvents(db, session.id)) await claimUserEvent(db, e.id);
    await setSessionStatus(db, session.id, 'idle', { type: 'end_turn' });
    return { reply, failed: false };
  };
}

interface Hit { method: string; path: string; query: URLSearchParams; headers: Record<string, string>; body: any; raw: string }
/** 平台 API 桩：记录每个请求；默认回 200 {}，handler 可按请求定制回包 */
async function stubApi(handler?: (hit: Hit, res: ServerResponse) => void): Promise<{ url: string; hits: Hit[]; waitHit: (n: number) => Promise<void>; close: () => void }> {
  const hits: Hit[] = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url ?? '/', 'http://stub');
    let body: any = null;
    try { body = raw ? JSON.parse(raw) : null; } catch { body = raw; }
    const hit: Hit = { method: req.method ?? '', path: url.pathname, query: url.searchParams, headers: req.headers as Record<string, string>, body, raw };
    hits.push(hit);
    if (handler) { handler(hit, res); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  stubs.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    hits,
    waitHit: async (n: number) => {
      for (let i = 0; i < 300 && hits.length < n; i++) await sleep(50);
      expect(hits.length, `等第 ${n} 个请求`).toBeGreaterThanOrEqual(n);
    },
    close: () => server.close(),
  };
}

/** 起一套环境（隔离库＋临时仓＋临时保险箱＋服务器）；channelSave 走 tRPC */
async function boot() {
  const repo = tmp('hardesk-channel-plat-');
  mkdirSync(path.join(repo, 'agents'), { recursive: true });
  writeFileSync(path.join(repo, 'hardesk.json'), JSON.stringify({ commands: [] }));
  writeFileSync(path.join(repo, 'agents', 'docent.json'), JSON.stringify(agentOf()));
  vi.stubEnv('HARDESK_CREDENTIALS', path.join(tmp('hardesk-channel-vault-'), 'credentials.json'));
  const db = await openDb(':memory:');
  const server = await createTestServer({ db, cfg: { repoRoot: repo, baseBranch: 'master', checks: [] }, policy: { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 20000 } } as never);
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const c = callerOf(server);
  const ctx: ProjectRunContext = { db, repoRoot: repo };
  const save = async (kind: 'feishu' | 'wecom' | 'dingtalk', config: Record<string, string>, secrets: Record<string, string>) => {
    const r = await rest(c.channelSave({ kind, name: `${kind}-渠道`, agent: { id: 'docent' }, config, secrets }));
    expect(r.status).toBe(200);
    return ((await r.json()) as { channel: { id: string } }).channel.id;
  };
  return { db, base, c, ctx, save };
}

const ALPHANUM = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const encodingAesKey = Array.from({ length: 43 }, (_, i) => ALPHANUM[i % ALPHANUM.length]).join('');

// —— 飞书 ————————————————————————————————————————————————————————

describe('飞书', () => {
  it('加解密往返与验签（同套方案加密的能解回；签名对得上、换时间戳/换 key 对不上）', () => {
    expect(feishuDecrypt('k1', feishuEncrypt('k1', '{"text":"你好"}'))).toBe('{"text":"你好"}');
    const sig = feishuSign('111', 'nonce', 'key', '{"a":1}');
    expect(constEq(sig, feishuSign('111', 'nonce', 'key', '{"a":1}'))).toBe(true);
    expect(constEq(sig, feishuSign('222', 'nonce', 'key', '{"a":1}'))).toBe(false);
    expect(constEq(sig, feishuSign('111', 'nonce', 'key2', '{"a":1}'))).toBe(false);
  });

  it('url_verification：明文原样回 challenge；配了 Encrypt Key 先验签解密、challenge 加密回显', async () => {
    const { base, save } = await boot();
    const plain = await save('feishu', { appId: 'cli_a' }, { appSecret: 's1' });
    const res = await fetch(`${base}/api/channels/${plain}/feishu`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ challenge: 'abc123', type: 'url_verification', token: 'x' }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ challenge: 'abc123' });
    // 加密渠道
    const enc = await save('feishu', { appId: 'cli_b' }, { appSecret: 's2', encryptKey: 'ek1' });
    const payload = JSON.stringify({ challenge: 'zzz', type: 'url_verification' });
    const body = JSON.stringify({ encrypt: feishuEncrypt('ek1', payload) });
    const headers = { 'content-type': 'application/json', 'x-lark-request-timestamp': '111', 'x-lark-request-nonce': 'nn', 'x-lark-signature': feishuSign('111', 'nn', 'ek1', body) };
    const ok = await fetch(`${base}/api/channels/${enc}/feishu`, { method: 'POST', headers, body });
    const back = await ok.json() as { challenge: string };
    expect(feishuDecrypt('ek1', back.challenge)).toBe('zzz'); // 加密回显
    const badSig = await fetch(`${base}/api/channels/${enc}/feishu`, { method: 'POST', headers: { ...headers, 'x-lark-signature': 'nope' }, body });
    expect(badSig.status).toBe(401);
    // 错的 Encrypt Key：验签按渠道里配的 key 算——外部用别的 key 发，签名对不上 → 401
    const otherBody = JSON.stringify({ encrypt: feishuEncrypt('wrong', payload) });
    const wrongKey = await fetch(`${base}/api/channels/${enc}/feishu`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-lark-request-timestamp': '111', 'x-lark-request-nonce': 'nn', 'x-lark-signature': feishuSign('111', 'nn', 'wrong', otherBody) },
      body: otherBody,
    });
    expect(wrongKey.status).toBe(401);
  });

  it('事件：验签解密取文本（@占位符剥掉）；回复经出口发回——token 请求与发消息请求形状、私聊 open_id／群 chat_id', async () => {
    const api = await stubApi((hit, res) => {
      if (hit.path === '/open-apis/auth/v3/tenant_access_token/internal') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 0, tenant_access_token: 'tk-1', expire: 7200 }));
        return;
      }
      if (hit.path === '/open-apis/im/v1/messages') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 0, data: { message_id: 'om_1' } }));
        return;
      }
      res.writeHead(200); res.end('{}');
    });
    try {
      vi.stubEnv('HARDESK_CHANNEL_FEISHU_BASE', api.url);
      const { base, db, save } = await boot();
      const id = await save('feishu', { appId: 'cli_x' }, { appSecret: 'sec', encryptKey: 'ek2', verificationToken: 'vt' });
      setChannelRound(fakeRound(db, '飞书答'));
      setChannelWaitMs(3000);
      const post = (event: unknown) => {
        const body = JSON.stringify({ encrypt: feishuEncrypt('ek2', JSON.stringify(event)) });
        return fetch(`${base}/api/channels/${id}/feishu`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-lark-request-timestamp': '111', 'x-lark-request-nonce': 'nn',
            'x-lark-signature': feishuSign('111', 'nn', 'ek2', body),
          },
          body,
        });
      };
      const eventOf = (chatType: string, text: string) => ({
        schema: '2.0',
        header: { event_id: 'e1', event_type: 'im.message.receive_v1', token: 'vt' },
        event: { sender: { sender_id: { open_id: 'ou_1' } }, message: { chat_type: chatType, chat_id: 'oc_9', message_type: 'text', message_id: 'om_1', content: JSON.stringify({ text }) } },
      });
      const p2p = await post(eventOf('p2p', '你好'));
      expect(p2p.status).toBe(200); // 平台回调立即应答
      await api.waitHit(2); // token + 发消息
      expect(api.hits[0]).toMatchObject({ method: 'POST', path: '/open-apis/auth/v3/tenant_access_token/internal' });
      expect(api.hits[0].body).toEqual({ app_id: 'cli_x', app_secret: 'sec' });
      expect(api.hits[1]).toMatchObject({ method: 'POST', path: '/open-apis/im/v1/messages' });
      expect(api.hits[1].query.get('receive_id_type')).toBe('open_id');
      expect(api.hits[1].headers.authorization).toBe('Bearer tk-1');
      expect(api.hits[1].body).toEqual({ receive_id: 'ou_1', msg_type: 'text', content: JSON.stringify({ text: '飞书答' }) });
      // 群消息：@ 占位符剥掉，回复按 chat_id 发（token 已缓存，不再请求）
      await post(eventOf('group', '@_user_1 帮我看看'));
      await api.waitHit(3);
      expect(api.hits).toHaveLength(3);
      expect(api.hits[2]!.query.get('receive_id_type')).toBe('chat_id');
      expect(api.hits[2]!.body).toEqual({ receive_id: 'oc_9', msg_type: 'text', content: JSON.stringify({ text: '飞书答' }) });
      // Verification Token 不对 → 401
      const tampered = { ...eventOf('p2p', 'x'), header: { event_id: 'e2', event_type: 'im.message.receive_v1', token: 'wrong' } };
      expect((await post(tampered)).status).toBe(401);
    } finally {
      api.close();
    }
  });
});

// —— 企业微信 ——————————————————————————————————————————————————————

describe('企业微信', () => {
  const corpId = 'corp999';
  const aesKey = wecomAesKey(encodingAesKey);

  it('AES-256-CBC 往返：msg/receiveid 原样解回（IV＝密钥前 16 字节，PKCS#7 到 32 字节倍数）', () => {
    const msg = '<xml><Content><![CDATA[你好]]></Content></xml>';
    const decrypted = wecomDecrypt(aesKey, wecomEncrypt(aesKey, msg, corpId));
    expect(decrypted).toEqual({ msg, receiveid: corpId });
    expect(() => wecomAesKey('short')).toThrow();
    expect(() => wecomDecrypt(aesKey, 'not-base64!!')).toThrow();
  });

  it('URL 校验（GET）：验 msg_signature、解 echostr、回明文；签名或 receiveid 不对 → 401', async () => {
    const { base, save } = await boot();
    const id = await save('wecom', { corpId, agentId: '1000002' }, { token: 'wtok', encodingAesKey, corpSecret: 'cs' });
    const echostr = wecomEncrypt(aesKey, 'plain-echo-msg', corpId);
    const ts = '1700000000';
    const nonce = 'n1';
    const sig = wecomSignature('wtok', ts, nonce, echostr);
    const get = (q: Record<string, string>) => fetch(`${base}/api/channels/${id}/wecom?${new URLSearchParams(q)}`);
    const ok = await get({ msg_signature: sig, timestamp: ts, nonce, echostr });
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe('plain-echo-msg'); // 解密后的明文，不带引号/换行
    expect((await get({ msg_signature: 'bad', timestamp: ts, nonce, echostr })).status).toBe(401);
    const other = wecomEncrypt(aesKey, 'x', 'another-corp');
    expect((await get({ msg_signature: wecomSignature('wtok', ts, nonce, other), timestamp: ts, nonce, echostr: other })).status).toBe(401);
  });

  it('消息（POST）：验签解密取 Content/FromUserName，回复经 message/send（touser＋agentid）；群范围走 appchat/send', async () => {
    const api = await stubApi((hit, res) => {
      if (hit.path === '/cgi-bin/gettoken') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'wx-tk', expires_in: 7200 }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ errcode: 0 }));
    });
    try {
      vi.stubEnv('HARDESK_CHANNEL_WECOM_BASE', api.url);
      const { base, db, c, save } = await boot();
      const id = await save('wecom', { corpId, agentId: '1000002' }, { token: 'wtok', encodingAesKey, corpSecret: 'cs' });
      setChannelRound(fakeRound(db, '企微答'));
      setChannelWaitMs(3000);
      const inner = `<xml><ToUserName><![CDATA[${corpId}]]></ToUserName><FromUserName><![CDATA[zhangsan]]></FromUserName><CreateTime>1700000000</CreateTime><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[你好渠道]]></Content><MsgId><![CDATA[7000001]]></MsgId><AgentID><![CDATA[1000002]]></AgentID></xml>`;
      const encrypt = wecomEncrypt(aesKey, inner, corpId);
      const ts = '1700000000';
      const nonce = 'n2';
      const xml = `<xml><ToUserName><![CDATA[${corpId}]]></ToUserName><Encrypt><![CDATA[${encrypt}]]></Encrypt><AgentID><![CDATA[1000002]]></AgentID></xml>`;
      const post = await fetch(`${base}/api/channels/${id}/wecom?${new URLSearchParams({ msg_signature: wecomSignature('wtok', ts, nonce, encrypt), timestamp: ts, nonce })}`, {
        method: 'POST', headers: { 'content-type': 'text/xml' }, body: xml,
      });
      expect(post.status).toBe(200);
      await api.waitHit(2); // gettoken + message/send
      expect(api.hits[0]).toMatchObject({ method: 'GET', path: '/cgi-bin/gettoken' });
      expect(api.hits[0].query.get('corpid')).toBe(corpId);
      expect(api.hits[0].query.get('corpsecret')).toBe('cs');
      expect(api.hits[1]).toMatchObject({ method: 'POST', path: '/cgi-bin/message/send' });
      expect(api.hits[1].query.get('access_token')).toBe('wx-tk');
      expect(api.hits[1].body).toEqual({ touser: 'zhangsan', msgtype: 'text', agentid: 1000002, text: { content: '企微答' } });
      // 群范围（channelTest group=true）走 appchat/send（官方 message/send 不收 chatid）；token 已缓存
      await c.channelTest({ id, conversation: 'chatid-1', group: true, text: '群测试' });
      await api.waitHit(3);
      const groupSend = api.hits.filter(h => h.path === '/cgi-bin/appchat/send');
      expect(groupSend).toHaveLength(1);
      expect(groupSend[0]!.body).toEqual({ chatid: 'chatid-1', msgtype: 'text', text: { content: '群测试' } });
      // 验签不过 → 401
      const bad = await fetch(`${base}/api/channels/${id}/wecom?${new URLSearchParams({ msg_signature: 'nope', timestamp: ts, nonce })}`, {
        method: 'POST', headers: { 'content-type': 'text/xml' }, body: xml,
      });
      expect(bad.status).toBe(401);
    } finally {
      api.close();
    }
  });
});

// —— 钉钉 ——————————————————————————————————————————————————————

describe('钉钉', () => {
  it('签名：timestamp+换行+appSecret 按 appSecret 做 HMAC-SHA256；时间戳超过 1 小时不新鲜', () => {
    const ts = '1700000000000';
    expect(constEq(dingtalkSign(ts, 'as'), dingtalkSign(ts, 'as'))).toBe(true);
    expect(constEq(dingtalkSign(ts, 'as'), dingtalkSign('1700000000001', 'as'))).toBe(false);
    expect(constEq(dingtalkSign(ts, 'as'), dingtalkSign(ts, 'other'))).toBe(false);
    expect(dingtalkTimestampFresh(String(Date.now()))).toBe(true);
    expect(dingtalkTimestampFresh(String(Date.now() - 3601_000))).toBe(false);
    expect(dingtalkTimestampFresh('abc')).toBe(false);
  });

  it('回调：验 timestamp 与 sign，取 text.content／范围；回复走 groupMessages/send（群）与 oToMessages/batchSend（单聊）', async () => {
    const api = await stubApi((hit, res) => {
      if (hit.path === '/v1.0/oauth2/accessToken') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ accessToken: 'dt-tk', expireIn: 7200 }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    try {
      vi.stubEnv('HARDESK_CHANNEL_DINGTALK_BASE', api.url);
      const { base, db, save } = await boot();
      const id = await save('dingtalk', { appKey: 'ak1', robotCode: 'rb1' }, { appSecret: 'as1' });
      setChannelRound(fakeRound(db, '钉答'));
      setChannelWaitMs(3000);
      const post = (body: unknown, ts = String(Date.now()), sign = dingtalkSign(ts, 'as1')) =>
        fetch(`${base}/api/channels/${id}/dingtalk?${new URLSearchParams({ timestamp: ts, sign })}`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
        });
      const group = await post({ conversationId: 'cidX', conversationType: '2', senderStaffId: 'u1', senderNick: '张三', msgId: 'm1', text: { content: '群里问' } });
      expect(group.status).toBe(200);
      await api.waitHit(2); // accessToken + groupMessages/send
      expect(api.hits[0]).toMatchObject({ method: 'POST', path: '/v1.0/oauth2/accessToken' });
      expect(api.hits[0].body).toEqual({ appKey: 'ak1', appSecret: 'as1' });
      expect(api.hits[1]).toMatchObject({ method: 'POST', path: '/v1.0/robot/groupMessages/send' });
      expect(api.hits[1].headers['x-acs-dingtalk-access-token']).toBe('dt-tk');
      expect(api.hits[1].body).toEqual({ robotCode: 'rb1', openConversationId: 'cidX', msgKey: 'sampleText', msgParam: JSON.stringify({ content: '钉答' }) });
      // 单聊：按 senderStaffId 走 oToMessages/batchSend（token 已缓存）
      await post({ conversationId: 'cidY', conversationType: '1', senderStaffId: 'staff9', senderNick: '李四', text: { content: '私聊问' } });
      await api.waitHit(3);
      const o2o = api.hits.filter(h => h.path === '/v1.0/robot/oToMessages/batchSend');
      expect(o2o).toHaveLength(1);
      expect(o2o[0]!.body).toEqual({ robotCode: 'rb1', userIds: ['staff9'], msgKey: 'sampleText', msgParam: JSON.stringify({ content: '钉答' }) });
      // 验签不过 / 时间戳过期 → 401
      expect((await post({ text: { content: 'x' } }, String(Date.now()), 'bad-sign')).status).toBe(401);
      expect((await post({ text: { content: 'x' } }, String(Date.now() - 3601_000))).status).toBe(401);
    } finally {
      api.close();
    }
  });
});

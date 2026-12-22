// Webhook 通知测试（2026-12-22 丁档）：签名按 Standard Webhooks 规范逐字核对（本机 node:http 接收器重算 HMAC）、
// 投递行为（2xx 送达 / 重试间隔 / 超时 / 20 分钟放弃 / 同地址串行 / 停函数）、notify 的订阅过滤、
// tRPC 接口面（https-only 与回环例外、密钥只在创建与轮换的回包里出现一次、重投复制、删除连带清理、成员 403）。
// fetch / now / timeoutMs 全部注入：不真发外网、不等真实秒级间隔；保险箱重定向到临时文件（绝不触真 ~/.hardesk）。
import { createHmac, randomBytes } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { afterEach, afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { openDb, type DB } from '../db.js';
import { shutdownPool } from '../db/pg.js';
import { AccessError, makeIdentity, type AccessAction, type Identity, type Viewer } from '../auth.js';
import { createHardeskServer, testAppRouterOf, type ServeOpts } from '../serve.js';
import { TEST_VIEWER, rest } from './serve-fixture.js';
import { readyArConfig } from './ar-config-fixture.js';
import { resolveKey } from '../credentials.js';
import type { AppRouter } from '../trpc/router.js';
import {
  assertWebhookUrl, generateWebhookSecret, notify, saveWebhook, setWebhookStatus,
  signDelivery, startWebhookDispatcher, webhookSecretKey,
} from '../webhooks.js';

/** tRPC caller（按 viewer 直调 procedure） */
type Caller = ReturnType<AppRouter['createCaller']>;

const stops: Array<() => Promise<void>> = [];
const httpServers: Server[] = [];
const tmps: string[] = [];

afterAll(async () => {
  await Promise.all(stops.map(s => s().catch(() => undefined)));
  for (const s of httpServers) await new Promise<void>(r => s.close(() => r()));
  await shutdownPool();
});

afterEach(() => {
  for (const t of tmps) { try { rmSync(t, { recursive: true, force: true }); } catch { /* Windows 锁残留容忍 */ } }
  tmps.length = 0;
  delete process.env.HARDESK_CREDENTIALS;
});

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** 轮询等条件成立（投递是异步的：拍子 20ms，等行变化最稳） */
async function waitFor<T>(fn: () => Promise<T | undefined> | T | undefined, ms = 8000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v !== undefined && v !== null && v !== false) return v;
    if (Date.now() - t0 > ms) throw new Error('waitFor 超时——条件一直没成立');
    await sleep(15);
  }
}

async function mkdb(): Promise<DB> {
  return openDb(':memory:');
}

/** 保险箱重定向（本测试的密钥全写这份临时文件，用完即删） */
function redirectVault(): void {
  const dir = mkdtempSync(path.join(tmpdir(), 'hardesk-webhooks-'));
  tmps.push(dir);
  process.env.HARDESK_CREDENTIALS = path.join(dir, 'credentials.json');
}

/** 固定时钟（unix ms）：投递的时间语义全由它驱动，测试拨表推进 */
function mkClock(start = 1_700_000_000_000) {
  return { value: start };
}

interface RecordedRequest {
  headers: IncomingHttpHeaders;
  rawBody: string;
  startedAt: number;
  endedAt: number;
}

/** 本机接收器：按序号决定回什么（状态码 / 延迟 / 挂死不响应），全程记录请求与收尾时间（串行断言用） */
async function startReceiver(respond: (rawBody: string, headers: IncomingHttpHeaders, index: number) =>
  { status: number; delayMs?: number } | 'hang'): Promise<{ requests: RecordedRequest[]; url: string }> {
  const requests: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => { raw += c.toString('utf8'); });
    req.on('end', () => {
      const index = requests.length;
      const startedAt = Date.now();
      const entry: RecordedRequest = { headers: req.headers, rawBody: raw, startedAt, endedAt: startedAt };
      requests.push(entry);
      const action = respond(raw, req.headers, index);
      if (action === 'hang') return; // 一直不响应：等发送方的超时
      setTimeout(() => {
        entry.endedAt = Date.now();
        res.writeHead(action.status);
        res.end();
      }, action.delayMs ?? 0);
    });
  });
  httpServers.push(server);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  return { requests, url: `http://127.0.0.1:${port}/hook` };
}

/** 接收器侧按规范重算签名（逐字照 Standard Webhooks v1.0.0：id.timestamp.body、剥 whsec_ 后 base64 当密钥） */
function verifySignature(secret: string, headers: IncomingHttpHeaders, rawBody: string): boolean {
  const id = String(headers['webhook-id'] ?? '');
  const ts = String(headers['webhook-timestamp'] ?? '');
  const sig = String(headers['webhook-signature'] ?? '');
  const comma = sig.indexOf(',');
  if (comma < 0) return false;
  const version = sig.slice(0, comma);
  const digest = sig.slice(comma + 1);
  if (version !== 'v1') return false;
  const expected = createHmac('sha256', Buffer.from(secret.startsWith('whsec_') ? secret.slice(6) : secret, 'base64'))
    .update(`${id}.${ts}.${rawBody}`, 'utf8').digest('base64');
  return expected === digest;
}

/** 该 webhook 名下的投递行 */
function deliveriesOf(db: DB, webhookId: string) {
  const d = db.t.webhook_deliveries;
  return db.d.select().from(d).where(eq(d.webhook_id, webhookId));
}

async function deliveryRow(db: DB, id: string) {
  const d = db.t.webhook_deliveries;
  return (await db.d.select().from(d).where(eq(d.id, id)))[0];
}

/** 测试夹具的桩身份：require 恒放行 TEST_VIEWER（管理员），与 serve-fixture 同款 */
function stubIdentity(): Identity {
  return {
    ...makeIdentity(),
    viewer: async () => TEST_VIEWER,
    role: async () => 'approver',
    require: async () => TEST_VIEWER,
  };
}

async function boot(identity?: Identity, viewer: Viewer = TEST_VIEWER): Promise<{ db: DB; caller: Caller }> {
  const db = await openDb(':memory:');
  redirectVault();
  const opts: ServeOpts = {
    db, cfg: { repoRoot: '/nonexistent', baseBranch: 'master', checks: [] },
    policy: { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 20000 }, overrides: {},
    identity: identity ?? stubIdentity(), arConfig: () => readyArConfig(),
  };
  const server = await createHardeskServer(opts);
  httpServers.push(server);
  const router = testAppRouterOf(server);
  if (!router) throw new Error('测试环境应把 appRouter 挂在 server 上');
  return { db, caller: router.createCaller({ viewer }) };
}

describe('签名与投递（本机接收器 + 注入 fetch/now）', () => {
  it('请求体与头逐字合规范：whsec_ 前缀与不带前缀两种密钥的签名都能验过；data 原样进请求体', async () => {
    const db = await mkdb();
    redirectVault();
    const rx = await startReceiver(() => ({ status: 200 }));
    const clock = mkClock();
    // 两种密钥形态：whsec_ 前缀（Hardesk 生成的形状）与不带前缀（用户从别处粘来的 base64）
    const prefixed = `whsec_${randomBytes(32).toString('base64')}`;
    const bare = randomBytes(32).toString('base64');
    const a = await saveWebhook(db, { url: rx.url, events: [], secret: prefixed });
    const b = await saveWebhook(db, { url: rx.url, events: [], secret: bare });
    const stop = startWebhookDispatcher(db, { pollMs: 20, now: () => clock.value });
    stops.push(stop);
    const data = { id: 't-9', title: '修复登录页', status: 'filed' };
    await notify(db, 'task.filed', data);
    await waitFor(() => rx.requests.length >= 2);
    // 两个接收地址各收到一条；逐条核对规范
    for (const r of rx.requests) {
      const body = JSON.parse(r.rawBody) as { id: string; timestamp: number; type: string; data: unknown };
      expect(body.type).toBe('task.filed');
      // 头三件套齐全且互相对得上：webhook-id＝投递行 id＝请求体 id；时间戳＝unix 秒
      expect(r.headers['content-type']).toBe('application/json');
      expect(String(r.headers['webhook-timestamp'])).toBe(String(body.timestamp));
      expect(String(r.headers['webhook-id'])).toBe(body.id);
      const row = await deliveryRow(db, body.id);
      expect(row).toBeDefined();
      expect(body.timestamp).toBe(Math.floor(clock.value / 1000));
      // 通知不含完整资源：data 原样就是 notify 递进来的那个摘要对象
      expect(body.data).toEqual(data);
      // 签名：两个 webhook 各自的密钥（前缀形态/裸形态）都能在接收器侧验过
      const secret = row!.webhook_id === a.webhook.id ? prefixed : bare;
      expect(verifySignature(secret, r.headers, r.rawBody)).toBe(true);
      // 与 Hardesk 自己的签名函数对表（同一串、同一密钥 → 同一签名）
      expect(signDelivery(secret, `${body.id}.${body.timestamp}.${r.rawBody}`)).toBe(String(r.headers['webhook-signature']).split(',')[1]);
      // 落库：delivered + delivered_at + 次数
      const fresh = await deliveryRow(db, body.id);
      expect(fresh!.status).toBe('delivered');
      expect(fresh!.attempts).toBe(1);
      expect(fresh!.delivered_at).not.toBeNull();
      expect(fresh!.last_error).toBeNull();
    }
    void b;
  }, 20_000);

  it('失败两次后第三次成功：attempts=3、delivered；两次重试间隔分别落在 5–10 秒、20–40 秒', async () => {
    const db = await mkdb();
    redirectVault();
    const rx = await startReceiver((_raw, _h, index) => ({ status: index < 2 ? 500 : 200 }));
    const clock = mkClock();
    const hook = await saveWebhook(db, { url: rx.url, events: [], secret: generateWebhookSecret() });
    const stop = startWebhookDispatcher(db, { pollMs: 20, now: () => clock.value });
    stops.push(stop);
    await notify(db, 'task.filed', { id: 't-1', summary: '第一次重试节奏' });
    const delivery = await waitFor(async () => (await deliveriesOf(db, hook.webhook.id))[0]);

    // 第 1 次失败：attempts=1，下次间隔在 5–10 秒
    await waitFor(async () => (await deliveryRow(db, delivery!.id))?.attempts === 1);
    let row = await deliveryRow(db, delivery!.id);
    expect(row!.status).toBe('pending');
    expect(row!.last_error).toContain('HTTP 500');
    const gap1 = row!.next_attempt_at!.getTime() - clock.value;
    expect(gap1).toBeGreaterThanOrEqual(5_000);
    expect(gap1).toBeLessThanOrEqual(10_000);

    // 拨表过间隔 → 第 2 次失败：间隔在 20–40 秒
    clock.value = row!.next_attempt_at!.getTime() + 1;
    await waitFor(async () => (await deliveryRow(db, delivery!.id))?.attempts === 2);
    row = await deliveryRow(db, delivery!.id);
    const gap2 = row!.next_attempt_at!.getTime() - clock.value;
    expect(gap2).toBeGreaterThanOrEqual(20_000);
    expect(gap2).toBeLessThanOrEqual(40_000);

    // 再拨表 → 第 3 次：接收器回 200，delivered
    clock.value = row!.next_attempt_at!.getTime() + 1;
    await waitFor(async () => (await deliveryRow(db, delivery!.id))?.status === 'delivered');
    const final = await deliveryRow(db, delivery!.id);
    expect(final!.attempts).toBe(3);
    expect(final!.last_error).toBeNull();
    expect(rx.requests).toHaveLength(3);
  }, 20_000);

  it('连续失败：第 3 次后 failed，last_error 留状态码，不再重试', async () => {
    const db = await mkdb();
    redirectVault();
    const rx = await startReceiver(() => ({ status: 503 }));
    const clock = mkClock();
    const hook = await saveWebhook(db, { url: rx.url, events: [], secret: generateWebhookSecret() });
    const stop = startWebhookDispatcher(db, { pollMs: 20, now: () => clock.value });
    stops.push(stop);
    await notify(db, 'task.filed', { id: 't-2', summary: '一直失败' });
    const delivery = await waitFor(async () => (await deliveriesOf(db, hook.webhook.id))[0]);
    await waitFor(async () => (await deliveryRow(db, delivery!.id))?.attempts === 1);
    let row = await deliveryRow(db, delivery!.id);
    clock.value = row!.next_attempt_at!.getTime() + 1;
    await waitFor(async () => (await deliveryRow(db, delivery!.id))?.attempts === 2);
    row = await deliveryRow(db, delivery!.id);
    clock.value = row!.next_attempt_at!.getTime() + 1;
    await waitFor(async () => (await deliveryRow(db, delivery!.id))?.status === 'failed');
    const final = await deliveryRow(db, delivery!.id);
    expect(final!.attempts).toBe(3);
    expect(final!.last_error).toContain('503');
    expect(rx.requests).toHaveLength(3); // 至多 3 次（含首次）
  }, 20_000);

  it('单次等待超时算失败：接收器一直不响应，15 秒上限以注入的 timeoutMs 收敛', async () => {
    const db = await mkdb();
    redirectVault();
    const rx = await startReceiver(() => 'hang');
    const clock = mkClock();
    const hook = await saveWebhook(db, { url: rx.url, events: [], secret: generateWebhookSecret() });
    const stop = startWebhookDispatcher(db, { pollMs: 20, now: () => clock.value, timeoutMs: 120 });
    await notify(db, 'task.filed', { id: 't-3', summary: '等不到响应' });
    const delivery = await waitFor(async () => (await deliveriesOf(db, hook.webhook.id))[0]);
    await waitFor(async () => (await deliveryRow(db, delivery!.id))?.attempts === 1);
    const row = await deliveryRow(db, delivery!.id);
    expect(row!.status).toBe('pending');
    expect(row!.last_error).toContain('超时');
    await stop();
  });

  it('积压超过 20 分钟的待发通知：下一拍标 dropped，一次都没投', async () => {
    const db = await mkdb();
    redirectVault();
    const clock = mkClock();
    const hook = await saveWebhook(db, { url: 'https://example.test/hook', events: [], secret: generateWebhookSecret() });
    const d = db.t.webhook_deliveries;
    const stale = `whd-${randomBytes(8).toString('hex')}`;
    await db.d.insert(d).values({
      id: stale, webhook_id: hook.webhook.id, event: 'task.filed', payload: { id: 't-4' },
      status: 'pending', attempts: 0, next_attempt_at: new Date(clock.value - 60_000),
      created_at: new Date(clock.value - 21 * 60_000), // 创建已 21 分钟：过放弃线
    });
    let dialed = 0;
    const stop = startWebhookDispatcher(db, {
      pollMs: 20, now: () => clock.value,
      fetch: () => { dialed++; throw new Error('不该发请求'); },
    });
    stops.push(stop);
    await waitFor(async () => (await deliveryRow(db, stale))?.status === 'dropped');
    const row = await deliveryRow(db, stale);
    expect(row!.last_error).toContain('20 分钟');
    expect(row!.attempts).toBe(0);
    expect(dialed).toBe(0);
  });

  it('同一个接收地址按创建先后串行投（请求窗口不重叠、次序不乱）', async () => {
    const db = await mkdb();
    redirectVault();
    const rx = await startReceiver((_raw, _h, index) => ({ status: 200, delayMs: index === 0 ? 120 : 10 }));
    const clock = mkClock();
    const hook = await saveWebhook(db, { url: rx.url, events: [], secret: generateWebhookSecret() });
    const d = db.t.webhook_deliveries;
    // 手工插两条（created_at 错开 2 秒），第一条故意慢——若并行，第二条会在它结束前开始
    const first = `whd-${randomBytes(8).toString('hex')}`;
    const second = `whd-${randomBytes(8).toString('hex')}`;
    await db.d.insert(d).values([
      { id: first, webhook_id: hook.webhook.id, event: 'task.filed', payload: { n: 1 }, status: 'pending', attempts: 0, next_attempt_at: new Date(clock.value - 2_000), created_at: new Date(clock.value - 2_000) },
      { id: second, webhook_id: hook.webhook.id, event: 'task.filed', payload: { n: 2 }, status: 'pending', attempts: 0, next_attempt_at: new Date(clock.value), created_at: new Date(clock.value) },
    ]);
    const stop = startWebhookDispatcher(db, { pollMs: 20, now: () => clock.value, timeoutMs: 1_000 });
    stops.push(stop);
    await waitFor(() => rx.requests.length >= 2);
    const [r1, r2] = rx.requests;
    expect(JSON.parse(r1!.rawBody).data).toEqual({ n: 1 }); // 先到的是 created_at 早的那条
    expect(JSON.parse(r2!.rawBody).data).toEqual({ n: 2 });
    expect(r2!.startedAt).toBeGreaterThanOrEqual(r1!.endedAt); // 串行：第二条等第一条收尾才开始
    await waitFor(async () => (await deliveryRow(db, second))?.status === 'delivered');
  });

  it('停函数：清计时器、等在途投递结束；停了之后不再发新请求', async () => {
    const db = await mkdb();
    redirectVault();
    const rx = await startReceiver((_raw, _h, index) => ({ status: 200, delayMs: index === 0 ? 150 : 0 }));
    const clock = mkClock();
    const hook = await saveWebhook(db, { url: rx.url, events: [], secret: generateWebhookSecret() });
    const stop = startWebhookDispatcher(db, { pollMs: 20, now: () => clock.value, timeoutMs: 2_000 });
    await notify(db, 'task.filed', { id: 't-5', summary: '在途的第一条' });
    const delivery = await waitFor(async () => (await deliveriesOf(db, hook.webhook.id))[0]);
    await waitFor(() => rx.requests.length >= 1); // 第一条已在途（接收器 150ms 才回）
    await stop(); // 停函数等在途投递结束才返回
    expect((await deliveryRow(db, delivery!.id))!.status).toBe('delivered');
    // 停后再排一条：没有拍子了，不再发请求
    await notify(db, 'task.filed', { id: 't-6', summary: '停后的一条' });
    await sleep(200);
    expect(rx.requests).toHaveLength(1);
  }, 20_000);
});

describe('notify 与地址校验（服务层）', () => {
  it('notify：只排给 active 且订阅了该事件的地址；data 原样进 payload；别的事件只排「全事件」的地址', async () => {
    const db = await mkdb();
    redirectVault();
    const subscribed = await saveWebhook(db, { url: 'https://a.example.test/hook', events: ['task.filed', 'task.completed'], secret: generateWebhookSecret() });
    const all = await saveWebhook(db, { url: 'https://b.example.test/hook', events: [], secret: generateWebhookSecret() });
    const disabled = await saveWebhook(db, { url: 'https://c.example.test/hook', events: ['task.filed'], secret: generateWebhookSecret() });
    await setWebhookStatus(db, disabled.webhook.id, 'disabled');

    await notify(db, 'task.filed', { id: 't-7', title: '一条任务' });
    const rows = await deliveriesOf(db, subscribed.webhook.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe('pending');
    expect(rows[0]!.payload).toEqual({ id: 't-7', title: '一条任务' });
    expect(rows[0]!.next_attempt_at).toBeNull(); // 空＝立即到期（投递器按「空或 ≤ now」取行）
    expect(await deliveriesOf(db, all.webhook.id)).toHaveLength(1);
    expect(await deliveriesOf(db, disabled.webhook.id)).toHaveLength(0);

    // 不在 subscribed 清单里的事件：只有「全事件」的地址收
    await notify(db, 'agent.saved', { id: 'a-1' });
    expect(await deliveriesOf(db, subscribed.webhook.id)).toHaveLength(1); // 没新增
    expect(await deliveriesOf(db, all.webhook.id)).toHaveLength(2);
  });

  it('地址校验：非回环的 http 拒（400 人话）；三种回环写法与 https 都收', () => {
    expect(() => assertWebhookUrl('http://example.test/hook')).toThrow(/HTTPS/);
    expect(() => assertWebhookUrl('http://192.168.1.5:9000/hook')).toThrow(/HTTPS/);
    expect(() => assertWebhookUrl('ftp://example.test')).toThrow(/HTTPS/);
    expect(() => assertWebhookUrl('不是地址')).toThrow(/URL/);
    expect(() => assertWebhookUrl('https://example.test/hook')).not.toThrow();
    expect(() => assertWebhookUrl('http://127.0.0.1:8080/hook')).not.toThrow();
    expect(() => assertWebhookUrl('http://localhost:3000/hook')).not.toThrow();
    expect(() => assertWebhookUrl('http://[::1]:9/hook')).not.toThrow();
  });
});

describe('tRPC 接口面（webhook* procedures）', () => {
  it('https-only 与回环例外：走接口的人话 400；清单/回包只给 hasSecret，密钥原文只在创建与轮换回包出现一次', async () => {
    const { caller } = await boot();
    // http 非回环：400 人话
    const denied = await rest(caller.webhookSave({ url: 'http://intranet.example.test/hook' }));
    expect(denied.status).toBe(400);
    expect(String(await denied.json().then(b => b.error))).toContain('HTTPS');
    // 回环例外收货
    const created = await rest(caller.webhookSave({ url: 'http://127.0.0.1:8899/hook' }));
    expect(created.status).toBe(200);
    const first = await created.json() as { webhook: { id: string }; secret: string };
    expect(first.secret).toMatch(/^whsec_[A-Za-z0-9+/]+={0,2}$/); // whsec_ + 32 字节随机数的 base64
    // 编辑不改密钥：不回 secret；清单只给 hasSecret，全文不含密钥原文
    const edited = await rest(caller.webhookSave({ id: first.webhook.id, url: 'http://127.0.0.1:8899/hook2', events: ['task.filed'] }));
    expect(edited.status).toBe(200);
    expect((await edited.json() as { secret?: string }).secret).toBeUndefined();
    const list = await rest(caller.webhooksList({}));
    const listText = JSON.stringify(await list.json());
    expect(listText).not.toContain(first.secret);
    expect(listText).toContain('"hasSecret":true');
    // 轮换：新密钥只给这一次，且与第一把不同；之后的清单仍然只给 hasSecret
    const rotated = await rest(caller.webhookRotateSecret({ id: first.webhook.id }));
    expect(rotated.status).toBe(200);
    const secondSecret = (await rotated.json() as { secret: string }).secret;
    expect(secondSecret).not.toBe(first.secret);
    const list2 = await rest(caller.webhooksList({}));
    expect(JSON.stringify(await list2.json())).not.toContain(secondSecret);
    // 订阅事件写错：入参 schema 拦下，人话指路事件清单
    const badEvent = await rest(caller.webhookSave({ id: first.webhook.id, url: 'http://127.0.0.1:8899/hook2', events: ['nope.nope' as never] }));
    expect(badEvent.status).toBe(400);
    const badBody = await badEvent.json() as { errors?: string[] };
    expect(String(badBody.errors?.[0])).toContain('不是清单里的事件名');
  });

  it('重投：复制成一条新的待发（原记录不动）；发测试事件按 id 直达；记录清单新的在前', async () => {
    const { db, caller } = await boot();
    const hook = await saveWebhook(db, { url: 'https://example.test/hook', events: [], secret: generateWebhookSecret() });
    await notify(db, 'task.filed', { id: 't-8', summary: '原条' });
    const [original] = await deliveriesOf(db, hook.webhook.id);
    const redelivered = await rest(caller.webhookRedeliver({ deliveryId: original!.id }));
    expect(redelivered.status).toBe(200);
    const copy = (await redelivered.json() as { delivery: { id: string; status: string; attempts: number } }).delivery;
    expect(copy.id).not.toBe(original!.id);
    expect(copy.status).toBe('pending');
    expect(copy.attempts).toBe(0);
    const after = await deliveryRow(db, original!.id);
    expect(after!.attempts).toBe(0); // 原记录不动
    expect(after!.status).toBe('pending');
    // 测试事件：排一条 webhook.test 给这个地址（不走订阅过滤——「发测试」就是要看到它到达）
    const test = await rest(caller.webhookTest({ id: hook.webhook.id }));
    expect(test.status).toBe(200);
    const testRow = (await deliveriesOf(db, hook.webhook.id)).find(r => r.event === 'webhook.test');
    expect(testRow).toBeDefined();
    expect((await test.json() as { delivery: { id: string } }).delivery.id).toBe(testRow!.id);
    // 记录清单：新的在前（webhook.test 那条最后创建）
    const listed = await rest(caller.webhookDeliveries({ id: hook.webhook.id }));
    const deliveries = (await listed.json() as { deliveries: { id: string; createdAt: string }[] }).deliveries;
    expect(deliveries[0]!.id).toBe(testRow!.id);
    expect(deliveries).toHaveLength(3);
  });

  it('删除连带清投递记录与保险箱密钥；删后按 id 找不到（404）', async () => {
    const { db, caller } = await boot();
    const hook = await saveWebhook(db, { url: 'https://example.test/hook', events: [], secret: generateWebhookSecret() });
    await notify(db, 'task.filed', { id: 't-10', summary: '会陪葬的一条' });
    expect(resolveKey(webhookSecretKey(hook.webhook.id))).toBeDefined();
    const removed = await rest(caller.webhookDelete({ id: hook.webhook.id }));
    expect(removed.status).toBe(200);
    expect(await deliveriesOf(db, hook.webhook.id)).toHaveLength(0);
    expect(resolveKey(webhookSecretKey(hook.webhook.id))).toBeUndefined();
    const gone = await rest(caller.webhookDeliveries({ id: hook.webhook.id }));
    expect(gone.status).toBe(404);
    const unknown = await rest(caller.webhookDelete({ id: 'wh-never-existed' }));
    expect(unknown.status).toBe(404);
    void db;
  });

  it('成员 403：设置面全部 manage——member 连清单也看不了', async () => {
    const member: Viewer = { id: 'member-1', name: 'member', email: 'member@example.test', isAdmin: false };
    const memberIdentity: Identity = {
      ...makeIdentity(),
      viewer: async () => member,
      role: async () => 'member',
      require: async (user: Viewer | null, action: AccessAction) => {
        if (!user) throw new AccessError(401);
        if (action === 'session') return user;
        if (user.isAdmin) return user; // manage 只放实例管理员
        throw new AccessError(403);
      },
    };
    const { caller: memberCaller } = await boot(memberIdentity, member);
    const save = await rest(memberCaller.webhookSave({ url: 'https://example.test/hook' }));
    expect(save.status).toBe(403);
    const list = await rest(memberCaller.webhooksList({}));
    expect(list.status).toBe(403);
    const testEvent = await rest(memberCaller.webhookTest({ id: 'wh-x' }));
    expect(testEvent.status).toBe(403);
  });

  it('停用的地址发测试事件：400 人话；不存在的地址：404', async () => {
    const { db, caller } = await boot();
    const hook = await saveWebhook(db, { url: 'https://example.test/hook', events: [], secret: generateWebhookSecret() });
    await setWebhookStatus(db, hook.webhook.id, 'disabled');
    const disabled = await rest(caller.webhookTest({ id: hook.webhook.id }));
    expect(disabled.status).toBe(400);
    expect(String(await disabled.json().then(b => b.error))).toContain('停用');
    const missing = await rest(caller.webhookTest({ id: 'wh-nope' }));
    expect(missing.status).toBe(404);
    void db;
  });

  it('启用/停用与清单视图：状态、订阅事件、hasSecret、最近投递状态', async () => {
    const { db, caller } = await boot();
    const hook = await saveWebhook(db, { url: 'https://example.test/hook', events: ['task.merged', 'session.idle'], secret: generateWebhookSecret() });
    await notify(db, 'task.merged', { id: 't-11', summary: '合并了一条' });
    const flipped = await rest(caller.webhookSetStatus({ id: hook.webhook.id, status: 'disabled' }));
    expect(flipped.status).toBe(200);
    expect((await flipped.json() as { webhook: { status: string } }).webhook.status).toBe('disabled');
    const list = await rest(caller.webhooksList({}));
    const listBody = await list.json() as { webhooks: Array<{ id: string; status: string; events: string[]; hasSecret: boolean; recent: { event: string; status: string }[] }> };
    const view = listBody.webhooks[0]!;
    expect(view.id).toBe(hook.webhook.id);
    expect(view.status).toBe('disabled');
    expect(view.events).toEqual(['task.merged', 'session.idle']);
    expect(view.hasSecret).toBe(true);
    expect(view.recent.map(r => r.event)).toEqual(['task.merged']);
    void db;
  });
});

// Webhook 通知（2026-12-22 丁档，规格 08「Webhook 通知」）：把资源的重要变化推到使用者的 HTTPS 接收服务，
// 签名遵循 Standard Webhooks（v1.0.0，https://github.com/standard-webhooks/standard-webhooks —— 2026-12-22 核对原文）：
// - 头：webhook-id / webhook-timestamp（整数 unix 秒）/ webhook-signature（「v1,<base64 签名>」）；
// - 签名 = base64(HMAC-SHA256(密钥, `${id}.${timestamp}.${请求体原串}`))——请求体发什么就签什么；
// - 密钥序列化：base64、whsec_ 前缀便于识别；使用时剥掉前缀再 base64 解码成原始字节当 HMAC 密钥。
// 通知不含完整资源（资源 id ＋ 摘要），可能重复、乱序或丢失，不作为持久的变更日志。
// 投递：任意 2xx 即送达（不读响应体）；每个事件至多 3 次（含首次），两次重试间隔约 5–10 秒、20–40 秒；
// 单次等待至多 15 秒；超过 20 分钟的待发通知放弃。事件源只管调 notify()，投递由 startWebhookDispatcher 异步做。
// 表 webhooks / webhook_deliveries 在 project-schema.ts；签名密钥在用户保险箱（键名 HARDESK_WEBHOOK_SECRET_<id 去横线大写>），
// 绝不进数据库、日志或任何回包。
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { and, desc, eq, gte, inArray, isNull, lte, or, lt } from 'drizzle-orm';
import { resolveKey, setKey, deleteKey } from './credentials.js';
import { type WebhookSaveBody } from '../shared/schemas/webhooks.js';
import { ContractError } from './contract-error.js';
import type { DbHandle } from './db/pg.js';

/** 待发通知的放弃线：创建超过这么久的 pending 一律标 dropped（规格：超过 20 分钟的待发通知放弃） */
const MAX_AGE_MS = 20 * 60 * 1000;
/** 重试间隔（规格：约 5–10 秒、20–40 秒，含随机抖动）——第 1 次失败后取前者、第 2 次失败后取后者 */
const RETRY_FIRST_MS: [number, number] = [5_000, 10_000];
const RETRY_SECOND_MS: [number, number] = [20_000, 40_000];
/** 至多 3 次（含首次）：第 3 次失败即 failed */
const MAX_ATTEMPTS = 3;

export type WebhookStatus = 'active' | 'disabled';
export type DeliveryStatus = 'pending' | 'delivered' | 'failed' | 'dropped';

/** API 出门的 webhook 视图：签名密钥只给「有没有」，原文任何回包都不出现 */
export interface WebhookView {
  id: string;
  url: string;
  /** 订阅的事件；空数组＝全部 */
  events: string[];
  status: WebhookStatus;
  hasSecret: boolean;
  createdAt: string;
  updatedAt: string;
}

/** 清单里附带的最近投递摘要（最多 5 条，新的在前）：状态徽标用 */
export interface RecentDeliveryView {
  id: string;
  event: string;
  status: DeliveryStatus;
  createdAt: string;
}

export interface WebhookListView extends WebhookView {
  recent: RecentDeliveryView[];
}

/** API 出门的投递记录视图：payload 是当时的请求体 data（点开看请求体用） */
export interface DeliveryView {
  id: string;
  webhookId: string;
  event: string;
  status: DeliveryStatus;
  attempts: number;
  nextAttemptAt: string | null;
  lastError: string | null;
  createdAt: string;
  deliveredAt: string | null;
  payload: Record<string, unknown>;
}

// —— 保险箱：签名密钥的键名与生成 ——

/** 保险箱键名（任务书定式）：HARDESK_WEBHOOK_SECRET_<id 去掉横线、大写> */
export function webhookSecretKey(id: string): string {
  return `HARDESK_WEBHOOK_SECRET_${id.replaceAll('-', '').toUpperCase()}`;
}

/** 新密钥：whsec_ + 32 字节随机数的 base64（规范建议对称密钥 24–64 字节，32 在其中） */
export function generateWebhookSecret(): string {
  return `whsec_${randomBytes(32).toString('base64')}`;
}

// —— 地址校验 ——

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** 只收 HTTPS；本机回环地址（127.0.0.1 / localhost / [::1]，任意端口）允许 http，供本地联调。不合给 400 人话。 */
export function assertWebhookUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ContractError(400, '接收地址不是合法的 URL——例：https://example.com/hooks');
  }
  if (parsed.protocol === 'https:') return;
  if (parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname)) return;
  throw new ContractError(400, '接收地址只收 HTTPS；本机回环地址（127.0.0.1、localhost、[::1]）可用 http，供本地联调');
}

// —— 事件口（事件源唯一要认的函数） ——

/** 资源的重要变化 → 投递队列（不含完整资源：资源 id ＋ 摘要）。
 *  对每个 active 的接收地址（订阅清单为空或含该事件）各插一条 pending；投递由 startWebhookDispatcher 异步做。
 *  next_attempt_at 留空＝立即到期（投递器按「空或 ≤ now」取行）——不写墙钟，投递器注入时钟时语义不变。 */
export async function notify(db: DbHandle, event: string, data: Record<string, unknown>): Promise<void> {
  const w = db.t.webhooks;
  const hooks = await db.d.select({ id: w.id, events: w.events }).from(w).where(eq(w.status, 'active'));
  const targets = hooks.filter(h => (h.events?.length ?? 0) === 0 || h.events.includes(event));
  if (targets.length === 0) return;
  await db.d.insert(db.t.webhook_deliveries).values(targets.map(h => ({
    id: `whd-${randomUUID()}`,
    webhook_id: h.id,
    event,
    payload: data,
    status: 'pending' as const,
    attempts: 0,
  })));
}

// —— 投递器 ——

export interface WebhookDispatcherOpts {
  /** 轮询间隔毫秒（缺省 1000；测试注入毫秒级） */
  pollMs?: number;
  /** 注入 fetch（测试用假的，不真发外网） */
  fetch?: typeof globalThis.fetch;
  /** 注入时钟（unix 毫秒；测试拨表用） */
  now?: () => number;
  /** 单次等待上限毫秒（缺省 15000，规格：单次等待至多 15 秒；测试注入毫秒级） */
  timeoutMs?: number;
}

/** 投递器：每个工作台进程每个项目一个，轮询待发通知并投递；返回停掉它的函数。
 *  同一个接收地址按时间先后串行投（链式排队），不同地址并行；停函数清计时器并等在途投递结束。
 *  拍子里的一切出错都不外抛——下一拍再试，投递级的错误记进 last_error。 */
export function startWebhookDispatcher(db: DbHandle, opts: WebhookDispatcherOpts = {}): () => Promise<void> {
  const pollMs = opts.pollMs ?? 1000;
  const doFetch = opts.fetch ?? globalThis.fetch;
  const now = opts.now ?? (() => Date.now());
  const timeoutMs = opts.timeoutMs ?? 15_000;
  let timer: ReturnType<typeof setInterval> | null = null;
  // 每个接收地址一条投递链（串行）；queued 挡同一拍之间重复入队（在途的那行 DB 里还是 pending）
  const chains = new Map<string, Promise<void>>();
  const queued = new Set<string>();
  let stopping = false;

  async function deliver(deliveryId: string): Promise<void> {
    try {
      await deliverOnce(db, deliveryId, { fetch: doFetch, now, timeoutMs });
    } catch (err) {
      // 理论上 deliverOnce 不抛；保险起见兜住，不让一拍子砸掉计时器
      console.error('[webhooks] 投递异常已忽略：', (err as Error)?.message ?? err);
    } finally {
      queued.delete(deliveryId);
    }
  }

  async function tick(): Promise<void> {
    if (stopping) return;
    const nowMs = now();
    try {
      const d = db.t.webhook_deliveries;
      // 积压放弃线：创建超过 20 分钟还 pending 的一律 dropped（含停用/已删地址上无人认领的积压）
      await db.d.update(d)
        .set({ status: 'dropped', last_error: '待发超过 20 分钟——放弃投递' })
        .where(and(eq(d.status, 'pending'), lt(d.created_at, new Date(nowMs - MAX_AGE_MS))));
      // 到点的行：pending、next_attempt_at 空或 ≤ now、还没到放弃线；同地址按创建先后出队（串行的次序）
      const due = await db.d.select({ id: d.id, webhook_id: d.webhook_id }).from(d)
        .where(and(
          eq(d.status, 'pending'),
          or(isNull(d.next_attempt_at), lte(d.next_attempt_at, new Date(nowMs))),
          gte(d.created_at, new Date(nowMs - MAX_AGE_MS)),
        ))
        .orderBy(d.webhook_id, d.created_at);
      for (const row of due) {
        if (queued.has(row.id)) continue;
        queued.add(row.id);
        const prev = chains.get(row.webhook_id) ?? Promise.resolve();
        const next = prev.then(() => deliver(row.id));
        chains.set(row.webhook_id, next);
        // 链尾收尾：它还是这个地址的当前链时摘掉，防 Map 无界增长
        void next.then(() => {
          if (chains.get(row.webhook_id) === next) chains.delete(row.webhook_id);
        });
      }
    } catch {
      // 拍子级错误（库暂不可用等）不外抛：下一拍再试
    }
  }

  timer = setInterval(() => { void tick(); }, pollMs);
  if (typeof timer.unref === 'function') timer.unref(); // 不挂住进程退出

  return () => {
    stopping = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    // 等在途投递结束（关闭服务器时不留半截请求）
    return Promise.allSettled([...chains.values()]).then(() => undefined);
  };
}

/** 单条投递（一次尝试）：读行→校验地址与密钥→发请求→按结果落状态。只落库不抛。 */
async function deliverOnce(
  db: DbHandle,
  deliveryId: string,
  ctx: { fetch: typeof globalThis.fetch; now: () => number; timeoutMs: number },
): Promise<void> {
  const d = db.t.webhook_deliveries;
  const row = (await db.d.select().from(d).where(eq(d.id, deliveryId)))[0];
  if (!row || row.status !== 'pending') return; // 已删/已重投/别处已处理
  const hook = (await db.d.select().from(db.t.webhooks).where(eq(db.t.webhooks.id, row.webhook_id)))[0];
  if (!hook) {
    await db.d.update(d).set({ status: 'dropped', last_error: '接收地址已删除' }).where(eq(d.id, row.id));
    return;
  }
  if (hook.status !== 'active') return; // 停用的地址不投：积压按 20 分钟规则放弃，不算它的失败
  const secret = resolveKey(webhookSecretKey(hook.id));
  const nowMs = ctx.now();
  const ts = Math.floor(nowMs / 1000);
  // 请求体发什么就签什么（规范明言：签名对序列化逐字节敏感）
  const body = JSON.stringify({ id: row.id, timestamp: ts, type: row.event, data: row.payload ?? {} });
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'webhook-id': row.id,
    'webhook-timestamp': String(ts),
  };
  if (secret === undefined) {
    // 密钥没了（保险箱被手改）：记一次失败尝试，指路人话——轮换一次密钥即可恢复
    await failAttempt(db, row, nowMs, `签名密钥缺失（保险箱里没有 ${webhookSecretKey(hook.id)}）——在设置里轮换一次密钥即可恢复`);
    return;
  }
  headers['webhook-signature'] = `v1,${signDelivery(secret, `${row.id}.${ts}.${body}`)}`;

  let errorText: string;
  const abort = new AbortController();
  try {
    const timer = setTimeout(() => abort.abort(), ctx.timeoutMs);
    let res: Response;
    try {
      res = await ctx.fetch(hook.url, { method: 'POST', headers, body, signal: abort.signal });
    } finally {
      clearTimeout(timer);
    }
    // 任意 2xx 即送达；不读响应体（规范：跟随重定向徒增负担，3xx 也算失败）
    if (res.status >= 200 && res.status < 300) {
      await db.d.update(d).set({
        status: 'delivered',
        attempts: row.attempts + 1,
        delivered_at: new Date(nowMs),
        last_error: null,
      }).where(eq(d.id, row.id));
      return;
    }
    errorText = `接收服务回了 HTTP ${res.status}`;
  } catch (err) {
    errorText = abort.signal.aborted
      ? `等待 ${Math.round(ctx.timeoutMs / 1000)} 秒没回应——单次等待超时`
      : String((err as Error)?.message ?? err);
  }
  await failAttempt(db, row, nowMs, errorText);
}

/** 一次失败尝试的落库：没到 3 次 → 排下一次（第 1 次失败后 5–10 秒、第 2 次后 20–40 秒）；到 3 次 → failed */
async function failAttempt(db: DbHandle, row: { id: string; attempts: number }, nowMs: number, errorText: string): Promise<void> {
  const d = db.t.webhook_deliveries;
  const attempts = Math.min(row.attempts + 1, MAX_ATTEMPTS);
  if (attempts >= MAX_ATTEMPTS) {
    await db.d.update(d).set({ status: 'failed', attempts, last_error: errorText }).where(eq(d.id, row.id));
    return;
  }
  const [min, max] = attempts === 1 ? RETRY_FIRST_MS : RETRY_SECOND_MS;
  const delay = min + Math.floor(Math.random() * (max - min + 1));
  await db.d.update(d).set({ attempts, next_attempt_at: new Date(nowMs + delay), last_error: errorText }).where(eq(d.id, row.id));
}

/** Standard Webhooks v1 对称签名：剥掉 whsec_ 前缀，剩余部分按 base64 解码成原始字节当 HMAC 密钥
 *  （参考实现同款——不带前缀的密钥同样按 base64 解）。 */
export function signDelivery(secret: string, content: string): string {
  const raw = secret.startsWith('whsec_') ? secret.slice('whsec_'.length) : secret;
  return createHmac('sha256', Buffer.from(raw, 'base64')).update(content, 'utf8').digest('base64');
}

// —— 服务层（tRPC 面：webhooks.ts router 调这里）——

function rowToView(row: {
  id: string; url: string; events: string[]; status: string; created_at: Date; updated_at: Date;
}, hasSecret: boolean): WebhookView {
  return {
    id: row.id,
    url: row.url,
    events: row.events ?? [],
    status: row.status as WebhookStatus,
    hasSecret,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function deliveryToView(row: {
  id: string; webhook_id: string; event: string; status: string; attempts: number;
  next_attempt_at: Date | null; last_error: string | null; created_at: Date; delivered_at: Date | null;
  payload: Record<string, unknown>;
}): DeliveryView {
  return {
    id: row.id,
    webhookId: row.webhook_id,
    event: row.event,
    status: row.status as DeliveryStatus,
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at?.toISOString() ?? null,
    lastError: row.last_error,
    createdAt: row.created_at.toISOString(),
    deliveredAt: row.delivered_at?.toISOString() ?? null,
    payload: row.payload ?? {},
  };
}

async function webhookOr404(db: DbHandle, id: string) {
  const row = (await db.d.select().from(db.t.webhooks).where(eq(db.t.webhooks.id, id)))[0];
  if (!row) throw new ContractError(404, `未找到该接收地址（${id}）`);
  return row;
}

/** 保存（新建/编辑）。密钥：新建没给就生成；只在本次回包里回一次原文，之后一切回包只给 hasSecret；
 *  编辑不给 secret＝保留原密钥。 */
export async function saveWebhook(db: DbHandle, input: WebhookSaveBody): Promise<{ webhook: WebhookView; secret?: string }> {
  assertWebhookUrl(input.url);
  const events = input.events ?? [];
  const w = db.t.webhooks;
  if (input.id === undefined) {
    const id = `wh-${randomUUID()}`;
    const secret = input.secret ?? generateWebhookSecret();
    setKey(webhookSecretKey(id), secret);
    const rows = await db.d.insert(w).values({ id, url: input.url.trim(), events, status: 'active' }).returning();
    return { webhook: rowToView(rows[0]!, true), secret };
  }
  const existing = await webhookOr404(db, input.id);
  const secretGiven = input.secret !== undefined;
  if (secretGiven) setKey(webhookSecretKey(existing.id), input.secret!);
  await db.d.update(w).set({ url: input.url.trim(), events, updated_at: new Date() }).where(eq(w.id, existing.id));
  const fresh = await webhookOr404(db, existing.id);
  return { webhook: rowToView(fresh, resolveKey(webhookSecretKey(existing.id)) !== undefined) };
}

/** 清单：每个地址附最近 5 条投递的状态（新的在前）。密钥只给 hasSecret。 */
export async function listWebhooks(db: DbHandle): Promise<{ webhooks: WebhookListView[] }> {
  const w = db.t.webhooks;
  const d = db.t.webhook_deliveries;
  const rows = await db.d.select().from(w).orderBy(desc(w.created_at));
  const ids = rows.map(r => r.id);
  const recentRows = ids.length === 0 ? [] : await db.d.select({
    id: d.id, webhook_id: d.webhook_id, event: d.event, status: d.status, created_at: d.created_at,
  }).from(d).where(inArray(d.webhook_id, ids)).orderBy(desc(d.created_at));
  const byHook = new Map<string, RecentDeliveryView[]>();
  for (const r of recentRows) {
    const list = byHook.get(r.webhook_id);
    if (list) {
      if (list.length < 5) list.push({ id: r.id, event: r.event, status: r.status as DeliveryStatus, createdAt: r.created_at.toISOString() });
    } else {
      byHook.set(r.webhook_id, [{ id: r.id, event: r.event, status: r.status as DeliveryStatus, createdAt: r.created_at.toISOString() }]);
    }
  }
  return {
    webhooks: rows.map(row => ({
      ...rowToView(row, resolveKey(webhookSecretKey(row.id)) !== undefined),
      recent: byHook.get(row.id) ?? [],
    })),
  };
}

/** 启用/停用 */
export async function setWebhookStatus(db: DbHandle, id: string, status: WebhookStatus): Promise<{ webhook: WebhookView }> {
  const existing = await webhookOr404(db, id);
  await db.d.update(db.t.webhooks).set({ status, updated_at: new Date() }).where(eq(db.t.webhooks.id, existing.id));
  const fresh = await webhookOr404(db, id);
  return { webhook: rowToView(fresh, resolveKey(webhookSecretKey(id)) !== undefined) };
}

/** 删除：连带清投递记录与保险箱里的密钥（原记录不保留——它不是变更日志） */
export async function deleteWebhook(db: DbHandle, id: string): Promise<void> {
  const existing = await webhookOr404(db, id);
  await db.d.delete(db.t.webhook_deliveries).where(eq(db.t.webhook_deliveries.webhook_id, existing.id));
  await db.d.delete(db.t.webhooks).where(eq(db.t.webhooks.id, existing.id));
  deleteKey(webhookSecretKey(existing.id));
}

/** 轮换密钥：生成新密钥入保险箱；原文只在本次回包里给一次 */
export async function rotateWebhookSecret(db: DbHandle, id: string): Promise<{ secret: string }> {
  const existing = await webhookOr404(db, id);
  const secret = generateWebhookSecret();
  setKey(webhookSecretKey(existing.id), secret);
  return { secret };
}

/** 投递记录：新的在前，100 条（看请求体/失败原因/重投都在这条清单上） */
export async function listWebhookDeliveries(db: DbHandle, id: string): Promise<{ deliveries: DeliveryView[] }> {
  await webhookOr404(db, id);
  const d = db.t.webhook_deliveries;
  const rows = await db.d.select().from(d).where(eq(d.webhook_id, id)).orderBy(desc(d.created_at)).limit(100);
  return { deliveries: rows.map(deliveryToView) };
}

/** 重投：把那条通知复制成一条新的待发再投一次（原记录不动——审计轨迹不缺号） */
export async function redeliverDelivery(db: DbHandle, deliveryId: string): Promise<{ delivery: DeliveryView }> {
  const d = db.t.webhook_deliveries;
  const row = (await db.d.select().from(d).where(eq(d.id, deliveryId)))[0];
  if (!row) throw new ContractError(404, `未找到该投递记录（${deliveryId}）`);
  await webhookOr404(db, row.webhook_id);
  const copy = {
    id: `whd-${randomUUID()}`,
    webhook_id: row.webhook_id,
    event: row.event,
    payload: row.payload ?? {},
    status: 'pending' as const,
    attempts: 0,
    // next_attempt_at 留空＝立即到期（与 notify 同一语义）
  };
  await db.d.insert(d).values(copy);
  return { delivery: deliveryToView({ ...copy, next_attempt_at: null, last_error: null, created_at: new Date(), delivered_at: null }) };
}

/** 发测试事件：排一条 webhook.test 给这个地址（按 id 直达，不走订阅过滤——「发测试」就是要看到它到达；
 *  停用中的地址给 400 人话） */
export async function queueWebhookTest(db: DbHandle, id: string): Promise<{ delivery: DeliveryView }> {
  const hook = await webhookOr404(db, id);
  if (hook.status !== 'active') throw new ContractError(400, '该接收地址已停用——先启用，再发测试事件');
  const delivery = {
    id: `whd-${randomUUID()}`,
    webhook_id: hook.id,
    event: 'webhook.test',
    payload: { id: hook.id, summary: `Hardesk 测试事件——收到即说明 ${hook.url} 的 Webhook 配置工作正常` },
    status: 'pending' as const,
    attempts: 0,
    // next_attempt_at 留空＝立即到期（与 notify 同一语义）
  };
  await db.d.insert(db.t.webhook_deliveries).values(delivery);
  return { delivery: deliveryToView({ ...delivery, next_attempt_at: null, last_error: null, created_at: new Date(), delivered_at: null }) };
}

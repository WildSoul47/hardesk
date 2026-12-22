// 会话的 REST 面（2026-12-21 乙档）：三个接口里的「列历史」「发事件」「实时流」，是 Hono 子应用——
// 由 serve.ts 挂载（单仓 app.route('/api/sessions', sessionRoutes(ctx, identity))；聚合模式每项目
// app.route(`/api/p/<项目名>/sessions`, …)，挂载点须在 /api 终局兜底 catch-all 之前）。
// 模式照 serve.ts 的 projectApp（文件合同子应用）：权限闸 authed(action) → 入参校验（zValidator）→ 处理；
// 服务层与 tRPC / 引擎共用 backend/sessions.ts，ContractError 由主应用的 onError 折成 { error, … } 回包。
// - GET  /:id/events  — 列历史（names=逗号分隔事件名；processed_at=ISO 大于等于（断线续传锚点）；cursor；limit）。
//   权限 read——事件历史是运行记录，成员都该看得见。
// - POST /:id/events  — 发一批客户端事件（1–10 条，整批原子校验）。权限 file（与 tRPC sessionsCreate/Update 同级）。
//   成功 201 { events, errors }；校验失败 400 { error, errors }（ContractError.extra.errors）；状态冲突 409。
// - GET  /:id/stream  — 实时流（SSE，live-only：只推连接建立之后发出的事件，绝不回放历史——先开流再发第一条消息）。
//   权限 read。帧格式：`id: <事件id>\nevent: <名字>\ndata: <JSON 载荷＋created_at>\n\n`；连上先发 `retry: 2000`，
//   之后每 15 秒一帧 `: ping` 注释保活（pingIntervalMs 可覆盖，测试注入毫秒级）；断开即清理订阅与计时器。
//   工作台与引擎是两个进程：本进程发出的事件走内存订阅即时推；引擎进程写进库的（节点会话）靠读表补推（pollIntervalMs）。
import '../shared/schemas/locale.js'; // Zod 内置报错用中文（入口引一次）
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { isSameSiteMutation, AccessError, type AccessAction, type Identity, type Viewer } from './auth.js';
import type { ProjectCtx } from './serve.js';
import type { SessionEventRow } from './sessions.js';
import {
  appendUserEvents, lastSessionEventId, listSessionEvents, subscribeSessionEvents,
} from './sessions.js';
import { userEventsBatch } from '../shared/schemas/sessions.js';

/** 子应用的 Context 形状（照 serve.ts 的 ProjectEnv：权限闸把 viewer 放进 c.var.viewer） */
type SessionEnv = { Variables: { viewer: Viewer } };

/** JSON 应答（照 serve.ts 的 jres：2 空格缩进 + application/json; charset=utf-8） */
function jres(c: Context, code: number, body: unknown): Response {
  return c.body(JSON.stringify(body, null, 2), code as never, { 'content-type': 'application/json; charset=utf-8' });
}

/** 入参校验不过的回包（照 projectApp 的 badBody）：与合同校验同款 400 { error, errors } */
function badBody(result: { success: true } | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } }, c: Context) {
  if (result.success) return;
  return jres(c, 400, { error: '请求体不符合要求', errors: result.error.issues.map(i => `${i.path.map(String).join('.')}: ${i.message}`) });
}

/** 实时流的路由选项：ping 保活间隔毫秒（缺省 15000，规格 05「断线续传」的 15 秒 ping；测试注入毫秒级不真等）；
 *  pollIntervalMs 读表补推的间隔毫秒（缺省 1000） */
export interface SessionRouteOptions {
  pingIntervalMs?: number;
  pollIntervalMs?: number;
}

/** 一条会话事件 → SSE 帧：`id: <id>\nevent: <name>\ndata: <JSON 载荷＋created_at>\n\n`（导出给测试对帧） */
export function sessionEventFrame(event: SessionEventRow): string {
  const data = JSON.stringify({ ...event.payload, created_at: event.created_at.toISOString() });
  return `id: ${event.id}\nevent: ${event.name}\ndata: ${data}\n\n`;
}

/** 会话子应用（ctx/identity 照 projectApp 传法；options 只带实时流的保活节奏） */
export function sessionRoutes(ctx: ProjectCtx, identity: Identity, options: SessionRouteOptions = {}): Hono<SessionEnv> {
  const h = new Hono<SessionEnv>();
  /** 权限闸（照 projectApp 的 authed）：schema 取 ctx.db.schema；未登录 401；非 GET 先过 same-site；
   *  AccessError → 对应状态码人话回包。铁律同源：每条路由必须先过 authed(<action>)。 */
  const authed = (action: AccessAction): MiddlewareHandler<SessionEnv> => async (c, next) => {
    if (c.req.method !== 'GET' && !isSameSiteMutation(c.req.raw)) {
      return jres(c, 403, { error: '跨站写入已拒绝（Origin 与站点不符）' });
    }
    let viewer: Viewer;
    try {
      viewer = await identity.require(await identity.viewer(c.req.raw.headers), action, ctx.db.schema);
    } catch (err) {
      if (err instanceof AccessError) return jres(c, err.status, { error: err.message });
      throw err;
    }
    c.set('viewer', viewer);
    await next();
  };

  const idParam = zValidator('param', z.object({ id: z.string().min(1) }));
  const eventsBody = zValidator('json', userEventsBatch, badBody);
  /** 列历史的 query：names=逗号分隔的事件名；processed_at=ISO（大于等于，含端点）；cursor=上一页末尾的事件 id；
   *  limit=单页上限（服务层缺省 100、最大 500）。 */
  const eventsQuery = zValidator('query', z.object({
    names: z.string().optional(),
    processed_at: z.string().optional(),
    cursor: z.string().optional(),
    limit: z.coerce.number().int().positive().optional(),
  }));

  // —— 列历史（三个接口之二）————————————————————————————————
  h.get('/:id/events', authed('read'), idParam, eventsQuery, async c => {
    const { id } = c.req.valid('param');
    const q = c.req.valid('query');
    const names = q.names ? q.names.split(',').map(s => s.trim()).filter(Boolean) : undefined;
    const result = await listSessionEvents(ctx.db, id, {
      names: names && names.length > 0 ? names : undefined,
      processedAtGte: q.processed_at,
      cursor: q.cursor,
      limit: q.limit,
    });
    return jres(c, 200, result);
  });

  // —— 发事件（三个接口之一）：整批原子——一条非法 400 零写入；状态闸不过 409 零写入 ————————
  h.post('/:id/events', authed('file'), idParam, eventsBody, async c => {
    const { id } = c.req.valid('param');
    const result = await appendUserEvents(ctx.db, id, c.req.valid('json').events, c.get('viewer').id);
    return jres(c, 201, result);
  });

  // —— 实时流（三个接口之三，live-only）：连上先 retry，再只推连接之后发出的事件 ————————
  // 两条路一起走：本进程发出的事件走内存订阅（即时）；别的进程写进库的事件（节点会话由引擎进程写）靠读表补推——
  // 连接这一刻记下最后一条，之后每拍按游标把它之后的新事件推出去（按 id 去重，两条路撞上同一条只推一次）。
  h.get('/:id/stream', authed('read'), idParam, async c => {
    const { id } = c.req.valid('param');
    // 起点＝连接这一刻的最后一条事件（也是存在性检查：不存在的会话在开流之前就回 404 JSON——流一旦开了就只剩事件帧，错误说不清）。
    // 这一步放在最前面、与订阅之间不隔任何 await：别的进程在这之间写进库的事件才不会两头落空
    const boundary = await lastSessionEventId(ctx.db, id);
    const pingMs = options.pingIntervalMs ?? 15_000;
    const pollMs = options.pollIntervalMs ?? 1000;
    const enc = new TextEncoder();
    let unsubscribe: (() => void) | null = null;
    let ping: NodeJS.Timeout | null = null;
    let polling: NodeJS.Timeout | null = null;
    let closed = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (chunk: string) => {
          if (closed) return;
          try { controller.enqueue(enc.encode(chunk)); } catch { /* 客户端已断：cancel/abort 会来收尾 */ }
        };
        const cleanup = () => {
          if (closed) return;
          closed = true;
          if (ping) { clearInterval(ping); ping = null; }
          if (polling) { clearTimeout(polling); polling = null; }
          if (unsubscribe) { unsubscribe(); unsubscribe = null; }
          try { controller.close(); } catch { /* 已关 */ }
        };
        const pushed = new Set<string>(); // 推过的事件 id（内存订阅与读表撞上同一条只推一次）
        const push = (event: SessionEventRow) => {
          if (closed || pushed.has(event.id)) return;
          pushed.add(event.id);
          if (pushed.size > 5000) { const oldest = pushed.values().next().value; if (oldest) pushed.delete(oldest); }
          send(sessionEventFrame(event));
        };
        send('retry: 2000\n\n'); // 断线重连节奏
        unsubscribe = subscribeSessionEvents(id, push);
        ping = setInterval(() => send(': ping\n\n'), pingMs);
        ping.unref?.(); // 计时器不吊住进程——没人读流（测试结束）也能退出
        // 读表补推：游标从连接这一刻的最后一条起；会话当时还没有事件就从空集算起（之后出现的都是连接之后发出的）
        let cursor: string | undefined = boundary ?? undefined;
        const tick = async () => {
          if (closed) return;
          let waitMs = pollMs;
          try {
            const page = await listSessionEvents(ctx.db, id, { ...(cursor ? { cursor } : {}), limit: 500 });
            for (const event of page.events) push(event);
            if (page.events.length > 0) cursor = page.events.at(-1)!.id;
            if (page.nextCursor) waitMs = 0; // 这一页翻满了还有下一页：紧接着读，不等一个节拍
          } catch {
            cleanup(); // 会话没了（查无此会话）：流到此为止
            return;
          }
          if (!closed) { polling = setTimeout(() => { void tick(); }, waitMs); polling.unref?.(); }
        };
        void tick();
        c.req.raw.signal.addEventListener('abort', cleanup);
      },
      cancel() { // 客户端断开（reader.cancel / 连接关闭）
        closed = true;
        if (ping) { clearInterval(ping); ping = null; }
        if (polling) { clearTimeout(polling); polling = null; }
        if (unsubscribe) { unsubscribe(); unsubscribe = null; }
      },
    });
    // 注意：serve.ts 的全站响应头中间件会给 /api/* 再盖一层 Cache-Control: no-store——SSE 的
    // no-cache 若被盖掉不影响语义（no-store 更强）；要在网关/代理层精确保 no-cache，挂载时豁免本路径。
    return new Response(stream, {
      headers: {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        'x-accel-buffering': 'no',
      },
    });
  });

  return h;
}

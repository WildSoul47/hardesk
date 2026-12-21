import type { Server } from 'node:http';
import { TRPCError } from '@trpc/server';
import { getHTTPStatusCodeFromError } from '@trpc/server/http';
import { makeIdentity, type Identity, type Viewer } from '../auth.js';
import { createHardeskServer, testAppRouterOf, type ServeOpts } from '../serve.js';
import { FailCause, inputFailureOf } from '../trpc/base.js';
import { readyArConfig } from './ar-config-fixture.js';

/** 夹具里的实例管理员（createTestServer 的会话恒为此人） */
export const TEST_VIEWER: Viewer = { id: 'test-operator', name: 'test-operator', email: 'operator@example.test', isAdmin: true };

// 业务路由测试不需要创建全局账号。认证本身另由 auth.test 的真实会话覆盖。
// 同理默认三支柱已就绪：这些用例测的是别的东西；AR 与就绪闸的用例自己注入所需的存储
// （ServeOpts.arConfig 是按项目的工厂；缺省恒返回同一个已就绪的内存实现）。
export function createTestServer(opts: ServeOpts) {
  const identity: Identity = {
    ...makeIdentity(),
    viewer: async () => TEST_VIEWER,
    role: async () => 'approver',
    require: async () => TEST_VIEWER,
  };
  return createHardeskServer({ ...opts, identity, arConfig: opts.arConfig ?? (() => readyArConfig()) });
}

/** createCaller 入口（批 5 REST 收口）：按 viewer 身份直接调 procedure，权限判定照常走注入的 identity。
 *  缺省=夹具里的实例管理员；传 null=未登录；换身份须配 createHardeskServer 的真闸 identity
 *  （夹具 identity 的 require 恒放行管理员，测不了越权）。 */
export function callerOf(server: Server, viewer: Viewer | null = TEST_VIEWER) {
  const router = testAppRouterOf(server);
  if (!router) throw new Error('测试环境应把 appRouter 挂在 server 上');
  return router.createCaller({ viewer });
}

export interface RestResponse {
  /** 成功恒 200；procedure 抛错取 tRPC 码表折出的 HTTP 状态 */
  status: number;
  ok: boolean;
  /** 成功=procedure 返回值；失败={ error: 人话, ...附加数据 }。类型照旧 REST 的 res.json() 给 any——
   *  成功与失败两种形状并存，由断言 status 之后各取所需 */
  json: () => Promise<any>;
}

/** 旧 REST 断言形状的 tRPC 等价物：把 procedure 调用折成 { status, ok, json() }——迁测试时只换请求行，
 *  断言（状态码 / error 人话 / errors 数组）原样保留。
 *  - procedure 抛 TRPCError：status 取 tRPC 自己的码表（与服务端线格式同一张表 getHTTPStatusCodeFromError）；
 *    json()={ error: 人话, ...附加数据 }（errors / reason / problems，与 REST 旧回包同名同形）；
 *  - 非 TRPCError 的异常：等同线上的 500（procedure 内未处理异常在 HTTP 面就是 INTERNAL_SERVER_ERROR）。 */
export async function rest(call: Promise<unknown>): Promise<RestResponse> {
  try {
    const data = await call;
    return { status: 200, ok: true, json: async () => data };
  } catch (err) {
    if (err instanceof TRPCError) {
      const extra = err.cause instanceof FailCause ? err.cause.payload : undefined;
      // 入参校验失败在 HTTP 面由 errorFormatter 整理成人话；这里不经过它，按同一份整理走，回包与线格式同形
      const inputFailure = inputFailureOf(err);
      return { status: getHTTPStatusCodeFromError(err), ok: false, json: async () => ({ error: inputFailure?.error ?? err.message, ...(extra ?? {}), ...(inputFailure ? { errors: inputFailure.errors } : {}) }) };
    }
    return { status: 500, ok: false, json: async () => ({ error: String((err as Error)?.message ?? err) }) };
  }
}

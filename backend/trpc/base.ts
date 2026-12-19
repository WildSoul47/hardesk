// hardesk tRPC 基础层（批 2 起 router 按域拆分后的公共件）：context 类型、统一抛错、权限闸与项目定位。
// - t：initTRPC + errorFormatter——FailCause 携带的附加数据（errors/reason/problems）合并进 error.data，
//   前端 toApiError 按固定键读回 ApiError（errors/code）。
// - open()/requireAccess()：默认拒绝的唯一正道（会话闸→别名定位→动作闸，次序铁律见 open 注释）。
import { DrizzleQueryError } from 'drizzle-orm';
import { initTRPC, TRPCError } from '@trpc/server';
import type { AccessAction, AccessError, Identity, Viewer } from '../auth.js';
import type { ArConfigStore } from '../ar-config.js';
import type { ArRun } from '../ar.js';
import type { WorkspaceEntry } from '../workspace.js';
import type { ProjectCtx } from '../serve.js';
import { ContractError } from '../contract-error.js';
import { formatIssues, type ZodFailure, type ZodIssueLike } from '../../shared/schemas/format.js';

/** 人审动作身份（引擎判官留痕）：userId=会话稳定用户 ID；project=授权所用的规范 schema（ctx.db.schema，与自动闸区分）。 */
export interface JudgeActor {
  userId: string;
  project: string;
}

/** router 依赖（createHardeskServer 闭包内注入）——projects 是活 Map，PUT config 刷新 ctx 即时可见 */
export interface TrpcDeps {
  projects: Map<string, ProjectCtx>;
  multi: boolean;
  registry: WorkspaceEntry[];
  /** 权限判定唯一源（必填不给缺省——默认拒绝不兜底；保留的 REST 文件合同走同一份注入） */
  identity: Identity;
  /** AR 三支柱的实例级配置：新建工作流前的就绪闸（与 REST PUT /api/workflow 同源） */
  arConfig: ArConfigStore;
  /** 实例启动仓的根（AR 三支柱验证用） */
  rootRepo: string;
  /** 测试注入的 AR 验证执行器（仅测试可传，serve.ts 已把关） */
  arCheckRun?: ArRun;
}

// project 选择输入 P 已随入参 schema 迁到仓库根 shared/schemas/common.ts（批 7：前后端共用）。

/** 人话 400（BAD_REQUEST code + 人话消息；文件合同类错误请抛 ContractError 走 contract()） */
export function bad(message: string): never {
  throw new TRPCError({ code: 'BAD_REQUEST', message });
}

/** 错误附加数据（批 1）：随 TRPCError 的 cause 带到客户端，由 errorFormatter 合并进 error.data。
 *  errors=校验类一次回全的逐条人话；reason=机器可读原因（如 ar_not_ready）；problems=结构化问题表。 */
export interface FailData {
  errors?: string[];
  reason?: string;
  problems?: unknown;
}
export class FailCause extends Error {
  constructor(public readonly payload: FailData) { super('hardesk-fail'); }
}
/** 统一抛错辅助：code 决定 HTTP 状态，data 走 errorFormatter 合并（前端 toApiError 按固定键读） */
export function fail(code: TRPCError['code'], message: string, data?: FailData): never {
  throw new TRPCError({ code, message, cause: data ? new FailCause(data) : undefined });
}
/** HTTP 状态 → TRPCError code（服务层错误类带 status 时的统一映射；与 tRPC 的 code↔HTTP 表一致） */
export function codeForStatus(status: number): TRPCError['code'] {
  switch (status) {
    case 400: return 'BAD_REQUEST';
    case 401: return 'UNAUTHORIZED';
    case 403: return 'FORBIDDEN';
    case 404: return 'NOT_FOUND';
    case 409: return 'CONFLICT';
    case 413: return 'PAYLOAD_TOO_LARGE';
    case 422: return 'UNPROCESSABLE_CONTENT';
    default: return 'INTERNAL_SERVER_ERROR';
  }
}
/** 按 status 抛带人话的 TRPCError（可选附加数据） */
export function failStatus(status: number, message: string, data?: FailData): never {
  fail(codeForStatus(status), message, data);
}

/** 文件合同服务层的错误折算（批 5 REST 收口）：ContractError → 同 status 的 TRPCError，附加数据（errors/
 *  reason/problems）经 errorFormatter 并进 error.data；其余异常原样上抛。与同名 REST 路由回同一份人话。 */
export function contractSync<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof ContractError) failStatus(err.status, err.message, err.extra);
    throw err;
  }
}
export async function contract<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ContractError) failStatus(err.status, err.message, err.extra);
    throw err;
  }
}

/** 入参校验失败（tRPC 在进 resolver 之前用入参 schema 查出来的）：tRPC 抛 BAD_REQUEST、把 ZodError 挂在 cause 上，
 *  message 是一串 JSON。这里认出它并整理成与其他入口同一个人话形状；不是这一类的返回 null。
 *  导出给测试夹具的 rest() 用——那条路不经过 errorFormatter，但回包要和线格式同形。 */
export function inputFailureOf(error: TRPCError): ZodFailure | null {
  if (error.code !== 'BAD_REQUEST' || error.cause instanceof FailCause) return null;
  const issues = (error.cause as { issues?: unknown } | undefined)?.issues;
  if (!Array.isArray(issues) || issues.length === 0) return null;
  return formatIssues(issues.filter((issue): issue is ZodIssueLike =>
    !!issue && typeof issue === 'object' && Array.isArray(issue.path) && typeof issue.message === 'string'));
}

export const t = initTRPC.context<{ viewer: Viewer | null }>().create({
  errorFormatter({ shape, error }) {
    const extra = error.cause instanceof FailCause ? error.cause.payload : undefined;
    const inputFailure = inputFailureOf(error);
    // 数据库错误还原成驱动原始错误（Drizzle 的包装消息带 SQL 全文与参数值，不能进界面提示；见 pg.ts dbError）
    const message = inputFailure ? inputFailure.error
      : error.cause instanceof DrizzleQueryError && error.cause.cause instanceof Error
        ? error.cause.cause.message
        : error.message;
    const data = { ...shape.data, ...(extra ?? {}), ...(inputFailure ? { errors: inputFailure.errors } : {}) };
    return { ...shape, message, data };
  },
});

export interface TrpcCore {
  deps: TrpcDeps;
  requireAccess(viewer: Viewer | null, action: AccessAction, schema?: string): Promise<Viewer>;
  /** 权限闸+项目定位（默认拒绝的唯一正道）：会话闸→别名定位→动作闸 */
  open(viewer: Viewer | null, action: AccessAction, project?: string): Promise<{ proj: ProjectCtx; viewer: Viewer }>;
  judgeOf(viewer: Viewer, proj: ProjectCtx): JudgeActor;
}

export function createCore(deps: TrpcDeps): TrpcCore {
  const { projects, multi, identity } = deps;

  async function requireAccess(viewer: Viewer | null, action: AccessAction, schema?: string): Promise<Viewer> {
    try {
      return await identity.require(viewer, action, schema);
    } catch (err) {
      const status = (err as AccessError | null)?.status;
      if (status === 401 || status === 403) {
        throw new TRPCError({
          code: status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN',
          message: String((err as Error)?.message ?? (status === 401 ? '未登录' : '权限不足')),
        });
      }
      throw err;
    }
  }

  /** 权限闸+项目定位（默认拒绝的唯一正道）：每个 procedure 显式声明 AccessAction 才拿得到 ProjectCtx。
   *  - 次序铁律：①会话闸先行（require 'session'——未登录 401，先于别名解析，不向匿名探测者泄露
   *    「哪些项目别名存在」）；②别名定位（项目名只做 Map 查找：单仓缺省 default/多仓缺省/未知名人话 400，
   *    人话 400）；③动作闸。
   *  - 授权判定只认解析后的 ctx.db.schema（规范 schema，不认显示名/路由别名——改名/换聚合形态授权不漂移）：
   *    read/file/approve 走 require(viewer, action, ctx.db.schema)（项目域：成员/审批人）；
   *    manage 走 require(viewer, 'manage')（实例域：实例管理员）。
   *  - 拒绝：AccessError{status} → UNAUTHORIZED(401)/FORBIDDEN(403) 人话直传；闸先于一切业务读写。 */
  async function open(viewer: Viewer | null, action: AccessAction, project?: string): Promise<{ proj: ProjectCtx; viewer: Viewer }> {
    await requireAccess(viewer, 'session'); // ① 会话闸（纯内存判定，无别名信息外泄）
    if (project === undefined) {
      if (multi) bad('多项目模式：procedure 需带 project 输入（projects 查询看清单）');
      project = 'default';
    }
    const proj = projects.get(project);
    if (!proj) bad(`无此项目 ${project}（projects 查询看清单）`); // ② 别名定位（已登录者的人话 400）
    const who = await requireAccess(viewer, action, action === 'manage' ? undefined : proj.db.schema); // ③ 动作闸
    return { proj, viewer: who };
  }

  /** 判官身份组装（坐标签名：engine 判官函数收此尾参，事件与自动闸区分） */
  const judgeOf = (viewer: Viewer, proj: ProjectCtx): JudgeActor => ({ userId: viewer.id, project: proj.db.schema });

  return { deps, requireAccess, open, judgeOf };
}

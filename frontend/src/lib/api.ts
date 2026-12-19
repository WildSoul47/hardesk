// 前端的接口错误（批 5 REST 收口后，前端只剩两种通道：tRPC 数据面——lib/trpc.ts；Better Auth 的登录登出——lib/identity.ts）。
// 页面代码只认 ApiError：tRPC 错误经 toApiError 折算，message / errors / status / code 四样取法不变。
import { TRPCClientError } from '@trpc/client'

/** 引擎接口的错误：message=后端的 error 字段（人话）；errors=校验类接口一次回的全部问题（没有则为空）；
 * status=HTTP 状态码（tRPC 的 data.httpStatus——401 判定「未登录」用）；
 * code=后端给的机器可读错误码（如 AR 三支柱未就绪的 ar_not_ready，取自 error.data.reason），没有则为 undefined */
export class ApiError extends Error {
  errors: string[];
  status: number;
  code: string | undefined;
  constructor(message: string, errors: string[] = [], status = 0, code?: string) {
    super(message);
    this.errors = errors;
    this.status = status;
    this.code = code;
  }
}

/** 会话失效统一出口：任何数据调用回 401 → 硬跳 /login 并带回跳地址。
 * 硬导航（非 SPA 路由）是有意的——清掉全部在途状态，杜绝旧会话的缓存残留。 */
function redirectToLogin(): void {
  if (window.location.pathname === '/login' || window.location.pathname.startsWith('/invite')) return;
  const next = `${window.location.pathname}${window.location.search}`;
  window.location.replace(`/login?redirect=${encodeURIComponent(next)}`);
}

/** tRPC 错误 → ApiError：status 取 data.httpStatus；errors / reason 来自服务端 errorFormatter 合并的附加数据
 *  （固定键名）；401 硬跳登录。已经是 ApiError 的原样返回，其余按普通错误兜底。 */
export function toApiError(err: unknown): ApiError {
  if (err instanceof ApiError) return err;
  if (err instanceof TRPCClientError) {
    const data = (err.data ?? {}) as { httpStatus?: unknown; errors?: unknown; reason?: unknown };
    const status = typeof data.httpStatus === 'number' ? data.httpStatus : 0;
    if (status === 401) redirectToLogin();
    const errors = Array.isArray(data.errors) ? data.errors.filter((x): x is string => typeof x === 'string') : [];
    const code = typeof data.reason === 'string' ? data.reason : undefined;
    return new ApiError(err.message, errors, status, code);
  }
  return new ApiError(err instanceof Error ? err.message : String(err));
}

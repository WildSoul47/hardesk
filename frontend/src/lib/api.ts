// 引擎 API fetch 封装（同源 /api——dev 期 Vite 代理到 4319 serve）。
// 批 4 tRPC 上线后逐步退役，但表单类/文件类请求仍走 REST。
import { TRPCClientError } from '@trpc/client'

/** 引擎 API 的错误：message=后端的 error 字段（人话）；errors=校验类接口一次回的全部问题（没有则为空）；
 * status=HTTP 状态码（原生认证批起携带——401 判定「未登录」用）；
 * code=后端给的机器可读错误码（如 AR 三支柱未就绪的 ar_not_ready），没有则为 undefined */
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

/** 会话失效统一出口（原生认证批）：任何 /api 调用回 401 → 硬跳 /login 并带回跳地址。
 * 硬导航（非 SPA 路由）是有意的——清掉全部在途状态，杜绝旧会话的缓存残留。 */
function redirectToLogin(): void {
  if (window.location.pathname === '/login' || window.location.pathname.startsWith('/invite')) return;
  const next = `${window.location.pathname}${window.location.search}`;
  window.location.replace(`/login?redirect=${encodeURIComponent(next)}`);
}

let projectPrefix = '/api/';

export function setApiProject(alias: string | null, multi: boolean): void {
  projectPrefix = multi && alias ? `/api/p/${encodeURIComponent(alias)}/` : '/api/';
}

function apiPath(path: string): string {
  const url = path.startsWith('/') ? path : `/api/${path}`;
  // 认证、项目清单、端口、MCP 与 AR 三支柱配置是实例级的：不带项目前缀
  if (!url.startsWith('/api/') || /^\/api\/(?:auth\/|identity\/|p\/|projects(?:\?|$)|ports(?:\?|$)|mcp(?:[/?]|$)|ar-config(?:[/?]|$)|ar-providers(?:[/?]|$))/.test(url)) return url;
  return projectPrefix + url.slice('/api/'.length);
}

export async function j<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(apiPath(path), {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) {
    if (r.status === 401) redirectToLogin();
    const b = body as { error?: string; errors?: unknown; code?: unknown };
    throw new ApiError(
      b.error ?? `${r.status}`,
      Array.isArray(b.errors) ? b.errors.filter((x): x is string => typeof x === 'string') : [],
      r.status,
      typeof b.code === 'string' ? b.code : undefined,
    );
  }
  return body as T;
}

/** tRPC 错误 → 现有 ApiError（批 1）：status 取 data.httpStatus；errors / reason 来自服务端
 *  errorFormatter 合并的附加数据（固定键名）；401 与 REST 同一条硬跳登录。页面代码继续只认 ApiError。 */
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

export interface McpServer {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  transport: 'streamable-http';
}

export const mcpRegistryQuery = {
  queryKey: ['mcp'] as const,
  queryFn: ({ signal }: { signal: AbortSignal }) => j<{ servers: McpServer[] }>('/api/mcp', { signal }),
  retry: false,
};

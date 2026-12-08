// tRPC 数据面（批 4）：同源 /trpc 走 Vite 代理（vite.config.ts 已配 /trpc → 127.0.0.1:4319 serve）。
// - api：React hooks 头（页面用 api.xxx.useQuery()/useMutation()；trpcClient 供 QueryClientProvider 挂载）
// - trpc：vanilla client（事件回调/非组件场景一次性调用）
// AppRouter 类型来自 backend/trpc/router 的声明产物（backend/trpc/tsconfig.types.json 生成到
// node_modules/.hardesk-types——后端源不能直接进前端 program：node 全局/verbatimModuleSyntax 规则
// 两套世界。tsc -b 经 tsconfig.app.json 的 references 先建声明产物再查前端，始终保鲜）。
import { createTRPCReact } from '@trpc/react-query';
import { createTRPCProxyClient, httpBatchLink } from '@trpc/client';
import type { AppRouter } from '../../node_modules/.hardesk-types/trpc/router';

/** 类型化 hooks 头（@tanstack/react-query v5 底座） */
export const api = createTRPCReact<AppRouter>();

/** 供 <QueryClientProvider client={...}> 挂载（批 5 接线 App 壳） */
export const trpcClient = api.createClient({
  links: [httpBatchLink({ url: '/trpc' })],
});

/** vanilla client（非组件场景/一次性调用） */
export const trpc = createTRPCProxyClient<AppRouter>({
  links: [httpBatchLink({ url: '/trpc' })],
});

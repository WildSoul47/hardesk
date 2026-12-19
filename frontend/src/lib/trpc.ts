// tRPC 数据面（批 1）：页面取数的主通道。
// - 客户端：@trpc/tanstack-react-query（createTRPCContext → TRPCProvider / useTRPC）；TanStack Query 的
//   queryOptions / mutationOptions / queryKey / pathFilter 由 useTRPC() 生成（旧的 @trpc/react-query 已弃用）。
// - 项目作用域：多项目模式下由 projectLink 给每次调用的入参注入当前项目别名（等价 REST 的 /api/p/<alias>/
//   前缀，调用点不感知）；__root.tsx 在项目就绪时调 setTrpcProject。单仓模式恒 null（服务端缺省 default）。
// - AppRouter 类型来自 backend/trpc/router 的声明产物（backend/trpc/tsconfig.types.json 生成到
//   node_modules/.hardesk-types，目录结构照仓库根：backend/trpc/router 与 shared/schemas——后端源不能直接进前端
//   program：node 全局/verbatimModuleSyntax 规则两套世界。tsc -b 经 tsconfig.app.json 的 references 先建声明产物
//   再查前端，始终保鲜）。
import { createTRPCClient, httpBatchLink, type TRPCLink } from '@trpc/client';
import { createTRPCContext } from '@trpc/tanstack-react-query';
import type { inferRouterInputs, inferRouterOutputs } from '@trpc/server';
import type { AppRouter } from '../../node_modules/.hardesk-types/backend/trpc/router';

/** Provider 与 hooks 入口（main.tsx 挂 TRPCProvider；组件里 useTRPC() 取带类型的代理） */
export const { TRPCProvider, useTRPC } = createTRPCContext<AppRouter>();

/** 路由器类型速查：前端接口类型一律从后端推导，不再手抄 interface */
export type Outputs = inferRouterOutputs<AppRouter>;
export type Inputs = inferRouterInputs<AppRouter>;

// 当前项目别名（多项目模式）：由 __root.tsx 的 AppShell 在项目就绪时设置；单仓模式恒 null。
let currentProject: string | null = null;
export function setTrpcProject(alias: string | null, multi: boolean): void {
  currentProject = multi && alias ? alias : null;
}

/** 项目作用域 link：多项目模式下给对象入参注入 project（无入参时补成 { project }）。
 *  实例级 procedure 的入参 schema 也带可选的 project（…P），多余的键被 Zod 默认剥离。 */
const projectLink: TRPCLink<AppRouter> = () => ({ op, next }) => {
  if (!currentProject) return next(op);
  const input = op.input;
  if (input === undefined) return next({ ...op, input: { project: currentProject } });
  if (input !== null && typeof input === 'object' && !Array.isArray(input)) {
    return next({ ...op, input: { ...(input as Record<string, unknown>), project: currentProject } });
  }
  return next(op);
};

const links = [projectLink, httpBatchLink({ url: '/trpc' })];

/** 挂到 TRPCProvider 的客户端（main.tsx 用） */
export const trpcClient = createTRPCClient<AppRouter>({ links });
/** 组件外的一次性调用客户端（事件回调 / 非 React 场景） */
export const trpc = trpcClient;

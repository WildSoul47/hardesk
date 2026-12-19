// 身份数据面：身份接口走 tRPC（identityMe / identityMembers / identitySetRole / identityInvite / identityAccept）；
// 登录/登出仍走 Better Auth 标准端点（/api/auth/sign-in/email、/api/auth/sign-out；错误体 {code,message} 独立解析）。
// 错误统一经 toApiError 转成 ApiError（401 触发硬跳登录、status 供 AuthGate 判 isUnauthorized）。
import { ApiError, toApiError } from './api';
import { trpc, type Outputs } from './trpc';

export type Me = Outputs['identityMe'];
export type Viewer = Me['user'];
/** 单个项目的能力位（read=可见/提单，approve=签本项目的单）；真相源在服务端 identityMe */
export type ProjectCaps = Me['projects'][string];
export type Member = Outputs['identityMembers']['users'][number];
/** 项目成员的角色（成员表 role 列的值域）：从成员行推导，不再手抄 */
export type ProjectRole = NonNullable<Member['role']>;

/** 本会话内生成过的一次性邀请（token 只在生成时可见——留在内存里供重复复制，不落盘） */
export interface IssuedInvite {
  email: string;
  role: ProjectRole;
  link: string;
  at: number;
}

export const getMe = async (): Promise<Me> => {
  try {
    return await trpc.identityMe.query();
  } catch (e) {
    throw toApiError(e);
  }
};

export const listMembers = async (project: string) => {
  try {
    return await trpc.identityMembers.query({ project });
  } catch (e) {
    throw toApiError(e);
  }
};

export const setMemberRole = async (project: string, userId: string, role: ProjectRole | null): Promise<void> => {
  try {
    await trpc.identitySetRole.mutate({ project, userId, role });
  } catch (e) {
    throw toApiError(e);
  }
};

export const createInvite = async (project: string, email: string, role: ProjectRole) => {
  try {
    return await trpc.identityInvite.mutate({ project, email, role });
  } catch (e) {
    throw toApiError(e);
  }
};

export const acceptInvite = async (token: string, name: string, password: string): Promise<void> => {
  try {
    await trpc.identityAccept.mutate({ token, name, password });
  } catch (e) {
    throw toApiError(e);
  }
};

/** 一次性邀请链接：同源 /invite?token=…——受邀人在本站自有门面激活，不依赖外部站点 */
export const inviteLink = (token: string) =>
  `${window.location.origin}/invite?token=${encodeURIComponent(token)}`;

/** Better Auth 端点错误：message 优先（人话），缺省回退 code/状态码 */
export class AuthError extends Error {
  readonly code?: string;
  constructor(message: string, code?: string) {
    super(message);
    this.code = code;
  }
}

async function authPost(path: string, body: Record<string, string>): Promise<void> {
  const r = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    // 同源默认带 cookie；显式声明，避免未来全局改默认值时丢会话
    credentials: 'same-origin',
  });
  if (r.ok) {
    await r.text().catch(() => '');
    return;
  }
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(await r.text()) as Record<string, unknown>;
  } catch {
    /* 非 JSON 错误体——走状态码兜底 */
  }
  const code = typeof parsed.code === 'string' ? parsed.code : undefined;
  const message = typeof parsed.message === 'string' && parsed.message ? parsed.message : undefined;
  throw new AuthError(message ?? code ?? `${r.status}`, code);
}

export const signIn = (email: string, password: string) =>
  authPost('/api/auth/sign-in/email', { email, password });

export const signOut = () => authPost('/api/auth/sign-out', {});

export type { ApiError };

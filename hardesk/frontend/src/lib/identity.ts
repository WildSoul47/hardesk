// 身份数据面（原生认证批）：/api/identity JSON 契约 + Better Auth 标准登录/登出。
// 契约（与 backend/auth.ts makeIdentity 对齐；后端接线前的既定假设）：
//   GET  /api/identity/me                   → { user:{id,name,email,isAdmin}, projects:Record<alias,{read,approve}> }
//   GET  /api/identity/members?project=alias → { users:[{id,name,email,role:'member'|'approver'|null}] }
//   PUT  /api/identity/members              ← { project,userId,role:'member'|'approver'|null }（null=移出本项目）
//   POST /api/identity/invite               ← { project,email,role } → { token }
//   POST /api/identity/accept               ← { token,name,password }
// 登录/登出走 Better Auth 标准端点（错误体 {code,message}，与 identity 的 {error} 不同形——独立解析）。
import { ApiError, j } from './api';

export type ProjectRole = 'member' | 'approver';

export interface Viewer {
  id: string;
  name: string;
  email: string;
  isAdmin: boolean;
}

/** 单个项目的能力位（read=可见/提单，approve=签本项目的单）；真相源在服务端 /me */
export interface ProjectCaps {
  read: boolean;
  approve: boolean;
}

export interface Me {
  user: Viewer;
  multi: boolean;
  /** 键=路由别名（单项目模式为 default）；服务端已按身份算好，前端只读不推断 */
  projects: Record<string, ProjectCaps>;
}

export interface Member {
  id: string;
  name: string;
  email: string;
  role: ProjectRole | null;
}

/** 本会话内生成过的一次性邀请（token 只在生成时可见——留在内存里供重复复制，不落盘） */
export interface IssuedInvite {
  email: string;
  role: ProjectRole;
  link: string;
  at: number;
}

export const getMe = () => j<Me>('/api/identity/me');

export const listMembers = (project: string) =>
  j<{ users: Member[] }>(`/api/identity/members?project=${encodeURIComponent(project)}`);

export const setMemberRole = (project: string, userId: string, role: ProjectRole | null) =>
  j('/api/identity/members', {
    method: 'PUT',
    body: JSON.stringify({ project, userId, role }),
  });

export const createInvite = (project: string, email: string, role: ProjectRole) =>
  j<{ token: string }>('/api/identity/invite', {
    method: 'POST',
    body: JSON.stringify({ project, email, role }),
  });

export const acceptInvite = (token: string, name: string, password: string) =>
  j('/api/identity/accept', {
    method: 'POST',
    body: JSON.stringify({ token, name, password }),
  });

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

// tRPC 身份面（批 2 新；原镜像 identity-http.ts 的 5 条 REST——REST 轨已于批 5（2026-12-19）删除，这里是唯一实现）：
// me / members / setRole / invite / accept。
// 实例级 procedure（不解析项目上下文）；accept 是唯一无需登录的 procedure（邀请落地页未登录可用）。
import { t, bad, failStatus, type TrpcCore } from '../base.js';
import { IdentityError } from '../../auth.js';
import { projectOnly } from '../../../shared/schemas/common.js';
import { identityMembersInput, identitySetRoleInput, identityInviteInput, identityAcceptInput } from '../../../shared/schemas/identity.js';

export function identityProcedures(core: TrpcCore) {
  const { deps, requireAccess } = core;

  /** 别名 → 规范 schema（找不到=人话 400） */
  function schemaOf(alias: string): string {
    const project = deps.projects.get(alias);
    if (!project) bad('找不到该项目');
    return project.db.schema;
  }

  /** 身份服务错误映射：IdentityError(status) → 对应 TRPC code + 原人话 */
  async function ident<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof IdentityError) failStatus(err.status, err.message);
      throw err;
    }
  }

  return {
    /** 当前登录者与可见项目清单（镜像 GET /api/identity/me）：前端唯一真相源——user/multi/projects{read,approve}。 */
    identityMe: t.procedure
      .input(projectOnly)
      .query(async ({ ctx }) => {
        const user = await requireAccess(ctx.viewer, 'session');
        const entries = await Promise.all([...deps.projects].map(async ([alias, pcx]) => {
          const role = await deps.identity.role(user.id, pcx.db.schema);
          return [alias, { read: role !== null, approve: role === 'approver' }] as const;
        }));
        return { user, multi: deps.multi, projects: Object.fromEntries(entries.filter(([, p]) => user.isAdmin || p.read)) };
      }),
    /** 成员清单（镜像 GET /api/identity/members?project=）：实例管理员；project=目标项目别名。 */
    identityMembers: t.procedure
      .input(identityMembersInput)
      .query(async ({ ctx, input }) => {
        const user = await requireAccess(ctx.viewer, 'manage');
        return ident(async () => ({ users: await deps.identity.members(user, schemaOf(input.project)) }));
      }),
    /** 设/撤成员角色（镜像 PUT /api/identity/members）：实例管理员。 */
    identitySetRole: t.procedure
      .input(identitySetRoleInput)
      .mutation(async ({ ctx, input }) => {
        const user = await requireAccess(ctx.viewer, 'manage');
        await ident(async () => { await deps.identity.setRole(user, schemaOf(input.project), input.userId, input.role); return { ok: true }; });
        return { ok: true };
      }),
    /** 发邀请（镜像 POST /api/identity/invite）：实例管理员；返回一次性 token。 */
    identityInvite: t.procedure
      .input(identityInviteInput)
      .mutation(async ({ ctx, input }) => {
        const user = await requireAccess(ctx.viewer, 'manage');
        return ident(async () => ({ token: await deps.identity.issueInvite(user, schemaOf(input.project), input.email, input.role) }));
      }),
    /** 接受邀请（镜像 POST /api/identity/accept）：**无需登录**（邀请落地页未登录可用）——
     *  凭 43 字符 token + 姓名 + 密码建号入组。同站写保护由 tRPC createContext 统一做。 */
    identityAccept: t.procedure
      .input(identityAcceptInput)
      .mutation(async ({ input }) => {
        await ident(async () => { await deps.identity.acceptInvite(input.token, input.name, input.password); return { ok: true }; });
        return { ok: true };
      }),
  };
}

// 身份面入参（routers/identity.ts 用；与 identity-http.ts 的 REST 入参同口径）
import { z } from 'zod';

export const projectRole = z.enum(['member', 'approver']);
export const projectName = z.string().min(1).max(200);

export const identityMembersInput = z.object({ project: projectName });
export const identitySetRoleInput = z.object({
  project: projectName,
  userId: z.string().min(1).max(200),
  role: projectRole.nullable(),
});
export const identityInviteInput = z.object({
  project: projectName,
  email: z.email().max(254),
  role: projectRole,
});
export const identityAcceptInput = z.object({
  token: z.string().length(43),
  name: z.string().trim().min(1).max(100),
  password: z.string().min(8).max(128),
});

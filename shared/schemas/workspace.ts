// 多项目工作区注册表（~/.hardesk/workspaces.json）里的一条，以及 Zod schema。
// 约束同 shared/schemas/common.ts：只依赖 zod 与 shared/ 内部的相对路径，不碰 Node 与浏览器 API。
import { z } from 'zod';

/** 一个登记的项目：名字（路由里的别名）与仓库绝对路径 */
export const workspaceEntrySchema = z.object({
  name: z.string().min(1),
  repoRoot: z.string().min(1),
});

/** 注册表文件：现行格式 { projects: […] }；早期是直接的数组。条目逐条校验——坏条目丢弃，不连累整份注册表
 *  （整份读不出来时上层按「没有注册表」处理，退回单仓模式；不能因为一条坏记录就把人挡在多项目模式外面） */
export const workspacesFileSchema = z.union([
  z.object({ projects: z.array(z.unknown()).default([]) }),
  z.array(z.unknown()),
]);

export type WorkspaceEntry = z.infer<typeof workspaceEntrySchema>;

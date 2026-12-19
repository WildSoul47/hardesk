// git 命令输出解析出来的结果（Zod schema）：文本本身仍逐行解析（worktree list --porcelain、status --porcelain），
// 这里只管解析出来的每一条是不是那个形状。约束同 shared/schemas/common.ts：只依赖 zod 与 shared/ 内部的相对路径。
import { z } from 'zod';

/** `git worktree list --porcelain` 里、坞位根下的一条：目录与它归属的 8 位任务号（合并坞 <id8>-merge 归属同一任务） */
export const worktreeEntrySchema = z.object({
  dir: z.string().min(1),
  taskId8: z.string().min(1),
});

/** 主工作树里改动的文件（`git status --porcelain` 解析结果，已去掉 .hardesk/ 下的、已去重） */
export const dirtyFilesSchema = z.array(z.string().min(1));

export type WorktreeEntry = z.infer<typeof worktreeEntrySchema>;

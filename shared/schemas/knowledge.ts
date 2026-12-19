// 知识库条目（仓根 KNOWLEDGE/ 与 ~/.hardesk/KNOWLEDGE/ 下三份 markdown 解析出来的结果）的 Zod schema。
// 条目头固定 `### [D-001] 2026-10-23 标题`，正文自由 markdown；文本仍逐行解析，这里只管解析出来的条目是不是那个形状。
// 约束同 shared/schemas/common.ts：只依赖 zod 与 shared/ 内部的相对路径，不碰 Node 与浏览器 API。
import { z } from 'zod';

export const KNOWLEDGE_FILES = ['decisions', 'pitfalls', 'conventions'] as const;
export type KnowledgeFile = (typeof KNOWLEDGE_FILES)[number];

/** 前缀字母 → 所在的文件：D 拍板 / P 坑 / C 约定 */
export const KNOWLEDGE_PREFIX_FILE: Record<string, KnowledgeFile> = { D: 'decisions', P: 'pitfalls', C: 'conventions' };

export const knowledgeEntrySchema = z.object({
  id: z.string().regex(/^[DPC]-\d{3,}$/), // 如 D-001
  file: z.enum(KNOWLEDGE_FILES),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  title: z.string().min(1),
  body: z.string(),
});

export type KnowledgeEntry = z.infer<typeof knowledgeEntrySchema>;

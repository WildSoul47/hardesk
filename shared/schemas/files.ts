// 文件（Files，2026-12-21 丙档）的前后端共用 schema：上限、文件名规则、tRPC filesList 入参。
// 规格见 docs/agent-definition/08-roadmap.md §二「文件」：输入与产物是同一个资源对象——
// 上传的输入 downloadable=false，只有编目后的产物 downloadable=true；单文件上限 500 MB，
// 一个任务最多挂 500 个文件资源，文件名 1–255 字符。
// 约束同 shared/schemas/common.ts：只依赖 zod 与 shared/ 内部的相对路径，不碰 Node 与浏览器 API。
import { z } from 'zod';
import { P } from './common.js';

/** 数值上限（单一真相源）：backend/files.ts 原样转出成 FILE_LIMITS；前端上传前的 500 MB 预检也用它 */
export const FILE_LIMITS = {
  /** 单文件上限（字节）：500 MB */
  maxFileBytes: 500 * 1024 * 1024,
  /** 一个任务最多挂载的文件资源数 */
  maxFilesPerTask: 500,
  /** 文件名长度上限（字符） */
  maxFilenameLength: 255,
} as const;

/** 文件名的写法（人话规则） */
export const FILENAME_RULE = '文件名须为 1–255 个字符，且不含路径分隔符或控制字符';

/** 文件名过规则就返回逐条问题（backend/files.ts 与前端预检共用一条规则）；合规=空数组。
 *  文件名是 mountPath / content-disposition 的最后一段：路径分隔符与控制字符在这里挡住穿越。 */
export function filenameIssues(name: string): string[] {
  const problems: string[] = [];
  if (!name || !name.trim()) problems.push('文件名不能为空');
  if (name.length > FILE_LIMITS.maxFilenameLength) problems.push(`文件名过长（≤${FILE_LIMITS.maxFilenameLength} 字符）`);
  if (name === '.' || name === '..' || /[\\/\0]/.test(name)) problems.push('文件名不能是路径（.、.. 或带分隔符）');
  if (/[\u0000-\u001f\u007f]/.test(name)) problems.push('文件名不能含控制字符');
  return problems;
}

/** tRPC filesList 入参：任务 id（短 id 也认，服务层补全） */
export const filesListInput = z.object({ ...P, id: z.string().min(1) });

// Zod 失败的统一整理（批 8 起各入口共用）：消息定义在 schema 里，这里只负责带上位置并给出对外的两种形状。
// 约束同 shared/schemas/common.ts：只依赖 zod 与 shared/ 内部的相对路径。
import { z } from 'zod';

/** 一条问题在入参里的位置：a.b[2].c；根上的问题是空串。root：这份 schema 在入参里对应的字段名
 *  （schema 单独校验一个字段的值时用它补上前缀，如 root='materials' → materials[2].name）；
 *  落在根上的问题不带前缀——整份值的问题，消息里自己会说清是哪一项 */
export function formatPath(path: readonly PropertyKey[], root?: string): string {
  let out = path.length ? root ?? '' : '';
  for (const key of path) {
    if (typeof key === 'number') out += `[${key}]`;
    else out += out ? `.${String(key)}` : String(key);
  }
  return out;
}

export interface ZodFailure {
  /** 逐条人话：带位置的一条一个问题 */
  errors: string[];
  /** 连串（分号隔开），给只显示一句话的地方 */
  error: string;
}

export interface ZodIssueLike { path: readonly PropertyKey[]; message: string }

/** 把一串问题（Zod 的 issues，或 tRPC 入口校验从 standard schema 拿到的同形问题）整理成对外的形状。
 *  位置只带一次：问题自己已经带着位置的（如工作流校验器的消息）原样不动；
 *  消息以标点开头（「…」）时紧跟位置，不留空格。locate=false 完全不带位置（消息里自己点明了是哪个字段时用）。 */
export function formatIssues(issues: readonly ZodIssueLike[], opts: { root?: string; locate?: false } = {}): ZodFailure {
  const errors = dedupe(issues.map((issue) => {
    const at = opts.locate === false ? '' : formatPath(issue.path, opts.root);
    if (!at || issue.message.startsWith(at)) return issue.message;
    return /^[「『（(\[【]/.test(issue.message) ? `${at}${issue.message}` : `${at} ${issue.message}`;
  }));
  return { errors, error: errors.join('；') };
}

export function formatZodError(error: z.ZodError, opts: { root?: string; locate?: false } = {}): ZodFailure {
  return formatIssues(error.issues, opts);
}

/** schema 逐字段报同一个问题时（如数组元素失败又被外层重复报一遍），同文只留一条 */
function dedupe(messages: string[]): string[] {
  return messages.filter((message, i) => messages.indexOf(message) === i);
}

// PG 存得下的字符（2027-01-01 引擎被打死一案）：项目表里所有 text / jsonb 列都从这里取列定义，
// 写库前把 PG 拒收的字符清掉。模型与工具的输出什么都可能带——那次的 Agent 用 bash 打印了一个二进制素材，
// tool_result 事件带着 \u0000 落不了库，没被接住，引擎进程退出，任务停在 implementing。
// 清在列这一层（而不是逐个写入口）：payload、产物正文、标题……以及以后新加的列，一处定义全部覆盖。
// PG 实测拒收什么：
// - NUL：text 列 22021（invalid byte sequence 0x00）；jsonb 里的字符串值与键 22P05（\u0000 cannot be converted to text）
// - 落单的代理项：jsonb 22P02（invalid input syntax for type json）；text 列驱动会自己换成 U+FFFD，这里一并换，两边一致
// 清法：NUL 删掉，落单的代理项换成 U+FFFD；其余原样（合法的代理对、字面量的「\u0000」六个字符都不动）。
import { customType } from 'drizzle-orm/pg-core';

const NUL = /\u0000/g;
const SURROGATE = /[\ud800-\udfff]/;
/** 落单的代理项：高代理项后面没跟低代理项，或低代理项前面没有高代理项 */
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/** 干净的串原样返回（同一个引用）；要改的才新建 */
export function cleanText(s: string): string {
  if (!s.includes('\u0000') && !SURROGATE.test(s)) return s;
  return s.replace(NUL, '').replace(LONE_SURROGATE, '\uFFFD');
}

/** JSON 值深度清一遍：字符串值与对象的键都过 cleanText。没东西要改的子树原样返回（同一个引用）——
 *  Date 这类靠 JSON.stringify 自己转的对象不会被拆成普通对象。 */
export function cleanJson(v: unknown): unknown {
  if (typeof v === 'string') return cleanText(v);
  if (Array.isArray(v)) {
    let out = v;
    v.forEach((x, i) => {
      const c = cleanJson(x);
      if (c !== x) { if (out === v) out = v.slice(); out[i] = c; }
    });
    return out;
  }
  if (v !== null && typeof v === 'object') {
    const src = v as Record<string, unknown>;
    let out = src;
    for (const k of Object.keys(src)) {
      const x = src[k];
      const nk = cleanText(k);
      const c = cleanJson(x);
      if (nk !== k || c !== x) {
        if (out === src) out = { ...src };
        if (nk !== k) delete out[k];
        out[nk] = c;
      }
    }
    return out;
  }
  return v;
}

/** 与 drizzle 的 text 同一个 SQL 类型（text），写库前过 cleanText */
export const text = <T extends string = string>(name: string) =>
  customType<{ data: T; driverData: string }>({
    dataType: () => 'text',
    toDriver: (value: T) => cleanText(value) as T,
    fromDriver: (value: string) => value as T,
  })(name);

/** 与 drizzle 的 jsonb 同一个 SQL 类型（jsonb）：交给驱动的是清过之后的 JSON 文本（与原装 jsonb 列给驱动的东西同一种）；
 *  读回来驱动已经解析成对象了（个别路径会给文本，也认） */
export const jsonb = <T = unknown>(name: string) =>
  customType<{ data: T; driverData: string }>({
    dataType: () => 'jsonb',
    toDriver: (value: T) => JSON.stringify(cleanJson(value)),
    fromDriver: (value: string) => (typeof value === 'string' ? JSON.parse(value) : value) as T,
  })(name);

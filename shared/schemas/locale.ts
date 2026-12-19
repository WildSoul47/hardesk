// Zod 内置报错文案（类型不对、缺字段这类）统一用中文，并与各 schema 自己写的报错同一个句式。
// 这个产品给人看的报错都是中文，不随界面语言切换。
// 这是全局设置——后端各入口（serve / cli）与测试的 setupFiles 引一次即可；schema 模块本身不带副作用。
// 约束同 shared/schemas/common.ts：只依赖 zod 与 shared/ 内部的相对路径，不碰 Node 与浏览器 API。
import { z } from 'zod';

const zh = z.locales.zhCN();

/** 类型名的中文。Zod 自带的中文包把 string / boolean / object 这些留成了英文，这里补全 */
const TYPE_NAMES: Record<string, string> = {
  string: '字符串', number: '数字', boolean: '布尔值', object: '对象', record: '对象', array: '数组',
  integer: '整数', float: '小数', bigint: '大整数', date: '日期',
  undefined: '未定义', null: '空值', void: '无', never: '无', unknown: '任意值',
  function: '函数', symbol: '符号', promise: 'Promise', map: 'Map', set: 'Set', file: '文件', blob: '二进制', class: '类',
};
const typeName = (t: string) => TYPE_NAMES[t] ?? t;
const receivedType = (v: unknown): string => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);

z.config({
  localeError(issue) {
    // 「类型不对」这一类改成和各 schema 自己写的报错同一个句式：字段名由格式化器带在前面
    // （autoMerge 须为布尔值（收到 字符串））；其余沿用 Zod 的中文包
    if (issue.code === 'invalid_type') {
      return `须为${typeName(issue.expected)}（收到 ${typeName(receivedType(issue.input))}）`;
    }
    return zh.localeError(issue);
  },
});

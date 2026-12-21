// 军团关系模型（M7c）：relations.json（2026-12-20 起从 hardesk.json 拆出的项目根独立文件）里一条声明的
// Zod schema，以及九类关系与特殊节点的常量（前后端共用）。
// 端点是否合法取决于当前有哪些 Agent 卡——那一步在解析之后由调用方按卡表判。
// 约束同 shared/schemas/common.ts：只依赖 zod 与 shared/ 内部的相对路径，不碰 Node 与浏览器 API。
import { z } from 'zod';
import { P } from './common.js';

/** 九类关系 */
export const RELATION_TYPES = ['reports_to', 'delegates', 'hands_off', 'feeds', 'adversarial', 'vetoes', 'escalates_to', 'watches', 'consults'] as const;
export type RelationType = (typeof RELATION_TYPES)[number];

/** 特殊节点（非卡但合法端点）：human 人 / merge 合并闸 / loop 自转循环 / watchdog 探活器（平台机制非卡） */
export const SPECIAL_NODES = ['human', 'merge', 'loop', 'watchdog'] as const;
export type SpecialNode = (typeof SPECIAL_NODES)[number];

const MISSING_ENDPOINT = 'relations 条目缺 from/to';

export const relationSchema = z.object({
  type: z.enum(RELATION_TYPES, { error: (issue) => `relations.type 非法：${String(issue.input)}（合法九类：${RELATION_TYPES.join(' / ')}）` }),
  from: z.string({ error: MISSING_ENDPOINT }).min(1, MISSING_ENDPOINT),
  to: z.string({ error: MISSING_ENDPOINT }).min(1, MISSING_ENDPOINT),
  /** 条件标签（如 hands_off 的 pass/reject——评审打回退回实现即 reject 回边） */
  on: z.string().optional(),
  note: z.string().optional(),
}, { error: 'relations 条目须为对象 { type, from, to }' });

export type Relation = z.infer<typeof relationSchema>;

/** relations.json 的形状（项目根独立文件）：一个裸数组；缺文件或空数组=默认合成（defaultsApplied）。 */
export const relationsFileSchema = z.array(z.json());

/** tRPC relationsSave 入参：整份新数组原样落盘（写后全链校验，不过=回滚） */
export const relationsSaveInput = z.object({ ...P, relations: relationsFileSchema });

// 军团关系模型（M7c，2026-10-23 拍板）：九类 type × 可选 on 条件。
// 定位：声明层+校验+默认合成+可视化——行为仍由 workflow 段驱动（引擎血换骨架不重写）。
// 特殊节点（非卡但合法端点）：human 人 / merge 合并闸 / loop 自转循环 / watchdog 探活器（平台机制非卡）。
// 2026-12-20 项目化：声明从 hardesk.json 的 relations 键搬进项目根的独立文件 relations.json——
// 读在 readRelationsFile（resolveCfg 用），写在 writeRelationsFile（与 writeHardeskConfig 同一道纪律：
// 备份 → 写 → 全链校验 → 失败回滚），tRPC relationsSave 用它落盘。
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { AgentRow, DB } from './db.js';
import { listAgents } from './db.js';
import type { WorkflowSlots } from './engine.js';
import { formatZodError } from '../shared/schemas/format.js';
import { RELATION_TYPES, SPECIAL_NODES, relationSchema, type Relation, type RelationType, type SpecialNode } from '../shared/schemas/relations.js';
import { ContractError } from './contract-error.js';

// 九类关系、特殊节点与一条声明的形状在仓库根 shared/schemas/relations.ts；这里原样转出，调用方的导入路径不变。
export { RELATION_TYPES, SPECIAL_NODES };
export type { Relation, RelationType, SpecialNode };

/** 项目根的关系声明文件名（hardesk.json 不再有 relations 键） */
export const RELATIONS_FILE = 'relations.json';

export interface LegionMeta {
  relations: Relation[];
  defaultsApplied: boolean; // 未声明=true：默认合成（前端提示「默认关系，可在项目根 relations.json 覆写」）
  warnings: string[];
}

/** 读项目根 relations.json 的原样声明：缺文件=未声明（默认合成）；读得出但不是数组=人话 400（与 hardesk.json 同款）。 */
export function readRelationsFile(repoRoot: string): unknown {
  const file = path.join(repoRoot, RELATIONS_FILE);
  if (!existsSync(file)) return undefined;
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(file, 'utf8')); }
  catch (err) { throw new ContractError(400, `relations.json 读取/解析失败：${String((err as Error).message)}`); }
  if (!Array.isArray(raw)) {
    throw new ContractError(400, `relations.json 须为关系声明的 JSON 数组（缺文件或空数组=默认合成），收到 ${raw === null ? 'null' : typeof raw}`);
  }
  return raw;
}

/** relations.json 的写产道（tRPC relationsSave 用，与 writeHardeskConfig 同一道纪律）：备份 → 写 → 全链校验
 *  （parseRelations：九类形状+端点必须在当前卡表里）→ 不过=回滚抛人话；过了→返回解析出的关系元数据。
 *  端点合法性跟着当前卡表走，所以校验在这里做，调用方不用再查一遍。 */
export async function writeRelationsFile(opts: { repoRoot: string; db: DB; next: unknown }): Promise<LegionMeta> {
  const file = path.join(opts.repoRoot, RELATIONS_FILE);
  let backup: string | null = null;
  try { backup = readFileSync(file, 'utf8'); } catch { /* 首建无旧档 */ }
  try {
    writeFileSync(file, `${JSON.stringify(opts.next, null, 2)}\n`, 'utf8');
    return parseRelations(opts.next, await listAgents(opts.db));
  } catch (err) {
    if (backup !== null) writeFileSync(file, backup, 'utf8');
    throw err;
  }
}

/** 解析+校验 hardesk.json relations 段：未知 type/端点抛人话；与 workflow 实绑不一致只警告 */
export function parseRelations(declared: unknown, cards: AgentRow[], wf?: WorkflowSlots): LegionMeta {
  const slugs = new Set(cards.map(c => c.slug));
  const legal = (n: string) => slugs.has(n) || (SPECIAL_NODES as readonly string[]).includes(n);
  const warnings: string[] = [];
  if (!Array.isArray(declared) || declared.length === 0) {
    return { relations: defaultRelations(cards, wf), defaultsApplied: true, warnings };
  }
  const relations: Relation[] = [];
  for (const entry of declared as unknown[]) {
    // 一条声明的形状先过 shared 的 schema（九类之一、from/to 必填）；端点合不合法要看当前的卡表，放在这之后判
    const parsed = relationSchema.safeParse(entry);
    if (!parsed.success) throw new Error(formatZodError(parsed.error, { locate: false }).error);
    const r = parsed.data;
    if (!legal(r.from)) throw new Error(`relations.from「${r.from}」既不是 Agent 卡 slug 也不是特殊节点（${SPECIAL_NODES.join('/')}）`);
    if (!legal(r.to)) throw new Error(`relations.to「${r.to}」既不是 Agent 卡 slug 也不是特殊节点`);
    relations.push({ type: r.type, from: r.from, to: r.to, ...(r.on ? { on: r.on } : {}), ...(r.note ? { note: r.note } : {}) });
  }
  if (wf) {
    for (const a of relations.filter(x => x.type === 'adversarial')) {
      if ((a.from === wf.reviewer && a.to !== wf.implementer) || (a.to === wf.implementer && a.from !== wf.reviewer)) {
        warnings.push(`声明对抗 ${a.from}↔${a.to} 与 workflow 实绑（reviewer=${wf.reviewer} vs implementer=${wf.implementer}）不一致——行为以 workflow 为准`);
      }
    }
  }
  return { relations, defaultsApplied: false, warnings };
}

/** 默认合成：hardesk 真实机制全量（结构/流程含 reject 回边/制衡/运维），端点不存在的边自动跳过 */
export function defaultRelations(cards: AgentRow[], wf?: WorkflowSlots): Relation[] {
  const has = (slug: string) => cards.some(c => c.slug === slug) || (SPECIAL_NODES as readonly string[]).includes(slug);
  const W: WorkflowSlots = wf ?? { planner: 'planner', implementer: 'implementer', reviewer: 'reviewer' };
  const out: Relation[] = [];
  const push = (type: RelationType, from: string, to: string, on?: string) => {
    if (has(from) && has(to)) out.push({ type, from, to, ...(on ? { on } : {}) });
  };
  // 结构类：执行层→PM→人（M12 秘书退役，汇报链直连）
  push('reports_to', W.implementer, 'pm');
  push('reports_to', W.reviewer, 'pm');
  push('reports_to', W.planner, 'pm');
  push('reports_to', 'pm', 'human');
  push('delegates', 'pm', W.implementer);
  // 流程类：scout 供养→规划→实现→评审（pass→merge；reject→退回实现）
  if (W.scout) push('feeds', W.scout, W.planner);
  push('hands_off', W.planner, W.implementer);
  push('hands_off', W.implementer, W.reviewer);
  push('hands_off', W.reviewer, 'merge', 'pass');
  push('hands_off', W.reviewer, W.implementer, 'reject');
  // M13 设计评审段（可选）：工程师评审过后送设计评审，设计打回退实现（独立反馈线）
  if (W.designer) {
    push('hands_off', W.reviewer, W.designer, 'pass');
    push('hands_off', W.designer, 'merge', 'pass');
    push('hands_off', W.designer, W.implementer, 'design_reject');
  }
  // 制衡类
  push('adversarial', W.reviewer, W.implementer);
  push('vetoes', 'human', 'merge');
  push('escalates_to', W.reviewer, 'human');
  push('escalates_to', 'merge', 'human');
  // 运维/交互类
  push('watches', 'watchdog', 'loop');
  push('consults', 'human', 'pm');
  return out;
}

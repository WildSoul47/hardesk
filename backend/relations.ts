// 军团关系模型（M7c，2026-10-23 拍板）：九类 type × 可选 on 条件。
// 定位：声明层+校验+默认合成+可视化——行为仍由 workflow 段驱动（引擎血换骨架不重写）。
// 特殊节点（非卡但合法端点）：human 人 / merge 合并闸 / loop 自转循环 / watchdog 探活器（平台机制非卡）。
import type { AgentRow } from './db.js';
import type { WorkflowSlots } from './engine.js';

export const RELATION_TYPES = ['reports_to', 'delegates', 'hands_off', 'feeds', 'adversarial', 'vetoes', 'escalates_to', 'watches', 'consults'] as const;
export type RelationType = (typeof RELATION_TYPES)[number];

export const SPECIAL_NODES = ['human', 'merge', 'loop', 'watchdog'] as const;
export type SpecialNode = (typeof SPECIAL_NODES)[number];

export interface Relation {
  type: RelationType;
  from: string;
  to: string;
  on?: string; // 条件标签（如 hands_off 的 pass/reject——评审打回退回实现即 reject 回边）
  note?: string;
}

export interface LegionMeta {
  relations: Relation[];
  defaultsApplied: boolean; // 未声明=true：默认合成（前端提示「默认关系，可在 hardesk.json relations 覆写」）
  warnings: string[];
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
  for (const r of declared as Record<string, unknown>[]) {
    if (!r || typeof r.type !== 'string' || !(RELATION_TYPES as readonly string[]).includes(r.type)) {
      throw new Error(`relations.type 非法：${String((r as any)?.type)}（合法九类：${RELATION_TYPES.join(' / ')}）`);
    }
    if (typeof r.from !== 'string' || typeof r.to !== 'string') throw new Error(`relations 条目缺 from/to：${JSON.stringify(r)}`);
    if (!legal(r.from)) throw new Error(`relations.from「${r.from}」既不是 Agent 卡 slug 也不是特殊节点（${SPECIAL_NODES.join('/')}）`);
    if (!legal(r.to)) throw new Error(`relations.to「${r.to}」既不是 Agent 卡 slug 也不是特殊节点`);
    relations.push({
      type: r.type as RelationType,
      from: r.from,
      to: r.to,
      ...(typeof r.on === 'string' && r.on ? { on: r.on } : {}),
      ...(typeof r.note === 'string' && r.note ? { note: r.note } : {}),
    });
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

// 军团关系模型（M7c，2026-10-23 拍板）：九类 type × 可选 on 条件。
// 端点=Agent 库里某份 Agent 的 id（读项目根 agents/*.json），外加特殊节点 human 人 / merge 合并闸。
// 2026-12-20 项目化：声明住在项目根的独立文件 relations.json——
// 读在 readRelationsFile，写在 writeRelationsFile（备份 → 写 → 全链校验 → 失败回滚）。
// 2026-12-21：不再从流程槽位合成默认关系——缺文件或空数组=没有关系（空清单也是合法军团）。
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { formatZodError } from '../shared/schemas/format.js';
import { RELATION_TYPES, SPECIAL_NODES, relationSchema, type Relation, type RelationType, type SpecialNode } from '../shared/schemas/relations.js';
import { listLibraryAgents } from './agents-library.js';
import { ContractError } from './contract-error.js';
import type { DbHandle } from './db/pg.js';

// 九类关系、特殊节点与一条声明的形状在仓库根 shared/schemas/relations.ts；这里原样转出，调用方的导入路径不变。
export { RELATION_TYPES, SPECIAL_NODES };
export type { Relation, RelationType, SpecialNode };

/** 项目根的关系声明文件名 */
export const RELATIONS_FILE = 'relations.json';

export interface LegionMeta {
  relations: Relation[];
  warnings: string[];
}

/** 库里现存的合法端点：agents/*.json 的 id + 特殊节点（human/merge）。坏文件跳过带警告（不连累关系校验）。 */
export async function legalEndpointsOf(repoRoot: string, db: DbHandle): Promise<{ ids: Set<string>; warnings: string[] }> {
  const { agents, broken } = await listLibraryAgents(repoRoot, db);
  const warnings = broken.map(b => `Agent 库文件 ${b.file} 读不了（关系校验忽略它）：${b.error}`);
  return { ids: new Set(agents.map(a => a.id)), warnings };
}

/** 读项目根 relations.json 的原样声明：缺文件=undefined（没有关系）；读得出但不是数组=人话 400（与 hardesk.json 同款）。 */
export function readRelationsFile(repoRoot: string): unknown {
  const file = path.join(repoRoot, RELATIONS_FILE);
  if (!existsSync(file)) return undefined;
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(file, 'utf8')); }
  catch (err) { throw new ContractError(400, `relations.json 读取/解析失败：${String((err as Error).message)}`); }
  if (!Array.isArray(raw)) {
    throw new ContractError(400, `relations.json 须为关系声明的 JSON 数组（缺文件或空数组=没有关系），收到 ${raw === null ? 'null' : typeof raw}`);
  }
  return raw;
}

/** relations.json 的写产道（tRPC relationsSave 用）：备份 → 写 → 全链校验
 *  （parseRelations：九类形状+端点必须在当前 Agent 库里）→ 不过=回滚抛人话；过了→返回解析出的关系元数据。
 *  端点合法性跟着当前 Agent 库走，所以校验在这里做，调用方不用再查一遍。 */
export async function writeRelationsFile(opts: { repoRoot: string; db: DbHandle; next: unknown }): Promise<LegionMeta> {
  const file = path.join(opts.repoRoot, RELATIONS_FILE);
  let backup: string | null = null;
  try { backup = readFileSync(file, 'utf8'); } catch { /* 首建无旧档 */ }
  try {
    writeFileSync(file, `${JSON.stringify(opts.next, null, 2)}\n`, 'utf8');
    const { ids, warnings } = await legalEndpointsOf(opts.repoRoot, opts.db);
    return parseRelations(opts.next, ids, warnings);
  } catch (err) {
    if (backup !== null) writeFileSync(file, backup, 'utf8');
    throw err;
  }
}

/** 解析+校验 relations.json：未知 type/端点抛人话。声明层只管声明——行为由流程图驱动。 */
export function parseRelations(declared: unknown, agentIds: Set<string>, extraWarnings: string[] = []): LegionMeta {
  const legal = (n: string) => agentIds.has(n) || (SPECIAL_NODES as readonly string[]).includes(n);
  const warnings = [...extraWarnings];
  const relations: Relation[] = [];
  if (Array.isArray(declared)) {
    for (const entry of declared) {
      // 一条声明的形状先过 shared 的 schema（九类之一、from/to 必填）；端点合不合法要看当前的 Agent 库，放在这之后判
      const parsed = relationSchema.safeParse(entry);
      if (!parsed.success) throw new Error(formatZodError(parsed.error, { locate: false }).error);
      const r = parsed.data;
      if (!legal(r.from)) throw new Error(`relations.from「${r.from}」既不是 Agent 库里的 id 也不是特殊节点（${SPECIAL_NODES.join('/')}）`);
      if (!legal(r.to)) throw new Error(`relations.to「${r.to}」既不是 Agent 库里的 id 也不是特殊节点`);
      relations.push({ type: r.type, from: r.from, to: r.to, ...(r.on ? { on: r.on } : {}), ...(r.note ? { note: r.note } : {}) });
    }
  }
  return { relations, warnings };
}

// 编制面共享写产道（军团卡编辑，2026-11-13 案动机）：写 hardesk.json → resolveCfg 全链校验 →
// 失败回滚不认账 → agents 段字段级 diff → events 留痕（task_id='legion'，kind='agent_config_updated'）
// → restartRequired 判定。三条写路径（serve PUT /api/config、tRPC putConfig、HR approve 应用提案）
// 共用本 helper，防镜像漂移（只给一处加留痕=另两路旁路零审计）。
//
// 生效语义（AC2，选「免重启」并明示边界）：卡级四字段（harness/modelRef/skills/mode）保存后无需
// 重启——引擎工位每拍经 engine.resolveSlot 现读 DB（PUT 内 resolveCfg→syncAgentCards 已同步卡表），
// runner 再按 profile.harness 逐调用路由，无启动快照。快照段（顶层 harness/pm 指向/workflow/
// proposer/gatekeeper）是 cli start 时的 policy/roles 快照，热改不全生效 → restartRequired=true 明示。
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { resolveCfg } from './config.js';
import { invalidateSkillsCache } from './skills.js';
import { insertEvent, listAgents, type DB } from './db.js';
import { enabledMcpIds, isMcpId } from './mcp.js';
import { createHarness, type HarnessAdapter } from './harness/adapter.js';
import type { TickPolicy } from './engine.js';
import type { LegionMeta } from './relations.js';
import type { RepoConfig } from './worktree.js';
import { ContractError } from './contract-error.js';

/** 启动快照段：进 cli start 的 policy/roles 快照——改动需重启引擎才全生效 */
const SNAPSHOT_KEYS = ['harness', 'pm', 'workflow', 'proposer', 'gatekeeper'] as const;

/** 一处卡字段的 from/to（from/to 为 null=字段新增/删除） */
export interface AgentFieldChange {
  slug: string;
  field: string;
  from: unknown;
  to: unknown;
}

function cardsOf(value: unknown): (Record<string, unknown> & { slug: string })[] {
  return Array.isArray(value) ? value.filter(card => card && typeof card === 'object' && typeof card.slug === 'string') : [];
}

function cardsBySlug(value: unknown) {
  return new Map(cardsOf(value).map(card => [card.slug, card]));
}

/** agents 段字段级 diff（按 slug 配对，键并集逐字段比）——「改了什么」的留痕载荷 */
export function diffAgentCards(before: unknown, after: unknown): AgentFieldChange[] {
  const b = cardsBySlug(before);
  const a = cardsBySlug(after);
  const out: AgentFieldChange[] = [];
  for (const slug of new Set([...b.keys(), ...a.keys()])) {
    const oldCard = b.get(slug);
    const newCard = a.get(slug);
    for (const field of new Set([...Object.keys(oldCard ?? {}), ...Object.keys(newCard ?? {})])) {
      const from = (oldCard as Record<string, unknown> | undefined)?.[field] ?? null;
      const to = (newCard as Record<string, unknown> | undefined)?.[field] ?? null;
      if (JSON.stringify(from) !== JSON.stringify(to)) out.push({ slug, field, from, to });
    }
  }
  return out;
}

/** Unchanged legacy selections stay editable/removable even if not in the enabled registry. */
async function validateNewMcpSelections(db: DB, before: unknown, after: unknown): Promise<void> {
  const previous = cardsBySlug(before);
  const cards = cardsOf(after);
  // With no declarations, DB-backed declared cards remain in use and a provider save can seed them into the file.
  if ((!Array.isArray(before) || before.length === 0) && cards.some(card => Array.isArray(card.mcps) && card.mcps.length > 0)) {
    for (const card of await listAgents(db)) {
      if (card.source === 'declared') previous.set(card.slug, { slug: card.slug, mcps: card.mcps });
    }
  }
  const additions = new Map<string, string>();
  for (const { slug, mcps } of cards) {
    const old = previous.get(slug)?.mcps;
    if (mcps === undefined || JSON.stringify(mcps) === JSON.stringify(old)) continue;
    if (!Array.isArray(mcps)) throw new Error(`agents.${slug}.mcps 须为 MCP ID 数组`);
    const retained = new Set(Array.isArray(old) ? old : []);
    for (const id of mcps) {
      if (retained.has(id)) continue;
      if (!isMcpId(id)) throw new Error(`agents.${slug}.mcps 含无效 MCP ID`);
      additions.set(id, slug);
    }
  }
  if (additions.size === 0) return;
  // Look up only new selections; existing disabled or unregistered IDs do not block unrelated edits.
  const enabled = await enabledMcpIds([...additions.keys()]);
  for (const [id, slug] of additions) {
    if (!enabled.has(id)) throw new Error(`agents.${slug}.mcps：MCP「${id}」未登记或未启用`);
  }
}

export interface WriteConfigResult {
  /** resolveCfg 全链校验后的解析结果（调用方就地刷新 ctx.cfg/policy/legion/roles） */
  resolved: Awaited<ReturnType<typeof resolveCfg>>;
  warnings: string[];
  /** true=触及启动快照段，需重启引擎才全生效 */
  restartRequired: boolean;
  /** agents 段字段级变更（空=卡面没动） */
  changes: AgentFieldChange[];
}

/** 写 hardesk.json 正规产道：写后全链校验（resolveCfg），不过=回滚抛人话；过了→留痕+返回生效语义。
 *  actor：谁改的（auth 关时兜底 'local'）；via：哪条写路径（api-config/trpc-config/hr-approve）。
 *  created_at 即「何时」（events 行自带）。 */
export async function writeHardeskConfig(opts: {
  repoRoot: string;
  db: DB;
  next: unknown;
  actor?: string;
  via?: string;
}): Promise<WriteConfigResult> {
  const { repoRoot, db } = opts;
  const next = opts.next as Record<string, unknown>;
  if (!next || typeof next !== 'object' || Array.isArray(next)) {
    throw new Error('body 须为完整配置对象（GET /api/config 的 config 原样改后回传）');
  }
  const cfgPath = path.join(repoRoot, 'hardesk.json');
  let backup: string | null = null;
  try { backup = readFileSync(cfgPath, 'utf8'); } catch { /* 首建无旧档 */ }
  let prev: Record<string, unknown> = {};
  try { prev = backup ? JSON.parse(backup) as Record<string, unknown> : {}; } catch { /* 坏旧档按空基线（写后校验兜底） */ }
  await validateNewMcpSelections(db, prev?.agents, next.agents);
  try {
    writeFileSync(cfgPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    // 写后即校验：resolveCfg 全链（卡级 harness/modelRef/mode 枚举+resolveSlot 预检+syncAgentCards+技能绑定）不过=回滚不认账
    invalidateSkillsCache(repoRoot); // 技能文件随配置保存一并重读
    const resolved = await resolveCfg(repoRoot);
    const restartRequired = SNAPSHOT_KEYS.some(k => JSON.stringify(prev[k] ?? null) !== JSON.stringify(next[k] ?? null));
    const changes = diffAgentCards(prev.agents, next.agents);
    if (changes.length > 0) {
      await insertEvent(db, 'legion', 'agent_config_updated', {
        actor: opts.actor ?? 'local',
        via: opts.via ?? 'config',
        changes,
        ...(restartRequired ? { restartRequired: true } : {}),
      });
    }
    return { resolved, warnings: resolved.legion?.warnings ?? [], restartRequired, changes };
  } catch (err) {
    if (backup !== null) writeFileSync(cfgPath, backup, 'utf8');
    throw err;
  }
}

/** 读取 hardesk.json 原样（批 5：REST GET /config 与 tRPC config 共用）：读不了/解析不了=人话 400。
 *  返回不设类型——配置此刻还没有 schema，批 8 Zod 化之后才有真类型（此前 JSON.parse 的 any 同款）。 */
export function readHardeskConfig(repoRoot: string): any {
  try {
    return JSON.parse(readFileSync(path.join(repoRoot, 'hardesk.json'), 'utf8')) as Record<string, unknown>;
  } catch (err) {
    throw new ContractError(400, `hardesk.json 读取/解析失败：${String((err as Error).message)}`);
  }
}

/** 配置保存的外层（批 5：REST PUT /config 与 tRPC putConfig 共用）：writeHardeskConfig 的人话前缀 + ContractError
 *  折算 + 写后就地刷新项目上下文（target=承载这份配置的项目）。via 照旧区分写路径（api-config / trpc-config），
 *  留痕里看得出是哪个面写的。 */
export async function saveHardeskConfig(opts: {
  target: ConfigTarget;
  db: DB;
  next: unknown;
  actor: string;
  via: string;
}): Promise<{ saved: true; warnings: string[]; restartRequired: boolean }> {
  try {
    const r = await writeHardeskConfig({ repoRoot: opts.target.cfg.repoRoot, db: opts.db, next: opts.next, actor: opts.actor, via: opts.via });
    refreshConfigTarget(opts.target, r.resolved);
    return { saved: true, warnings: r.warnings, restartRequired: r.restartRequired };
  } catch (err) {
    throw new ContractError(400, `配置校验未过，已回滚未落盘：${String((err as Error).message)}`);
  }
}

/** 写后要就地刷新的项目上下文（serve 的 ProjectCtx 满足此形状；只声明用得到的四个字段） */
export interface ConfigTarget {
  cfg: RepoConfig;
  policy?: TickPolicy;
  legion?: LegionMeta;
  roles: HarnessAdapter;
}

/** 保存后就地刷新项目上下文——cfg/policy/legion/roles 即时生效（REST PUT /config、tRPC putConfig、
 *  harnessProvidersSave、hrResolve 四条写路径共用；此前各抄一份） */
export function refreshConfigTarget(target: ConfigTarget, resolved: Awaited<ReturnType<typeof resolveCfg>>): void {
  target.cfg = resolved.cfg;
  target.policy = resolved.policy;
  target.legion = resolved.legion;
  target.roles = createHarness(resolved.harness, { repoRoot: resolved.cfg.repoRoot });
}

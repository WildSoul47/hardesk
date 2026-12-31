// Agent 库（2026-12-21 甲档）：带版本的 Agent 存项目根 agents/<id>.json；旧版本的完整快照记进项目数据库
// （agent_versions）；归档状态存数据库（agent_archive，不加第 14 个字段）。规格见 docs/agent-definition/02-agent.md 第五节。
// REST 与 tRPC 同名 procedure 共用这一份，错误只抛 ContractError，由两个面各自折算成回包。
// 新项目空白起步：没有 agents/ 目录就是空库，不种任何默认 Agent。
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { and, desc, eq } from 'drizzle-orm';
import { formatZodError } from '../shared/schemas/format.js';
import { agentDefinitionSchema, agentPatchSchema, type AgentPatch } from '../shared/schemas/agentDefinition.js';
import { AGENT_ID_PATTERN, AGENT_ID_RULE, agentContentKey, agentMcpServers, customToolProblems, sameAgentContent, type AgentDefinition, type AgentHarness, type AgentMode } from '../shared/schemas/agentDef.js';
import type { DbHandle } from './db/pg.js';
import { insertEvent } from './db.js';
import { readProjectHarnessConfig } from './harness/registry.js';
import { loadSkills } from './skills.js';
import { enabledMcpIds } from './mcp.js';
import { SELF_MCP_ID } from '../shared/schemas/mcp.js';
import { memoryDir } from './memory-stores.js';
import { checkAgentThinking } from './thinking.js';
import { ContractError } from './contract-error.js';
import { notify } from './webhooks.js';

export const AGENTS_DIR = 'agents';
/** 库事件在事件表里的哨位（事件行的 task_id 不许为空；与循环的 'loop' 同一做法） */
const EVENTS_SEAT = 'agents';

export function agentsDir(repoRoot: string): string {
  return path.join(repoRoot, AGENTS_DIR);
}

function agentFilePath(repoRoot: string, id: string): string {
  return path.join(agentsDir(repoRoot), `${id}.json`);
}

/** 库里一份 Agent 的概览（清单用；完整定义读 agentsGet） */
export interface AgentSummary {
  id: string;
  name: string;
  description: string;
  model: { id: string; effort?: string };
  harness: AgentHarness;
  mode: AgentMode;
  version: number;
  archived: boolean;
}

function assertId(id: unknown): string {
  if (!AGENT_ID_PATTERN.test(String(id))) throw new ContractError(400, AGENT_ID_RULE);
  return String(id);
}

function parseDefinition(raw: unknown, at: string): AgentDefinition {
  const parsed = agentDefinitionSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const failure = formatZodError(parsed.error, { root: at });
  throw new ContractError(400, `${at}不合规格：${failure.error}`, { errors: failure.errors });
}

/** 读 agents/<id>.json：没有＝404；不是 JSON、不合规格＝400 人话带位置 */
export function readAgentFile(repoRoot: string, rawId: unknown): AgentDefinition {
  const id = assertId(rawId);
  const fp = agentFilePath(repoRoot, id);
  if (!existsSync(fp)) throw new ContractError(404, `Agent 库里没有「${id}」`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(fp, 'utf8'));
  } catch (err) {
    throw new ContractError(400, `agents/${id}.json 不是合法 JSON：${String((err as Error).message)}`);
  }
  if (!raw || typeof raw !== 'object' || (raw as { id?: unknown }).id !== id) {
    throw new ContractError(400, `agents/${id}.json 的 id 须为「${id}」（与文件名一致）`);
  }
  return parseDefinition(raw, `agents/${id}.json`);
}

/** 原子落盘（tmp+rename）：文件是真相，内容就是完整定义（带 version），两格缩进、末尾换行 */
function writeAgentFile(repoRoot: string, agent: AgentDefinition): void {
  mkdirSync(agentsDir(repoRoot), { recursive: true });
  const fp = agentFilePath(repoRoot, agent.id);
  const tmp = `${fp}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(agent, null, 2)}\n`, 'utf8');
  renameSync(tmp, fp);
}

const versionsTable = (db: DbHandle) => db.t.agent_versions;

/** 最新一版的快照；没有＝null（库里从没记过这份 Agent） */
export async function latestAgentVersion(db: DbHandle, id: string): Promise<{ version: number; definition: unknown } | null> {
  const v = versionsTable(db);
  const [row] = await db.d.select({ version: v.version, definition: v.definition }).from(v)
    .where(eq(v.agent_id, id)).orderBy(desc(v.version)).limit(1);
  return row ?? null;
}

async function recordVersion(db: DbHandle, agent: AgentDefinition): Promise<void> {
  await db.d.insert(versionsTable(db)).values({ agent_id: agent.id, version: agent.version, definition: agent });
}

export async function isAgentArchived(db: DbHandle, id: string): Promise<boolean> {
  const a = db.t.agent_archive;
  const rows = await db.d.select({ agent_id: a.agent_id }).from(a).where(eq(a.agent_id, id)).limit(1);
  return rows.length > 0;
}

async function archivedIds(db: DbHandle): Promise<Set<string>> {
  const rows = await db.d.select({ agent_id: db.t.agent_archive.agent_id }).from(db.t.agent_archive);
  return new Set(rows.map(r => r.agent_id));
}

/** 文件是真相：读到的内容和库里最新快照对不上，就在加载时记新版本（文件在保存接口之外被改过）。
 *  文件里的 version 跟着改成这一版——文件不能和快照对不上。内容没变、只是版本号写错：以快照为准改回文件。 */
export async function syncAgentFile(db: DbHandle, repoRoot: string, rawId: unknown): Promise<{ agent: AgentDefinition; archived: boolean }> {
  let agent = readAgentFile(repoRoot, rawId);
  const latest = await latestAgentVersion(db, agent.id);
  if (!latest) {
    await recordVersion(db, agent);
  } else if (!sameAgentContent(latest.definition as AgentDefinition, agent)) {
    agent = { ...agent, version: Math.max(agent.version, latest.version + 1) };
    writeAgentFile(repoRoot, agent);
    await recordVersion(db, agent);
  } else if (agent.version !== latest.version) {
    agent = { ...agent, version: latest.version };
    writeAgentFile(repoRoot, agent);
  }
  return { agent, archived: await isAgentArchived(db, agent.id) };
}

function summaryOf(agent: AgentDefinition, archived: Set<string>): AgentSummary {
  return {
    id: agent.id, name: agent.name, description: agent.description,
    model: { id: agent.model.id, ...(agent.model.effort !== undefined ? { effort: agent.model.effort } : {}) },
    harness: agent.harness, mode: agent.mode, version: agent.version, archived: archived.has(agent.id),
  };
}

/** 清单：agents/ 下每个 *.json 一份。坏文件不连累整页——单列在 broken 里（文件名＋人话），界面上看得见、修得了 */
export async function listLibraryAgents(repoRoot: string, db: DbHandle): Promise<{ agents: AgentSummary[]; broken: { file: string; error: string }[] }> {
  const dir = agentsDir(repoRoot);
  if (!existsSync(dir)) return { agents: [], broken: [] };
  const archived = await archivedIds(db);
  const agents: AgentSummary[] = [];
  const broken: { file: string; error: string }[] = [];
  for (const file of readdirSync(dir).filter(f => f.endsWith('.json')).sort()) {
    try {
      agents.push(summaryOf(readAgentFile(repoRoot, file.slice(0, -'.json'.length)), archived));
    } catch (err) {
      if (err instanceof ContractError && err.status === 404) continue; // 不是合法 id 的文件名：进不了库，也不显示
      broken.push({ file, error: err instanceof ContractError ? err.message : String((err as Error).message) });
    }
  }
  return { agents, broken };
}

/** 读一份：顺手对账文件与快照（见 syncAgentFile） */
export async function getLibraryAgent(repoRoot: string, db: DbHandle, rawId: unknown): Promise<{ agent: AgentDefinition; archived: boolean }> {
  return syncAgentFile(db, repoRoot, rawId);
}

/** 版本历史：每个条目都是该版本的完整配置快照，新的在前 */
export async function listAgentVersions(db: DbHandle, rawId: unknown): Promise<{ versions: { version: number; createdAt: string; definition: unknown }[] }> {
  const id = assertId(rawId);
  const v = versionsTable(db);
  const rows = await db.d.select({ version: v.version, definition: v.definition, createdAt: v.created_at }).from(v)
    .where(eq(v.agent_id, id)).orderBy(desc(v.version));
  return { versions: rows.map(r => ({ version: r.version, createdAt: r.createdAt.toISOString(), definition: r.definition })) };
}

/** 按引用解析：不钉版本＝跟随最新（读文件）；钉了版本＝取那一版的快照 */
export async function resolveAgentVersion(db: DbHandle, repoRoot: string, rawId: unknown, version?: number): Promise<AgentDefinition> {
  if (version === undefined) return (await syncAgentFile(db, repoRoot, rawId)).agent;
  const id = assertId(rawId);
  const v = versionsTable(db);
  const [row] = await db.d.select({ definition: v.definition }).from(v).where(and(eq(v.agent_id, id), eq(v.version, version))).limit(1);
  if (!row) throw new ContractError(404, `Agent「${id}」没有第 ${version} 版`);
  return parseDefinition(row.definition, `Agent「${id}」第 ${version} 版`);
}

/** 引用了一份已归档的 Agent：新任务不能再引用（节点标红、提单被拦） */
export function assertAgentNotArchived(id: string, archived: boolean): void {
  if (archived) throw new ContractError(409, `Agent「${id}」已归档，不能再被新的引用——换一份，或另存一份新的`, { reason: 'agent_archived' });
}

/** 定义在项目里的检查（保存与流程落盘共用）：模型要恰好绑一家供应商、推理强度是该模型声明的档位、
 *  技能在技能库里、MCP 已登记并启用。返回人话列表（空=放行）。 */
export async function agentDefinitionProblems(repoRoot: string, db: DbHandle, agent: AgentDefinition, at = `Agent「${agent.id}」`): Promise<string[]> {
  const problems: string[] = [];
  const providers = readProjectHarnessConfig(repoRoot, agent.harness).providers;
  const owners = Object.entries(providers).filter(([, pc]) => pc.models.includes(agent.model.id)).map(([name]) => name);
  if (owners.length === 0) {
    problems.push(`${at}的模型「${agent.model.id}」没有绑定供应商——到项目设置的「模型」分区，在 ${agent.harness} 的供应商里加上这个模型，或给这份 Agent 换一个列表里的模型`);
  } else if (owners.length > 1) {
    problems.push(`${at}的模型「${agent.model.id}」同时配置在多个供应商（${owners.join('、')}）——留一个，执行器才知道走哪家`);
  }
  const badEffort = checkAgentThinking(agent.model.effort, providers, agent.model.id, `${at}的推理强度`);
  if (badEffort) problems.push(badEffort);
  const knownSkills = new Set(loadSkills(repoRoot).map(s => s.identifier));
  for (const skill of agent.skills) {
    if (!knownSkills.has(skill.id)) problems.push(`${at}引用了不存在的技能「${skill.id}」——到技能库 SKILLS/ 里建，或去掉它`);
  }
  // 引用登记表里的服务器要查在不在、开没开；保留 id「hardesk」是自带工具（self-tools.ts），随引擎版本走，不用查
  const mcpIds = agentMcpServers(agent).filter(id => id !== SELF_MCP_ID);
  const enabled = mcpIds.length ? await enabledMcpIds(db, mcpIds) : new Set<string>();
  for (const id of mcpIds) {
    if (!enabled.has(id)) problems.push(`${at}的工具里引用的 MCP「${id}」没有在本项目登记或已停用——到设置的 MCP 分区登记或启用，或去掉它`);
  }
  // 自定义工具条目的内容规则（名字、说明、入参 schema、同一份里不重名）——手改文件绕过 Zod 入口时也拦
  problems.push(...customToolProblems(agent.tools, `${at}的 `));
  // 记忆库挂载只认项目里已建的库（目录即库：memory/<store>/）——开跑前挂不上就白跑一趟，保存时就拦
  for (const mount of agent.memory) {
    if (!statSync(path.join(memoryDir(repoRoot), mount.store), { throwIfNoEntry: false })?.isDirectory()) {
      problems.push(`${at}挂载的记忆库「${mount.store}」不在本项目里——到设置的「记忆库」分区建库，或去掉这条挂载`);
    }
  }
  return problems;
}

/** 补丁怎么打到现有定义上：省略的字段不动；写出来的字段整体替换（数组整体替换）；metadata 按键合并 */
function mergePatch(current: AgentDefinition, patch: AgentPatch): AgentDefinition {
  const out: AgentDefinition = { ...current };
  if (patch.name !== undefined) out.name = patch.name;
  if (patch.description !== undefined) out.description = patch.description;
  if (patch.metadata !== undefined) out.metadata = { ...current.metadata, ...patch.metadata };
  if (patch.model !== undefined) out.model = { ...patch.model };
  if (patch.harness !== undefined) out.harness = patch.harness;
  if (patch.mode !== undefined) out.mode = patch.mode;
  if (patch.tools !== undefined) out.tools = patch.tools;
  if (patch.system !== undefined) out.system = patch.system;
  if (patch.skills !== undefined) out.skills = patch.skills;
  if (patch.memory !== undefined) out.memory = patch.memory;
  if (patch.limits !== undefined) out.limits = { ...patch.limits };
  return out;
}

/** 新建时要写全的四样（其余字段有缺省） */
const REQUIRED_ON_CREATE = ['name', 'model', 'harness', 'mode'] as const;

/** 保存：新建＝第 1 版；更新＝内容真变了才 +1。
 *  - expectedVersion 带了就和库里的版本比，不一致＝409（期间被别人改过）；
 *  - 已归档的只读＝409；
 *  - 先过项目里的检查，不过＝400 人话一次列全，文件零接触。 */
export async function saveLibraryAgent(args: {
  repoRoot: string;
  db: DbHandle;
  /** 补丁（入口已校验过的或原始对象都行） */
  patch: unknown;
  expectedVersion?: number;
  actor: string;
  via: string;
}): Promise<{ agent: AgentDefinition; created: boolean }> {
  const { repoRoot, db, actor, via } = args;
  const parsed = agentPatchSchema.safeParse(args.patch);
  if (!parsed.success) {
    const failure = formatZodError(parsed.error);
    throw new ContractError(400, `Agent 定义不合规格：${failure.error}`, { errors: failure.errors });
  }
  const patch = parsed.data;
  const id = patch.id;
  let next: AgentDefinition;
  let created = false;
  if (existsSync(agentFilePath(repoRoot, id))) {
    const { agent: current, archived } = await syncAgentFile(db, repoRoot, id);
    if (archived) throw new ContractError(409, `Agent「${id}」已归档，只读——要改就另存一份`, { reason: 'agent_archived' });
    if (args.expectedVersion !== undefined && args.expectedVersion !== current.version) {
      throw new ContractError(409, `Agent「${id}」已被别人改过：库里现在是第 ${current.version} 版（你基于第 ${args.expectedVersion} 版）——刷新后重试`, { reason: 'version_conflict', currentVersion: current.version });
    }
    next = mergePatch(current, patch);
    // 过一遍规格：缺省补齐（如没写的 model.params），存下来的和读出来的才是同一份
    next = parseDefinition(next, `Agent「${id}」`);
    if (sameAgentContent(current, next)) return { agent: current, created: false }; // 无变化检测：内容一致就不出新版本
    next.version = current.version + 1;
  } else {
    const missing = REQUIRED_ON_CREATE.filter(key => patch[key] === undefined);
    if (missing.length) throw new ContractError(400, `新建 Agent 要写全：${missing.join('、')}`, { errors: [`缺：${missing.join('、')}`] });
    created = true;
    next = parseDefinition({ ...mergePatch(blankDefinition(id), patch), version: 1 }, `Agent「${id}」`);
  }
  const problems = await agentDefinitionProblems(repoRoot, db, next);
  if (problems.length) throw new ContractError(400, problems.join('；'), { errors: problems });
  writeAgentFile(repoRoot, next);
  await recordVersion(db, next);
  // Webhook 通知（丁档）：库里多了一版（通知只放 id、版本与名字；排通知出错不影响保存）
  void notify(db, 'agent.saved', { id, name: next.name, version: next.version, created, actor }).catch(() => {});
  await insertEvent(db, EVENTS_SEAT, 'agent_saved', { id, version: next.version, created, actor, via, fingerprint: createHash('sha256').update(agentContentKey(next)).digest('hex').slice(0, 16) });
  return { agent: next, created };
}

function blankDefinition(id: string): AgentDefinition {
  return { id, name: '', description: '', metadata: {}, model: { id: '' }, harness: 'pi', mode: 'auto', tools: [], system: '', skills: [], memory: [], limits: {}, version: 0 };
}

/** 归档：归档后只读，新任务不能再引用；操作幂等（已归档再点一次不算错） */
export async function archiveLibraryAgent(args: { repoRoot: string; db: DbHandle; id: unknown; actor: string; via: string }): Promise<{ id: string; archived: true }> {
  const { repoRoot, db, actor, via } = args;
  const { agent } = await syncAgentFile(db, repoRoot, args.id);
  const a = db.t.agent_archive;
  await db.d.insert(a).values({ agent_id: agent.id, archived_at: new Date(), archived_by: actor }).onConflictDoNothing();
  await insertEvent(db, EVENTS_SEAT, 'agent_saved', { id: agent.id, version: agent.version, archived: true, actor, via });
  void notify(db, 'agent.archived', { id: agent.id, name: agent.name, actor }).catch(() => {});
  return { id: agent.id, archived: true };
}

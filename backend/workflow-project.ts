// 保存流程时的项目级检查（2026-12-04；2026-12-21 按 Agent 定义规格改写）。
// 合同（workflow.ts）是纯函数、不认识项目；Agent 节点还引用了项目里的东西——模型要绑定了供应商、技能要存在、
// MCP 要已登记并启用、引用的 Agent 要在库里且没归档。这些只有落盘前查得到。
// 即时校验（POST /workflow/validate）是只读纯函数，不跑这一道；保存时在这里拦。
// MCP 登记表已项目化（2026-12-20）：检查收项目自己的 db 句柄。
import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AGENT_NODE, SCRIPT_NODE, agentSpecOf, collectWorkflowIssues, scriptSpecOf, stepChangesName, type WorkflowDoc, type WorkflowNode } from './workflow.js';
import { agentDefinitionSchema } from '../shared/schemas/agentDefinition.js';
import { applyAgentOverrides, agentWritesWorkspace, builtinEntryOf, type AgentDefinition, type AgentReference } from '../shared/schemas/agentDef.js';
import { formatZodError } from '../shared/schemas/format.js';
import { agentDefinitionProblems, isAgentArchived, resolveAgentVersion } from './agents-library.js';
import { readProjectCommands } from './config.js';
import { ContractError } from './contract-error.js';
import type { DbHandle } from './db/pg.js';

export interface ResolvedNodeAgent { ref: AgentReference; agent: AgentDefinition; archived: boolean }

/** 一份 Agent 定义合不合规格（引用并覆盖改坏了形状、内联写得不对时在这里报）；problems 带 parameters.agent 前缀 */
function shapeProblems(raw: unknown, root: string): string[] {
  const parsed = agentDefinitionSchema.safeParse(raw);
  return parsed.success ? [] : formatZodError(parsed.error, { root }).errors;
}

/** 解析一个 Agent 节点站的是谁：内联原样；引用读库（钉了版本取那一版快照，不钉跟随最新）；引用并覆盖先解析再按字段整体替换。
 *  读不出（合同层的形状问题、不在库里、没有那一版、已归档、覆盖把定义改坏）＝problems，人话不带节点位置——调用方加。 */
export async function resolveNodeAgent(db: DbHandle, repoRoot: string, node: WorkflowNode): Promise<{ ok: true; resolved: ResolvedNodeAgent } | { ok: false; problems: string[] }> {
  const spec = agentSpecOf(node);
  const ref = spec.agent;
  if (!ref) return { ok: false, problems: [...spec.agentProblems] };
  if (ref.type === 'inline') {
    // 内联是匿名的：拿占位的 id／version 过一遍完整定义的规格（type 是写法的标记，不是定义的字段）
    const { type: _type, ...definition } = ref;
    // 匿名内联的显示名缺省取节点名（规格 02 章）
    const agent = { ...definition, name: definition.name?.trim() || node.name, id: 'inline', version: 1 };
    const problems = shapeProblems(agent, 'parameters.agent');
    return problems.length ? { ok: false, problems } : { ok: true, resolved: { ref, agent: agent as unknown as AgentDefinition, archived: false } };
  }
  let base: AgentDefinition;
  try {
    base = await resolveAgentVersion(db, repoRoot, ref.id, ref.version);
  } catch (err) {
    if (err instanceof ContractError && err.status === 404) return { ok: false, problems: [err.message] };
    throw err;
  }
  const archived = await isAgentArchived(db, ref.id);
  if (archived) return { ok: false, problems: [`引用的 Agent「${ref.id}」已归档，不能再被新的引用——换一份，或另存一份新的`] };
  if (ref.type === 'agent') return { ok: true, resolved: { ref, agent: base, archived } };
  const { type: _type, id: _id, version: _version, ...overrides } = ref;
  const merged = applyAgentOverrides(base, overrides);
  const problems = shapeProblems(merged, 'parameters.agent');
  return problems.length ? { ok: false, problems } : { ok: true, resolved: { ref, agent: merged, archived } };
}

/** 返回人话列表（空=放行）。每条以 nodes（名字）… 开头，画布按此定位到节点 */
export async function collectProjectIssues(repoRoot: string, db: DbHandle, doc: WorkflowDoc): Promise<string[]> {
  const issues: string[] = [];
  const agents = doc.nodes.filter(n => n.type === AGENT_NODE);
  const atOf = (n: WorkflowNode) => `nodes[${doc.nodes.indexOf(n)}]（${n.name}）`;
  const resolved = new Map<string, ResolvedNodeAgent>();
  for (const n of agents) {
    const r = await resolveNodeAgent(db, repoRoot, n);
    if (!r.ok) {
      for (const problem of r.problems) issues.push(`${atOf(n)} ${problem}`);
      continue;
    }
    resolved.set(n.name, r.resolved);
    const problems = await agentDefinitionProblems(repoRoot, db, r.resolved.agent, `${atOf(n)}的 Agent「${r.resolved.agent.name}」`);
    issues.push(...problems);
  }
  // 合同层读不到库里那份定义的地方，这里按真实定义纠正：不改工作区的 Agent 交不出「本步改动」；不带内置工具的读不了文件类产物
  for (const n of doc.nodes) {
    if (n.type !== AGENT_NODE) continue;
    const mine = resolved.get(n.name);
    if (!mine) continue;
    // 不改工作区的 Agent 交不出「本步改动」：谁点名要收它的，指出来
    if (!agentWritesWorkspace(mine.agent)) {
      const stepChanges = stepChangesName(n.name);
      for (const other of doc.nodes) {
        if (other.type !== AGENT_NODE || other.name === n.name || !agentSpecOf(other).receives.includes(stepChanges)) continue;
        issues.push(`${atOf(other)}.parameters.receives「${stepChanges}」：那个节点的 Agent 不改工作区，交不出这份产物——给它带上内置工具集并把行为档设成 auto 或 implement，或不选它`);
      }
    }
    if (builtinEntryOf(mine.agent)) continue;
    for (const name of agentSpecOf(n).receives) {
      const holder = doc.nodes.find(x => x.type === AGENT_NODE && agentSpecOf(x).delivers.some(d => d.name === name && d.kind === 'file'));
      if (holder) issues.push(`${atOf(n)}.parameters.receives「${name}」是文件类产物，这个节点的 Agent「${mine.agent.name}」不带内置工具集，读不了——给它带上，或不选它`);
    }
  }
  const registered = new Set(readProjectCommands(repoRoot).map(c => c.name));
  for (const n of doc.nodes) {
    if (n.type !== SCRIPT_NODE) continue;
    const { command } = scriptSpecOf(n);
    const at = `nodes[${doc.nodes.indexOf(n)}]（${n.name}）`;
    if (command && !registered.has(command)) issues.push(`${at}选的命令「${command}」没有在项目里登记——到平台设置的「命令」里加上，或在节点里换一条`);
  }
  return issues;
}

/** 发布前要满足结构合同、引擎入口约束和已有项目引用约束。 */
export async function workflowRuntimeIssues(repoRoot: string, db: DbHandle, doc: WorkflowDoc): Promise<string[]> {
  const issues = collectWorkflowIssues(doc);
  if (issues.length) return issues;
  // 结构合同已禁止指向进件的任何连线，所以这里数的都是无入边的入口。
  if (doc.nodes.filter(n => n.type === 'hardesk.station.intake').length !== 1) {
    issues.push('流程必须恰好有一个进件节点（hardesk.station.intake），作为唯一入口');
  }
  return [...issues, ...await collectProjectIssues(repoRoot, db, doc)];
}

/** 首次发布：同目录下写完临时文件再硬链接，不覆盖现有路径（EEXIST 交调用方处理）。 */
export function publishNewWorkflow(repoRoot: string, name: string, doc: WorkflowDoc): void {
  // 与画布的文件名字符集一致，但拒绝非法字符，不把名字改写成另一个文件的名字。
  if (!name || /[^-\w\u4e00-\u9fa5]/.test(name) || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(name)
      || Buffer.byteLength(`${name}.json`) > 255) {
    throw Object.assign(new Error('流程文件名无效'), { code: 'EINVAL' });
  }
  const dir = path.join(repoRoot, 'workflows');
  mkdirSync(dir, { recursive: true });
  const tmpDir = mkdtempSync(path.join(dir, '.publish-'));
  try {
    const tmp = path.join(tmpDir, 'workflow');
    writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    linkSync(tmp, path.join(dir, `${name}.json`));
  } finally {
    // 清理失败不掩盖发布结果（尤其不能吞掉已存在时的 EEXIST）。
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* 尽力清理 */ }
  }
}

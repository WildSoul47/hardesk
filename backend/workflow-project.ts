// 保存流程时的项目级检查（2026-12-04）。
// 合同（workflow.ts）是纯函数、不认识项目；Agent／脚本节点还引用了项目里的东西——
// 模型要绑定了供应商、技能要存在、MCP 要已登记并启用、命令要已登记。这些只有落盘前查得到。
// 即时校验（POST /workflow/validate）是只读纯函数，不跑这一道；保存时在这里拦。
// MCP 登记表已项目化（2026-12-20）：检查收项目自己的 db 句柄。
import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AGENT_NODE, SCRIPT_NODE, agentSpecOf, collectWorkflowIssues, scriptSpecOf, type WorkflowDoc } from './workflow.js';
import { readProjectHarnessConfig } from './harness/registry.js';
import { loadSkills } from './skills.js';
import { enabledMcpIds, isMcpId } from './mcp.js';
import { readProjectCommands } from './config.js';
import { checkAgentThinking } from './thinking.js';
import type { DbHandle } from './db/pg.js';

/** 返回人话列表（空=放行）。每条以 nodes（名字）… 开头，画布按此定位到节点 */
export async function collectProjectIssues(repoRoot: string, db: DbHandle, doc: WorkflowDoc): Promise<string[]> {
  const issues: string[] = [];
  const agents = doc.nodes.filter(n => n.type === AGENT_NODE);
  if (agents.length) {
    const providers = Object.entries(readProjectHarnessConfig(repoRoot, 'pi').providers);
    const ownersOf = (modelRef: string) => providers.filter(([, pc]) => pc.models.includes(modelRef)).map(([name]) => name);
    const knownSkills = new Set(loadSkills(repoRoot).map(s => s.identifier));
    const picks = agents.flatMap(n => agentSpecOf(n).mcps).filter(isMcpId);
    const enabled = picks.length ? await enabledMcpIds(db, picks) : new Set<string>();
    for (const n of agents) {
      const spec = agentSpecOf(n);
      const at = `nodes[${doc.nodes.indexOf(n)}]（${n.name}）`;
      const owners = ownersOf(spec.modelRef);
      if (owners.length === 0) issues.push(`${at}的模型「${spec.modelRef}」没有绑定供应商——到模型设置里给供应商加上这个模型`);
      else if (owners.length > 1) issues.push(`${at}的模型「${spec.modelRef}」配置在多个供应商（${owners.join('、')}）——留一个，执行器才知道走哪家`);
      const badThinking = checkAgentThinking(spec.thinking, Object.fromEntries(providers), spec.modelRef, `${at}的思考强度`);
      if (badThinking) issues.push(badThinking);
      for (const pick of spec.skills) {
        const identifier = typeof pick === 'string' ? pick : pick.identifier;
        if (!knownSkills.has(identifier)) issues.push(`${at}引用了不存在的技能「${identifier}」——到技能库里建，或在节点里去掉它`);
      }
      for (const id of spec.mcps) {
        if (!enabled.has(id)) issues.push(`${at}选的 MCP「${id}」没有在本项目登记或已停用——到平台设置的 MCP 里登记或启用，或在节点里去掉它`);
      }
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
  // 与画布的文件名字符集一致，但拒绝非法字符，不把名字改写为另一个文件的名字。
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

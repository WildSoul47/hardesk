// 冻结快照（2026-12-21 乙档，规格 05「冻结快照」）：提单那一刻按节点解析 Agent（库引用钉住的版本＋节点覆盖），
// 技能挂载解析到具体版本，整份冻结进任务（tasks.snapshots）。之后改库里的 Agent、升级技能，都不影响在跑的任务；
// 节点会话创建时拿到的就是这份快照，所以「会话创建后模型、系统提示词、技能、凭据、运行环境不可改」自然成立。
// 存量任务没有快照（提单早于本次施工）＝null：调用方照旧现解析（不写迁移，老任务跑完就完）。
import type { DbHandle } from './db/pg.js';
import { AGENT_NODE, type WorkflowDoc, type WorkflowNode } from './workflow.js';
import { resolveNodeAgent } from './workflow-project.js';
import { loadSkills, snapshotSkillVersions } from './skills.js';
import type { AgentDefinition } from '../shared/schemas/agentDef.js';

/** 一个节点的冻结结果：解析好的定义（技能挂载已钉到具体版本）＋当时解析到的技能版本清单 */
export interface NodeSnapshot {
  agent: AgentDefinition;
  /** 这个节点的每个技能挂载当时解析到的版本（跟随最新的钉成提单那一刻的版本） */
  skills: { id: string; version: string }[];
}
export type TaskSnapshots = Record<string, NodeSnapshot>;

/** 提单那一刻冻结：流程里每个 Agent 节点解析一遍。解析不了（引用的 Agent 不在库里／已归档／覆盖改坏了形状）＝problems 里点名，
 *  调用方据此拦下提单（与保存流程时的项目检查同一批话）；技能不在技能库里的挂载照原样留着，开跑时会按「技能挂载解析不了」停下。 */
export async function snapshotWorkflowAgents(db: DbHandle, repoRoot: string, doc: WorkflowDoc): Promise<{ snapshots: TaskSnapshots; problems: string[] }> {
  const snapshots: TaskSnapshots = {};
  const problems: string[] = [];
  // 技能库现在的样子先记进快照表（幂等）：钉到具体版本的挂载，运行时要从快照表取正文
  const library = loadSkills(repoRoot);
  await snapshotSkillVersions(db, library);
  const current = new Map(library.map(s => [s.identifier, s.version]));
  for (const node of doc.nodes) {
    if (node.type !== AGENT_NODE) continue;
    const r = await resolveNodeAgent(db, repoRoot, node as WorkflowNode);
    if (!r.ok) { problems.push(...r.problems.map(p => `nodes（${node.name}）的 Agent：${p}`)); continue; }
    const resolved = r.resolved.agent;
    const skills = resolved.skills.map(m => ({ id: m.id, version: m.version?.trim() || current.get(m.id) || '' }));
    // 定义里的技能挂载钉到解析到的版本：运行时照定义解析技能，拿到的就是提单那一刻的版本
    const agent: AgentDefinition = { ...resolved, skills: resolved.skills.map((m, i) => (skills[i]!.version ? { ...m, version: skills[i]!.version } : { ...m })) };
    snapshots[node.name] = { skills, agent };
  }
  return { snapshots, problems };
}

/** 运行时取某个节点的快照：任务没带快照、或快照里没有这个节点（提单后流程改了、加了节点）＝null，调用方照旧现解析 */
export function snapshotOf(task: { snapshots?: unknown }, nodeName: string): NodeSnapshot | null {
  const all = task.snapshots;
  if (!all || typeof all !== 'object' || Array.isArray(all)) return null;
  const one = (all as Record<string, unknown>)[nodeName];
  if (!one || typeof one !== 'object') return null;
  const s = one as { agent?: unknown; skills?: unknown };
  return s.agent && typeof s.agent === 'object' ? { agent: s.agent as AgentDefinition, skills: Array.isArray(s.skills) ? s.skills as NodeSnapshot['skills'] : [] } : null;
}

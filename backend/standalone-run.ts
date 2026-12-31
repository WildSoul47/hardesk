// 无人值守的一轮（定时任务、渠道，2026-12-22 丁档）的运行准备：Agent 节点开跑前做的三件挂载——技能、记忆库、MCP——
// 在主仓根目录跑的一轮同样要做（规格 08：定时任务「跨次运行的连续性靠挂可写记忆库」；Agent 定义上的技能与 MCP
// 不因运行形态而失效）。与 Agent 节点（engine.ts 的 runAgentNode）的差别：
// - 没有任务、没有任务工作区——就在主仓根目录跑；
// - 审批类的工具一律不给（无人值守没人批）：内置工具由调用方用 toolsOf 取（withheld 不在里面），MCP 工具在这里按条目筛；
// - 可写记忆库的写回不是「拷回项目」而是「认出哪些文件变了」：开跑前 snapshotMemoryStores()，收尾时 commitRootMemoryChanges()
//   记版本，再只把这些路径提交到主仓当前分支。
// 解析不了（技能版本没记录过、记忆库不存在、MCP 用前验证没过）＝这一轮没法开跑：交回 { ok: false, reason }，由调用方记失败。
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { AgentDefinition } from '../shared/schemas/agentDef.js';
import { agentMcpServers } from '../shared/schemas/agentDef.js';
import type { DbHandle } from './db/pg.js';
import { commitMemoryPaths } from './engine.js';
import { commitRootMemoryChanges, memoryDir, snapshotMemoryStores } from './memory-stores.js';
import { verifyMcpBeforeRun, type McpCallEvidence, type McpRun } from './mcp.js';
import { openAgentToolsRun } from './self-tools.js';
import { loadSkills, modePrompt, resolveSkillMounts } from './skills.js';

/** 开跑前备好的东西：拼进系统提示词的正文、技能池目录、MCP 运行句柄，以及收尾用的记忆写回 */
export interface StandaloneRunPrep {
  systemPrompt: string;
  skillDirs: string[];
  mcp?: McpRun;
  /** 这一轮正常收口后调：可写记忆库里新增或有变的文件记版本，并只把这些路径提交到主仓当前分支 */
  finishMemory(): Promise<{ written: { store: string; path: string; version: number }[]; committed: string | null; note: string | null }>;
}

export type StandalonePrepResult = { ok: true; prep: StandaloneRunPrep } | { ok: false; reason: string };

/**
 * @param source 写进记忆版本「来源」列的标识（如 `schedule:<运行记录 id>`、`channel:<渠道 id>`），也用进提交说明
 * @param onMcpCall MCP 调用的留痕（谁调了什么、成败与耗时）——调用方记进自己的台账或事件
 */
export async function prepareStandaloneRun(args: {
  db: DbHandle;
  repoRoot: string;
  agent: AgentDefinition;
  source: string;
  onMcpCall?: (evidence: McpCallEvidence) => void | Promise<void>;
}): Promise<StandalonePrepResult> {
  const { db, repoRoot, agent, source } = args;
  // 技能（规格 03 §5，与 Agent 节点同一套）：钉住的正文全文进系统提示词；技能池（mode=auto）的目录交给执行器按需取用
  let mounts;
  try {
    mounts = await resolveSkillMounts(repoRoot, db, agent.skills.filter(s => s.mode !== 'disabled'));
  } catch (err) {
    return { ok: false, reason: `技能挂载解析不了：${err instanceof Error ? err.message : String(err)}` };
  }
  const skillsNow = mounts.some(m => m.mode !== 'auto') ? loadSkills(repoRoot) : [];
  const pinnedSkillText = mounts.filter(m => m.mode !== 'auto').map(m => {
    const materials = skillsNow.find(s => s.identifier === m.id && s.version === m.version)?.resources ?? [];
    const listing = materials.length ? `\n（参考材料在 ${m.dir} 里：${materials.join('、')}——需要时自己去读）` : '';
    return `## 技能：${m.name}（第 ${m.version} 版）\n${m.text}${listing}`;
  }).join('\n\n');
  const skillDirs = mounts.filter(m => m.mode === 'auto').map(m => m.dir);
  // 记忆库（规格 03 §6）：在主仓根目录跑，库本来就在 memory/<store>/——不用挂载，只核对在不在；instructions 进系统提示词
  const memoryText = agent.memory.length ? [
    '【记忆库】',
    ...agent.memory.map(m => `- 「${m.store}」挂载在工作区的 memory/${m.store}/（${m.access === 'read_write' ? '可读写' : '只读——不要修改里面的文件'}）${m.instructions ? `：${m.instructions}` : ''}`),
    ...(agent.memory.some(m => m.access === 'read_write') ? ['可读写的库：把这次值得以后记住的事写进去（新建或修改 markdown 文件），要在这一轮结束之前写好——收尾时引擎把改动记版本并提交，这一轮里没写的不带走。'] : []),
  ].join('\n') : '';
  for (const mount of agent.memory) {
    if (!existsSync(path.join(memoryDir(repoRoot), mount.store))) {
      return { ok: false, reason: `记忆库挂载不了：项目里没有「${mount.store}」这个库——先到设置的「记忆库」分区建它` };
    }
  }
  const before = snapshotMemoryStores(repoRoot, agent.memory);
  // MCP（规格 06「凭据库」）：Agent 工具里引用的已登记服务器——开跑前用前验证（凭据解析、探连通），再按条目里的
  // 逐工具开关与审批筛；审批类（always_ask）这次一律不给——无人值守没人批，给了就会停在等人
  const mcpIds = agentMcpServers(agent);
  if (mcpIds.length) {
    const verified = await verifyMcpBeforeRun(db, mcpIds);
    if (!verified.ok) return { ok: false, reason: verified.problems.join('；') };
  }
  const mcp = mcpIds.length
    ? await openAgentToolsRun({
        db, repoRoot, by: source, readPicks: async () => mcpIds, audit: evidence => void args.onMcpCall?.(evidence),
        allow: (serverId, tool) => {
          const entry = agent.tools.find((t): t is Extract<typeof t, { type: 'mcp' }> => t.type === 'mcp' && t.server === serverId);
          const cfg = (entry?.configs ?? []).find(c => c.name === tool.name);
          if (cfg?.enabled === false) return false;
          if (cfg?.permission_policy?.type === 'always_ask') return false;
          return true;
        },
      })
    : undefined;
  const systemPrompt = [agent.system, pinnedSkillText, memoryText, modePrompt(agent.mode)].filter(Boolean).join('\n\n');
  return {
    ok: true,
    prep: {
      systemPrompt, skillDirs, ...(mcp ? { mcp } : {}),
      async finishMemory() {
        const written = await commitRootMemoryChanges(repoRoot, db, agent.memory, before, { taskId: source, actor: agent.id });
        if (!written.length) return { written, committed: null, note: null };
        const label = written.map(w => `${w.store}/${w.path} 第 ${w.version} 版`).join('、');
        return { written, ...await commitMemoryPaths(repoRoot, written.map(w => `memory/${w.store}/${w.path}`), `memory: ${label} [${source}]`) };
      },
    },
  };
}

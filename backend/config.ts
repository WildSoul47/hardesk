// 配置解析（自 cli.ts 抽出，M7a）：单仓 hardesk.json → {cfg, db, policy, secretary}。
// serve 多项目模式对每个注册仓各调一次（各自 state.db/军团，分布式原则）。
import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { openDb, syncAgentCards, getSetting, listAgents, DB, AgentCardDecl, AgentMode } from './db.js';
import { RepoConfig, type ProjectCommand } from './worktree.js';
import { TickPolicy, DEFAULT_WORKFLOW_SLOTS, resolveSlot, WorkflowSlots } from './engine.js';
import { DEFAULT_SENSITIVE_PATHS, type MergePolicy } from './risk.js';
import { parseRelations, type LegionMeta } from './relations.js';
import { activeSkillBindings, validateBindings } from './skills.js';
import { HARNESS_SPECS, readProjectHarnessConfig } from './harness/registry.js';
import { checkAgentThinking, parseProviderThinking } from './thinking.js';

/** hardesk.json 的 commands 段：手搭流程的脚本节点可选的登记命令（名称全项目唯一）。缺段=空表 */
export function parseCommands(raw: unknown): ProjectCommand[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error('hardesk.json commands 须为数组：[{ name, command, cwd? }]');
  const out: ProjectCommand[] = [];
  const seen = new Set<string>();
  for (const item of raw as Record<string, unknown>[]) {
    const name = typeof item?.name === 'string' ? item.name.trim() : '';
    const command = typeof item?.command === 'string' ? item.command.trim() : '';
    if (!name || name.length > 60) throw new Error('hardesk.json commands[].name 须为 1–60 个字符');
    if (seen.has(name)) throw new Error(`hardesk.json commands 名称重复：「${name}」`);
    if (!command) throw new Error(`hardesk.json commands「${name}」缺 command`);
    const cwd = typeof item.cwd === 'string' ? item.cwd.trim() : '';
    if (cwd && (path.isAbsolute(cwd) || /(^|\/)\.\.(\/|$)/.test(cwd))) throw new Error(`hardesk.json commands「${name}」的 cwd 须为仓库内的相对目录`);
    seen.add(name);
    out.push({ name, command, ...(cwd ? { cwd: cwd.replace(/\\/g, '/').replace(/\/+$/, '') } : {}) });
  }
  return out;
}

/** 门禁命令的缺省：package.json（或 checkDir 下）的 scripts 里真有的 typecheck／test；没有 package.json＝没有缺省。
 *  以前缺省硬写 pnpm typecheck + pnpm test——不是 Node 项目的仓（内核、固件、纯文档……）合并后的复验必败，
 *  手搭的流程只要带合并节点就永远合不进主干（2026-12-04 浏览器验收踩到） */
export function defaultChecks(repoRoot: string, checkDir?: string): string[] {
  const manifest = path.join(checkDir ? path.join(repoRoot, checkDir) : repoRoot, 'package.json');
  if (!existsSync(manifest)) return [];
  let scripts: Record<string, unknown> = {};
  try { scripts = (JSON.parse(readFileSync(manifest, 'utf8')) as { scripts?: Record<string, unknown> }).scripts ?? {}; } catch { return []; }
  return ['typecheck', 'test'].filter(s => typeof scripts[s] === 'string').map(s => `pnpm ${s}`);
}

/** checks 段的最终取值：没写＝按 package.json 取缺省；写了（空数组也算）＝照写；写得不合法＝人话 */
export function resolveChecks(raw: unknown, repoRoot: string, checkDir?: string): string[] {
  if (raw == null) return defaultChecks(repoRoot, checkDir);
  if (!Array.isArray(raw) || !raw.every(c => typeof c === 'string' && c.trim())) {
    throw new Error('hardesk.json checks 须为命令字符串数组（显式写 [] 表示不跑门禁命令）');
  }
  return raw;
}

/** 只读项目的 commands 段（引擎拍内用，不走完整的 resolveCfg）；文件缺失或读不出=空表 */
export function readProjectCommands(repoRoot: string): ProjectCommand[] {
  const confPath = path.join(repoRoot, 'hardesk.json');
  if (!existsSync(confPath)) return [];
  try {
    return parseCommands((JSON.parse(readFileSync(confPath, 'utf8')) as { commands?: unknown }).commands);
  } catch {
    return [];
  }
}

export async function resolveCfg(repoFlag: string | undefined): Promise<{ cfg: RepoConfig; db: DB; dbPath: string; policy: TickPolicy; legion?: LegionMeta; harness: 'pi' | 'zcode' }> {
  const repoRoot = path.resolve(repoFlag ?? process.cwd());
  if (!existsSync(path.join(repoRoot, '.git'))) {
    throw new Error(`${repoRoot} 不是 git 仓库（--repo 指定目标仓）`);
  }
  // 项目级配置：仓库根 hardesk.json { baseBranch, checks, autoMerge, sensitivePaths, maxAutoDiffChars, agents[], workflow{}, pm, relations[], harness }
  let base = 'master';
  let checks: string[] = defaultChecks(repoRoot); // 没有 hardesk.json（或没写 checks）时的门禁缺省，见 defaultChecks
  let policy: MergePolicy = { autoMerge: false, sensitivePaths: DEFAULT_SENSITIVE_PATHS, maxAutoDiffChars: 20_000 };
  let agentDecls: AgentCardDecl[] = [];
  let workflow: WorkflowSlots | undefined;
  let pmSlug: string | undefined;
  let relationsRaw: unknown;
  let proposerSlug: string | undefined;
  let gatekeeperSlug: string | undefined;
  let proposerMaxBacklogRaw: number | undefined;
  let proposerDailyCapRaw: number | undefined;
  let proposerFuseRoundsRaw: number | undefined;
  let proposerFuseFailsRaw: number | undefined;
  let harness: 'pi' | 'zcode' = 'pi'; // M11：执行器（zcode=bigmodel 套餐 1.5 倍用量轨）；缺省 pi 老仓行为不变
  let checkDirRaw: string | undefined; // 首跑验单修刀：包清单子目录（如 "hardesk"）——install/checks 执行目录
  let commands: ProjectCommand[] = []; // 手搭管线（2026-12-04）：脚本节点可选的登记命令；原 checks 仍是老开发线的门禁
  const confPath = path.join(repoRoot, 'hardesk.json');
  if (existsSync(confPath)) {
    const conf = JSON.parse(readFileSync(confPath, 'utf8')) as Partial<MergePolicy> & { baseBranch?: string; checks?: string[]; checkDir?: string; agents?: AgentCardDecl[]; workflow?: Partial<WorkflowSlots>; pm?: string; relations?: unknown[]; proposer?: string; gatekeeper?: string; proposerMaxBacklog?: number; proposerDailyCap?: number; proposerFuseRounds?: number; proposerFuseFails?: number; harness?: string; designPaths?: string[]; commands?: unknown };
    if (conf.baseBranch) base = conf.baseBranch;
    if (Array.isArray(conf.agents)) agentDecls = conf.agents.map(c => ({
      ...c,
      ...(Array.isArray(c.skills) ? { skills: activeSkillBindings(c.skills) } : {}),
    }));
    if (conf.workflow) workflow = { ...DEFAULT_WORKFLOW_SLOTS, ...conf.workflow };
    if (typeof conf.pm === 'string' && conf.pm) pmSlug = conf.pm;
    if (conf.relations !== undefined) relationsRaw = conf.relations;
    if (typeof conf.proposer === 'string' && conf.proposer) proposerSlug = conf.proposer;
    if (typeof conf.gatekeeper === 'string' && conf.gatekeeper) gatekeeperSlug = conf.gatekeeper;
    if (typeof conf.proposerMaxBacklog === 'number') proposerMaxBacklogRaw = conf.proposerMaxBacklog;
    if (typeof conf.proposerDailyCap === 'number') proposerDailyCapRaw = conf.proposerDailyCap;
    if (typeof conf.proposerFuseRounds === 'number') proposerFuseRoundsRaw = conf.proposerFuseRounds;
    if (typeof conf.proposerFuseFails === 'number') proposerFuseFailsRaw = conf.proposerFuseFails;
    if (conf.harness !== undefined) {
      if (conf.harness !== 'pi' && conf.harness !== 'zcode') throw new Error(`hardesk.json harness 字段只认 "pi" 或 "zcode"（收到 ${JSON.stringify(conf.harness)}）`);
      harness = conf.harness;
    }
    if (conf.checkDir !== undefined) {
      if (typeof conf.checkDir !== 'string' || !conf.checkDir.trim() || path.isAbsolute(conf.checkDir)) {
        throw new Error(`hardesk.json checkDir 须为相对目录名（如 "hardesk"，收到 ${JSON.stringify(conf.checkDir)}）`);
      }
      checkDirRaw = conf.checkDir.replace(/\\/g, '/').replace(/\/+$/, '');
    }
    // 门禁命令：登记了就照登记的跑（显式写 []＝不跑）；没登记才取缺省——package.json 里真有的 typecheck／test
    checks = resolveChecks(conf.checks, repoRoot, checkDirRaw);
    commands = parseCommands(conf.commands);
    policy = {
      autoMerge: conf.autoMerge ?? policy.autoMerge,
      sensitivePaths: conf.sensitivePaths ?? policy.sensitivePaths,
      maxAutoDiffChars: conf.maxAutoDiffChars ?? policy.maxAutoDiffChars,
      designPaths: conf.designPaths, // M13：设计评审触发路径（undefined=引擎默认 ['web/*']）
    };
  }
  const dbPath = path.join(repoRoot, '.hardesk', 'state.db');
  const db = await openDb(dbPath);
  // M11b：运行时覆盖优先（观察窗/CLI 切换写 settings.harnessOverride），文件值=基线
  const override = await getSetting(db, 'harnessOverride');
  if (override === 'pi' || override === 'zcode') harness = override;
  await syncAgentCards(db, agentDecls); // Agent 卡声明式同步（幂等；表空无声明时种默认三卡）
  // Slice 2.8：技能绑定与模式档入口校验（配置错就喊人话，PUT /api/config 全链复用此闸）。
  // 军团卡编辑产道（2026-11-13 案）：卡级 harness 按注册表枚举校验——拼写错在写后校验即拦（PUT 回滚），
  // 不等运行时 spawn 才炸；modelRef 查非空字符串（各轨语义不深挖：deepseek 轨内置默认，pi 轨透传）。
  {
    const modes: AgentMode[] = ['auto', 'plan', 'ask', 'implement'];
    const harnessKeys = Object.keys(HARNESS_SPECS);
    const piProviders = readProjectHarnessConfig(repoRoot, 'pi').providers;
    for (const c of agentDecls) {
      if (c.mode !== undefined && !modes.includes(c.mode)) {
        throw new Error(`agents.${c.slug}.mode 只认 auto/plan/ask/implement（收到 ${JSON.stringify(c.mode)}）`);
      }
      if (c.harness !== undefined && !harnessKeys.includes(c.harness)) {
        throw new Error(`agents.${c.slug}.harness 只认注册表键：${harnessKeys.join('/')}（收到 ${JSON.stringify(c.harness)}）`);
      }
      if (typeof c.modelRef !== 'string' || !c.modelRef.trim()) {
        throw new Error(`agents.${c.slug}.modelRef 须为非空字符串（收到 ${JSON.stringify(c.modelRef)}）`);
      }
      // 思考档位（2026-12-13）：须是执行器认的档位；模型声明了档位时还必须在其中
      const badThinking = checkAgentThinking(c.props?.thinking, piProviders, c.modelRef, `agents.${c.slug}.props.thinking`);
      if (badThinking) throw new Error(badThinking);
    }
    // 供应商的 thinking 段：键必须是自己的模型，档位非空不重复（PUT /api/config 全量写也过这道闸）
    for (const [name, pc] of Object.entries(piProviders)) {
      const parsed = parseProviderThinking(pc.thinking, pc.models);
      if (!parsed.ok) throw new Error(`harnesses.pi.providers.${name}.${parsed.error}`);
    }
    const problems = validateBindings(repoRoot, agentDecls.map(c => ({ slug: c.slug, bindings: c.skills })));
    if (problems.length > 0) throw new Error(problems.join('；'));
  }
  if (workflow) {
    // 换装预校验：工位 slug 必须可解析（agents 表或代码默认卡），配置错在入口就喊人话
    for (const slot of [workflow.planner, workflow.implementer, workflow.reviewer, ...(workflow.scout ? [workflow.scout] : []), ...(workflow.designer ? [workflow.designer] : [])]) await resolveSlot(db, slot);
  }
  if (pmSlug) await resolveSlot(db, pmSlug); // PM 卡预校验
  if (proposerSlug) await resolveSlot(db, proposerSlug); // M10：提出者卡预校验
  if (gatekeeperSlug) await resolveSlot(db, gatekeeperSlug); // M10：YAGNI 评审卡预校验（两者必须同时声明才激活自主循环）
  const proposerMaxBacklog = Math.max(1, proposerMaxBacklogRaw ?? 3);
  const proposerDailyCap = Math.max(1, proposerDailyCapRaw ?? 6);
  const proposerFuseRounds = Math.max(1, proposerFuseRoundsRaw ?? 3);
  const proposerFuseFails = Math.max(1, proposerFuseFailsRaw ?? 3);
  const legion: LegionMeta = parseRelations(relationsRaw, await listAgents(db), workflow); // 关系预校验：未知 type/端点在入口就喊人话
  // 回滚率熔断（kill-switch）：settings 里 autoMergeDisabled=1 时压下 T0
  const tickPolicy: TickPolicy = (await getSetting(db, 'autoMergeDisabled')) === '1' ? { ...policy, autoMerge: false, workflow, pm: pmSlug } : { ...policy, workflow, pm: pmSlug };
  return { cfg: { repoRoot, baseBranch: base, checks, commands, ...(checkDirRaw ? { checkDir: checkDirRaw } : {}) }, db, dbPath, policy: { ...tickPolicy, proposer: proposerSlug && gatekeeperSlug ? proposerSlug : undefined, gatekeeper: gatekeeperSlug, proposerMaxBacklog, proposerDailyCap, proposerFuseRounds, proposerFuseFails }, legion, harness };
}

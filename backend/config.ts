// 配置解析（自 cli.ts 抽出，M7a）：单仓 hardesk.json → {cfg, db, policy, secretary}。
// serve 多项目模式对每个注册仓各调一次（各自 state.db/军团，分布式原则）。
import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { openDb, syncAgentCards, getSetting, listAgents, DB, AgentCardDecl } from './db.js';
import { RepoConfig, type ProjectCommand } from './worktree.js';
import { TickPolicy, DEFAULT_WORKFLOW_SLOTS, resolveSlot, WorkflowSlots } from './engine.js';
import { DEFAULT_SENSITIVE_PATHS, type MergePolicy } from './risk.js';
import { parseRelations, readRelationsFile, type LegionMeta } from './relations.js';
import { activeSkillBindings, validateBindings } from './skills.js';
import { HARNESS_SPECS, readProjectHarnessConfig } from './harness/registry.js';
import { checkAgentThinking, parseProviderThinking } from './thinking.js';
import { formatZodError } from '../shared/schemas/format.js';
import { projectCommandsSchema } from '../shared/schemas/commands.js';
import { limitsProblemsOf } from '../shared/schemas/limits.js';
import { hardeskConfigSchema, type HardeskConfig } from '../shared/schemas/config.js';
import { ContractError } from './contract-error.js';

/** 读 hardesk.json 并过形状（规则在仓库根 shared/schemas/config.ts：配置页读取、配置保存、引擎启动解析共用同一份）。
 *  读不了、不是合法 JSON、不合规格＝人话 400（ContractError：tRPC 与 REST 按状态折算，引擎启动按普通错误报出来）。
 *  这里只管形状；取值之外的语义在 resolveCfg 里查。 */
export function readHardeskConfig(repoRoot: string): HardeskConfig {
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path.join(repoRoot, 'hardesk.json'), 'utf8'));
  } catch (err) {
    throw new ContractError(400, `hardesk.json 读取/解析失败：${String((err as Error).message)}`);
  }
  const parsed = hardeskConfigSchema.safeParse(json);
  if (!parsed.success) throw new ContractError(400, `hardesk.json 不合规格：${formatZodError(parsed.error).error}`);
  return parsed.data;
}

/** hardesk.json 的 commands 段：手搭流程的脚本节点可选的登记命令（名称全项目唯一）。缺段=空表。
 *  规则在仓库根 shared/schemas/commands.ts；不合法=人话（一次列全，分号隔开）。 */
export function parseCommands(raw: unknown): ProjectCommand[] {
  if (raw === undefined || raw === null) return [];
  const parsed = projectCommandsSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  throw new Error(formatZodError(parsed.error, { locate: false }).error);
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

export async function resolveCfg(repoFlag: string | undefined): Promise<{ cfg: RepoConfig; db: DB; dbPath: string; policy: TickPolicy; legion?: LegionMeta }> {
  const repoRoot = path.resolve(repoFlag ?? process.cwd());
  if (!existsSync(path.join(repoRoot, '.git'))) {
    throw new Error(`${repoRoot} 不是 git 仓库（--repo 指定目标仓）`);
  }
  // 项目级配置：仓库根 hardesk.json { baseBranch, checks, autoMerge, sensitivePaths, maxAutoDiffChars, agents[], workflow{}, pm, harness }
  let base = 'master';
  let checks: string[] = defaultChecks(repoRoot); // 没有 hardesk.json（或没写 checks）时的门禁缺省，见 defaultChecks
  let policy: MergePolicy = { autoMerge: false, sensitivePaths: DEFAULT_SENSITIVE_PATHS, maxAutoDiffChars: 20_000 };
  let agentDecls: AgentCardDecl[] = [];
  let workflow: WorkflowSlots | undefined;
  let pmSlug: string | undefined;
  let proposerSlug: string | undefined;
  let gatekeeperSlug: string | undefined;
  let proposerMaxBacklogRaw: number | undefined;
  let proposerDailyCapRaw: number | undefined;
  let proposerFuseRoundsRaw: number | undefined;
  let proposerFuseFailsRaw: number | undefined;
  let checkDirRaw: string | undefined; // 首跑验单修刀：包清单子目录（如 "hardesk"）——install/checks 执行目录
  let commands: ProjectCommand[] = []; // 手搭管线（2026-12-04）：脚本节点可选的登记命令；原 checks 仍是老开发线的门禁
  const confPath = path.join(repoRoot, 'hardesk.json');
  if (existsSync(confPath)) {
    // 形状由 shared 的 hardeskConfigSchema 保证（与配置页读取同一份规则）；不合规格＝人话带位置
    const conf = readHardeskConfig(repoRoot);
    if (conf.baseBranch) base = conf.baseBranch;
    if (conf.agents) agentDecls = conf.agents.map(c => ({
      ...c,
      ...(Array.isArray(c.skills) ? { skills: activeSkillBindings(c.skills) } : {}),
    }));
    if (conf.workflow) workflow = { ...DEFAULT_WORKFLOW_SLOTS, ...conf.workflow };
    if (conf.pm) pmSlug = conf.pm;
    if (conf.proposer) proposerSlug = conf.proposer;
    if (conf.gatekeeper) gatekeeperSlug = conf.gatekeeper;
    if (conf.proposerMaxBacklog !== undefined) proposerMaxBacklogRaw = conf.proposerMaxBacklog;
    if (conf.proposerDailyCap !== undefined) proposerDailyCapRaw = conf.proposerDailyCap;
    if (conf.proposerFuseRounds !== undefined) proposerFuseRoundsRaw = conf.proposerFuseRounds;
    if (conf.proposerFuseFails !== undefined) proposerFuseFailsRaw = conf.proposerFuseFails;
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
  await syncAgentCards(db, agentDecls); // Agent 卡声明式同步（幂等；新项目空白起步，不再种默认卡）
  // Slice 2.8：技能绑定与模式档入口校验（配置错就喊人话，PUT /api/config 全链复用此闸）。
  // 军团卡编辑产道（2026-11-13 案）：卡级 harness 按注册表枚举校验——拼写错在写后校验即拦（PUT 回滚），
  // 不等运行时 spawn 才炸；modelRef 必须绑定到本项目某一家供应商的模型列表里（没有默认厂商：写错在入口就喊人话，PUT 回滚）。
  {
    const harnessKeys = Object.keys(HARNESS_SPECS);
    const piProviders = readProjectHarnessConfig(repoRoot, 'pi').providers;
    for (const c of agentDecls) {
      // mode 只认四档、modelRef 非空：形状层（hardeskConfigSchema）已经保证；这里查的是形状之外的语义
      if (c.harness !== undefined && !harnessKeys.includes(c.harness)) {
        throw new Error(`agents.${c.slug}.harness 只认注册表键：${harnessKeys.join('/')}（收到 ${JSON.stringify(c.harness)}）`);
      }
      // 模型绑定：卡用的执行器下，恰好有一家供应商的模型列表里有这个模型
      const cardProviders = readProjectHarnessConfig(repoRoot, c.harness ?? 'pi').providers;
      const hits = Object.entries(cardProviders).filter(([, pc]) => pc.models.includes(c.modelRef));
      if (hits.length === 0) {
        throw new Error(`agents.${c.slug}.modelRef「${c.modelRef}」不在本项目任何供应商的模型列表里——到项目设置的「模型」分区把它加进对应供应商，或给这张卡换一个列表里的模型`);
      }
      if (hits.length > 1) {
        throw new Error(`agents.${c.slug}.modelRef「${c.modelRef}」同时配置在多个供应商：${hits.map(([name]) => name).join('、')}——每个模型只能属于一家供应商`);
      }
      // 思考档位（2026-12-13）：须是执行器认的档位；模型声明了档位时还必须在其中
      const badThinking = checkAgentThinking(c.props?.thinking, piProviders, c.modelRef, `agents.${c.slug}.props.thinking`);
      if (badThinking) throw new Error(badThinking);
      // 运行上限（limits.maxCredits / maxRetries；卡编辑器早期写的平铺 maxCredits / maxRetries 也查）：写错在这里就喊人话，PUT 回滚
      const limitProblems = limitsProblemsOf(c.props);
      if (limitProblems.length) {
        const at = `agents.${c.slug}.props${c.props?.limits !== undefined ? '.limits' : ''}`;
        throw new Error(limitProblems.map(problem => `${at} ${problem}`).join('；'));
      }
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
  // 组织关系（2026-12-20 项目化）：独立文件 relations.json，缺文件或空数组=默认合成；未知 type/端点在入口就喊人话
  const relationsRaw = readRelationsFile(repoRoot);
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
  return { cfg: { repoRoot, baseBranch: base, checks, commands, ...(checkDirRaw ? { checkDir: checkDirRaw } : {}) }, db, dbPath, policy: { ...tickPolicy, proposer: proposerSlug && gatekeeperSlug ? proposerSlug : undefined, gatekeeper: gatekeeperSlug, proposerMaxBacklog, proposerDailyCap, proposerFuseRounds, proposerFuseFails }, legion };
}

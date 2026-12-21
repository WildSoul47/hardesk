// 配置解析（自 cli.ts 抽出，M7a）：单仓 hardesk.json → {cfg, db, policy, legion}。
// serve 多项目模式对每个注册仓各调一次（各自 state.db，分布式原则）。
// 2026-12-21：老开发线的编制段退役（agents/workflow/pm/proposer/gatekeeper/designPaths 键已出 schema）——
// 这里只剩仓配置（baseBranch/checks/checkDir/commands/合并政策）与供应商思考档位校验；关系在 relations.json。
import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { openDb, getSetting, DB } from './db.js';
import { RepoConfig, type ProjectCommand } from './worktree.js';
import { TickPolicy } from './engine.js';
import { DEFAULT_SENSITIVE_PATHS, type MergePolicy } from './risk.js';
import { legalEndpointsOf, parseRelations, readRelationsFile, type LegionMeta } from './relations.js';
import { HARNESS_SPECS, readProjectHarnessConfig } from './harness/registry.js';
import { parseProviderThinking } from './thinking.js';
import { formatZodError } from '../shared/schemas/format.js';
import { projectCommandsSchema } from '../shared/schemas/commands.js';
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

export async function resolveCfg(repoFlag: string | undefined): Promise<{ cfg: RepoConfig; db: DB; dbPath: string; policy: TickPolicy; legion: LegionMeta }> {
  const repoRoot = path.resolve(repoFlag ?? process.cwd());
  if (!existsSync(path.join(repoRoot, '.git'))) {
    throw new Error(`${repoRoot} 不是 git 仓库（--repo 指定目标仓）`);
  }
  // 项目级配置：仓库根 hardesk.json { baseBranch, checks, checkDir, commands, autoMerge, sensitivePaths, maxAutoDiffChars, harnesses }
  let base = 'master';
  let checks: string[] = defaultChecks(repoRoot); // 没有 hardesk.json（或没写 checks）时的门禁缺省，见 defaultChecks
  let policy: MergePolicy = { autoMerge: false, sensitivePaths: DEFAULT_SENSITIVE_PATHS, maxAutoDiffChars: 20_000 };
  let checkDirRaw: string | undefined; // 首跑验单修刀：包清单子目录（如 "hardesk"）——install/checks 执行目录
  let commands: ProjectCommand[] = []; // 手搭管线（2026-12-04）：脚本节点可选的登记命令
  const confPath = path.join(repoRoot, 'hardesk.json');
  if (existsSync(confPath)) {
    // 形状由 shared 的 hardeskConfigSchema 保证（与配置页读取同一份规则）；不合规格＝人话带位置
    const conf = readHardeskConfig(repoRoot);
    if (conf.baseBranch) base = conf.baseBranch;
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
    };
  }
  const dbPath = path.join(repoRoot, '.hardesk', 'state.db');
  const db = await openDb(dbPath);
  // 供应商思考档位校验（跨执行器）：每个执行器下每家供应商的 thinking 段——键必须是自己的模型，档位非空不重复。
  // 写入口（savePiProvider）已经查过一遍；这里兜底查手改文件的情况（PUT /api/config 全链复用此闸）。
  for (const harness of Object.keys(HARNESS_SPECS)) {
    for (const [name, pc] of Object.entries(readProjectHarnessConfig(repoRoot, harness).providers)) {
      const parsed = parseProviderThinking(pc.thinking, pc.models);
      if (!parsed.ok) throw new Error(`harnesses.${harness}.providers.${name}.${parsed.error}`);
    }
  }
  // 组织关系（2026-12-20 项目化）：独立文件 relations.json，端点=Agent 库里的 id 或特殊节点；
  // 缺文件或空数组=没有关系（不再合成默认关系）。未知 type/端点在入口就喊人话。
  const { ids, warnings } = await legalEndpointsOf(repoRoot, db);
  let legion: LegionMeta;
  try {
    legion = parseRelations(readRelationsFile(repoRoot), ids, warnings);
  } catch (err) {
    throw new ContractError(400, `relations.json 校验未过：${String((err as Error).message)}`);
  }
  // 回滚率熔断（kill-switch）：settings 里 autoMergeDisabled=1 时压下 T0
  const tickPolicy: TickPolicy = (await getSetting(db, 'autoMergeDisabled')) === '1' ? { ...policy, autoMerge: false } : { ...policy };
  return { cfg: { repoRoot, baseBranch: base, checks, commands, ...(checkDirRaw ? { checkDir: checkDirRaw } : {}) }, db, dbPath, policy: tickPolicy, legion };
}

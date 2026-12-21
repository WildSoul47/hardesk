// 配置面共享写产道：写 hardesk.json → resolveCfg 全链校验 → 失败回滚不认账。
// 三条写路径（serve PUT /api/config、tRPC putConfig、供应商一步落库）共用本 helper，防镜像漂移。
// 2026-12-21：老开发线的 agents 段随卡层退役——不再做卡字段级 diff 与留痕；restartRequired 恒 false
// （供应商/命令等配置每拍现读，无启动快照段）。
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { resolveCfg } from './config.js';
import { invalidateSkillsCache } from './skills.js';
import { createHarness, type HarnessAdapter } from './harness/adapter.js';
import type { TickPolicy } from './engine.js';
import type { LegionMeta } from './relations.js';
import type { RepoConfig } from './worktree.js';
import { ContractError } from './contract-error.js';

type ProjectDb = Awaited<ReturnType<typeof resolveCfg>>['db'];

export interface WriteConfigResult {
  /** resolveCfg 全链校验后的解析结果（调用方就地刷新 ctx.cfg/policy/legion/roles） */
  resolved: Awaited<ReturnType<typeof resolveCfg>>;
  warnings: string[];
  /** 恒 false（2026-12-21）：无启动快照段，配置保存即生效 */
  restartRequired: boolean;
}

/** 写 hardesk.json 正规产道：写后全链校验（resolveCfg），不过=回滚抛人话；过了→返回生效语义。
 *  actor/via：谁改的、哪条写路径（api-config/trpc-config/…）——现在仅作留痕参数，不再落事件。 */
export async function writeHardeskConfig(opts: {
  repoRoot: string;
  db: ProjectDb;
  next: unknown;
  actor?: string;
  via?: string;
}): Promise<WriteConfigResult> {
  const { repoRoot } = opts;
  const next = opts.next as Record<string, unknown>;
  if (!next || typeof next !== 'object' || Array.isArray(next)) {
    throw new Error('body 须为完整配置对象（GET /api/config 的 config 原样改后回传）');
  }
  const cfgPath = path.join(repoRoot, 'hardesk.json');
  let backup: string | null = null;
  try { backup = readFileSync(cfgPath, 'utf8'); } catch { /* 首建无旧档 */ }
  try {
    writeFileSync(cfgPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    // 写后即校验：resolveCfg 全链（供应商思考档位、commands、合并政策）不过=回滚不认账
    invalidateSkillsCache(repoRoot); // 技能文件随配置保存一并重读
    const resolved = await resolveCfg(repoRoot);
    return { resolved, warnings: resolved.legion?.warnings ?? [], restartRequired: false };
  } catch (err) {
    if (backup !== null) writeFileSync(cfgPath, backup, 'utf8');
    throw err;
  }
}

/** 读取 hardesk.json 原样（批 5：tRPC config 与 putConfig 共用）。规则与读法自配置 schema 落地起住在 config.ts
 *  （readHardeskConfig：过 shared 的 hardeskConfigSchema，返回真类型）；这里原样转出，各处导入路径不变。 */
export { readHardeskConfig } from './config.js';

/** 配置保存的外层（批 5：REST PUT /config 与 tRPC putConfig 共用）：writeHardeskConfig 的人话前缀 + ContractError
 *  折算 + 写后就地刷新项目上下文（target=承载这份配置的项目）。via 照旧区分写路径（api-config / trpc-config）。 */
export async function saveHardeskConfig(opts: {
  target: ConfigTarget;
  db: ProjectDb;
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
 *  harnessProvidersSave、relationsSave 共用；此前各抄一份） */
export function refreshConfigTarget(target: ConfigTarget, resolved: Awaited<ReturnType<typeof resolveCfg>>): void {
  target.cfg = resolved.cfg;
  target.policy = resolved.policy;
  target.legion = resolved.legion;
  target.roles = createHarness(undefined, { repoRoot: resolved.cfg.repoRoot });
}

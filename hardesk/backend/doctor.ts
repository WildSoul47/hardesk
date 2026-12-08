// hardesk doctor：三查体检。检查逻辑为可注入路径/env 的纯函数，与渲染/退出码分离。
// M11 起按执行器分两套：
//   pi 轨：① pi 入口（resolvePiEntrySafe / PI_ENTRY）② ZAI_CODING_CN_API_KEY ③ 目标仓
//   zcode 轨：① zcode 入口（Desktop 捆绑 bundle / ZCODE_ENTRY）② provider 环境
//     （builtin 版本化发现 + personal 登录态）③ 目标仓
// doctor 不走 resolveCfg（它对非 git 仓直接抛错，而体检本身就要探这一点）——
// harness 模式轻量读 hardesk.json，读不到=默认 pi。
import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { resolvePiEntrySafe } from './harness/pi.js';
import { resolveZcodeEntrySafe, resolveZcodeBuiltinProviderConfig, resolveZcodePersonalProviderConfig } from './harness/zcode.js';

export type EnvLike = Record<string, string | undefined>;
export type ExistsFn = (p: string) => boolean;
export type HarnessMode = 'pi' | 'zcode';

export interface CheckResult {
  ok: boolean;
  detail: string;
}

/** 轻量读仓配置的 harness 字段（doctor 不走 resolveCfg；无配置/坏 JSON=默认 pi） */
export function readHarnessMode(repoPath: string, deps: { exists?: ExistsFn; readFile?: (p: string, enc: 'utf8') => string } = {}): HarnessMode {
  const exists = deps.exists ?? existsSync;
  const readFile = deps.readFile ?? ((p: string, _enc: 'utf8') => readFileSync(p, 'utf8') as string);
  const confPath = path.join(repoPath, 'hardesk.json');
  if (!exists(confPath)) return 'pi';
  try {
    const conf = JSON.parse(readFile(confPath, 'utf8')) as { harness?: unknown };
    return conf.harness === 'zcode' ? 'zcode' : 'pi';
  } catch {
    return 'pi';
  }
}

/** ① pi 入口：PI_ENTRY 优先，否则复用 harness/pi 的自动解析；入口文件须真实存在 */
export interface PiEntryDeps {
  env?: EnvLike;
  resolveEntry?: () => string | undefined;
  fileExists?: ExistsFn;
}

export function checkPiEntry(deps: PiEntryDeps = {}): CheckResult {
  const env = deps.env ?? process.env;
  const fileExists = deps.fileExists ?? existsSync;
  const resolveEntry = deps.resolveEntry ?? resolvePiEntrySafe;
  const fromEnv = env.PI_ENTRY?.trim();
  if (fromEnv) {
    return fileExists(fromEnv)
      ? { ok: true, detail: `pi 入口（PI_ENTRY）：${fromEnv}` }
      : { ok: false, detail: `PI_ENTRY=${fromEnv} 指向的文件不存在` };
  }
  let resolved: string | undefined;
  try {
    resolved = resolveEntry();
  } catch (err) {
    return { ok: false, detail: `pi 入口解析异常：${String((err as Error)?.message ?? err)}` };
  }
  if (resolved && fileExists(resolved)) return { ok: true, detail: `pi 入口（自动解析）：${resolved}` };
  if (resolved) return { ok: false, detail: `pi 入口解析到 ${resolved}，但文件不存在` };
  return { ok: false, detail: 'pi 入口未解析（@earendil-works/pi-coding-agent 未安装，可用 PI_ENTRY 显式指定）' };
}

/** ①' zcode 入口：ZCODE_ENTRY 优先，否则 Desktop 捆绑 bundle 位（0.17.0 无头验证轨） */
export function checkZcodeEntry(deps: PiEntryDeps = {}): CheckResult {
  const env = deps.env ?? process.env;
  const fileExists = deps.fileExists ?? existsSync;
  const resolveEntry = deps.resolveEntry ?? resolveZcodeEntrySafe;
  const fromEnv = env.ZCODE_ENTRY?.trim();
  if (fromEnv) {
    return fileExists(fromEnv)
      ? { ok: true, detail: `zcode 入口（ZCODE_ENTRY）：${fromEnv}` }
      : { ok: false, detail: `ZCODE_ENTRY=${fromEnv} 指向的文件不存在` };
  }
  let resolved: string | undefined;
  try {
    resolved = resolveEntry();
  } catch (err) {
    return { ok: false, detail: `zcode 入口解析异常：${String((err as Error)?.message ?? err)}` };
  }
  if (resolved && fileExists(resolved)) return { ok: true, detail: `zcode 入口（Desktop 捆绑）：${resolved}` };
  return { ok: false, detail: 'zcode 入口未解析（ZCode Desktop 未安装？装后入口=安装目录 resources/glm/zcode.cjs，或 ZCODE_ENTRY 显式指定）' };
}

/** ② pi 轨套餐 Key：存在且 trim 后非空 */
export function checkApiKey(env: EnvLike = process.env): CheckResult {
  const raw = env.ZAI_CODING_CN_API_KEY;
  if (raw === undefined) return { ok: false, detail: 'ZAI_CODING_CN_API_KEY 未配置（bigmodel 个人编程套餐 Key）' };
  if (raw.trim() === '') return { ok: false, detail: 'ZAI_CODING_CN_API_KEY 已配置但为空串' };
  return { ok: true, detail: `ZAI_CODING_CN_API_KEY 已配置（${raw.trim().length} 字符）` };
}

/** ②' zcode 轨 provider 环境：env 显式值优先，否则本机发现（builtin 版本化目录取最新 + personal 登录态） */
export function checkZcodeProvider(deps: { env?: EnvLike; findBuiltin?: () => string | undefined; findPersonal?: () => string | undefined; fileExists?: ExistsFn } = {}): CheckResult {
  const env = deps.env ?? process.env;
  const fileExists = deps.fileExists ?? existsSync;
  const findBuiltin = deps.findBuiltin ?? resolveZcodeBuiltinProviderConfig;
  const findPersonal = deps.findPersonal ?? resolveZcodePersonalProviderConfig;
  const builtin = env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE?.trim() || findBuiltin();
  const personal = env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE?.trim() || findPersonal();
  const problems: string[] = [];
  if (!builtin) problems.push('builtin release 未发现（~/.zcode/v2/runtime/provider/ 下无版本目录——打开 ZCode Desktop 登录一次即生成）');
  else if (!fileExists(builtin)) problems.push(`builtin 配置不存在：${builtin}`);
  if (!personal) problems.push('personal 配置未发现（~/.zcode/v2/provider_config.json——ZCode Desktop 登录后生成）');
  else if (!fileExists(personal)) problems.push(`personal 配置不存在：${personal}`);
  if (problems.length > 0) return { ok: false, detail: problems.join('；') };
  // problems 为空 ⇔ builtin/personal 均为存在的路径（TS 跨分支收窄不了，as string）
  return { ok: true, detail: `provider 环境齐备（builtin ${path.basename(path.dirname(builtin as string))} + personal 登录态）` };
}

/** ③ 目标仓：路径存在且 .git 存在（目录=普通仓库；文件=worktree/submodule 的 gitdir 指针） */
export function checkGitRepo(repoPath: string, deps: { exists?: ExistsFn } = {}): CheckResult {
  const exists = deps.exists ?? existsSync;
  if (!exists(repoPath)) return { ok: false, detail: `路径不存在：${repoPath}` };
  if (!exists(path.join(repoPath, '.git'))) return { ok: false, detail: `${repoPath} 不是 git 仓库（无 .git）` };
  return { ok: true, detail: `git 仓库：${repoPath}` };
}

/** 聚合：顺序固定 ①②③（按 harness 模式取对应轨道） */
export interface DoctorReport {
  label: string;
  ok: boolean;
  detail: string;
}

export interface DoctorDeps extends PiEntryDeps {
  repoPath: string;
  repoExists?: ExistsFn;
  /** M11：执行器模式（缺省=轻量读目标仓 hardesk.json） */
  harness?: HarnessMode;
  findBuiltin?: () => string | undefined;
  findPersonal?: () => string | undefined;
}

export function runDoctorChecks(deps: DoctorDeps): DoctorReport[] {
  const env = deps.env ?? process.env;
  const mode = deps.harness ?? readHarnessMode(deps.repoPath);
  const repo = checkGitRepo(deps.repoPath, { exists: deps.repoExists });
  if (mode === 'zcode') {
    const entry = checkZcodeEntry({ env, resolveEntry: deps.resolveEntry, fileExists: deps.fileExists });
    const provider = checkZcodeProvider({ env, findBuiltin: deps.findBuiltin, findPersonal: deps.findPersonal, fileExists: deps.fileExists });
    return [
      { label: 'zcode 入口', ok: entry.ok, detail: entry.detail },
      { label: 'provider 环境', ok: provider.ok, detail: provider.detail },
      { label: '目标仓', ok: repo.ok, detail: repo.detail },
    ];
  }
  const pi = checkPiEntry(deps);
  const key = checkApiKey(env);
  return [
    { label: 'pi 入口', ok: pi.ok, detail: pi.detail },
    { label: '套餐 Key', ok: key.ok, detail: key.detail },
    { label: '目标仓', ok: repo.ok, detail: repo.detail },
  ];
}

/** 任一红 → 1；全绿 → 0 */
export function exitCodeFor(reports: ReadonlyArray<Pick<DoctorReport, 'ok'>>): 0 | 1 {
  return reports.some(r => !r.ok) ? 1 : 0;
}

/** 渲染：非 TTY 退化为无色，但 ✓/✗ 符号保留 */
export function renderDoctorLine(r: DoctorReport, tty: boolean | undefined = process.stdout.isTTY): string {
  const mark = r.ok ? '✓' : '✗';
  if (!tty) return `${mark} ${r.label}：${r.detail}`;
  const color = r.ok ? '\u001b[32m' : '\u001b[31m';
  return `${color}${mark}\u001b[0m ${r.label}：${r.detail}`;
}

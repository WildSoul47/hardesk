// hardesk doctor：三查体检。检查逻辑为可注入路径/env 的纯函数，与渲染/退出码分离。
//   ① pi 入口（resolvePiEntrySafe / PI_ENTRY）
//   ② 模型供应商：项目 hardesk.json 的 harnesses.<执行器>.providers——没有内置缺省供应商，新项目这一项是红的，按提示去项目设置配
//   ③ 目标仓
// doctor 不走 resolveCfg（它对非 git 仓直接抛错，而体检本身就要探这一点）——供应商轻量读 hardesk.json。
import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { resolvePiEntrySafe } from './harness/pi.js';
import { resolveKey } from './credentials.js';

export type EnvLike = Record<string, string | undefined>;
export type ExistsFn = (p: string) => boolean;
type ReadFileFn = (p: string, enc: 'utf8') => string;

export interface CheckResult {
  ok: boolean;
  detail: string;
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

const PROVIDER_GUIDE = '到项目设置的「模型」分区配一个：名字、API 地址、模型列表、钥匙（没有内置的缺省供应商）';

/** ② 模型供应商：项目 hardesk.json 的 harnesses.<执行器>.providers 里至少一家、模型列表非空、钥匙已配
 *  （钥匙按引用从用户级保险箱或环境变量取，这里只判有没有，不读出内容） */
export function checkProjectProviders(
  repoPath: string,
  deps: { exists?: ExistsFn; readFile?: ReadFileFn; keyOf?: (apiKeyEnv: string) => string | undefined } = {},
): CheckResult {
  const exists = deps.exists ?? existsSync;
  const readFile = deps.readFile ?? ((p: string, _enc: 'utf8') => readFileSync(p, 'utf8') as string);
  const keyOf = deps.keyOf ?? ((ref: string) => {
    try { return resolveKey(ref); } catch { return undefined; }
  });
  const confPath = path.join(repoPath, 'hardesk.json');
  if (!exists(confPath)) return { ok: false, detail: `项目根还没有 hardesk.json——${PROVIDER_GUIDE}` };
  let conf: unknown;
  try {
    conf = JSON.parse(readFile(confPath, 'utf8'));
  } catch {
    return { ok: false, detail: 'hardesk.json 不是合法 JSON' };
  }
  const harnesses = (conf as { harnesses?: Record<string, { providers?: Record<string, { apiKeyEnv?: string; models?: string[] }> } > })?.harnesses ?? {};
  const entries = Object.entries(harnesses).flatMap(([harness, node]) =>
    Object.entries(node?.providers ?? {}).map(([name, pc]) => ({ harness, name, pc })));
  if (entries.length === 0) return { ok: false, detail: `本项目还没有配任何模型供应商——${PROVIDER_GUIDE}` };
  const problems: string[] = [];
  for (const e of entries) {
    if (!Array.isArray(e.pc.models) || e.pc.models.length === 0) problems.push(`${e.harness}/${e.name} 的模型列表是空的`);
    if (!e.pc.apiKeyEnv || !keyOf(e.pc.apiKeyEnv)) problems.push(`${e.harness}/${e.name} 还没有钥匙（到项目设置的「模型」分区给它填 API Key）`);
  }
  if (problems.length > 0) return { ok: false, detail: problems.join('；') };
  return { ok: true, detail: `模型供应商 ${entries.length} 家：${entries.map(e => `${e.harness}/${e.name}（${e.pc.models?.length ?? 0} 个模型）`).join('、')}` };
}

/** ③ 目标仓：路径存在且 .git 存在（目录=普通仓库；文件=worktree/submodule 的 gitdir 指针） */
export function checkGitRepo(repoPath: string, deps: { exists?: ExistsFn } = {}): CheckResult {
  const exists = deps.exists ?? existsSync;
  if (!exists(repoPath)) return { ok: false, detail: `路径不存在：${repoPath}` };
  if (!exists(path.join(repoPath, '.git'))) return { ok: false, detail: `${repoPath} 不是 git 仓库（无 .git）` };
  return { ok: true, detail: `git 仓库：${repoPath}` };
}

/** 聚合：顺序固定 ①②③ */
export interface DoctorReport {
  label: string;
  ok: boolean;
  detail: string;
}

export interface DoctorDeps extends PiEntryDeps {
  repoPath: string;
  repoExists?: ExistsFn;
  readFile?: ReadFileFn;
  keyOf?: (apiKeyEnv: string) => string | undefined;
}

export function runDoctorChecks(deps: DoctorDeps): DoctorReport[] {
  const pi = checkPiEntry(deps);
  const providers = checkProjectProviders(deps.repoPath, { exists: deps.repoExists, readFile: deps.readFile, keyOf: deps.keyOf });
  const repo = checkGitRepo(deps.repoPath, { exists: deps.repoExists });
  return [
    { label: 'pi 入口', ok: pi.ok, detail: pi.detail },
    { label: '模型供应商', ok: providers.ok, detail: providers.detail },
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

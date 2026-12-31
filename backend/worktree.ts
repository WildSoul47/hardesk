// Git worktree 坞位管理；目标仓和基线分支由配置显式给定。
import { execFile } from 'node:child_process';
import { mkdirSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import path from 'node:path';
import { projectChildEnv } from './child-env.js';
import type { ProjectCommand } from '../shared/schemas/commands.js';
import { dirtyFilesSchema, worktreeEntrySchema, type WorktreeEntry } from '../shared/schemas/git.js';
import { githubIssueOf } from '../shared/schemas/tasks.js';

// 登记命令的形状在仓库根 shared/schemas/commands.ts（Zod schema）；这里原样转出，调用方的导入路径不变。
export type { ProjectCommand };

const exec = promisify(execFile);

function execProject(file: string, args: string[], opts: { cwd: string; timeout: number }) {
  // windowsHide＝无头（2026-12-23）：Hardesk 没有控制台时，不带它的每个子进程都会开一个可见的控制台窗口
  return exec(file, args, { ...opts, env: projectChildEnv(), maxBuffer: 20 * 1024 * 1024, windowsHide: true });
}

export interface RepoConfig {
  repoRoot: string;
  baseBranch: string; // 默认 master
  checks: string[]; // 门禁命令（默认 pnpm typecheck / pnpm test）
  checkDir?: string; // 包清单子目录（相对 repoRoot，如 "hardesk"）——install/checks 的执行目录；缺省=坞位根
  commands?: ProjectCommand[]; // 项目登记的命令：手搭流程的脚本节点按名称选（全流程共用）
}

export function worktreeRoot(cfg: RepoConfig): string {
  // 坞位根内迁（2026-10-22）：主仓内 .hardesk/wt——.hardesk/ 已是状态库目录（state.db）且被 ignore，
  // 坞位内迁后主仓之外不再创建任何目录（旧 <repo>-wt 同级壳的 .gitignore 死条目留给后续卫生单）。
  return path.join(cfg.repoRoot, '.hardesk', 'wt');
}

export function taskBranch(taskId: string): string {
  return `hardesk/${taskId.slice(0, 8)}`;
}

export function taskWorktreePath(cfg: RepoConfig, taskId: string): string {
  return path.join(worktreeRoot(cfg), taskId.slice(0, 8));
}

/** 在指定目录跑 git（与项目命令同一套环境——git 会跑项目的钩子与过滤器） */
export function git(args: string[], opts: { cwd: string; timeout?: number }) {
  // Git can run project hooks and filters, so use the same environment as project commands.
  return execProject('git', args, { cwd: opts.cwd, timeout: opts.timeout ?? 30_000 });
}

/** 收回任务工作区里 memory/ 下的全部改动：已跟踪的回到 HEAD，未跟踪的删掉（被忽略的留着，反正不进状态）。
 *  记忆库不走任务分支——可写挂载的改动在写回项目库之后工作区里那份就没用了，只读挂载的不该有改动；
 *  收回之后这一步的提交与「本步改动」里都没有记忆文件，合并闸也就碰不到它们。目录不存在＝没事。 */
export async function discardMemoryChanges(worktreePath: string): Promise<void> {
  if (!existsSync(path.join(worktreePath, 'memory'))) return;
  // checkout 在 memory/ 下没有已跟踪文件时会报 pathspec 不匹配——那正是干净的情况
  await git(['checkout', '--', 'memory'], { cwd: worktreePath }).catch(() => {});
  await git(['clean', '-fd', '--', 'memory'], { cwd: worktreePath });
}

export function isWorktreeListed(porcelain: string, wtPath: string): boolean {
  const normalized = wtPath.replace(/\\/g, '/').toLowerCase();
  return porcelain
    .split('\n')
    .some((line) => line.trim().toLowerCase() === `worktree ${normalized}`);
}

/** 为任务开坞位：worktree + 分支（幂等） */
export async function ensureTaskWorktree(cfg: RepoConfig, taskId: string): Promise<{ path: string; branch: string }> {
  const branch = taskBranch(taskId);
  const wt = taskWorktreePath(cfg, taskId);
  mkdirSync(worktreeRoot(cfg), { recursive: true }); // 坞位父链显式兜底（git add 会建目标目录，父链首跑不赌）
  try {
    await git(['worktree', 'add', wt, '-b', branch, cfg.baseBranch], { cwd: cfg.repoRoot });
  } catch (err) {
    const chk = await git(['worktree', 'list', '--porcelain'], { cwd: cfg.repoRoot });
    if (!isWorktreeListed(chk.stdout, wt)) throw err;
  }
  return { path: wt, branch };
}

// —— 坞位对账（Slice 2.8 抄 hub findStuckTasks 思路：泄漏只报不清，清理走既有闸）———

// 条目的形状在仓库根 shared/schemas/git.ts；这里原样转出，调用方的导入路径不变。
export type { WorktreeEntry };

/** porcelain 文本 → 坞位根下的条目（主坞 <id8> 与合并坞 <id8>-merge 归属同任务）。
 *  逐行解析后每条过 shared 的 schema（形状不对的行跳过）。 */
export function parseWorktreeList(porcelain: string, wtRoot: string): WorktreeEntry[] {
  const rootNorm = wtRoot.replace(/\\/g, '/').toLowerCase().replace(/\/$/, '');
  return porcelain
    .split('\n')
    .map(l => l.trim())
    .filter(l => l.startsWith('worktree '))
    .map(l => l.slice('worktree '.length))
    .filter(p => {
      const norm = p.replace(/\\/g, '/').toLowerCase();
      return norm.startsWith(`${rootNorm}/`);
    })
    .flatMap(p => {
      const name = p.replace(/.*[/\\]/, '');
      const parsed = worktreeEntrySchema.safeParse({ dir: p, taskId8: name.replace(/-merge$/, '') });
      return parsed.success ? [parsed.data] : [];
    });
}

export interface WorktreeFinding {
  kind: 'leak' | 'orphan';
  taskId8: string;
  dir: string;
  detail: string;
}

/** 纯对账：终态任务仍挂坞位=泄漏（合并/废弃后坞位应已清）；坞位号无对账任务=孤儿（库被清或外因） */
export function auditWorktrees(
  tasks: { id: string; status: string }[],
  terminalStatuses: string[],
  entries: WorktreeEntry[],
): WorktreeFinding[] {
  const out: WorktreeFinding[] = [];
  const byId8 = new Map(tasks.map(t => [t.id.slice(0, 8), t]));
  for (const e of entries) {
    const t = byId8.get(e.taskId8);
    if (!t) {
      out.push({ kind: 'orphan', taskId8: e.taskId8, dir: e.dir, detail: `坞位无对账任务（库被清或外因建坞）` });
    } else if (terminalStatuses.includes(t.status)) {
      out.push({ kind: 'leak', taskId8: e.taskId8, dir: e.dir, detail: `任务已终态（${t.status}）但坞位仍在` });
    }
  }
  return out;
}

/** 清坞三重保险（统一收口）：remove --force（正常轨）→ prune（注册表清理）→ rmSync（顽固/失联目录强删兜底）。
 *  实测单靠 remove 会在失败残留后反复挡住重试（already exists 幽灵）；失联坞位（坞内 .git 指针被删）
 *  使 remove 必然报错——逐段容错继续，末段 rmSync 兜底确保目录最终消失。单步失败不中断、不抛出。 */
export async function nukeWorktreeDir(repoRoot: string, dir: string): Promise<void> {
  try {
    await git(['worktree', 'remove', '--force', dir], { cwd: repoRoot });
  } catch {
    // 不存在/失联：继续走后手
  }
  try {
    await git(['worktree', 'prune'], { cwd: repoRoot });
  } catch {
    // 继续走后手
  }
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); // Windows 只读/占用重试
  } catch {
    // 目录级删除也失败=占用中，留给下一次
  }
}

export async function removeTaskWorktree(cfg: RepoConfig, taskId: string): Promise<void> {
  await nukeWorktreeDir(cfg.repoRoot, taskWorktreePath(cfg, taskId));
}

/** 任务完整 diff（含未提交与新增）。基准=merge-base（stale base 教训：对 base 顶端 diff
 *  会把 base 新提交误显示为任务删除，污染评审输入）。 */
export async function worktreeDiff(wtPath: string, baseBranch: string): Promise<string> {
  await git(['add', '-A'], { cwd: wtPath });
  const mb = await git(['merge-base', 'HEAD', baseBranch], { cwd: wtPath });
  const diff = await git(['diff', mb.stdout.trim()], { cwd: wtPath });
  return diff.stdout;
}

export async function taskDiff(cfg: RepoConfig, taskId: string): Promise<string> {
  return worktreeDiff(taskWorktreePath(cfg, taskId), cfg.baseBranch);
}

/** hardesk 代提交：把坞位改动落成 commit（无改动跳过）——评审输入完整性是结构不靠自觉。
 *  inputs/（挂进来的输入文件，规格 08「文件」）不进提交：那是项目文件库里原件的副本，任务期间一直在工作区里。 */
export async function commitTaskWork(cfg: RepoConfig, taskId: string, title: string): Promise<void> {
  const wt = taskWorktreePath(cfg, taskId);
  await git(['add', '-A', '--', '.', ':(exclude)inputs'], { cwd: wt });
  try {
    await git(['diff', '--cached', '--quiet'], { cwd: wt });
    return;
  } catch {
    // 有差异走提交
  }
  await git(['commit', '-m', `hardesk(${taskId.slice(0, 8)}): ${title}`], { cwd: wt, timeout: 30_000 });
}

export interface GateRunResult {
  passed: boolean;
  detail: string;
}

/** 真实执行门禁命令（坞位内）：pnpm install（共享 store 很快）→ 逐条跑 checks。
 *  checkDir（首跑验单修刀 2026-11-09）：包清单在子目录的仓，install/checks 在 join(wtPath, checkDir) 执行——
 *  否则 pnpm 在坞位根找不到 package.json 会向上爬出坞区（ERR_PNPM_NO_PKG_MANIFEST 实锤）。
 *  install 守卫：有效目录无 package.json 则跳过 install（checks 自行成败）——根治爬出脚枪。 */
export async function runCheckCommands(wtPath: string, commands: string[], checkDir?: string): Promise<GateRunResult> {
  const cwd = checkDir ? path.join(wtPath, checkDir) : wtPath;
  const hasManifest = existsSync(path.join(cwd, 'package.json'));
  if (hasManifest) {
    try {
      await execProject('bash', ['-c', 'pnpm install --prefer-offline'], { cwd, timeout: 300_000 });
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string; message?: string };
      const tail = `${e.stdout ?? ''}\n${e.stderr ?? e.message ?? ''}`.slice(-800);
      return { passed: false, detail: `pnpm install 失败（cwd=${checkDir ?? '.'}）：${tail}` };
    }
  }
  const tails: string[] = [];
  for (const cmd of commands) {
    try {
      const r = await execProject('bash', ['-c', cmd], { cwd, timeout: 600_000 });
      tails.push(`✓ ${cmd}\n${r.stdout.slice(-500)}`);
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string; message?: string };
      const tail = `${e.stdout ?? ''}\n${e.stderr ?? e.message ?? ''}`.slice(-1500);
      tails.push(`✗ ${cmd}\n${tail}`);
      return { passed: false, detail: tails.join('\n---\n') };
    }
  }
  return { passed: true, detail: tails.join('\n---\n') };
}

/** 手搭管线的脚本节点：在工作区里跑一条登记的命令，返回通过与否和输出。
 *  与 runCheckCommands 的区别：单条命令、可指定工作目录、依赖只在缺 node_modules 时装一次；成败由节点的出口接走。 */
export async function runProjectCommand(wtPath: string, cmd: ProjectCommand): Promise<{ passed: boolean; detail: string; log: string }> {
  const cwd = cmd.cwd ? path.join(wtPath, cmd.cwd) : wtPath;
  if (existsSync(path.join(cwd, 'package.json')) && !existsSync(path.join(cwd, 'node_modules'))) {
    try {
      await execProject('bash', ['-c', 'pnpm install --prefer-offline'], { cwd, timeout: 300_000 });
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string; message?: string };
      const log = `${e.stdout ?? ''}\n${e.stderr ?? e.message ?? ''}`;
      return { passed: false, detail: `pnpm install 失败（cwd=${cmd.cwd ?? '.'}）：${log.slice(-800)}`, log };
    }
  }
  try {
    const r = await execProject('bash', ['-c', cmd.command], { cwd, timeout: 600_000 });
    return { passed: true, detail: r.stdout.slice(-1500), log: `${r.stdout}\n${r.stderr}` };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const log = `${e.stdout ?? ''}\n${e.stderr ?? e.message ?? ''}`;
    return { passed: false, detail: log.slice(-1500), log };
  }
}

/** 工作区当前提交（工作区不存在=null） */
export async function worktreeHead(wtPath: string): Promise<string | null> {
  if (!existsSync(wtPath)) return null;
  try { return (await git(['rev-parse', 'HEAD'], { cwd: wtPath })).stdout.trim(); } catch { return null; }
}

/** 某个提交到当前 HEAD 的改动（可改工作区的 Agent 节点留给下游的「本步改动」） */
export async function diffSince(wtPath: string, before: string): Promise<string> {
  return (await git(['diff', before, 'HEAD'], { cwd: wtPath })).stdout;
}

/** 任务分支相对基线有没有没合并的改动（有提交、或有未提交内容都算）；工作区不存在=没有。
 *  inputs/（挂进来的输入文件）不算未提交内容——它永远不进任务分支（见 commitTaskWork）。 */
export async function taskHasUnmergedChanges(cfg: RepoConfig, taskId: string): Promise<boolean> {
  const wt = taskWorktreePath(cfg, taskId);
  if (!existsSync(wt)) return false;
  const mb = (await git(['merge-base', 'HEAD', cfg.baseBranch], { cwd: wt })).stdout.trim();
  const ahead = Number((await git(['rev-list', '--count', `${mb}..HEAD`], { cwd: wt })).stdout.trim());
  return ahead > 0 || (await git(['status', '--porcelain', '--', '.', ':(exclude)inputs'], { cwd: wt })).stdout.trim().length > 0;
}

/** 回滚一笔合并：git revert -m 1（主仓直接落 revert 提交）——自动档的安全网 */
export async function revertMerge(cfg: RepoConfig, mergeCommitSha: string): Promise<string> {
  const r = await git(['revert', '-m', '1', '--no-edit', mergeCommitSha], { cwd: cfg.repoRoot, timeout: 60_000 });
  const head = await git(['rev-parse', 'HEAD'], { cwd: cfg.repoRoot });
  return head.stdout.trim();
}

export interface TaskMergeResult {
  ok: boolean;
  stage: 'preflight' | 'merge' | 'gate' | 'advance';
  detail: string;
  mergeCommit?: string;
  /** 预检放行/还原说明（调用方写日志：不相交放行、EOF 假脏还原） */
  notes?: string[];
  /** 失败二分（2026-11-13 主树脏挡合并致 P2 升级案为动机）：content=内容性（冲突/复验红，重试无意义）；
   *  env=环境性（树脏/锁/进程/网络等瞬态，重试前环境复原即可过）——引擎据此限次自动重试。 */
  kind?: MergeFailureKind;
}

export type MergeFailureKind = 'content' | 'env';

/** 合并失败原因二分：内容性（冲突，未来走整合路由）vs 环境性（树脏/进程/网络/git 临时故障）。
 *  stage 三分 + detail 签名联合判定（保留原 detail 人话前缀不变，供日志检索）：
 *  - preflight：主树脏/未跟踪占位 → env（人现场，非任务内容；复原后可过）
 *  - merge：冲突人话 → content；非冲突失败（index.lock/分支缺失/坞位创建失败）→ env
 *  - gate：默认 content（复验红=产物问题）；仅进程/超时/EOF/lock/网络签名才 env
 *  - advance：主树脏/base 已移动 → env（默认环境态） */
const GATE_ENV_SIGNATURE = /index\.lock|Another git process|timed?\s?out|timeout|ETIMEDOUT|ECONN|network|网络|spawn|EOF|行尾|被占|进程|ENOENT/i;

export function classifyMergeFailure(stage: string, detail: string): MergeFailureKind {
  const d = detail ?? '';
  switch (stage) {
    case 'preflight':
      return 'env';
    case 'merge':
      // 冲突人话文案含「冲突」；非冲突失败文案自带「非冲突失败」标记（lock/分支缺失等瞬态）。
      // 另认 git 原生冲突签名（CONFLICT/Automatic merge failed）——裸 git 冲突也是内容冲突，
      // 误判 env 会空转重试两轮再升 P2，还绕过整合路由（2026-11-17 整合者并集案）。
      return (d.includes('冲突') && !d.includes('非冲突失败')) || /CONFLICT|Automatic merge failed/i.test(d) ? 'content' : 'env';
    case 'gate':
      return GATE_ENV_SIGNATURE.test(d) ? 'env' : 'content';
    case 'advance':
    default:
      return 'env';
  }
}

// —— 合并闸预检（2026-11-13 双自愈 roles.ts 碰撞+EOF 假脏两案为动机）——
// 签字/自动合并执行前两道预检：①主工作树未提交改动与合并路径相交性（行尾符/EOF 假脏自动还原）
// ②冲突干跑（--no-commit --no-ff）。预检只出人话提示（两边分支名+文件清单），绝不透传裸 git 错误。

/** porcelain → 未提交文件集（改动态/未跟踪/改名双路径都收；.hardesk/ 状态目录不算脏） */
export function parseDirtyFiles(porcelain: string): string[] {
  const out: string[] = [];
  for (const line of porcelain.split('\n')) {
    if (line.length < 4) continue;
    let raw = line.slice(3);
    if (raw.startsWith('"') && raw.endsWith('"')) raw = raw.slice(1, -1);
    if (raw.includes(' -> ')) out.push(...raw.split(' -> '));
    else out.push(raw);
  }
  return dirtyFilesSchema.parse([...new Set(out)].filter(f => f && !f.startsWith('.hardesk/')));
}

/** 行尾符假脏判定（EOF 尾换行是特例）：剥除全部 CR 与尾换行后内容零变化（但原串不等——零差异不触发还原）。
 *  两形态归一：仅文件尾换行差异（2026-11-13 实案）/整文件行尾符归一化差异（status 脏但内容行全同）——
 *  都会挡 git merge，但内容零变化，可安全 checkout 还原。 */
export function isLineEndingOnlyChange(headContent: string, workContent: string): boolean {
  if (headContent === workContent) return false;
  const norm = (s: string) => s.replace(/\r/g, '').replace(/\n+$/, '');
  return norm(headContent) === norm(workContent);
}

/** 单文件是否行尾符假脏：HEAD 内容与工作树内容仅差行尾符/文件尾换行（未跟踪/读不动→不判假脏） */
async function isLineEndingOnlyDirty(repoRoot: string, file: string): Promise<boolean> {
  try {
    const head = await git(['show', `HEAD:${file}`], { cwd: repoRoot });
    const work = readFileSync(path.join(repoRoot, file), 'utf8');
    return isLineEndingOnlyChange(head.stdout, work);
  } catch {
    return false;
  }
}

export interface MergePreflightResult {
  block: string | null; // 非空 = 人话拦截文案
  notes: string[]; // 放行/还原说明（供日志）
}

/** 主工作树干净检查：未提交改动与合并将涉及文件集（保守并集=任务侧∪base侧自 merge-base 变化）求交。
 *  相交=人话拦截（列文件限量+建议提交或 stash）；行尾符/EOF 假脏自动还原不挡合并（还原动作入 notes 供复查）；
 *  不相交=放行并留说明。status/merge-base 算不动不硬拦——交给冲突干跑白会报。 */
export async function preflightMainWorktree(cfg: RepoConfig, branch: string): Promise<MergePreflightResult> {
  const { repoRoot, baseBranch } = cfg;
  let dirty: string[];
  try {
    dirty = parseDirtyFiles((await git(['status', '--porcelain'], { cwd: repoRoot })).stdout);
  } catch {
    return { block: null, notes: [] };
  }
  if (dirty.length === 0) return { block: null, notes: [] };
  let affected: string[];
  try {
    const mb = (await git(['merge-base', baseBranch, branch], { cwd: repoRoot })).stdout.trim();
    const taskSide = (await git(['diff', '--name-only', `${mb}..${branch}`], { cwd: repoRoot })).stdout;
    const baseSide = (await git(['diff', '--name-only', `${mb}..${baseBranch}`], { cwd: repoRoot })).stdout;
    affected = [...new Set(`${taskSide}\n${baseSide}`.split('\n').map(s => s.trim()).filter(Boolean))];
  } catch {
    return { block: null, notes: [] }; // 分支缺失等：干跑自会报，不在这里拦
  }
  const hit = dirty.filter(f => affected.includes(f) || (f.endsWith('/') && affected.some(a => a.startsWith(f))));
  if (hit.length === 0) {
    return { block: null, notes: [`主工作树有未提交改动但与合并路径不相交，放行（${dirty.join('、')}）`] };
  }
  // 行尾符假脏自动还原（内容零变化仅行尾符/EOF 尾换行差异才动，宁多拦不误删用户改动）
  const restored: string[] = [];
  const blocking: string[] = [];
  for (const f of hit) {
    if (await isLineEndingOnlyDirty(repoRoot, f)) {
      try {
        await git(['checkout', 'HEAD', '--', f], { cwd: repoRoot });
        restored.push(f);
        continue;
      } catch {
        // 还原失败按真脏拦截
      }
    }
    blocking.push(f);
  }
  if (blocking.length === 0) {
    return { block: null, notes: [`假脏自动还原（内容零变化，仅 EOF 尾换行/行尾符差异）：${restored.join('、')}`] };
  }
  const lines = [
    `主工作树有未提交改动与合并路径相交（${baseBranch} ← ${branch}），先提交或 stash 再合并：`,
    ...bulletList(blocking),
  ];
  if (restored.length > 0) lines.push(`（已自动还原假脏：${restored.join('、')}；其余仍需处理）`);
  return { block: lines.join('\n'), notes: [] };
}

/** 干跑冲突文件清单：unmerged 路径为主，原始输出 CONFLICT 行降级兑底 */
async function collectConflictFiles(wt: string, rawMergeOutput: string): Promise<string[]> {
  try {
    const u = await git(['diff', '--name-only', '--diff-filter=U'], { cwd: wt });
    const files = u.stdout.split('\n').map(s => s.trim()).filter(Boolean);
    if (files.length > 0) return [...new Set(files)];
  } catch {
    // 降级：解析原始输出
  }
  return [...new Set(rawMergeOutput
    .split('\n')
    .filter(l => l.includes('CONFLICT'))
    .map(l => (l.match(/conflict in\s+(.+)$/i)?.[1] ?? '').trim())
    .filter(Boolean))];
}

/** 干跑现场还原（防污染）：merge --abort → 失败 fallback reset --merge → 再核 HEAD 未动 */
async function restoreDryRunSite(wt: string, headBaseline: string): Promise<void> {
  try {
    await git(['merge', '--abort'], { cwd: wt });
  } catch {
    try {
      await git(['reset', '--merge'], { cwd: wt });
    } catch {
      // 外层 nuke 兑底
    }
  }
  try {
    const head = (await git(['rev-parse', 'HEAD'], { cwd: wt })).stdout.trim();
    if (head !== headBaseline) await git(['reset', '--hard', headBaseline], { cwd: wt });
  } catch {
    // 校验失败不阻塞：调用方随后的 nuke 清整个合并坞位
  }
}

/** 人话清单限量：超 cap 只列前 cap 个并以「……等 N 个」收口（消息长度可控，升级流 slice 不砍关键信息） */
function bulletList(files: string[], cap = 8): string[] {
  const shown = files.slice(0, cap).map(f => `- ${f}`);
  if (files.length > cap) shown.push(`- ……等 ${files.length} 个文件`);
  return shown;
}

/** 冲突人话文案：两边分支名 + 冲突文件清单（不透传裸 git 错误） */
function conflictMessage(baseBranch: string, branch: string, files: string[]): string {
  return [
    `预检发现合并冲突（${baseBranch} ← ${branch}）：`,
    ...bulletList(files),
    '两边改了同一些文件，请打回任务重做，或人工解决冲突后再签。',
  ].join('\n');
}

/** 合并闭环：预检（主工作树相交性→冲突干跑）→ --no-ff 合并→干净复验→ff 推进 base→删支清坞位。
 *  任一步红：base 分毫不动，P2 语义由调用方接手。
 *  externalRef（2027-01-01，Issue 当门）：任务的来源指针——是 GitHub Issue 就把 `Closes <owner>/<repo>#<n>` 写进
 *  合并提交正文；Hardesk 不推送，所以是改动推到默认分支的那一刻 GitHub 才关那个 Issue。 */
export async function mergeTaskBranch(
  cfg: RepoConfig,
  taskId: string,
  title: string,
  opts: { check?: (mergeWorktreePath: string) => Promise<GateRunResult>; externalRef?: string | null } = {},
): Promise<TaskMergeResult> {
  const { repoRoot, baseBranch } = cfg;
  const branch = taskBranch(taskId);
  const wtRoot = worktreeRoot(cfg);
  const mergeWt = path.join(wtRoot, `${taskId.slice(0, 8)}-merge`);
  mkdirSync(wtRoot, { recursive: true });

  const cleanupMergeWt = async () => {
    // 三重保险统一走 nukeWorktreeDir（remove→prune→rmSync，逐段容错）。
    // 实测单靠 remove 会在失败残留后反复挡住重试（already exists 幽灵）。
    await nukeWorktreeDir(repoRoot, mergeWt);
  };
  await cleanupMergeWt();

  // 合并闸预检①：主工作树未提交改动与合并路径相交（EOF 假脏自动还原，2026-11-13 案）
  const pre = await preflightMainWorktree(cfg, branch);
  if (pre.block) return { ok: false, stage: 'preflight', detail: pre.block, kind: 'env' };

  // 合并闸预检②：冲突干跑（2026-11-13 双自愈 roles.ts 碰撞案）——在一次性合并坞位内
  // --no-commit --no-ff 先试合：冲突当场人话拦截（两边分支名+文件清单）并还原现场，
  // 干净则暂存结果留给闸后落 commit（干跑即真跑，绝不碰主工作树）。
  try {
    await git(['worktree', 'add', '--detach', mergeWt, baseBranch], { cwd: repoRoot });
  } catch (err) {
    await cleanupMergeWt();
    return { ok: false, stage: 'merge', detail: `合并坞位创建失败：${String((err as Error)?.message ?? err).slice(0, 400)}`, kind: 'env' };
  }
  const headBaseline = (await git(['rev-parse', 'HEAD'], { cwd: mergeWt })).stdout.trim();
  try {
    await git(['merge', '--no-commit', '--no-ff', branch], { cwd: mergeWt });
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const conflictFiles = await collectConflictFiles(mergeWt, `${e.stdout ?? ''}\n${e.stderr ?? ''}\n${e.message ?? ''}`);
    await restoreDryRunSite(mergeWt, headBaseline);
    await cleanupMergeWt();
    if (conflictFiles.length > 0) {
      return { ok: false, stage: 'merge', detail: conflictMessage(baseBranch, branch, conflictFiles), kind: 'content' };
    }
    // 非冲突失败（index.lock 被占/分支缺失等）：人话引导 + 原始尾段降级展示，不弹裸错
    return { ok: false, stage: 'merge', detail: `合并干跑未完成（非冲突失败，可能 index.lock 被占或分支缺失）：${`${e.stdout ?? ''}\n${e.stderr ?? e.message ?? ''}`.slice(-400)}`, kind: 'env' };
  }

  const check = opts.check ?? ((wt: string) => runCheckCommands(wt, cfg.checks, cfg.checkDir));
  const gate = await check(mergeWt);
  if (!gate.passed) {
    const detail = `合并后复验失败：${gate.detail.slice(0, 500)}`;
    await cleanupMergeWt();
    return { ok: false, stage: 'gate', detail, kind: classifyMergeFailure('gate', detail) };
  }

  let sha: string;
  try {
    // 干跑干净：把暂存的合并结果落成 merge commit（--no-verify 对齐 git merge -m
    // 从不跑 pre-commit 钩子的旧语义）；无 MERGE_HEAD = Already up to date（旧轨同语义不落新提交）
    const mergeHead = await git(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: mergeWt }).catch(() => null);
    if (mergeHead) {
      const commitArgs = ['commit', '--no-verify', '-m', `hardesk(${taskId.slice(0, 8)}): merge ${title} [task:${taskId}]`];
      const issue = githubIssueOf(opts.externalRef);
      if (issue) commitArgs.push('-m', `Closes ${issue.owner}/${issue.repo}#${issue.number}`);
      await git(commitArgs, { cwd: mergeWt, timeout: 30_000 });
    }
    const head = await git(['rev-parse', 'HEAD'], { cwd: mergeWt });
    sha = head.stdout.trim();
    await git(['merge', '--ff-only', sha], { cwd: repoRoot });
  } catch (err) {
    await cleanupMergeWt();
    return { ok: false, stage: 'advance', detail: `base 推进失败（主工作树不干净或 base 已移动）：${String((err as Error)?.message ?? err).slice(0, 500)}`, kind: 'env' };
  }

  await cleanupMergeWt();
  await removeTaskWorktree(cfg, taskId);
  try {
    await git(['branch', '-D', branch], { cwd: repoRoot });
  } catch {
    // 分支删不掉不阻塞（已合并），留给扫尾
  }
  const preNote = pre.notes.length > 0 ? `；预检：${pre.notes.join('；')}` : '';
  return { ok: true, stage: 'merge', detail: `已合并 ${sha.slice(0, 12)} 并清理分支/坞位${preNote}`, mergeCommit: sha, notes: pre.notes };
}

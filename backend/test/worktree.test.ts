import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
const sep = process.platform === 'win32' ? String.fromCharCode(92) : '/';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  classifyMergeFailure,
  ensureTaskWorktree,
  isLineEndingOnlyChange,
  mergeTaskBranch,
  parseDirtyFiles,
  removeTaskWorktree,
  runCheckCommands,
  runProjectCommand,
  worktreeDiff,
  worktreeRoot,
  type RepoConfig,
} from '../worktree.js';

const exec = promisify(execFile);
const tempRepos: string[] = [];

afterEach(() => {
  void tempRepos.splice(0);
});

function cfgOf(repo: string): RepoConfig {
  return { repoRoot: repo, baseBranch: 'master', checks: [] };
}

async function makeRepo(extraMasterCommit?: (repo: string) => Promise<void>): Promise<{ repo: string; base: string }> {
  const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-wt-test-'));
  tempRepos.push(repo);
  const run = (args: string[], cwd: string) => exec('git', args, { cwd });
  await run(['init', '-b', 'master'], repo);
  await run(['config', 'user.email', 't@t'], repo);
  await run(['config', 'user.name', 't'], repo);
  await run(['config', 'core.autocrlf', 'false'], repo); // 行尾行为钉死：本机 true/CI 无配置两态归一，测试不随宿主机漂
  writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  await run(['add', '-A'], repo);
  await run(['commit', '-m', 'base'], repo);
  const base = (await run(['rev-parse', 'HEAD'], repo)).stdout.trim();
  await run(['checkout', '-b', 'hardesk/aaaaaaaa'], repo);
  writeFileSync(path.join(repo, 'task.txt'), 'task work\n');
  await run(['add', '-A'], repo);
  await run(['commit', '-m', 'task work'], repo);
  await run(['checkout', 'master'], repo);
  if (extraMasterCommit) await extraMasterCommit(repo);
  return { repo, base };
}

describe('worktreeRoot（坞位根内迁 .hardesk/wt）', () => {
  it('返回主仓内 .hardesk/wt——主仓之外不再创建任何目录', () => {
    const repo = path.join(tmpdir(), 'hardesk-anchor');
    expect(worktreeRoot(cfgOf(repo))).toBe(path.join(repo, '.hardesk', 'wt'));
  });
});

describe('removeTaskWorktree（清坞三重保险）', () => {
  it('失联残留坞位（坞内 .git 指针被删）也能清掉目录——旧实现留壳，此为回归锚', async () => {
    const { repo } = await makeRepo();
    const taskId = 'bbbbbbbb-0000-4000-8000-000000000002';
    const wt = (await ensureTaskWorktree(cfgOf(repo), taskId)).path;
    expect(existsSync(wt)).toBe(true);
    rmSync(path.join(wt, '.git')); // 删坞内 .git 指针 → git 视为失联残留，remove --force 必然报错
    await removeTaskWorktree(cfgOf(repo), taskId);
    expect(existsSync(wt)).toBe(false);
  });
});

describe('worktreeDiff（merge-base 基准——stale base 防污染）', () => {
  it('master 前进后 diff 只含任务自身改动', async () => {
    const { repo } = await makeRepo(async r => {
      writeFileSync(path.join(r, 'master-new.txt'), 'later\n');
      await exec('git', ['add', '-A'], { cwd: r });
      await exec('git', ['commit', '-m', 'master moved on'], { cwd: r });
    });
    const wt = path.join(repo, 'wt-probe');
    await exec('git', ['worktree', 'add', wt, 'hardesk/aaaaaaaa'], { cwd: repo });
    writeFileSync(path.join(wt, 'extra.txt'), 'more\n');
    const diff = await worktreeDiff(wt, 'master');
    expect(diff).toContain('task.txt');
    expect(diff).toContain('extra.txt');
    expect(diff).not.toContain('master-new.txt'); // master 新提交不得误入任务 diff
  });
});

describe('mergeTaskBranch（合并闭环）', () => {
  const TASK_ID = 'aaaaaaaa-0000-4000-8000-000000000001';
  const passGate = async () => ({ passed: true, detail: '注入闸：绿' });

  it('全绿：--no-ff 进 master、拓扑留痕、删分支、现场清净', async () => {
    const { repo } = await makeRepo();
    const r = await mergeTaskBranch(cfgOf(repo), TASK_ID, '示例', { check: passGate });
    expect(r.ok).toBe(true);
    const log = (await exec('git', ['log', '--oneline', 'master'], { cwd: repo })).stdout;
    expect(log).toContain('hardesk(aaaaaaaa): merge 示例');
    const tree = (await exec('git', ['ls-tree', '--name-only', 'master'], { cwd: repo })).stdout;
    expect(tree).toContain('task.txt');
    const branches = (await exec('git', ['branch', '--list', 'hardesk/aaaaaaaa'], { cwd: repo })).stdout;
    expect(branches.trim()).toBe('');
  }, 60_000);

  it('冲突：master 不动、分支保留可打回', async () => {
    const { repo } = await makeRepo(async r => {
      writeFileSync(path.join(r, 'base.txt'), 'master 改过的行\n');
      await exec('git', ['add', '-A'], { cwd: r });
      await exec('git', ['commit', '-m', 'master moved'], { cwd: r });
    });
    // 分支补一笔同文件改动制造真冲突
    await exec('git', ['checkout', 'hardesk/aaaaaaaa'], { cwd: repo });
    writeFileSync(path.join(repo, 'base.txt'), 'task 改的行\n');
    await exec('git', ['add', '-A'], { cwd: repo });
    await exec('git', ['commit', '-m', 'task touches same line'], { cwd: repo });
    await exec('git', ['checkout', 'master'], { cwd: repo });
    const r = await mergeTaskBranch(cfgOf(repo), TASK_ID, '示例', { check: passGate });
    expect(r.ok).toBe(false);
    expect(r.stage).toBe('merge');
    const branches = (await exec('git', ['branch', '--list', 'hardesk/aaaaaaaa'], { cwd: repo })).stdout;
    expect(branches).toContain('hardesk/aaaaaaaa');
  }, 60_000);

  it('复验红：master 分毫不动', async () => {
    const { repo, base } = await makeRepo();
    const failGate = async () => ({ passed: false, detail: '合并后 typecheck 红' });
    const r = await mergeTaskBranch(cfgOf(repo), TASK_ID, '示例', { check: failGate });
    expect(r.ok).toBe(false);
    expect(r.stage).toBe('gate');
    const head = (await exec('git', ['rev-parse', 'master'], { cwd: repo })).stdout.trim();
    expect(head).toBe(base);
  }, 60_000);
});


describe('runCheckCommands（checkDir 子目录——首跑验单修刀）', () => {
  it('checkDir 指包目录：install+checks 在子目录跑，命令 cwd 实锤', async () => {
    const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-checkdir-'));
    tempRepos.push(repo);
    const sub = path.join(repo, 'sub');
    mkdirSync(sub, { recursive: true });
    writeFileSync(path.join(sub, 'package.json'), JSON.stringify({ name: 'sub', private: true }));
    const r = await runCheckCommands(repo, ['node -p "process.cwd()"'], 'sub');
    expect(r.passed).toBe(true);
    expect(r.detail).toContain(sep + 'sub'); // 命令真在 sub 里跑
  }, 120_000);

  it('无 package.json 的目录：install 跳过不炸，纯命令照跑', async () => {
    const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-nopkg-'));
    tempRepos.push(repo);
    const r = await runCheckCommands(repo, ['node -e "console.log(42)"']);
    expect(r.passed).toBe(true);
    expect(r.detail).toContain('42');
  }, 60_000);

  it('checkDir 指向不存在目录：命令失败报人话（不爬出坞位）', async () => {
    const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-baddir-'));
    tempRepos.push(repo);
    const r = await runCheckCommands(repo, ['node -p 1'], 'no-such-dir');
    expect(r.passed).toBe(false); // cwd 不存在 → 命令败，detail 带命令输出
  }, 60_000);
});

describe('project child environment', () => {
  it.each(['check', 'registered script'])('filters the dependency installer and %s without changing the parent environment', async (kind) => {
    const cwd = mkdtempSync(path.join(tmpdir(), 'hardesk-child-env-'));
    try {
      const bin = path.join(cwd, 'bin');
      mkdirSync(bin);
      const pathName = Object.keys(process.env).find(name => name.toUpperCase() === 'PATH') ?? 'PATH';
      vi.stubEnv(pathName, `${bin}${path.delimiter}${process.env[pathName] ?? ''}`);
      const protectedNames = ['hardesk_database_url', 'HARDESK_DB_PASSWORD', 'HARDESK_AUTH_SECRET', 'POSTGRES_PASSWORD_FILE', 'PGPASSFILE', 'PGSSLCERT', 'PGSSLKEY'];
      for (const name of protectedNames) vi.stubEnv(name, 'fixture-protected');
      vi.stubEnv('TEST_PROVIDER_KEY', 'fixture-provider');
      writeFileSync(path.join(cwd, 'package.json'), '{"private":true}');
      writeFileSync(path.join(bin, 'pnpm'), '#!/usr/bin/env bash\nnode probe.cjs install\n', { mode: 0o755 });
      writeFileSync(path.join(cwd, 'probe.cjs'), `
        const protectedNames = ${JSON.stringify(protectedNames.map(name => name.toUpperCase()))};
        if (Object.keys(process.env).some(name => protectedNames.includes(name.toUpperCase()))) {
          throw new Error('Protected environment variable inherited');
        }
        if (process.env.TEST_PROVIDER_KEY !== 'fixture-provider') throw new Error('Provider variable missing');
        require('node:fs').writeFileSync(process.argv[2] + '.txt', 'ok');
      `);
      const command = 'node probe.cjs check';
      const result = kind === 'check' ? await runCheckCommands(cwd, [command]) : await runProjectCommand(cwd, { name: 'fixture', command });
      expect(result.passed, result.detail).toBe(true);
      expect(readFileSync(path.join(cwd, 'install.txt'), 'utf8')).toBe('ok');
      expect(readFileSync(path.join(cwd, 'check.txt'), 'utf8')).toBe('ok');
      for (const name of protectedNames) expect(process.env[name]).toBe('fixture-protected');
    } finally {
      vi.unstubAllEnvs();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('filters Git subprocesses that can run project hooks', async () => {
    const { repo } = await makeRepo();
    const taskId = 'bbbbbbbb-0000-4000-8000-000000000002';
    try {
      const hooks = path.join(repo, '.git', 'hooks');
      await exec('git', ['config', 'core.hooksPath', hooks.replaceAll('\\', '/')], { cwd: repo });
      writeFileSync(path.join(hooks, 'post-checkout'), '#!/bin/sh\ntest -z "${HARDESK_DATABASE_URL+x}" && test "${TEST_PROVIDER_KEY}" = fixture-provider && printf ok > hook.txt\n', { mode: 0o755 });
      vi.stubEnv('HARDESK_DATABASE_URL', 'fixture-protected');
      vi.stubEnv('TEST_PROVIDER_KEY', 'fixture-provider');
      const { path: wt } = await ensureTaskWorktree(cfgOf(repo), taskId);
      expect(readFileSync(path.join(wt, 'hook.txt'), 'utf8')).toBe('ok');
      expect(process.env.HARDESK_DATABASE_URL).toBe('fixture-protected');
    } finally {
      vi.unstubAllEnvs();
      await removeTaskWorktree(cfgOf(repo), taskId);
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

// —— 合并闸预检（2026-11-13 双自愈 roles.ts 碰撞 + EOF 假脏两案为动机）——
// 预检链：主工作树干净检查（相交拦截/EOF 假脏还原）→ 冲突干跑（--no-commit --no-ff）→ 原合并闭环。

const PREFLIGHT_TASK_ID = 'aaaaaaaa-0000-4000-8000-000000000001';
const preflightPassGate = async () => ({ passed: true, detail: '注入闸：绿' });

async function initTempRepo(prefix: string): Promise<{ repo: string; run: (args: string[]) => Promise<string> }> {
  const repo = mkdtempSync(path.join(tmpdir(), prefix));
  tempRepos.push(repo);
  const run = async (args: string[]): Promise<string> => String((await exec('git', args, { cwd: repo })).stdout);
  await run(['init', '-b', 'master']);
  await run(['config', 'user.email', 't@t']);
  await run(['config', 'user.name', 't']);
  await run(['config', 'core.autocrlf', 'false']); // 行尾行为钉死：本机 true/CI 无配置两态归一，测试不随宿主机漂
  return { repo, run };
}

/** 干净分叉 fixture：master 有 roles.ts，任务分支改 roles.ts（追加行）+ 新增 config.json——合并路径含两者 */
async function makeRolesRepo(branch = 'hardesk/aaaaaaaa'): Promise<{ repo: string; base: string }> {
  const { repo, run } = await initTempRepo('hardesk-roles-');
  writeFileSync(path.join(repo, 'roles.ts'), 'export const ROLES = ["pm", "reviewer"];\n');
  await run(['add', '-A']);
  await run(['commit', '-m', 'base']);
  const base = (await run(['rev-parse', 'HEAD'])).trim();
  await run(['checkout', '-b', branch]);
  writeFileSync(path.join(repo, 'roles.ts'), 'export const ROLES = ["pm", "reviewer"];\nexport const SELF_HEAL = 1;\n');
  writeFileSync(path.join(repo, 'config.json'), '{"a":1}\n');
  await run(['add', '-A']);
  await run(['commit', '-m', 'task edits roles + adds config']);
  await run(['checkout', 'master']);
  return { repo, base };
}

/** 碰撞 fixture：master 与任务分支改 roles.ts 同一行（2026-11-13 双自愈碰撞案复刻）。
 *  base 返回夹具后 master 实际 HEAD（master 侧碰撞提交之后）——冲突拦截后 master 应分毫不动即等于它。 */
async function makeCollisionRepo(branch = 'hardesk/aaaaaaaa'): Promise<{ repo: string; base: string }> {
  const { repo, run } = await initTempRepo('hardesk-collide-');
  writeFileSync(path.join(repo, 'roles.ts'), 'export const ROLES = ["pm"];\n');
  await run(['add', '-A']);
  await run(['commit', '-m', 'base']);
  await run(['checkout', '-b', branch]);
  writeFileSync(path.join(repo, 'roles.ts'), 'export const ROLES = ["pm", "selfheal-a"];\n');
  await run(['add', '-A']);
  await run(['commit', '-m', 'self-heal A edits roles']);
  await run(['checkout', 'master']);
  writeFileSync(path.join(repo, 'roles.ts'), 'export const ROLES = ["pm", "selfheal-b"];\n');
  await run(['add', '-A']);
  await run(['commit', '-m', 'self-heal B edits roles']);
  const masterHead = (await run(['rev-parse', 'HEAD'])).trim();
  return { repo, base: masterHead };
}

describe('合并闸预检：主工作树干净检查', () => {
  it('未提交改动与合并路径相交：人话拦截列文件并建议提交或 stash；master 分毫不动、真改动不误还原', async () => {
    const { repo, base } = await makeRolesRepo();
    writeFileSync(path.join(repo, 'roles.ts'), 'export const ROLES = ["pm", "reviewer"];\nexport const LOCAL_EDIT = 1;\n'); // 真改动未提交
    const r = await mergeTaskBranch(cfgOf(repo), PREFLIGHT_TASK_ID, '示例', { check: preflightPassGate });
    expect(r.ok).toBe(false);
    expect(r.stage).toBe('preflight');
    expect(r.detail).toContain('roles.ts');
    expect(r.detail).toMatch(/提交|stash/);
    expect(r.detail).toContain('master'); // 提示带合并方向（两边分支名）
    expect((await exec('git', ['rev-parse', 'master'], { cwd: repo })).stdout.trim()).toBe(base); // base 分毫不动
    expect(readFileSync(path.join(repo, 'roles.ts'), 'utf8')).toContain('LOCAL_EDIT'); // 真改动不被还原
  }, 60_000);

  it('未跟踪文件落在合并路径上：同样拦截（无 HEAD 内容可判，不许安全还原）', async () => {
    const { repo } = await makeRolesRepo();
    writeFileSync(path.join(repo, 'config.json'), '{"a":2}\n'); // 分支将新增的文件，主工作树已有未跟踪版本
    const r = await mergeTaskBranch(cfgOf(repo), PREFLIGHT_TASK_ID, '示例', { check: preflightPassGate });
    expect(r.ok).toBe(false);
    expect(r.stage).toBe('preflight');
    expect(r.detail).toContain('config.json');
    expect(readFileSync(path.join(repo, 'config.json'), 'utf8')).toContain('"a":2'); // 未跟踪内容不被删改
  }, 60_000);

  it('不相交：放行合并成功，notes/detail 说明放行（日志可证）', async () => {
    const { repo } = await makeRolesRepo();
    writeFileSync(path.join(repo, 'notes-local.md'), '本地草稿\n'); // 未提交但不在合并路径
    const r = await mergeTaskBranch(cfgOf(repo), PREFLIGHT_TASK_ID, '示例', { check: preflightPassGate });
    expect(r.ok).toBe(true);
    expect(r.notes?.join(' ')).toContain('不相交');
    expect(r.notes?.join(' ')).toContain('notes-local.md');
    expect(r.detail).toContain('不相交');
    expect(readFileSync(path.join(repo, 'notes-local.md'), 'utf8')).toContain('本地草稿'); // 原样保留
    expect(readFileSync(path.join(repo, 'roles.ts'), 'utf8')).toContain('SELF_HEAL'); // 合并真落了
  }, 60_000);

  it('EOF 假脏（内容零变化仅文件尾换行，2026-11-13 案）：自动还原不挡合并，notes 记录还原', async () => {
    const { repo } = await makeRolesRepo();
    const head = readFileSync(path.join(repo, 'roles.ts'), 'utf8');
    writeFileSync(path.join(repo, 'roles.ts'), head.replace(/(?:\r?\n)+$/, '')); // 仅去掉文件尾换行
    const r = await mergeTaskBranch(cfgOf(repo), PREFLIGHT_TASK_ID, '示例', { check: preflightPassGate });
    expect(r.ok).toBe(true); // 不挡合并
    expect(r.notes?.join(' ')).toContain('roles.ts');
    expect(r.notes?.join(' ')).toContain('EOF');
    expect(readFileSync(path.join(repo, 'roles.ts'), 'utf8')).toContain('SELF_HEAL'); // 还原后合并照常落
  }, 60_000);

  it('CRLF 归一化假脏（多行文件整文件行尾符差异、内容零变化）：同样还原放行不挡合并，不许误判真脏', async () => {
    const { repo, run } = await initTempRepo('hardesk-crlf-');
    const CRLF = 'export const ROLES = ["pm", "reviewer"];\r\nexport const META = 1;\r\n';
    writeFileSync(path.join(repo, 'roles.ts'), CRLF); // blob 落 CRLF 行尾
    await run(['add', '-A']);
    await run(['commit', '-m', 'base']);
    await run(['checkout', '-b', 'hardesk/aaaaaaaa']);
    writeFileSync(path.join(repo, 'roles.ts'), `${CRLF}export const SELF_HEAL = 1;\r\n`);
    await run(['add', '-A']);
    await run(['commit', '-m', 'task appends']);
    await run(['checkout', 'master']);
    writeFileSync(path.join(repo, 'roles.ts'), CRLF.replace(/\r\n/g, '\n')); // 编辑器把整文件归一化成 LF——status 脏但内容零变化
    const dirty = (await exec('git', ['status', '--porcelain'], { cwd: repo })).stdout;
    expect(dirty.trim()).not.toBe(''); // 前提：git 确实视为脏（否则用例没咬住场景）
    const r = await mergeTaskBranch(cfgOf(repo), PREFLIGHT_TASK_ID, '示例', { check: preflightPassGate });
    expect(r.ok).toBe(true); // 还原放行，不挡合并
    expect(r.notes?.join(' ')).toContain('roles.ts'); // 还原动作留痕
    expect(readFileSync(path.join(repo, 'roles.ts'), 'utf8')).toContain('SELF_HEAL'); // 合并真落了
  }, 60_000);

  it('拦截清单限量：相交脏文件超 8 个只列前 8+「等 N 个」，分支名仍留在开头行', async () => {
    const { repo, run } = await initTempRepo('hardesk-cap-');
    for (let i = 1; i <= 10; i++) writeFileSync(path.join(repo, `f${i}.ts`), `v0 ${i}\n`);
    await run(['add', '-A']);
    await run(['commit', '-m', 'base']);
    await run(['checkout', '-b', 'hardesk/aaaaaaaa']);
    for (let i = 1; i <= 10; i++) writeFileSync(path.join(repo, `f${i}.ts`), `task ${i}\n`);
    await run(['add', '-A']);
    await run(['commit', '-m', 'task edits all']);
    await run(['checkout', 'master']);
    for (let i = 1; i <= 10; i++) writeFileSync(path.join(repo, `f${i}.ts`), `local-dirty ${i}\n`); // 10 个真脏全在合并路径
    const r = await mergeTaskBranch(cfgOf(repo), PREFLIGHT_TASK_ID, '示例', { check: preflightPassGate });
    expect(r.ok).toBe(false);
    expect(r.stage).toBe('preflight');
    expect(r.detail).toContain('master ← hardesk/aaaaaaaa'); // 关键信息在开头行
    expect(r.detail).toContain('- f1.ts');
    expect(r.detail).toContain('等 10 个'); // 超量收口
    expect(r.detail).not.toContain('- f9.ts'); // 第 9 个起不逐列
  }, 60_000);
});

describe('合并闸预检：冲突干跑（git merge --no-commit --no-ff）', () => {
  it('双自愈 roles.ts 碰撞：人话提示含两边分支名+冲突文件清单，不弹裸 git 错误；master 不动、分支保留、无 MERGE_HEAD 残留', async () => {
    const { repo, base } = await makeCollisionRepo();
    const r = await mergeTaskBranch(cfgOf(repo), PREFLIGHT_TASK_ID, '双自愈改 roles', { check: preflightPassGate });
    expect(r.ok).toBe(false);
    expect(r.stage).toBe('merge');
    expect(r.detail).toContain('master'); // 两边分支名
    expect(r.detail).toContain('hardesk/aaaaaaaa');
    expect(r.detail).toContain('roles.ts'); // 冲突文件清单
    expect(r.detail).toContain('冲突');
    expect(r.detail).not.toContain('Command failed'); // 不弹裸 git 错误
    expect(r.detail).not.toContain('Automatic merge failed');
    expect((await exec('git', ['rev-parse', 'master'], { cwd: repo })).stdout.trim()).toBe(base); // master 分毫不动
    const branches = (await exec('git', ['branch', '--list', 'hardesk/aaaaaaaa'], { cwd: repo })).stdout;
    expect(branches).toContain('hardesk/aaaaaaaa'); // 分支保留可打回
    let mergeHead = 'still-there';
    try { mergeHead = (await exec('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: repo })).stdout.trim(); } catch { mergeHead = ''; }
    expect(mergeHead).toBe(''); // 主仓无合并残留
    expect(existsSync(path.join(worktreeRoot(cfgOf(repo)), 'aaaaaaaa-merge'))).toBe(false); // 干跑坞位已清
  }, 60_000);

  it('冲突清单限量：冲突文件超 8 个只列前 8+「等 N 个」，两边分支名仍在开头不被挤掉', async () => {
    const { repo, run } = await initTempRepo('hardesk-collide10-');
    for (let i = 1; i <= 10; i++) writeFileSync(path.join(repo, `f${i}.ts`), `v0 ${i}\n`);
    await run(['add', '-A']);
    await run(['commit', '-m', 'base']);
    await run(['checkout', '-b', 'hardesk/aaaaaaaa']);
    for (let i = 1; i <= 10; i++) writeFileSync(path.join(repo, `f${i}.ts`), `branch ${i}\n`);
    await run(['add', '-A']);
    await run(['commit', '-m', 'branch edits all']);
    await run(['checkout', 'master']);
    for (let i = 1; i <= 10; i++) writeFileSync(path.join(repo, `f${i}.ts`), `master ${i}\n`);
    await run(['add', '-A']);
    await run(['commit', '-m', 'master edits all']);
    const r = await mergeTaskBranch(cfgOf(repo), PREFLIGHT_TASK_ID, '十路碰撞', { check: preflightPassGate });
    expect(r.ok).toBe(false);
    expect(r.stage).toBe('merge');
    expect(r.detail).toContain('master ← hardesk/aaaaaaaa');
    expect(r.detail).toContain('- f1.ts');
    expect(r.detail).toContain('等 10 个');
    expect(r.detail).not.toContain('- f9.ts');
  }, 60_000);
});

describe('mergeTaskBranch 失败二分（内容性 vs 环境性——瞬态重试的判据）', () => {
  it('分类器：merge 冲突→content；merge 非冲突（lock/分支缺失/坞位创建失败）→env', () => {
    expect(classifyMergeFailure('merge', '预检发现合并冲突（master ← hardesk/aaaaaaaa）：\n- roles.ts\n两边改了同一些文件，请打回任务重做，或人工解决冲突后再签。')).toBe('content');
    expect(classifyMergeFailure('merge', '合并干跑未完成（非冲突失败，可能 index.lock 被占或分支缺失）：fatal: Another git process seems to be running')).toBe('env');
    expect(classifyMergeFailure('merge', '合并坞位创建失败：already exists')).toBe('env');
  });

  it('分类器：preflight 主树脏/未跟踪占位→env；advance 主树脏或 base 移动→env（2026-11-13 EOF 假脏案家族）', () => {
    expect(classifyMergeFailure('preflight', '主工作树有未提交改动与合并路径相交（master ← hardesk/aaaaaaaa），先提交或 stash 再合并：\n- roles.ts')).toBe('env');
    expect(classifyMergeFailure('advance', 'base 推进失败（主工作树不干净或 base 已移动）：error: Your local changes…')).toBe('env');
  });

  it('分类器：gate 默认 content（复验红=产物问题）；仅进程/超时/EOF/lock/网络签名才 env', () => {
    expect(classifyMergeFailure('gate', '合并后复验失败：✗ pnpm test\nFAIL src/x.test.ts 缺边界用例')).toBe('content');
    expect(classifyMergeFailure('gate', '合并后复验失败：pnpm install 失败：network ETIMEDOUT')).toBe('env');
    expect(classifyMergeFailure('gate', '合并后复验失败：index.lock 被占，进程退出')).toBe('env');
  });

  it('真实合并失败带 kind：冲突→content、复验红→content、主树脏相交→env，且 master 分毫不动（C-004）', async () => {
    // ① 冲突（makeCollisionRepo）→ content
    const { repo: collideRepo, base: collideBase } = await makeCollisionRepo();
    const r1 = await mergeTaskBranch(cfgOf(collideRepo), PREFLIGHT_TASK_ID, '示例', { check: preflightPassGate });
    expect(r1.ok).toBe(false);
    expect(r1.kind).toBe('content');
    expect((await exec('git', ['rev-parse', 'master'], { cwd: collideRepo })).stdout.trim()).toBe(collideBase);
    // ② 复验红 → content
    const { repo: gateRepo, base: gateBase } = await makeRolesRepo();
    const r2 = await mergeTaskBranch(cfgOf(gateRepo), PREFLIGHT_TASK_ID, '示例', { check: async () => ({ passed: false, detail: 'typecheck 红' }) });
    expect(r2.ok).toBe(false);
    expect(r2.kind).toBe('content');
    expect((await exec('git', ['rev-parse', 'master'], { cwd: gateRepo })).stdout.trim()).toBe(gateBase);
    // ③ 主树真脏相交 → env
    const { repo: dirtyRepo, base: dirtyBase } = await makeRolesRepo();
    writeFileSync(path.join(dirtyRepo, 'roles.ts'), 'export const ROLES = ["pm", "reviewer"];\nexport const LOCAL_EDIT = 1;\n');
    const r3 = await mergeTaskBranch(cfgOf(dirtyRepo), PREFLIGHT_TASK_ID, '示例', { check: preflightPassGate });
    expect(r3.ok).toBe(false);
    expect(r3.kind).toBe('env');
    expect((await exec('git', ['rev-parse', 'master'], { cwd: dirtyRepo })).stdout.trim()).toBe(dirtyBase); // base 分毫不动
  }, 60_000);
});

describe('合并闸预检纯函数', () => {
  it('parseDirtyFiles：改动态/未跟踪/改名双路径都收，.hardesk/ 状态目录不算脏', () => {
    const porcelain = [' M roles.ts', 'M  staged.ts', '?? new.md', 'R  old.ts -> new.ts', '?? .hardesk/wt/x', 'A  added.ts'].join('\n');
    expect(parseDirtyFiles(porcelain).sort()).toEqual(['added.ts', 'new.md', 'new.ts', 'old.ts', 'roles.ts', 'staged.ts'].sort());
  });

  it('isLineEndingOnlyChange：仅行尾符/尾换行差异为真；真实内容差异/零差异为假', () => {
    expect(isLineEndingOnlyChange('a\nb\n', 'a\nb')).toBe(true); // EOF 尾换行被去（2026-11-13 实案）
    expect(isLineEndingOnlyChange('a\nb\n', 'a\nb\n\n')).toBe(true); // 尾多一空行
    expect(isLineEndingOnlyChange('a\r\nb\r\n', 'a\r\nb')).toBe(true); // CRLF 尾换行
    expect(isLineEndingOnlyChange('a\r\nb\r\n', 'a\nb\n')).toBe(true); // 整文件行尾符归一化（status 脏但内容零变化）
    expect(isLineEndingOnlyChange('a\r\nb\n', 'a\r\nb\r\n')).toBe(true); // 混合行尾被工具统一
    expect(isLineEndingOnlyChange('a\nb\n', 'a\nb\nc\n')).toBe(false); // 真内容差异
    expect(isLineEndingOnlyChange('a\r\nb\r\n', 'a\r\nB\r\n')).toBe(false); // 行内容真变（行尾符同）
    expect(isLineEndingOnlyChange('a\nb\n', 'a\nb\n')).toBe(false); // 零差异不算（不触发还原）
  });
});

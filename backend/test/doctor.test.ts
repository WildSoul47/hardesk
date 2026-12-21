import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { checkGitRepo, checkPiEntry, checkProjectProviders, exitCodeFor, renderDoctorLine, runDoctorChecks } from '../doctor.js';

function tmp(): string {
  return mkdtempSync(path.join(tmpdir(), 'hardesk-doctor-'));
}

describe('checkPiEntry（三态：可解析/不可解析/解析抛异常）', () => {
  it('自动解析到存在的入口 → 绿', () => {
    const r = checkPiEntry({
      env: {},
      resolveEntry: () => '/fake/node_modules/pi/dist/bundle/cli.js',
      fileExists: () => true,
    });
    expect(r.ok).toBe(true);
    expect(r.detail).toContain('/fake/node_modules/pi/dist/bundle/cli.js');
  });

  it('解析不到入口 → 红（未安装提示）', () => {
    const r = checkPiEntry({ env: {}, resolveEntry: () => undefined, fileExists: () => true });
    expect(r.ok).toBe(false);
    expect(r.detail).toContain('未解析');
  });

  it('解析过程抛异常 → 红（不向上抛）', () => {
    const r = checkPiEntry({
      env: {},
      resolveEntry: () => {
        throw new Error('resolve 炸了');
      },
      fileExists: () => true,
    });
    expect(r.ok).toBe(false);
    expect(r.detail).toContain('解析异常');
    expect(r.detail).toContain('resolve 炸了');
  });

  it('PI_ENTRY 显式指定：文件存在绿 / 不存在红', () => {
    const env = { PI_ENTRY: '/explicit/pi/cli.js' };
    expect(checkPiEntry({ env, resolveEntry: () => '/should/not/be/used', fileExists: () => true }).ok).toBe(true);
    expect(checkPiEntry({ env, resolveEntry: () => undefined, fileExists: () => false }).ok).toBe(false);
  });
});

// 模型供应商检查（2026-12-20 换轨）：内置缺省供应商已删——新项目这一项按项目 hardesk.json 现读，
// 没配/模型表空/钥匙缺，都红并指路项目设置的「模型」分区（老的 checkApiKey / zcode 两查随轨删除）。
describe('checkProjectProviders（红：无文件/没配供应商/模型表空/钥匙缺；绿：逐家点名）', () => {
  const readFileOf = (json: string | null) => (json === null ? () => { throw new Error('ENOENT'); } : () => json);

  it('项目根没有 hardesk.json → 红并指路「模型」分区', () => {
    const r = checkProjectProviders('/fake/repo', { exists: () => false });
    expect(r.ok).toBe(false);
    expect(r.detail).toContain('还没有 hardesk.json');
    expect(r.detail).toContain('「模型」');
  });

  it('文件在但没配任何 provider（harnesses 缺/空）→ 红', () => {
    const deps = { exists: () => true };
    const none = checkProjectProviders('/fake/repo', { ...deps, readFile: readFileOf('{"baseBranch":"main"}') });
    expect(none.ok).toBe(false);
    expect(none.detail).toContain('还没有配任何模型供应商');
    expect(none.detail).toContain('「模型」');
    const empty = checkProjectProviders('/fake/repo', { ...deps, readFile: readFileOf('{"harnesses":{"pi":{"providers":{}}}}') });
    expect(empty.ok).toBe(false);
    expect(empty.detail).toContain('还没有配任何模型供应商');
  });

  it('坏 JSON → 红（体检不炸）', () => {
    const r = checkProjectProviders('/fake/repo', { exists: () => true, readFile: readFileOf('{ not json') });
    expect(r.ok).toBe(false);
    expect(r.detail).toContain('不是合法 JSON');
  });

  it('模型列表为空 / 钥匙没配 → 红并点名是哪家；钥匙按引用问 keyOf（不读内容）', () => {
    const conf = JSON.stringify({
      harnesses: {
        pi: { providers: { empty: { apiKeyEnv: 'K1', baseURL: 'http://127.0.0.1:9/v1', models: [] } } },
        'deepseek-harness': { providers: { ds: { models: ['d1'] } } },
      },
    });
    const r = checkProjectProviders('/fake/repo', {
      exists: () => true,
      readFile: readFileOf(conf),
      keyOf: ref => (ref === 'K1' ? 'sk-x' : undefined),
    });
    expect(r.ok).toBe(false);
    expect(r.detail).toContain('pi/empty 的模型列表是空的');
    expect(r.detail).toContain('deepseek-harness/ds 还没有钥匙');
    expect(r.detail).not.toContain('sk-x'); // 只判有没有，不回显钥匙
  });

  it('全部就绪 → 绿，逐家报「执行器/供应商（N 个模型）」', () => {
    const conf = JSON.stringify({
      harnesses: {
        pi: { providers: { test: { apiKeyEnv: 'K1', models: ['a', 'b'] } } },
        'deepseek-harness': { providers: { ds: { apiKeyEnv: 'K2', models: ['d1'] } } },
      },
    });
    const r = checkProjectProviders('/fake/repo', {
      exists: () => true,
      readFile: readFileOf(conf),
      keyOf: () => 'sk-x',
    });
    expect(r.ok).toBe(true);
    expect(r.detail).toContain('模型供应商 2 家');
    expect(r.detail).toContain('pi/test（2 个模型）');
    expect(r.detail).toContain('deepseek-harness/ds（1 个模型）');
  });
});

describe('checkGitRepo（三态：git 仓/非 git 仓/路径不存在；.git 为文件也认）', () => {
  it('真实 git init 的临时目录 → 绿', () => {
    const dir = tmp();
    execFileSync('git', ['init', '--quiet', dir]);
    const r = checkGitRepo(dir);
    expect(r.ok).toBe(true);
    expect(r.detail).toContain(dir);
  });

  it('.git 是文件（worktree/submodule 的 gitdir 指针）→ 绿', () => {
    const dir = tmp();
    writeFileSync(path.join(dir, '.git'), 'gitdir: /elsewhere/main/.git/worktrees/wt\n');
    expect(checkGitRepo(dir).ok).toBe(true);
  });

  it('存在但不是 git 仓库 → 红', () => {
    const dir = tmp();
    const r = checkGitRepo(dir);
    expect(r.ok).toBe(false);
    expect(r.detail).toContain('不是 git 仓库');
  });

  it('路径不存在 → 红', () => {
    const r = checkGitRepo(path.join(tmp(), 'no-such-subdir'));
    expect(r.ok).toBe(false);
    expect(r.detail).toContain('不存在');
  });

  it('依赖注入：exists 函数被真正使用（纯函数形态可测）', () => {
    const calls: string[] = [];
    const r = checkGitRepo('/injected', {
      exists: p => {
        calls.push(p);
        return p === '/injected' || p === path.join('/injected', '.git');
      },
    });
    expect(r.ok).toBe(true);
    expect(calls).toContain(path.join('/injected', '.git'));
  });
});

describe('runDoctorChecks 聚合与退出码（三查：pi 入口/模型供应商/目标仓）', () => {
  const conf = JSON.stringify({ harnesses: { pi: { providers: { test: { apiKeyEnv: 'K1', models: ['m1'] } } } } });
  const greenDeps = {
    env: {},
    resolveEntry: () => '/fake/pi/cli.js',
    fileExists: () => true,
    repoPath: '/fake/repo',
    repoExists: () => true,
    readFile: () => conf,
    keyOf: () => 'sk-x',
  };

  it('全绿 → 三项顺序固定 ①②③，退出码 0', () => {
    const reports = runDoctorChecks(greenDeps);
    expect(reports.map(r => r.label)).toEqual(['pi 入口', '模型供应商', '目标仓']);
    expect(reports.every(r => r.ok)).toBe(true);
    expect(exitCodeFor(reports)).toBe(0);
  });

  it('任一红（如供应商钥匙没配）→ 退出码 1', () => {
    const reports = runDoctorChecks({ ...greenDeps, keyOf: () => undefined });
    expect(reports[0].ok).toBe(true);
    expect(reports[1].ok).toBe(false);
    expect(reports[1].detail).toContain('还没有钥匙');
    expect(reports[2].ok).toBe(true);
    expect(exitCodeFor(reports)).toBe(1);
  });

  it('exitCodeFor：空列表/全 ok → 0，含任一 !ok → 1', () => {
    expect(exitCodeFor([])).toBe(0);
    expect(exitCodeFor([{ ok: true }, { ok: true }])).toBe(0);
    expect(exitCodeFor([{ ok: true }, { ok: false }, { ok: true }])).toBe(1);
  });
});

describe('renderDoctorLine（非 TTY 无色，✓/✗ 符号保留）', () => {
  it('非 TTY：无 ANSI 转义，符号与文案齐全', () => {
    const green = renderDoctorLine({ label: 'pi 入口', ok: true, detail: 'ok' }, false);
    const red = renderDoctorLine({ label: 'pi 入口', ok: false, detail: 'bad' }, false);
    expect(green).toContain('✓');
    expect(red).toContain('✗');
    expect(green).not.toContain('\u001b');
    expect(red).not.toContain('\u001b');
  });

  it('TTY：绿着绿 32、红着红 31', () => {
    expect(renderDoctorLine({ label: 'x', ok: true, detail: 'd' }, true)).toContain('\u001b[32m');
    expect(renderDoctorLine({ label: 'x', ok: false, detail: 'd' }, true)).toContain('\u001b[31m');
  });
});

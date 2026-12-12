import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { checkApiKey, checkGitRepo, checkPiEntry, checkZcodeEntry, checkZcodeProvider, exitCodeFor, readHarnessMode, renderDoctorLine, runDoctorChecks } from '../doctor.js';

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

describe('checkApiKey（三态：非空/空串/未配置）', () => {
  it('已配置非空 → 绿（含首尾空白，trim 后非空即可）', () => {
    expect(checkApiKey({ ZAI_CODING_CN_API_KEY: 'sk-demo-key' }).ok).toBe(true);
    const r = checkApiKey({ ZAI_CODING_CN_API_KEY: '  sk-demo-key  ' });
    expect(r.ok).toBe(true);
    expect(r.detail).toContain('已配置');
  });

  it('已配置但空串/纯空白 → 红', () => {
    const empty = checkApiKey({ ZAI_CODING_CN_API_KEY: '' });
    expect(empty.ok).toBe(false);
    expect(empty.detail).toContain('为空');
    expect(checkApiKey({ ZAI_CODING_CN_API_KEY: '   ' }).ok).toBe(false);
  });

  it('未配置 → 红', () => {
    const r = checkApiKey({});
    expect(r.ok).toBe(false);
    expect(r.detail).toContain('未配置');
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

describe('runDoctorChecks 聚合与退出码', () => {
  const greenDeps = {
    env: { ZAI_CODING_CN_API_KEY: 'sk-demo-key' },
    resolveEntry: () => '/fake/pi/cli.js',
    fileExists: () => true,
    repoPath: '/fake/repo',
    repoExists: () => true,
  };

  it('全绿 → 三项顺序固定 ①②③，退出码 0', () => {
    const reports = runDoctorChecks(greenDeps);
    expect(reports.map(r => r.label)).toEqual(['pi 入口', '套餐 Key', '目标仓']);
    expect(reports.every(r => r.ok)).toBe(true);
    expect(exitCodeFor(reports)).toBe(0);
  });

  it('任一红（如 Key 未配置）→ 退出码 1', () => {
    const reports = runDoctorChecks({ ...greenDeps, env: {} });
    expect(reports[0].ok).toBe(true);
    expect(reports[1].ok).toBe(false);
    expect(reports[2].ok).toBe(true);
    expect(exitCodeFor(reports)).toBe(1);
  });

  it('exitCodeFor：空列表/全 ok → 0，含任一 !ok → 1', () => {
    expect(exitCodeFor([])).toBe(0);
    expect(exitCodeFor([{ ok: true }, { ok: true }])).toBe(0);
    expect(exitCodeFor([{ ok: true }, { ok: false }, { ok: true }])).toBe(1);
  });
});

describe('zcode 轨（M11）：入口/provider 环境/模式轻读', () => {
  it('checkZcodeEntry：ZCODE_ENTRY 显式绿、文件不存在红、未解析红（Desktop 提示）', () => {
    expect(checkZcodeEntry({ env: { ZCODE_ENTRY: 'C:/z/zcode.cjs' }, fileExists: () => true }).ok).toBe(true);
    expect(checkZcodeEntry({ env: { ZCODE_ENTRY: 'C:/z/zcode.cjs' }, fileExists: () => false }).ok).toBe(false);
    const miss = checkZcodeEntry({ env: {}, resolveEntry: () => undefined, fileExists: () => true });
    expect(miss.ok).toBe(false);
    expect(miss.detail).toContain('Desktop');
  });

  it('checkZcodeProvider：两 config 齐=绿；缺任一=红并点名缺什么', () => {
    const ok = checkZcodeProvider({ env: {}, findBuiltin: () => '/b.json', findPersonal: () => '/p.json', fileExists: () => true });
    expect(ok.ok).toBe(true);
    expect(ok.detail).toContain('齐备');
    const miss = checkZcodeProvider({ env: {}, findBuiltin: () => undefined, findPersonal: () => undefined, fileExists: () => true });
    expect(miss.ok).toBe(false);
    expect(miss.detail).toContain('builtin');
    expect(miss.detail).toContain('personal');
  });

  it('readHarnessMode：hardesk.json 写 zcode 读 zcode；无配置/坏 JSON/异值=pi', () => {
    const dir = tmp();
    const readFrom = (json: string | null) => readHarnessMode(dir, {
      exists: () => json !== null,
      readFile: () => json!,
    });
    expect(readFrom('{"harness":"zcode"}')).toBe('zcode');
    expect(readFrom('{"harness":"pi"}')).toBe('pi');
    expect(readFrom(null)).toBe('pi'); // 无配置
    expect(readFrom('not-json')).toBe('pi'); // 坏 JSON 不抛
    expect(readFrom('{"harness":"claude"}')).toBe('pi'); // 异值不认
  });

  it('runDoctorChecks zcode 模式：三查换轨（zcode 入口/provider 环境/目标仓）', () => {
    const reports = runDoctorChecks({
      env: {},
      repoPath: '/fake/repo',
      repoExists: () => true,
      harness: 'zcode',
      resolveEntry: () => 'C:/Program Files/ZCode/resources/glm/zcode.cjs',
      fileExists: () => true,
      findBuiltin: () => '/builtin.json',
      findPersonal: () => '/personal.json',
    });
    expect(reports.map(r => r.label)).toEqual(['zcode 入口', 'provider 环境', '目标仓']);
    expect(reports.every(r => r.ok)).toBe(true);
    expect(exitCodeFor(reports)).toBe(0);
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

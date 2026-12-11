// 守「测试进程专用临时根」（tmp-root.ts / tmp-sweep.ts）：用例的临时目录落在进程专用子目录里，
// 跑完整目录删，不在系统 Temp 里堆 hardesk-*（2026-12-11 一次全量留下 5655 个目录的修刀）。
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { sweepTestTmp } from './tmp-sweep.js';

describe('测试临时根', () => {
  it('os.tmpdir() 指向本进程的 hardesk-vitest-<pid> 目录，且已存在', () => {
    expect(basename(realpathSync(tmpdir()))).toBe(`hardesk-vitest-${process.pid}`);
    expect(existsSync(tmpdir())).toBe(true);
    expect(process.env.TEMP).toBe(process.env.TMP);
  });

  it('清扫：活进程的目录不删；已跑完（.done）的和进程号已不存在的都删', () => {
    const root = mkdtempSync(join(tmpdir(), 'sweep-'));
    const mine = join(root, `hardesk-vitest-${process.pid}`);
    const dead = join(root, 'hardesk-vitest-2147483646'); // 超出 Windows 进程号上限，必不存在
    const otherRun = join(root, 'hardesk-vitest-4'); // System 进程，恒存活——别的会话在跑的目录不碰
    const finished = join(root, 'hardesk-vitest-4.done'); // 跑完已让出：进程还活着也删
    const unrelated = join(root, 'hardesk-roles-abc123');
    for (const d of [mine, dead, otherRun, finished, unrelated]) mkdirSync(d);
    expect(sweepTestTmp(root)).toBe(2);
    for (const kept of [mine, otherRun, unrelated]) expect(existsSync(kept)).toBe(true);
    for (const gone of [dead, finished]) expect(existsSync(gone)).toBe(false);
  });

  it('后台清扫进程能独立跑完并清掉无主目录', () => {
    const root = mkdtempSync(join(tmpdir(), 'bg-'));
    const dead = join(root, 'hardesk-vitest-2147483646.done');
    mkdirSync(dead);
    const script = fileURLToPath(new URL('./tmp-sweep.ts', import.meta.url));
    const r = spawnSync(process.execPath, ['--import', 'tsx', script], { env: { ...process.env, TEMP: root, TMP: root }, encoding: 'utf8', timeout: 60_000 });
    expect(r.status).toBe(0);
    expect(existsSync(dead)).toBe(false);
  });

  it('根目录读不到时按没删任何东西处理', () => {
    expect(sweepTestTmp(join(tmpdir(), 'no-such-root'))).toBe(0);
  });

  it('用例里建的临时目录确实落在进程专用目录内', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sample-'));
    expect(dirname(dir)).toBe(realpathSync(tmpdir()));
    expect(readdirSync(dirname(dir)).some((n) => n === basename(dir))).toBe(true);
  });
});

// spawnPi 留尸元数据：真 node 子进程实测 pid/exitCode/durationMs（无声死亡案的取证手段）。
import { describe, expect, it } from 'vitest';
import { spawnPi } from '../harness/pi.js';

describe('spawnPi 留尸（真 node 子进程）', () => {
  it('成功路径：pid>0、exitCode=0、durationMs≥0', async () => {
    const r = await spawnPi(['-e', 'process.stdout.write("ok")'], { cwd: process.cwd(), timeoutMs: 30_000 });
    expect(r.meta.pid).toBeGreaterThan(0);
    expect(r.meta.exitCode).toBe(0);
    expect(r.meta.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('非零退出码留痕：exitCode=3 原样带出', async () => {
    const r = await spawnPi(['-e', 'process.exit(3)'], { cwd: process.cwd(), timeoutMs: 30_000 });
    expect(r.meta.pid).toBeGreaterThan(0);
    expect(r.meta.exitCode).toBe(3);
  });
});

// spawnManaged 留尸元数据：真 node 子进程实测 pid/exitCode/durationMs（无声死亡案的取证手段）。
// 直接测进程层（runner.ts 走的也是它）；原来经由旧 pi.ts 的 spawnPi 薄包装，那层已随旧运行器删除。
import { describe, expect, it } from 'vitest';
import { spawnManaged } from '../harness/spawn.js';

describe('spawnManaged 留尸（真 node 子进程）', () => {
  it('成功路径：pid>0、exitCode=0、durationMs≥0', async () => {
    const r = await spawnManaged(['-e', 'process.stdout.write("ok")'], { cwd: process.cwd(), timeoutMs: 30_000, label: 'pi' });
    expect(r.meta.pid).toBeGreaterThan(0);
    expect(r.meta.exitCode).toBe(0);
    expect(r.meta.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('非零退出码留痕：exitCode=3 原样带出', async () => {
    const r = await spawnManaged(['-e', 'process.exit(3)'], { cwd: process.cwd(), timeoutMs: 30_000, label: 'pi' });
    expect(r.meta.pid).toBeGreaterThan(0);
    expect(r.meta.exitCode).toBe(3);
  });
});

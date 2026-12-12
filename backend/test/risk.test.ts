import { describe, expect, it } from 'vitest';
import { changedFilesFromDiff, evaluateMergeTier, shouldDowngradeAutoMerge, DEFAULT_SENSITIVE_PATHS } from '../risk.js';

const DIFF = (files: string[]) =>
  files.map(f => `diff --git a/${f} b/${f}\n--- a/${f}\n+++ b/${f}\n+x`).join('\n');

describe('evaluateMergeTier（T0/T1 分层裁决）', () => {
  const policy = { autoMerge: true, sensitivePaths: DEFAULT_SENSITIVE_PATHS, maxAutoDiffChars: 1000 };

  it('普通代码改动 → T0 auto', () => {
    const r = evaluateMergeTier(DIFF(['src/a.ts', 'test/a.test.ts']), policy);
    expect(r.tier).toBe('auto');
  });

  it('触碰敏感路径（迁移/部署/依赖锁/.env）→ T1 sign 并给理由', () => {
    for (const f of ['db/migrations/0039_x.sql', 'deploy.yml', 'package.json', 'pnpm-lock.yaml', '.env.example', '.github/workflows/ci.yml']) {
      const r = evaluateMergeTier(DIFF([f]), policy);
      expect(r.tier).toBe('sign');
      expect(r.reasons.join()).toContain('敏感');
    }
  });

  it('diff 超帽 → sign；autoMerge 关 → 一律 sign', () => {
    const big = evaluateMergeTier(DIFF(['src/x.ts']) + 'x'.repeat(2000), policy);
    expect(big.tier).toBe('sign');
    expect(big.reasons.join()).toContain('超自动档');
    const off = evaluateMergeTier(DIFF(['src/a.ts']), { ...policy, autoMerge: false });
    expect(off.tier).toBe('sign');
  });

  it('changedFilesFromDiff 解析 diff --git 行', () => {
    expect(changedFilesFromDiff(DIFF(['a/b.ts', 'c.js']))).toEqual(['a/b.ts', 'c.js']);
    expect(changedFilesFromDiff('')).toEqual([]);
  });
});

describe('shouldDowngradeAutoMerge（回滚率熔断）', () => {
  it('样本<5 不熔断；≥5 且 ≥20% 熔断', () => {
    expect(shouldDowngradeAutoMerge(4, 4)).toBe(false); // 样本不足
    expect(shouldDowngradeAutoMerge(10, 1)).toBe(false); // 10%
    expect(shouldDowngradeAutoMerge(10, 2)).toBe(true); // 20%
    expect(shouldDowngradeAutoMerge(5, 5)).toBe(true);
  });
});

// 合并分层裁决（2026-10-22 拍板：merge 交给链，但风险分层）：
// T0=三闸绿+diff 不大+不碰敏感路径 → 自动合并；否则 T1=停人审口批量签。
// 敏感路径 = 部署/迁移/密钥/依赖锁——这些错了不是 revert 一条命令的事。

export interface MergePolicy {
  autoMerge: boolean;
  sensitivePaths: string[];
  maxAutoDiffChars: number;
  designPaths?: string[]; // M13：设计评审触发路径（glob；undefined=引擎默认 ['web/*']）
}

export const DEFAULT_SENSITIVE_PATHS = [
  'deploy*', 'docker-compose*', '*.sql', '*migration*', '*migrate*',
  '.github/workflows/*', '.env*', '*.env', '.gitignore',
  'package.json', 'pnpm-lock.yaml',
];

export const DEFAULT_POLICY: MergePolicy = {
  autoMerge: false,
  sensitivePaths: DEFAULT_SENSITIVE_PATHS,
  maxAutoDiffChars: 20_000,
};

/** 从 unified diff 提取被改文件路径（diff --git a/x b/y 行） */
export function changedFilesFromDiff(diff: string): string[] {
  const files: string[] = [];
  for (const line of diff.split('\n')) {
    const m = line.match(/^diff --git a\/(.+) b\/(.+)$/);
    if (m) files.push(m[2]);
  }
  return files;
}

/** 极简 glob：* 跨段匹配任意（含 /），够敏感路径/设计评审路径用，不引依赖 */
export function globMatch(pattern: string, file: string): boolean {
  const re = new RegExp(
    '^' + pattern.split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$',
  );
  return re.test(file);
}

export interface MergeTierDecision {
  tier: 'auto' | 'sign';
  reasons: string[];
}

export function evaluateMergeTier(diff: string, policy: MergePolicy): MergeTierDecision {
  const reasons: string[] = [];
  if (!policy.autoMerge) {
    return { tier: 'sign', reasons: ['autoMerge 未开启（hardesk.json { "autoMerge": true }）'] };
  }
  if (diff.length > policy.maxAutoDiffChars) {
    reasons.push(`diff ${diff.length} 字超自动档上限 ${policy.maxAutoDiffChars}`);
  }
  const files = changedFilesFromDiff(diff);
  const hit: string[] = [];
  for (const f of files) {
    if (policy.sensitivePaths.some(p => globMatch(p, f))) hit.push(f);
  }
  if (hit.length > 0) reasons.push(`触碰敏感路径：${hit.slice(0, 5).join('、')}${hit.length > 5 ? '…' : ''}`);
  return reasons.length === 0 ? { tier: 'auto', reasons: [] } : { tier: 'sign', reasons };
}

/** 回滚率熔断：merged≥5 且回滚占比≥20% → 自动降级（关 T0） */
export function shouldDowngradeAutoMerge(merged: number, reverted: number): boolean {
  if (merged < 5) return false;
  return reverted / merged >= 0.2;
}

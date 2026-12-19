// 额度换算：成本页（serve.ts creditsOf、opsInsights）与运行上限的预算（runner.ts）共用同一个倍率。
// GLM 自家 plan 走 zcode＝加成通道（1 credit 花 1.5 用量 → ÷1.5）；Pi 直连 1:1。存量台账的 harness 为空视同 zcode。

export function creditMultiplier(harness: string | null | undefined): number {
  return harness === 'pi' ? 1 : 1.5;
}

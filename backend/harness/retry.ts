// 执行器失败的「可重试」判定：重试有用的（超时、限流/过载/断连、输出无法解析）与重试没用的
// （余额不足、Key 被拒、绑定或凭据没配好、预算耗尽）。建线（ar.ts）与运行上限（limits.maxRetries）共用这一份。
// 只按执行器给的错误码判；没有码的错误不在执行器的词汇里，返回 null 交调用方按自己的语境定缺省。

/** 按错误码判定；认不出的错误（没有码）＝null */
export function retryableRunError(error: unknown): boolean | null {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  const message = error instanceof Error ? error.message : '';
  if (code === 'BUDGET_EXCEEDED' || code === 'PI_CONFIG' || code === 'PI_ABORTED') return false; // 被人打断的运行重跑等于推翻人的决定
  if (code === 'ETIMEDOUT') return true;
  if (code === 'PI_STOP_REASON') {
    // 执行器原话里带着供应商的状态码（如「…（stopReason=error）：HTTP 402」）：只按状态码归类，不看其余内容。
    if (/\b402\b|insufficient[ _-]?balance/i.test(message)) return false;
    if (/\b401\b|unauthori[sz]ed|invalid[ _-]?api[ _-]?key/i.test(message)) return false;
    return true; // 限流、过载、断连与其余调用失败：重试有用
  }
  if (code === 'PI_INVALID_JSON' || code === 'PI_NO_ASSISTANT_TEXT') return true;
  return null;
}

/** 运行上限用的口径：认不出的错误当可重试（进程异常退出这类多半是瞬时的） */
export function isRetryableRunError(error: unknown): boolean {
  return retryableRunError(error) ?? true;
}

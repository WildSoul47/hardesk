// 文件合同类的服务层错误（批 5 REST 收口）：REST 保留路由与 tRPC 同名 procedure 共用的服务函数只抛这一种。
// - status：HTTP 状态码（400 人话 / 409 新建门槛……）；
// - extra：随错带上的附加数据——errors=校验类一次回全的逐条人话；reason=机器可读原因（如 ar_not_ready）；
//   problems=结构化问题表。
// 两个面的折算：REST 回 { error, ...extra }（serve.ts contractFailure）；tRPC 折成同 status 的 TRPCError，
// errorFormatter 把 extra 并进 error.data（trpc/base.ts contract()）。前端 toApiError 按固定键读回。
export interface ContractErrorExtra {
  errors?: string[];
  reason?: string;
  problems?: unknown;
  /** 版本冲突时库里的当前版本号（Agent 库的保存） */
  currentVersion?: number;
}

export class ContractError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly extra: ContractErrorExtra = {},
  ) {
    super(message);
    this.name = 'ContractError';
  }
}

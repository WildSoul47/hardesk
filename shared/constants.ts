// 前后端共用、必须两边一致的常量（不是 schema，但同属「唯一真相」）。本文件不依赖任何东西。
// 约束同 shared/schemas/common.ts：不碰 Node 与浏览器 API。

/** 循环心跳的宽限：心跳距今超过它＝循环已停或冻结。后端 watchdog 据此判断要不要拉起新循环
 *  （claimLoop 认领时也按它判旧租约是否过期），前端看板顶条按同一口径判「在不在跑」。 */
export const LOOP_GRACE_MS = 360_000;

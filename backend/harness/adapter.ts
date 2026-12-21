// HarnessAdapter：执行载具接口（Slice 7 重构——pi + dsh 双轨可插拔）。
// 引擎/realAdapter、cli、serve 只依赖本层产出的角色函数集，不直接 import 具体执行器的 run*。
// zcode 轨已删除（2026-12-20）：Desktop 捆绑无法锁版本，退役后一直是够不着的死代码；可用执行器只有 pi 和 dsh。
// 2026-12-21：老开发线工位退役——适配器只剩手搭管线的 agentNode 与选卡直接问的 askCard。
import { makeRoles, type HarnessKind, type RoleRun, type Roles } from './roles.js';
import { runHarness } from './runner.js';

export type { HarnessKind };

/** 通用角色函数集（执行器中立形状；roles.ts makeRoles 产出） */
export interface HarnessAdapter extends Roles {}

/** DI 注入口：测试注入 fake 执行原语（不 spawn 真进程）；缺省=真执行器 */
export interface HarnessInject {
  /** 伪造执行原语（拦截 prompt → 直接回文本），所有执行器共用 */
  run?: RoleRun;
  repoRoot?: string;
}

/** 组装 harness（Slice 7 统一运行器）：按 profile.harness 每请求路由到 pi 或 dsh（runner.ts 内部选 CLI）。 */
export function createHarness(_kind?: HarnessKind, inject: HarnessInject = {}): HarnessAdapter {
  const runner: RoleRun = inject.run ?? (async (prompt, opts) => {
    const r = await runHarness({ ...opts, repoRoot: inject.repoRoot }, prompt);
    return { text: r.text, usage: r.usage, ...(r.spawn ? { spawn: r.spawn } : {}) };
  });
  return makeRoles({ pi: runner }, 'pi'); // 单一入口，pickRun 全落到 runner（内部按 profile.harness 路由）
}

/** 兼容保留：pi 单执行器工厂（旧名，测试引用） */
export function createPiHarness(inject: { run?: RoleRun } = {}): HarnessAdapter {
  return createHarness('pi', inject);
}

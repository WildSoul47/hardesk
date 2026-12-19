// HarnessAdapter：执行载具接口（Slice 7 重构——pi + deepseek-harness 双轨可插拔）。
// 引擎/realAdapter、cli、serve 只依赖本层产出的角色函数集，不直接 import 具体执行器的 run*。
// 旧 zcode CLI 已退役（Desktop 捆绑无法锁版本，v0.17.1 破坏性更新致引擎断臂）。
import type { HarnessProfileSpec, HarnessTaskSpec } from './prompts.js';
import type { PiSpawnMeta } from './spawn.js';
import { makeRoles, type HarnessKind, type ProposalDraft, type RoleRun, type Roles } from './roles.js';
import { runHarness } from './runner.js';

export type { HarnessKind };

// spawn=留尸元数据（9be157f3 无声死亡案取证）：真执行器必给，fake/本地 harness 可不给
// （引擎侧 ...r.spawn 展开空对象安全；events kind 沿用 pi_spawn，存量取证兼容）
export interface ImplementerResult {
  finished: boolean;
  summary: string;
  usage: { input: number; output: number };
  spawn?: PiSpawnMeta;
}

export interface ReviewDecision {
  passed: boolean | null; // null = 没有有效评审结论，不是业务打回
  comments: string;
  retryable?: boolean;
}

export interface ReviewerResult extends ReviewDecision {
  score?: number; // Slice 3.5：评审分 1-5（1=压线 5=教科书；parsed 夹取）
  usage: { input: number; output: number };
  spawn?: PiSpawnMeta;
}

/** 执行器「该叫人」的停法的原因：预算耗尽（limits.maxCredits）或自动重试已用完（limits.maxRetries）。
 *  带了它的工位结果，引擎停下等人（run_failed），不走各工位对普通失败的降级。 */
export type Halt = string;

export interface PlannerResult {
  plan: string;
  usage: { input: number; output: number };
  spawn?: PiSpawnMeta;
  halt?: Halt;
}

export interface ScoutResult {
  brief: string;
  usage: { input: number; output: number };
  halt?: Halt;
}

export interface PmDecisionResult {
  decision: {
    action: 'pass' | 'split' | 'reject';
    fit?: 'routed' | 'novel';
    reason: string;
    subtasks: { title: string; acceptanceCriteria: string }[];
    workflow?: string;
  };
  usage: { input: number; output: number };
  halt?: Halt;
}

/** 整合判定书（2026-11-13 双自愈碰撞案的执行层合同）：合并冲突后整合工位产出。
 *  strategy=union（取超集）/pick（择一丢弃另一边，须论证）/escalate（意图打架升级人审，禁静默并集）；
 *  intents=两边意图各自陈述；safety=安全性论证逐条对照两单验收标准；verification=验证结果
 *  （验证框架：双分支测试基线→解→并集双测试全绿）。 */
export interface IntegrationVerdict {
  strategy: 'union' | 'pick' | 'escalate';
  intents: { base: string; branch: string };
  safety: string;
  verification: string;
  resolution?: string; // union/pick 时的解法说明（怎么解的、动了哪些冲突文件）
}

/** 整合工位返回（roles.integrator 产出）：verdict 永远有值（降级=escalate 判定书） */
export interface IntegratorResult {
  verdict: IntegrationVerdict;
  usage: { input: number; output: number };
  spawn?: PiSpawnMeta;
}

/** 12 工位角色函数集（执行器中立形状；roles.ts makeRoles 产出） */
export interface HarnessAdapter extends Roles {}

export type { ProposalDraft };

/** DI 注入口：测试注入 fake 执行原语（不 spawn 真进程）；缺省=真执行器 */
export interface HarnessInject {
  /** 伪造执行原语（拦截 prompt → 直接回文本），pi/zcode 轨共用 */
  run?: RoleRun;
  repoRoot?: string;
}

/** 组装 harness（Slice 7 统一运行器）：按 profile.harness 每请求路由到 pi 或 deepseek-harness。
 *  旧 pi/zcode 双轨已退役——runner.ts 内部按 profile.harness 字段选 CLI。 */
export function createHarness(_kind?: HarnessKind, inject: HarnessInject = {}): HarnessAdapter {
  const runner: RoleRun = inject.run ?? (async (prompt, opts) => {
    const r = await runHarness({ ...opts, repoRoot: inject.repoRoot }, prompt);
    return { text: r.text, usage: r.usage, ...(r.spawn ? { spawn: r.spawn } : {}) };
  });
  return makeRoles({ pi: runner }, 'pi'); // 单一入口，pickRun 全落到 runner（内部按 profile.harness 路由）
}

/** 兼容保留：pi 单执行器工厂（旧名，test/agents.test.ts 引用） */
export function createPiHarness(inject: { run?: RoleRun } = {}): HarnessAdapter {
  return createHarness('pi', inject);
}

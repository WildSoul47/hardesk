// 角色层（M11 自 pi.ts 抽出）：执行器的「提示词喂入 → 结果解析」逻辑，
// 与执行器中立——所有执行器共用一枚 RoleRun 执行原语（runner.ts 按 profile.harness 分派 CLI）。
// 2026-12-21：老开发线工位（规划/施工/评审/设计/整合/侦察/PM/提出者/守门/知识起草）随工位退役——
// 本层只剩两枚通用角色：手搭管线的 agentNode 与选卡直接问的 askCard。
import { tmpdir } from 'node:os';
import type { McpRun } from '../mcp.js';
import type { RunOpts } from './runner.js';
import { parseDeliver, type DeliverOutcome } from './deliver.js';
import { askPrompt, type HarnessProfileSpec } from './prompts.js';
import { spawnMetaOf, type SpawnMeta } from './spawn.js';
import { isRetryableRunError } from './retry.js';

export const IMPL_TIMEOUT_MS = 30 * 60_000;
export const ASK_TIMEOUT_MS = 6 * 60_000; // 问答与评审同量级：纯推理不施工
export const AGENT_NONE_TIMEOUT_MS = 10 * 60_000; // 手搭管线 Agent 节点：不带工具，同问答量级
export const AGENT_READ_TIMEOUT_MS = 20 * 60_000; // 只读：要在工作区里翻文件

/** 执行原语：给 prompt 拿最终文本 + usage（+留尸）。所有执行器共用一枚（runner.ts 内部按 profile.harness 选 CLI）。 */
export type RoleRun = (
  prompt: string,
  opts: RunOpts & { timeoutMs: number },
) => Promise<{ text: string; usage: { input: number; output: number }; spawn?: SpawnMeta; notices?: string[]; rawText?: string }>;

/** 执行原语注册表 + 全局默认；Agent 定义的 harness 可逐调用覆盖 */
export interface RoleRunnerSet {
  pi: RoleRun;
}

/** 可用的执行器：pi 与 DeepSeek Harness（dsh）。zcode 轨已退役（2026-12-20 删除）。 */
export type HarnessKind = 'pi' | 'dsh';

const HARNESS_NAMES: readonly string[] = ['pi', 'dsh'];

function pickRun(runs: RoleRunnerSet, defaultKind: HarnessKind, profile: HarnessProfileSpec): RoleRun {
  const kind = profile.harness ?? defaultKind;
  // 配置错在这里炸人话（Agent 声明了没有的执行器）；具体走哪个 CLI 由 runner.ts 按 profile.harness 分派
  if (!HARNESS_NAMES.includes(kind)) {
    throw new Error(`Agent 声明 harness=${kind}，没有这个执行器（可用：${HARNESS_NAMES.join('、')}）`);
  }
  return runs.pi;
}

function makePicker(runs: RoleRunnerSet, defaultKind: HarnessKind) {
  // 运行上限的重试（limits.maxRetries）：可重试的失败（判定见 retry.ts）自动重跑，最多那么多次；缺省 0＝不重试。
  // 耗尽时在错误信息后注明——停下等人的原因里看得见「重试耗尽」。
  return async (prompt: string, opts: RunOpts & { timeoutMs: number }) => {
    const run = pickRun(runs, defaultKind, opts.profile);
    const max = opts.profile.limits?.maxRetries ?? 0;
    for (let attempt = 0; ; attempt++) {
      try {
        return await run(prompt, opts);
      } catch (err) {
        if (attempt < max && isRetryableRunError(err)) continue;
        if (attempt > 0 && err instanceof Error) {
          err.message = `${err.message}（已自动重试 ${attempt} 次，重试耗尽）`;
          Object.assign(err, { retries: attempt });
        }
        throw err;
      }
    }
  };
}

/** 失败的调用已经花掉的用量：预算耗尽时执行器带回来（这笔钱照记进台账）；别的失败没有 */
function usageOf(err: unknown): { input: number; output: number } {
  const usage = (err as { usage?: { input?: unknown; output?: unknown } } | null)?.usage;
  return { input: Number(usage?.input ?? 0), output: Number(usage?.output ?? 0) };
}

/** 组装角色函数集（执行器中立）。 */
export function makeRoles(runs: RoleRunnerSet, defaultKind: HarnessKind): Roles {
  const run = makePicker(runs, defaultKind);
  const core = {
    /** 手搭管线 Agent 节点（2026-12-04）：按节点的工作方式执行，最后一条消息是交付块。
     *  执行器没跑完（超时/供应商故障）交回引擎，由它停下等人（用户不要无限循环）；节点上配了运行上限的重试次数
     *  （limits.maxRetries）时，可重试的失败由 makePicker 先自动重跑那么多次，耗尽才回到这里。 */
    /** tools＝这次放行的内置工具（执行器的工具名）：[] 不带工具；有清单＝白名单。超时按能不能改工作区分。 */
    async agentNode(params: { prompt: string; profile: HarnessProfileSpec; cwd: string; tools: string[]; skillDirs?: string[]; withheldTools?: { name: string }[]; grantedTool?: string | null; mcp?: McpRun }): Promise<{ outcome: DeliverOutcome; usage: { input: number; output: number }; spawn?: SpawnMeta; notices?: string[]; rawText?: string }> {
      const { prompt, profile, cwd, tools, skillDirs, withheldTools, grantedTool, mcp } = params;
      const writes = tools.some(t => t === 'write' || t === 'edit' || t === 'bash');
      try {
        const r = await run(prompt, {
          cwd,
          timeoutMs: tools.length === 0 ? AGENT_NONE_TIMEOUT_MS : writes ? IMPL_TIMEOUT_MS : AGENT_READ_TIMEOUT_MS,
          profile, bare: tools.length === 0, tools, skillDirs, mcp,
        });
        return { outcome: parseDeliver(r.text), usage: r.usage, spawn: r.spawn, rawText: r.text, ...(r.notices?.length ? { notices: r.notices } : {}) };
      } catch (err) {
        // 人打断了这次运行（会话以 end_turn 收口）：是 interrupted，不是「没跑完」——不提醒重跑，任务停下等人
        if ((err as { code?: unknown } | null)?.code === 'PI_ABORTED') return { outcome: { kind: 'interrupted' }, usage: usageOf(err), spawn: spawnMetaOf(err) };
        return { outcome: { kind: 'failed', reason: String((err as Error)?.message || err).slice(0, 600) }, usage: usageOf(err), spawn: spawnMetaOf(err) };
      }
    },

    /** 选卡直接问（M12 泛化）：问谁带谁的上下文；失败=降级提示语不装死 */
    async askCard(params: {
      question: string;
      context: string;
      profile: HarnessProfileSpec;
    }): Promise<{ answer: string; usage: { input: number; output: number } }> {
      const { question, context, profile } = params;
      try {
        const r = await run(askPrompt(question, context, profile), { cwd: tmpdir(), timeoutMs: ASK_TIMEOUT_MS, profile, bare: true });
        return { answer: r.text.trim().slice(0, 2000), usage: r.usage };
      } catch (err) {
        return { answer: `答询失败（${String((err as Error)?.message || err).slice(0, 150)}）——材料原文：\n${context.slice(0, 1500)}`, usage: usageOf(err) };
      }
    },
  };
  // 配置错硬穿：每个角色调用前在降级 try 之外预解析执行器——
  // 路由失败（如 Agent 声明了没有的执行器）炸出人话，不落入降级语义。
  const hardened = {} as Roles;
  for (const key of Object.keys(core) as Array<keyof Roles>) {
    const fn = (core as unknown as Record<string, (p: { profile: HarnessProfileSpec }) => Promise<unknown>>)[key];
    (hardened as unknown as Record<string, unknown>)[key] = async (params: { profile: HarnessProfileSpec }) => {
      pickRun(runs, defaultKind, params.profile);
      return fn(params);
    };
  }
  return hardened;
}

/** 通用角色集形状（显式契约；makeRoles 产出，adapter 复用为 HarnessAdapter） */
export interface Roles {
  /** 手搭管线 Agent 节点：执行一次，返回交付结果（deliver/ask/missing/failed 四种） */
  agentNode(params: { prompt: string; profile: HarnessProfileSpec; cwd: string; tools: string[]; skillDirs?: string[]; withheldTools?: { name: string }[]; grantedTool?: string | null; mcp?: McpRun }): Promise<{ outcome: DeliverOutcome; usage: { input: number; output: number }; spawn?: SpawnMeta; notices?: string[]; rawText?: string }>;
  askCard(params: { question: string; context: string; profile: HarnessProfileSpec }): Promise<{ answer: string; usage: { input: number; output: number } }>;
}

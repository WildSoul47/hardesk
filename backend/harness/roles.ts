// 工位角色层（M11 自 pi.ts 抽出）：各工位的「提示词喂入 → 结果解析 → 降级」逻辑，
// 与执行器中立——所有执行器共用一枚 RoleRun 执行原语（runner.ts 按 profile.harness 分派 CLI），本层只管角色逻辑。
// 降级语义是工位约定（血换），换执行器一条不改：
//   proposer 空提案（打嗝不空转）/ gatekeeper 宁毙勿放 / PM pass 放行 /
//   reviewer 不可解析=不过 / scout 空简报不阻塞规划。
// M12：秘书角色退役（grill/compile 两工位随 tell 管线拆除）；pmAsk 泛化为 askCard（选卡直接问）。
import { tmpdir } from 'node:os';
import type { McpRun } from '../mcp.js';
import type { RunOpts } from './runner.js';
import { parseDeliver, type DeliverOutcome } from './deliver.js';
import {
  askPrompt, designReviewPrompt, gatekeeperPrompt, implementerPrompt, integratorPrompt, knowledgeDraftPrompt, plannerPrompt, proposerPrompt,
  pmPrompt, reviewerPrompt, scoutPrompt,
  type HarnessProfileSpec, type HarnessTaskSpec,
} from './prompts.js';
import { spawnMetaOf, type SpawnMeta } from './spawn.js';
import { isRetryableRunError } from './retry.js';
import { integrationVerdictDocSchema, reviewVerdictDocSchema } from '../../shared/schemas/llm.js';
import type { ImplementerResult, IntegratorResult, IntegrationVerdict, PlannerResult, ReviewerResult } from './adapter.js';

export const IMPL_TIMEOUT_MS = 30 * 60_000;
export const REVIEW_TIMEOUT_MS = 6 * 60_000;
export const PLANNER_TIMEOUT_MS = 10 * 60_000;
export const INTEGRATE_TIMEOUT_MS = 30 * 60_000; // 整合=带工具解冲突+双测试基线，与施工同量级
export const AGENT_NONE_TIMEOUT_MS = 10 * 60_000; // 手搭管线 Agent 节点：不带工具，同规划量级
export const AGENT_READ_TIMEOUT_MS = 20 * 60_000; // 只读：要在工作区里翻文件

/** 执行原语：给 prompt 拿最终文本 + usage（+留尸）。所有执行器共用一枚（runner.ts 内部按 profile.harness 选 CLI）。 */
export type RoleRun = (
  prompt: string,
  opts: RunOpts & { timeoutMs: number },
) => Promise<{ text: string; usage: { input: number; output: number }; spawn?: SpawnMeta }>;
// attachFiles：可选附件（M13b 设计闸截图送审）——pi 轨附件走文本（@file），图片附件不会送进模型（能看图的 zcode 轨已退役）。

/** 执行原语注册表 + 全局默认；卡级 HarnessProfileSpec.harness 可逐调用覆盖 */
export interface RoleRunnerSet {
  pi: RoleRun;
}

/** 可用的执行器：pi 与 DeepSeek Harness（dsh）。zcode 轨已退役（2026-12-20 删除）。 */
export type HarnessKind = 'pi' | 'deepseek-harness';

const HARNESS_NAMES: readonly string[] = ['pi', 'deepseek-harness'];

function pickRun(runs: RoleRunnerSet, defaultKind: HarnessKind, profile: HarnessProfileSpec): RoleRun {
  const kind = profile.harness ?? defaultKind;
  // 配置错在这里炸人话（卡声明了没有的执行器），不落入工位降级语义；具体走哪个 CLI 由 runner.ts 按 profile.harness 分派
  if (!HARNESS_NAMES.includes(kind)) {
    throw new Error(`工位卡声明 harness=${kind}，没有这个执行器（可用：${HARNESS_NAMES.join('、')}）`);
  }
  return runs.pi;
}

function makePicker(runs: RoleRunnerSet, defaultKind: HarnessKind) {
  // 运行上限的重试（limits.maxRetries）：可重试的失败（判定见 retry.ts）自动重跑，最多那么多次；缺省 0＝不重试。
  // 耗尽时在错误信息后注明——工位层的降级结果、停下等人的原因里都看得见「重试耗尽」。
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

/** 执行器「该叫人」的停法：预算耗尽（limits.maxCredits），或自动重试已用完（limits.maxRetries，makePicker 在耗尽时打上 retries）。
 *  规划、侦察、PM 这三个工位对普通失败有既定的降级（无规划直进、空简报、pass 放行）——那是给打嗝用的；
 *  保险丝跳了不能再悄悄降级往下走，所以把原因带回去，由工位层停下等人。 */
function haltOf(err: unknown): string | undefined {
  const e = err as (NodeJS.ErrnoException & { retries?: number }) | null | undefined;
  if (e?.code !== 'BUDGET_EXCEEDED' && e?.retries === undefined) return undefined;
  return String((err as Error)?.message || err).slice(0, 400);
}
const withHalt = (err: unknown) => (haltOf(err) ? { halt: haltOf(err) } : {});

/** 从模型输出里取首个「可解析且含语义键」的 JSON 对象。
 *  打回教训（2026-11-13）：贪心 `\{[\s\S]*\}` 遇「判定 JSON 后还跟别的 JSON 块」会拼出双文档串，
 *  JSON.parse 抛 Unexpected non-whitespace character after JSON → 好评审被误判打回。
 *  逐块扫（括号配平+字符串感知），解析失败或不含语义键就试下一块。 */
function firstJsonObjectWithKeys(text: string, keys: readonly string[]): Record<string, unknown> | null {
  let start = -1, depth = 0, inStr = false, esc = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (start === -1) {
      if (ch === '{') { start = i; depth = 1; inStr = false; esc = false; }
      continue;
    }
    if (esc) { esc = false; continue; }
    if (ch === '\\') { esc = true; continue; }
    if (ch === '"') { inStr = !inStr; continue; }
    if (inStr) continue;
    if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) {
      let j: unknown;
      try { j = JSON.parse(text.slice(start, i + 1)); } catch { j = undefined; }
      if (j && typeof j === 'object' && keys.some(k => k in (j as Record<string, unknown>))) return j as Record<string, unknown>;
      start = -1; // 本块不是想要的，继续扫下一顶层块
    }
  }
  return null;
}

/** 评审判定解析（reviewer/designer 共用，没有可解析的布尔结论就不出业务判定）。
 *  判定书的形状在仓库根 shared/schemas/llm.ts（Zod schema）。 */
function parseVerdict(text: string): { passed: boolean; comments: string; score?: number } | null {
  const found = firstJsonObjectWithKeys(text, ['passed']);
  if (!found) return null;
  const parsed = reviewVerdictDocSchema.safeParse(found);
  if (!parsed.success) return null; // passed 不是布尔：不出业务判定
  const scoreNum = typeof parsed.data.score === 'number' && Number.isFinite(parsed.data.score)
    ? Math.max(1, Math.min(5, parsed.data.score)) : undefined; // Slice 3.5：评审分 1-5
  return { passed: parsed.data.passed, comments: String(parsed.data.comments ?? '').slice(0, 4000), ...(scoreNum !== undefined ? { score: scoreNum } : {}) };
}

/** 整合判定书解析（降级语义=不可解析/缺字段/字段不实在→escalate，禁静默并集的解析层铁闸）：
 *  strategy 只认 union/pick/escalate；union/pick 必须带实义的两边意图+安全性论证+验证结果，缺一即判 escalate。 */
export function parseIntegrationVerdict(text: string): IntegrationVerdict {
  const degrade = (why: string): IntegrationVerdict => ({
    strategy: 'escalate',
    intents: { base: '（判定书不可信，意图未建立）', branch: '（判定书不可信，意图未建立）' },
    safety: `整合判定书不可解析，保守升级人审（禁静默并集）：${why}`,
    verification: '未验证（判定书未产出可信验证结果）',
  });
  const found = firstJsonObjectWithKeys(text, ['strategy']);
  if (!found) return degrade(`输出里找不到含 strategy 的 JSON 对象（前 300 字）：${text.slice(0, 300)}`);
  // 字段读成形走 shared 的 schema（类型不对的当没给）；降级与否仍由下面的规则判
  const parsed = integrationVerdictDocSchema.parse(found);
  const strategy = parsed.strategy === 'union' || parsed.strategy === 'pick' ? parsed.strategy : 'escalate';
  const base = parsed.intents?.base ?? '';
  const branch = parsed.intents?.branch ?? '';
  const safety = parsed.safety ?? '';
  const verification = parsed.verification ?? '';
  const resolution = parsed.resolution || undefined;
  if (strategy === 'escalate') {
    // 模型自己判打架：意图/论证有则透传，缺则补占位但保持 escalate 语义
    return { strategy, intents: { base: base || '（未陈述）', branch: branch || '（未陈述）' }, safety: safety || '意图打架，升级人审（禁静默并集）', verification: verification || '无需并集验证（未落解）' };
  }
  // union/pick 的硬门槛：两边意图+逐条论证+验证结果三样齐备才算数，缺一=不可信=escalate
  if (!base.trim() || !branch.trim() || !safety.trim() || !verification.trim()) {
    return degrade(`判定书声明 ${strategy} 但 intents/safety/verification 有空缺（union/pick 必须三样齐备才算数）`);
  }
  return { strategy, intents: { base, branch }, safety, verification, ...(resolution ? { resolution } : {}) };
}

export interface ProposalDraft {
  title: string;
  acceptanceCriteria: string;
  rationale?: string;
}

/** 组装 12 角色函数集（执行器中立）。 */
export function makeRoles(runs: RoleRunnerSet, defaultKind: HarnessKind): Roles {
  const run = makePicker(runs, defaultKind);  const core = {
    async implementer(params: {
      task: HarnessTaskSpec;
      profile: HarnessProfileSpec;
      worktreePath: string;
      feedback?: string | null;
      plan?: string | null;
    }): Promise<ImplementerResult> {
      const { task, profile, worktreePath, feedback, plan } = params;
      try {
        const r = await run(implementerPrompt(task, profile, feedback ?? null, plan?.trim() ? plan : null), {
          cwd: worktreePath,
          timeoutMs: IMPL_TIMEOUT_MS,
          profile,
        });
        return { finished: r.text.trim().length > 0, summary: r.text.slice(0, 4000), usage: r.usage, spawn: r.spawn };
      } catch (err) {
        return { finished: false, summary: String((err as Error)?.message || err).slice(0, 2000), usage: usageOf(err), spawn: spawnMetaOf(err) };
      }
    },

    async reviewer(params: {
      task: HarnessTaskSpec;
      profile: HarnessProfileSpec;
      diff: string;
    }): Promise<ReviewerResult> {
      const { task, profile, diff } = params;
      try {
        const r = await run(reviewerPrompt(task, profile, diff), {
          cwd: tmpdir(),
          timeoutMs: REVIEW_TIMEOUT_MS,
          profile,
          bare: true,
        });
        const verdict = parseVerdict(r.text);
        if (!verdict) {
          return { passed: null, comments: `评审输出不可解析（前 500 字）：${r.text.slice(0, 500)}`, usage: r.usage, spawn: r.spawn };
        }
        return { ...verdict, usage: r.usage, spawn: r.spawn };
      } catch (err) {
        return { passed: null, comments: String((err as Error)?.message || err).slice(0, 2000), retryable: (err as NodeJS.ErrnoException)?.code === 'ETIMEDOUT', usage: usageOf(err), spawn: spawnMetaOf(err) };
      }
    },

    /** 手搭管线 Agent 节点（2026-12-04）：按节点的工作方式执行，最后一条消息是交付块。
     *  执行器没跑完（超时/供应商故障）交回引擎，由它停下等人（用户不要无限循环）；节点上配了运行上限的重试次数
     *  （limits.maxRetries）时，可重试的失败由 makePicker 先自动重跑那么多次，耗尽才回到这里。 */
    async agentNode(params: { prompt: string; profile: HarnessProfileSpec; cwd: string; access: 'none' | 'read' | 'write'; mcp?: McpRun }): Promise<{ outcome: DeliverOutcome; usage: { input: number; output: number }; spawn?: SpawnMeta }> {
      const { prompt, profile, cwd, access, mcp } = params;
      try {
        const r = await run(prompt, {
          cwd,
          timeoutMs: access === 'none' ? AGENT_NONE_TIMEOUT_MS : access === 'read' ? AGENT_READ_TIMEOUT_MS : IMPL_TIMEOUT_MS,
          profile, bare: access === 'none', tools: access, mcp,
        });
        return { outcome: parseDeliver(r.text), usage: r.usage, spawn: r.spawn };
      } catch (err) {
        return { outcome: { kind: 'failed', reason: String((err as Error)?.message || err).slice(0, 600) }, usage: usageOf(err), spawn: spawnMetaOf(err) };
      }
    },
    /** 整合工位（2026-11-13 碰撞案）：带工具在 worktree 里解冲突+双测试基线，产判定书。
 *  降级=escalate 判定书（不可解析/缺字段禁静默并集，宁升勿并）。 */
    async integrator(params: {
      task: HarnessTaskSpec;
      profile: HarnessProfileSpec;
      worktreePath: string;
      conflictDetail: string;
      diff: string;
      branches: { base: string; branch: string };
    }): Promise<IntegratorResult> {
      const { task, profile, worktreePath, conflictDetail, diff, branches } = params;
      try {
        const r = await run(integratorPrompt(task, profile, conflictDetail, diff, branches), {
          cwd: worktreePath,
          timeoutMs: INTEGRATE_TIMEOUT_MS,
          profile,
        });
        return { verdict: parseIntegrationVerdict(r.text), usage: r.usage, spawn: r.spawn };
      } catch (err) {
        return {
          verdict: parseIntegrationVerdict(`（整合调用失败）${String((err as Error)?.message || err).slice(0, 300)}`),
          usage: usageOf(err),
          spawn: spawnMetaOf(err),
        };
      }
    },

    /** 设计评审闸（M13）：bare 纯推理审 diff 三维度；不可解析=无结论（同 reviewer 语义）。
     *  M13b：screenshotPath 存在时随请求附上（pi 轨只收文本附件，图片不会送进模型）。 */
    async designer(params: {
      task: HarnessTaskSpec;
      profile: HarnessProfileSpec;
      diff: string;
      screenshotPath?: string;
    }): Promise<ReviewerResult> {
      const { task, profile, diff, screenshotPath } = params;
      try {
        const r = await run(designReviewPrompt(task, profile, diff, screenshotPath), {
          cwd: tmpdir(),
          timeoutMs: REVIEW_TIMEOUT_MS,
          profile,
          bare: true,
          ...(screenshotPath ? { attachFiles: [screenshotPath] } : {}),
        });
        const verdict = parseVerdict(r.text);
        if (!verdict) {
          return { passed: null, comments: `设计评审输出不可解析（前 500 字）：${r.text.slice(0, 500)}`, usage: r.usage, spawn: r.spawn };
        }
        return { ...verdict, usage: r.usage, spawn: r.spawn };
      } catch (err) {
        return { passed: null, comments: String((err as Error)?.message || err).slice(0, 2000), retryable: (err as NodeJS.ErrnoException)?.code === 'ETIMEDOUT', usage: usageOf(err), spawn: spawnMetaOf(err) };
      }
    },

    async planner(params: {
      task: HarnessTaskSpec;
      profile: HarnessProfileSpec;
      scoutBrief?: string;
      knowledgeBrief?: string; // M8b：项目知识摘要（KNOWLEDGE/ 相关条目）
      mcp?: McpRun;
    }): Promise<PlannerResult> {
      const { task, profile, scoutBrief, knowledgeBrief } = params;
      const mcp = (profile.harness ?? defaultKind) === 'pi' && params.mcp?.tools.length ? params.mcp : undefined;
      try {
        const r = await run(plannerPrompt(task, profile, scoutBrief, knowledgeBrief, Boolean(mcp)), {
          cwd: tmpdir(),
          timeoutMs: PLANNER_TIMEOUT_MS,
          profile,
          bare: true,
          mcp,
        });
        return { plan: r.text.trim().slice(0, 8000), usage: r.usage, spawn: r.spawn };
      } catch (err) {
        return { plan: '', usage: usageOf(err), spawn: spawnMetaOf(err), ...withHalt(err) };
      }
    },

    /** 侦察段（军团化 M1.5）：scout 卡在主仓实地看结构，产简报喂规划者。
     *  带 tools（非 bare）——侦察就是要实地读文件；失败=空简报降级不阻塞规划。 */
    async scout(params: {
      task: HarnessTaskSpec;
      profile: HarnessProfileSpec;
      repoRoot: string;
    }): Promise<{ brief: string; usage: { input: number; output: number }; halt?: string }> {
      const { task, profile, repoRoot } = params;
      try {
        const r = await run(scoutPrompt(task, profile), {
          cwd: repoRoot,
          timeoutMs: PLANNER_TIMEOUT_MS,
          profile,
        });
        return { brief: r.text.trim().slice(0, 4000), usage: r.usage };
      } catch (err) {
        return { brief: '', usage: usageOf(err), ...withHalt(err) };
      }
    },

    /** PM 初审+拆单（军团化 M2）：纯推理 bare 模式；输出不可解析=pass 放行（PM 打嗝不卡管线）。
     *  Slice 3a：workflows 清单注入——PM 按任务内容选管线（白名单校验，非法/缺省=不选走默认）。
     *  阵列分诊（2026-11-17）：fit=routed（例行走线，缺省/非法都归此）/novel（清单内无适配，
     *  需阵列组装）——novel 只在清单已注入时才认（legacy 形态无清单即无分诊），
     *  且此时 workflow 强制清空：novel 单不硬塞现成管线。 */
    async pm(params: {
      task: HarnessTaskSpec;
      profile: HarnessProfileSpec;
      knowledgeBrief?: string; // M8b：拆单喂项目知识
      workflows?: { file: string; name: string; description: string }[]; // Slice 3a：可选管线清单
    }): Promise<{ decision: { action: 'pass' | 'split' | 'reject'; fit: 'routed' | 'novel'; reason: string; subtasks: { title: string; acceptanceCriteria: string }[]; workflow?: string }; usage: { input: number; output: number }; halt?: string }> {
      const { task, profile, knowledgeBrief, workflows } = params;
      const degrade = (why: string, err?: unknown) => ({ decision: { action: 'pass' as const, fit: 'routed' as const, reason: why, subtasks: [] as { title: string; acceptanceCriteria: string }[] }, usage: usageOf(err), ...withHalt(err) });
      try {
        const r = await run(pmPrompt(task, profile, knowledgeBrief, workflows), {
          cwd: tmpdir(),
          timeoutMs: REVIEW_TIMEOUT_MS,
          profile,
          bare: true,
        });
        const p = firstJsonObjectWithKeys(r.text, ['action', 'subtasks']) as { action?: unknown; fit?: unknown; reason?: unknown; subtasks?: unknown; workflow?: unknown } | null;
        if (!p) return degrade(`PM 输出不可解析（前 200 字）：${r.text.slice(0, 200)}`);
        const action = p.action === 'split' || p.action === 'reject' ? p.action : 'pass';
        // 阵列分诊：novel 只在清单已注入时才认；novel 时 workflow 强制不携带（白名单校验照旧，只对 routed 生效）
        const fit = p.fit === 'novel' && (workflows ?? []).length > 0 ? 'novel' as const : 'routed' as const;
        const workflow = fit === 'routed' && typeof p.workflow === 'string' && (workflows ?? []).some(w => w.file === p.workflow) ? p.workflow : undefined;
        const subtasks = Array.isArray(p.subtasks)
          ? (p.subtasks as any[])
              .filter(st => typeof st?.title === 'string' && typeof st?.acceptanceCriteria === 'string' && st.title.trim() && st.acceptanceCriteria.trim())
              .map(st => ({ title: String(st.title).slice(0, 200), acceptanceCriteria: String(st.acceptanceCriteria).slice(0, 4000) }))
          : [];
        if (action === 'split' && subtasks.length === 0) return degrade('PM 判 split 但子单列表为空，按 pass 放行');
        return { decision: { action, fit, reason: String(p.reason ?? '').slice(0, 1000), subtasks, ...(workflow ? { workflow } : {}) }, usage: r.usage };
      } catch (err) {
        return degrade(`PM 调用失败，按 pass 放行：${String((err as Error)?.message || err).slice(0, 200)}`, err);
      }
    },

    /** 选卡直接问（M12 泛化，原 PM 答询）：问谁带谁的上下文；失败=降级提示语不装死 */
    async askCard(params: {
      question: string;
      context: string;
      profile: HarnessProfileSpec;
    }): Promise<{ answer: string; usage: { input: number; output: number } }> {
      const { question, context, profile } = params;
      try {
        const r = await run(askPrompt(question, context, profile), { cwd: tmpdir(), timeoutMs: REVIEW_TIMEOUT_MS, profile, bare: true });
        return { answer: r.text.trim().slice(0, 2000), usage: r.usage };
      } catch (err) {
        return { answer: `答询失败（${String((err as Error)?.message || err).slice(0, 150)}）——材料原文：\n${context.slice(0, 1500)}`, usage: usageOf(err) };
      }
    },

    /** 知识条目起草（M8c）：bare 纯推理；失败/无新知识=空结果（上层提示手编） */
    async knowledgeDraft(params: {
      task: HarnessTaskSpec;
      material: string;
      profile: HarnessProfileSpec;
    }): Promise<{ draft: { file: 'decisions' | 'pitfalls' | 'conventions' | ''; scope: 'project' | 'global' | 'agent'; title: string; body: string }; usage: { input: number; output: number } }> {
      const { task, material, profile } = params;
      const empty = { draft: { file: '' as const, scope: 'project' as const, title: '', body: '' }, usage: { input: 0, output: 0 } };
      try {
        const r = await run(knowledgeDraftPrompt(task, material), { cwd: tmpdir(), timeoutMs: REVIEW_TIMEOUT_MS, profile, bare: true });
        const p = firstJsonObjectWithKeys(r.text, ['file', 'title']) as { file?: unknown; scope?: unknown; title?: unknown; body?: unknown } | null;
        if (!p) return empty;
        const file = p.file === 'decisions' || p.file === 'pitfalls' || p.file === 'conventions' ? p.file : '';
        const scope = p.scope === 'global' ? 'global' as const : p.scope === 'agent' ? 'agent' as const : 'project' as const; // Slice 5-β：模型判语义分双层
        if (!file || typeof p.title !== 'string' || !p.title.trim() || typeof p.body !== 'string' || !p.body.trim()) return empty;
        return { draft: { file, scope, title: p.title.slice(0, 60), body: p.body.slice(0, 2000) }, usage: r.usage };
      } catch (err) {
        return { ...empty, usage: usageOf(err) };
      }
    },

    // —— 自主循环（M10）：提出者×YAGNI 评审者，bare 纯推理 ——

    /** 提出者：降级=空提案（打嗝不空转） */
    async proposer(params: {
      pack: Parameters<typeof proposerPrompt>[0];
      profile: HarnessProfileSpec;
    }): Promise<{ proposals: ProposalDraft[]; usage: { input: number; output: number } }> {
      const { pack, profile } = params;
      try {
        const r = await run(proposerPrompt(pack, profile), { cwd: tmpdir(), timeoutMs: PLANNER_TIMEOUT_MS, profile, bare: true });
        const p = firstJsonObjectWithKeys(r.text, ['proposals']) as { proposals?: unknown } | null;
        if (!p) return { proposals: [], usage: r.usage };
        const out: ProposalDraft[] = [];
        if (Array.isArray(p.proposals)) {
          for (const it of p.proposals as any[]) {
            if (typeof it?.title === 'string' && it.title.trim() && typeof it?.acceptanceCriteria === 'string' && it.acceptanceCriteria.trim()) {
              out.push({ title: it.title.slice(0, 200), acceptanceCriteria: it.acceptanceCriteria.slice(0, 4000), rationale: typeof it.rationale === 'string' ? it.rationale.slice(0, 300) : undefined });
            }
          }
        }
        return { proposals: out.slice(0, 3), usage: r.usage };
      } catch (err) {
        return { proposals: [], usage: usageOf(err) };
      }
    },

    /** YAGNI 评审者：降级=reject（保守侧，宁毙勿放） */
    async gatekeeper(params: {
      pack: Parameters<typeof gatekeeperPrompt>[0];
      profile: HarnessProfileSpec;
    }): Promise<{ verdict: 'pass' | 'reject'; reason: string; usage: { input: number; output: number } }> {
      const { pack, profile } = params;
      try {
        const r = await run(gatekeeperPrompt(pack, profile), { cwd: tmpdir(), timeoutMs: REVIEW_TIMEOUT_MS, profile, bare: true });
        const p = firstJsonObjectWithKeys(r.text, ['verdict']) as { verdict?: unknown; reason?: unknown } | null;
        if (!p) return { verdict: 'reject', reason: '评审输出不可解析（保守侧拒绝）', usage: r.usage };
        return {
          verdict: p.verdict === 'pass' ? 'pass' : 'reject',
          reason: String(p.reason ?? '').slice(0, 500),
          usage: r.usage,
        };
      } catch (err) {
        return { verdict: 'reject', reason: `评审调用失败（保守侧拒绝）：${String((err as Error).message).slice(0, 150)}`, usage: usageOf(err) };
      }
    },
  };
  // 配置错硬穿：每个角色调用前在降级 try 之外预解析执行器——
  // 路由失败（如卡声明了没有的执行器）炸出人话，不落入工位降级语义。
  const hardened = {} as Roles;
  for (const key of Object.keys(core) as Array<keyof Roles>) {
    const fn = (core as unknown as Record<string, (p: { profile: HarnessProfileSpec }) => Promise<unknown>>)[key];
    (hardened as unknown as Record<string, unknown>)[key] = async (params: { profile: HarnessProfileSpec }) => {
      // 评审角色有单独的「没有结论」返回，不把执行配置错交给引擎外层无限重跑。
      if (key !== 'reviewer' && key !== 'designer') pickRun(runs, defaultKind, params.profile);
      return fn(params);
    };
  }
  return hardened;
}

/** 12 工位角色集形状（显式契约；makeRoles 产出，adapter 复用为 HarnessAdapter） */
export interface Roles {
  implementer(params: { task: HarnessTaskSpec; profile: HarnessProfileSpec; worktreePath: string; feedback?: string | null; plan?: string | null }): Promise<ImplementerResult>;
  integrator(params: { task: HarnessTaskSpec; profile: HarnessProfileSpec; worktreePath: string; conflictDetail: string; diff: string; branches: { base: string; branch: string } }): Promise<IntegratorResult>;
  reviewer(params: { task: HarnessTaskSpec; profile: HarnessProfileSpec; diff: string }): Promise<ReviewerResult>;
  designer(params: { task: HarnessTaskSpec; profile: HarnessProfileSpec; diff: string; screenshotPath?: string }): Promise<ReviewerResult>;
  planner(params: { task: HarnessTaskSpec; profile: HarnessProfileSpec; scoutBrief?: string; knowledgeBrief?: string; mcp?: McpRun }): Promise<PlannerResult>;
  scout(params: { task: HarnessTaskSpec; profile: HarnessProfileSpec; repoRoot: string }): Promise<{ brief: string; usage: { input: number; output: number }; halt?: string }>;
  /** 手搭管线 Agent 节点：执行一次，返回交付结果（deliver/ask/missing/failed 四种） */
  agentNode(params: { prompt: string; profile: HarnessProfileSpec; cwd: string; access: 'none' | 'read' | 'write'; mcp?: McpRun }): Promise<{ outcome: DeliverOutcome; usage: { input: number; output: number }; spawn?: SpawnMeta }>;
  pm(params: { task: HarnessTaskSpec; profile: HarnessProfileSpec; knowledgeBrief?: string; workflows?: { file: string; name: string; description: string }[] }): Promise<{ decision: { action: 'pass' | 'split' | 'reject'; fit: 'routed' | 'novel'; reason: string; subtasks: { title: string; acceptanceCriteria: string }[]; workflow?: string }; usage: { input: number; output: number }; halt?: string }>;
  askCard(params: { question: string; context: string; profile: HarnessProfileSpec }): Promise<{ answer: string; usage: { input: number; output: number } }>;
  knowledgeDraft(params: { task: HarnessTaskSpec; material: string; profile: HarnessProfileSpec }): Promise<{ draft: { file: 'decisions' | 'pitfalls' | 'conventions' | ''; scope: 'project' | 'global' | 'agent'; title: string; body: string }; usage: { input: number; output: number } }>;
  proposer(params: { pack: Parameters<typeof proposerPrompt>[0]; profile: HarnessProfileSpec }): Promise<{ proposals: ProposalDraft[]; usage: { input: number; output: number } }>;
  gatekeeper(params: { pack: Parameters<typeof gatekeeperPrompt>[0]; profile: HarnessProfileSpec }): Promise<{ verdict: 'pass' | 'reject'; reason: string; usage: { input: number; output: number } }>;
}

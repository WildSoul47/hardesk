// 运行上限（limits）：规则本身、卡片与手搭节点两处的接线、入口校验、自动重试。
// 预算「到了就停」的进程层在 exec-watched.test.ts；真实 Pi 上的保险丝与重试在 pipeline-pi.test.ts。
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { limitsOf, limitsProblems, limitsProblemsOf, readLimits } from '../../shared/schemas/limits.js';
import { agentPropsSchema, runLimitsSchema } from '../../shared/schemas/agent.js';
import { AGENT_NODE, agentSpecOf, collectWorkflowIssues, type WorkflowDoc } from '../workflow.js';
import type { AgentInline } from '../../shared/schemas/agentDef.js';
import { isRetryableRunError, retryableRunError } from '../harness/retry.js';
import { makeRoles, type RoleRunnerSet } from '../harness/roles.js';
import { harnessProfileOf, resolveSlot } from '../engine.js';
import { resolveCfg } from '../config.js';
import { writeTestProject } from './project-fixture.js';
import { shutdownPool } from '../db/pg.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
afterAll(async () => { await shutdownPool(); });

describe('运行上限的规则（limits.ts，不依赖 zod）', () => {
  it('校验：不写的不管；写了就须是对象，两项各认各的范围，不认识的键点名', () => {
    expect(limitsProblems({})).toEqual([]);
    expect(limitsProblems({ maxCredits: 1000, maxRetries: 0 })).toEqual([]);
    expect(limitsProblems(5)).toEqual(['须为对象 { maxCredits?, maxRetries? }']);
    expect(limitsProblems([])).toEqual(['须为对象 { maxCredits?, maxRetries? }']);
    expect(limitsProblems({ maxCredits: 0 })).toEqual(['maxCredits 须为大于 0 的整数']);
    expect(limitsProblems({ maxCredits: 2.5 })).toEqual(['maxCredits 须为大于 0 的整数']);
    expect(limitsProblems({ maxCredits: '1000' })).toEqual(['maxCredits 须为大于 0 的整数']);
    expect(limitsProblems({ maxRetries: 11 })).toEqual(['maxRetries 须为 0–10 的整数']);
    expect(limitsProblems({ maxRetries: -1 })).toEqual(['maxRetries 须为 0–10 的整数']);
    expect(limitsProblems({ maxCredit: 1000 })).toEqual(['不认识的键：maxCredit（只认 maxCredits、maxRetries）']);
    expect(limitsProblems({ maxCredits: 0, maxRetries: -1 })).toHaveLength(2); // 一次列全
  });

  it('读成形：合法的项才带出来；一项都没有＝undefined（＝不限）', () => {
    expect(readLimits({ maxCredits: 1000, maxRetries: 2 })).toEqual({ maxCredits: 1000, maxRetries: 2 });
    expect(readLimits({ maxCredits: 0 })).toBeUndefined();
    expect(readLimits({})).toBeUndefined();
    expect(readLimits(null)).toBeUndefined();
  });

  it('实际生效的那一份：聚成一项的 limits 优先；卡编辑器早期写的平铺 maxCredits / maxRetries 照样认', () => {
    expect(limitsOf({ limits: { maxCredits: 5 } })).toEqual({ maxCredits: 5 });
    expect(limitsOf({ maxCredits: 30000 })).toEqual({ maxCredits: 30000 });
    expect(limitsOf({ maxCredits: 1, maxRetries: 2 })).toEqual({ maxCredits: 1, maxRetries: 2 });
    expect(limitsOf({ limits: { maxCredits: 5 }, maxCredits: 30000 })).toEqual({ maxCredits: 5 }); // 两种写法并存认新的
    expect(limitsOf({})).toBeUndefined();
    expect(limitsOf(null)).toBeUndefined();
  });

  it('写法有没有问题：两种写法都查；写法没错只是值读不出的（如没写）不算问题', () => {
    expect(limitsProblemsOf({ limits: { maxCredits: 0 } })).toEqual(['maxCredits 须为大于 0 的整数']);
    expect(limitsProblemsOf({ maxRetries: -1 })).toEqual(['maxRetries 须为 0–10 的整数']);
    expect(limitsProblemsOf({ maxCredits: 30000 })).toEqual([]);
    expect(limitsProblemsOf(undefined)).toEqual([]);
  });

  it('卡这一侧的 Zod 入口与那份不依赖 zod 的规则是同一份：什么合法、什么不合法两边判定一致，报错按路径点名', () => {
    for (const raw of [{}, { maxCredits: 1000 }, { maxCredits: 0 }, { maxRetries: 2 }, { maxRetries: -1 }, { maxRetries: 11 }, 'lots', null, [], { maxCredit: 1 }, { maxCredits: 2.5 }]) {
      expect(runLimitsSchema.safeParse(raw).success, JSON.stringify(raw)).toBe(limitsProblems(raw).length === 0);
    }
    expect(runLimitsSchema.safeParse({ maxCredits: 0, maxRetries: 20 }).error?.issues.map((i: { path: PropertyKey[]; message: string }) => [i.path.join('.'), i.message]))
      .toEqual([['maxCredits', '须为大于 0 的整数'], ['maxRetries', '须为 0–10 的整数']]);
    expect(agentPropsSchema.parse({ thinking: 'low', limits: { maxRetries: 2 }, anything: 1 })).toEqual({ thinking: 'low', limits: { maxRetries: 2 }, anything: 1 });
  });
});

const nodeDoc = (limits: unknown): WorkflowDoc => ({
  name: '线',
  nodes: [{ name: '写手', type: AGENT_NODE, typeVersion: 1, position: [0, 0],
    parameters: { instruction: '写', delivers: [{ name: '稿', kind: 'doc' }], agent: { type: 'inline', name: '写手',
      model: { id: 'glm-5.4' }, harness: 'pi', mode: 'ask', ...(limits === undefined ? {} : { limits }) } } }],
  connections: {},
} as unknown as WorkflowDoc);

describe('手搭管线的 Agent 节点：limits 归 Agent 定义（parameters.agent.limits）', () => {
  it('读得出；不写＝不带；写坏了点名到那一项（不带着假上限往下走，也不静默丢弃）', () => {
    const limitsOfNode = (limits: unknown) => (agentSpecOf(nodeDoc(limits).nodes[0]!).agent as AgentInline).limits;
    expect(limitsOfNode({ maxCredits: 1000, maxRetries: 2 })).toEqual({ maxCredits: 1000, maxRetries: 2 });
    expect(limitsOfNode(undefined)).toEqual({});
    // 写坏：Agent 读不出（ref 为 null），人话点名到那一项；流程合同把它报在节点上
    const broken = agentSpecOf(nodeDoc({ maxCredits: 0 }).nodes[0]!);
    expect(broken.agent).toBeNull();
    expect(broken.agentProblems).toEqual(['parameters.agent.limits maxCredits 须为大于 0 的整数']);
    expect(agentSpecOf(nodeDoc('lots').nodes[0]!).agentProblems).toEqual(['parameters.agent.limits 须为对象 { maxCredits?, maxRetries? }']);
    expect(collectWorkflowIssues(nodeDoc({ maxCredits: 0 }))).toEqual([expect.stringContaining('parameters.agent.limits maxCredits 须为大于 0 的整数')]);
    expect(collectWorkflowIssues(nodeDoc({ maxCredits: 1000 }))).toEqual([]);
  });
});

describe('卡片：props.limits 接到执行器档案', () => {
  const repoWith = (props: Record<string, unknown>) => {
    const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-limits-'));
    dirs.push(repo);
    execFileSync('git', ['init', '-b', 'master'], { cwd: repo, stdio: 'pipe' });
    // 没有内置供应商：resolveCfg 校验 modelRef 绑定，配置须自带供应商（夹具供应商里有 glm-5.4）
    writeTestProject(repo, { agents: [{ slug: 'pm', name: 'PM', role: 'pm', modelRef: 'glm-5.4', props }] });
    return repo;
  };

  it('配置保存的全链校验：写错了喊人话并点名；聚成一项的在形状层就拦下（按位置），平铺的旧写法按卡名点名', async () => {
    await expect(resolveCfg(repoWith({ limits: { maxCredits: 0 } }))).rejects.toThrow('agents[0].props.limits.maxCredits 须为大于 0 的整数');
    await expect(resolveCfg(repoWith({ maxRetries: -1 }))).rejects.toThrow('agents.pm.props maxRetries 须为 0–10 的整数');
  });

  it('解析工位卡时带上；两种写法都认；没写就不带', async () => {
    const a = await resolveCfg(repoWith({ limits: { maxCredits: 50000, maxRetries: 2 } }));
    expect((await resolveSlot(a.db, 'pm')).limits).toEqual({ maxCredits: 50000, maxRetries: 2 });
    const b = await resolveCfg(repoWith({ maxCredits: 30000 }));
    const slot = await resolveSlot(b.db, 'pm');
    expect(slot.limits).toEqual({ maxCredits: 30000 });
    expect(harnessProfileOf(slot)).toMatchObject({ limits: { maxCredits: 30000 } });
    const c = await resolveCfg(repoWith({ thinking: 'low' }));
    const plain = await resolveSlot(c.db, 'pm');
    expect(plain.limits).toBeUndefined();
    expect('limits' in harnessProfileOf(plain)).toBe(false);
  });
});

const stop = (message: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(message), { code: 'PI_STOP_REASON', ...extra });

describe('自动重试（limits.maxRetries）', () => {
  it('可重试的判定：按错误码；401/402 不重试；预算耗尽与配置错误不重试；认不出的当可重试', () => {
    expect(retryableRunError(Object.assign(new Error('超时'), { code: 'ETIMEDOUT' }))).toBe(true);
    expect(retryableRunError(stop('…：HTTP 429'))).toBe(true);
    expect(retryableRunError(stop('…：HTTP 500'))).toBe(true);
    expect(retryableRunError(stop('…：HTTP 402'))).toBe(false);
    expect(retryableRunError(stop('…：invalid api key'))).toBe(false);
    expect(retryableRunError(Object.assign(new Error('流里没有文本'), { code: 'PI_NO_ASSISTANT_TEXT' }))).toBe(true);
    expect(retryableRunError(Object.assign(new Error('预算耗尽'), { code: 'BUDGET_EXCEEDED' }))).toBe(false);
    expect(retryableRunError(Object.assign(new Error('模型没绑供应商'), { code: 'PI_CONFIG' }))).toBe(false);
    expect(retryableRunError(new Error('进程异常退出'))).toBeNull();
    expect(isRetryableRunError(new Error('进程异常退出'))).toBe(true);
    expect(isRetryableRunError(null)).toBe(true);
  });

  const deliver = '```hardesk-deliver\n{"summary": "好了", "artifacts": [{"name": "稿", "content": "正文"}]}\n```';
  /** 前 failures 次抛 given，之后交付；记录每次收到的档案 */
  function flaky(failures: number, given: () => Error, usage: { input: number; output: number } = { input: 0, output: 0 }) {
    const seen: { limits?: unknown }[] = [];
    let calls = 0;
    const runs: RoleRunnerSet = { pi: async (_prompt, opts) => {
      seen.push({ limits: opts.profile.limits });
      calls += 1;
      if (calls <= failures) throw Object.assign(given(), { usage });
      return { text: deliver, usage: { input: 10, output: 5 } };
    } };
    return { roles: makeRoles(runs, 'pi'), seen, calls: () => calls };
  }
  const run = (roles: ReturnType<typeof makeRoles>, limits?: { maxCredits?: number; maxRetries?: number }) =>
    roles.agentNode({ prompt: '写', cwd: tmpdir(), tools: 'none', profile: { name: '写手', role: 'agent', domain: 'general', modelRef: 'm', ...(limits ? { limits } : {}) } });

  it('不写＝不自动重试：没跑完一次就交回（现有行为不变）', async () => {
    const f = flaky(9, () => stop('模型调用未完成'));
    const r = await run(f.roles);
    expect(f.calls()).toBe(1);
    expect(r.outcome).toEqual({ kind: 'failed', reason: '模型调用未完成' });
  });

  it('写了就重试那么多次：第三次成功则照常交付', async () => {
    const f = flaky(2, () => stop('模型调用未完成'));
    const r = await run(f.roles, { maxRetries: 2 });
    expect(f.calls()).toBe(3);
    expect(r.outcome.kind).toBe('deliver');
    expect(f.seen.every(s => s.limits !== undefined)).toBe(true); // 每次重跑都带着同一份上限
  });

  it('耗尽：停下，原因里写明重试了几次', async () => {
    const f = flaky(9, () => stop('模型调用未完成'));
    const r = await run(f.roles, { maxRetries: 2 });
    expect(f.calls()).toBe(3);
    expect(r.outcome).toEqual({ kind: 'failed', reason: '模型调用未完成（已自动重试 2 次，重试耗尽）' });
  });

  it('重试没用的失败一次都不重试：Key 被拒、余额不足、配置错误、预算耗尽', async () => {
    for (const given of [() => stop('…：HTTP 401'), () => stop('…：HTTP 402'), () => Object.assign(new Error('Pi 模型「m」未在模型设置中绑定供应商'), { code: 'PI_CONFIG' })]) {
      const f = flaky(9, given);
      const r = await run(f.roles, { maxRetries: 3 });
      expect(f.calls(), given().message).toBe(1);
      expect(r.outcome.kind).toBe('failed');
      expect((r.outcome as { reason: string }).reason).not.toContain('重试耗尽');
    }
    const f = flaky(9, () => Object.assign(new Error('预算耗尽：这次调用已用 1200 credits，超过上限 1000，已终止'), { code: 'BUDGET_EXCEEDED' }));
    const r = await run(f.roles, { maxCredits: 1000, maxRetries: 3 });
    expect(f.calls()).toBe(1);
    expect((r.outcome as { reason: string }).reason).toContain('预算耗尽');
  });

  it('预算耗尽那一次已经花掉的用量照带回来（台账照记），不是记 0', async () => {
    const f = flaky(9, () => Object.assign(new Error('预算耗尽'), { code: 'BUDGET_EXCEEDED' }), { input: 900, output: 120 });
    const r = await run(f.roles, { maxCredits: 1000 });
    expect(r.usage).toEqual({ input: 900, output: 120 });
    expect((await run(flaky(9, () => new Error('别的失败')).roles)).usage).toEqual({ input: 0, output: 0 });
  });

  it('超时可重试', async () => {
    const f = flaky(1, () => Object.assign(new Error('Pi 超时（10 分钟）被终止'), { code: 'ETIMEDOUT' }));
    expect((await run(f.roles, { maxRetries: 1 })).outcome.kind).toBe('deliver');
    expect(f.calls()).toBe(2);
  });
});

describe('老工位线的规划／侦察／PM：保险丝跳了把原因带回去（halt），普通失败照旧降级', () => {
  const task = { id: 't1', title: '写', acceptanceCriteria: '过' };
  const profile = { name: '规划官', role: 'planner', domain: 'general', modelRef: 'm' };
  const BUDGET = '预算耗尽：这次调用已用 1980 credits，超过上限 1500，已终止';
  const budgetStop = () => Object.assign(new Error(BUDGET), { code: 'BUDGET_EXCEEDED', usage: { input: 1900, output: 80 } });
  const providerDown = () => Object.assign(new Error('Pi 模型调用未完成（stopReason=error）'), { code: 'PI_STOP_REASON' });
  const failing = (given: () => Error) => makeRoles({ pi: async () => { throw given(); } }, 'pi');
  const three = (roles: ReturnType<typeof makeRoles>, limits?: { maxCredits?: number; maxRetries?: number }) => Promise.all([
    roles.planner({ task, profile: { ...profile, ...(limits ? { limits } : {}) } }),
    roles.scout({ task, profile, repoRoot: tmpdir() }),
    roles.pm({ task, profile }),
  ]);

  it('预算耗尽：三个工位的结果都带 halt（执行器原话），规划那次的用量照记', async () => {
    const [plan, brief, pm] = await three(failing(budgetStop));
    expect(plan).toMatchObject({ plan: '', halt: BUDGET, usage: { input: 1900, output: 80 } });
    expect(brief).toMatchObject({ brief: '', halt: BUDGET });
    expect(pm).toMatchObject({ decision: { action: 'pass' }, halt: BUDGET });
  });

  it('重试耗尽同理（卡上配了重试次数、用完了）：halt 里写明重试了几次', async () => {
    let calls = 0;
    const roles = makeRoles({ pi: async () => { calls += 1; throw providerDown(); } }, 'pi');
    const r = await roles.planner({ task, profile: { ...profile, limits: { maxRetries: 1 } } });
    expect(calls).toBe(2);
    expect(r.halt).toBe('Pi 模型调用未完成（stopReason=error）（已自动重试 1 次，重试耗尽）');
  });

  it('普通失败不带 halt：无规划直进、空简报、pass 放行这些给打嗝用的降级一条不改', async () => {
    for (const [plan, brief, pm] of [await three(failing(providerDown)), await three(failing(() => Object.assign(new Error('Pi 超时（10 分钟）被终止'), { code: 'ETIMEDOUT' })))]) {
      expect(plan.halt).toBeUndefined();
      expect(brief.halt).toBeUndefined();
      expect(pm.halt).toBeUndefined();
      expect(pm.decision.reason).toContain('按 pass 放行');
    }
  });
});

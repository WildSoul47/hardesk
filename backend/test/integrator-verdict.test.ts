// 整合判定书解析（roles 层直测，零网络零 spawn）：判定书 JSON 解析的保守侧铁闸——
// union/pick 必须三样齐备（两边意图+逐条论证+验证结果），缺一即 escalate（禁静默并集的解析层）。
// 多块输出照 roles-verdict.test.ts 教训锁住：取含 strategy 的块，不贪心拼串。
import { describe, expect, it } from 'vitest';
import { makeRoles } from '../harness/roles.js';
import type { HarnessProfileSpec, HarnessTaskSpec } from '../harness/prompts.js';

const TASK: HarnessTaskSpec = { id: 't1', title: '双自愈 roles.ts 碰撞', acceptanceCriteria: '①两修正并集②pnpm test 全绿' };
const PROFILE: HarnessProfileSpec = { name: '整合者', role: 'integrator', domain: 'general', modelRef: 'glm-5.3' };
const ARGS = {
  task: TASK,
  profile: PROFILE,
  worktreePath: '/wt/t1',
  conflictDetail: 'CONFLICT (content): Merge conflict in backend/harness/roles.ts',
  diff: 'diff --git a/backend/harness/roles.ts b/backend/harness/roles.ts',
  branches: { base: 'master', branch: 'hardesk/aaaaaaaa' },
} as const;

function rolesReturning(text: string, capture?: { prompt: string }) {
  return makeRoles({ pi: async (prompt: string) => { if (capture) capture.prompt = prompt; return { text, usage: { input: 1, output: 1 } }; } }, 'pi');
}

const unionJson = JSON.stringify({
  strategy: 'union',
  intents: { base: '主线修了 reviewer 解析', branch: '本支修了 pm 解析' },
  safety: '①主线单验收：reviewer 回归绿——保留；②本单验收：pm 回归绿——保留；两修正不同函数不互斥',
  verification: '主线基线绿+本支基线绿→并集 pnpm test 全绿',
  resolution: '取超集：两守卫都留',
});

describe('整合判定书解析（禁静默并集）', () => {
  it('合法 union 判定书：三样齐备 → 原样透传', async () => {
    const r = await rolesReturning(unionJson).integrator(ARGS);
    expect(r.verdict.strategy).toBe('union');
    expect(r.verdict.intents).toEqual({ base: '主线修了 reviewer 解析', branch: '本支修了 pm 解析' });
    expect(r.verdict.safety).toContain('①主线单验收');
    expect(r.verdict.verification).toContain('pnpm test');
    expect(r.verdict.resolution).toContain('超集');
  });

  it('判定书 JSON 后跟别的 JSON 块（2026-11-13 打回教训同款）→ 取含 strategy 的块', async () => {
    const r = await rolesReturning(`${unionJson}\n{"files":["roles.ts"],"note":"冲突文件清单"}`).integrator(ARGS);
    expect(r.verdict.strategy).toBe('union');
  });

  it('输出不含 strategy JSON → escalate + 人话说明（不可解析=宁升勿并）', async () => {
    const r = await rolesReturning('两边都改了，我合好了，测试也过了。').integrator(ARGS);
    expect(r.verdict.strategy).toBe('escalate');
    expect(r.verdict.safety).toContain('不可解析');
    expect(r.verdict.safety).toContain('禁静默并集');
  });

  it('声明 union 但缺 intents/safety/verification 任一 → escalate（三样齐备才算数）', async () => {
    const missing = JSON.parse(unionJson);
    delete missing.intents;
    const r = await rolesReturning(JSON.stringify(missing)).integrator(ARGS);
    expect(r.verdict.strategy).toBe('escalate');
    expect(r.verdict.safety).toContain('空缺');
    const noVerify = JSON.parse(unionJson);
    noVerify.verification = '  ';
    const r2 = await rolesReturning(JSON.stringify(noVerify)).integrator(ARGS);
    expect(r2.verdict.strategy).toBe('escalate');
  });

  it('模型自判 escalate：意图/论证透传（判定书仍完整落流）', async () => {
    const esc = JSON.stringify({
      strategy: 'escalate',
      intents: { base: '主线把守卫改成白名单', branch: '本单要黑名单语义' },
      safety: '同一守卫两套互斥语义，禁静默并集，人裁',
      verification: '无需并集验证',
    });
    const r = await rolesReturning(esc).integrator(ARGS);
    expect(r.verdict.strategy).toBe('escalate');
    expect(r.verdict.intents.base).toContain('白名单');
    expect(r.verdict.safety).toContain('互斥');
  });

  it('执行原语炸（spawn 失败）→ escalate 判定书兜底（不抛出不装死）', async () => {
    const roles = makeRoles({ pi: async () => { throw new Error('pi spawn 超时'); } }, 'pi');
    const r = await roles.integrator(ARGS);
    expect(r.verdict.strategy).toBe('escalate');
    expect(r.verdict.safety).toContain('禁静默并集');
  });

  it('提示词铁律与验证框架上链（卡产道的 prompt 合同）：只准碰冲突文件+双分支测试基线+禁静默并集', async () => {
    const cap = { prompt: '' };
    await rolesReturning(unionJson, cap).integrator(ARGS);
    expect(cap.prompt).toContain('只准碰冲突文件');
    expect(cap.prompt).toContain('双分支测试基线');
    expect(cap.prompt).toContain('禁止静默并集');
    expect(cap.prompt).toContain('逐条对照两单验收标准');
    expect(cap.prompt).toContain('CONFLICT (content): Merge conflict in backend/harness/roles.ts');
    expect(cap.prompt).toContain('hardesk/aaaaaaaa');
  });
});

// 评审判定解析（打回教训 2026-11-13）：评审 LLM 输出「判定 JSON 之后还跟着别的 JSON 块」时，
// 贪心正则 \{[\s\S]*\} 会把首尾两个块拼成双文档串，JSON.parse 抛
// "Unexpected non-whitespace character after JSON at position 161 (line 2 column 1)"
// → 好评审被误判打回。本文件锁住：多块输出仍取含 passed 的那份判定。
import { describe, expect, it } from 'vitest';
import { makeRoles } from '../harness/roles.js';
import type { HarnessProfileSpec, HarnessTaskSpec } from '../harness/prompts.js';

const TASK: HarnessTaskSpec = { id: 't1', title: '示例单', acceptanceCriteria: '验收' };
const PROFILE: HarnessProfileSpec = { name: '评审者', role: 'reviewer', domain: 'general', modelRef: 'glm-5.3-flash' };
const DESIGN_PROFILE: HarnessProfileSpec = { name: '设计师', role: 'designer', domain: 'general', modelRef: 'glm-5.3-flash' };

/** 角色层直测：注入假执行原语（零网络零 spawn），只关心输出文本的解析行为 */
function rolesReturning(text: string) {
  return makeRoles({ pi: async () => ({ text, usage: { input: 1, output: 1 } }) }, 'pi');
}

describe('评判定解析：输出含多个 JSON 块不炸（Unexpected non-whitespace character after JSON）', () => {
  it('reviewer：判定 JSON 后跟第二个 JSON 块 → 仍按含 passed 的块出判定', async () => {
    // 首行 160 字判定 + 次行补充块——历史打回的原样形状
    const verdict = JSON.stringify({ passed: true, comments: '三闸齐备，验收标准逐条核对通过，可合入主干分支', score: 4 });
    const r = await rolesReturning(`${verdict}\n{"note":"补充：建议后续补一条 e2e"}`).reviewer({ task: TASK, profile: PROFILE, diff: 'diff --git a/x b/x' });
    expect(r.passed).toBe(true);
    expect(r.comments).toBe('三闸齐备，验收标准逐条核对通过，可合入主干分支');
    expect(r.score).toBe(4);
  });

  it('reviewer：噪声块在前、判定块在后 → 取含 passed 的块（顺序不敏感）', async () => {
    const r = await rolesReturning(`{"验收标准": ["engine.ts", "bridge.ts"], "备注": "清单"}\n\n{"passed": false, "comments": "缺单测", "score": 2}`).reviewer({ task: TASK, profile: PROFILE, diff: 'diff --git a/x b/x' });
    expect(r.passed).toBe(false);
    expect(r.comments).toBe('缺单测');
    expect(r.score).toBe(2);
  });

  it.each(['{"a":1}\n{"b":2}', '整体看下来没问题，可以合。', '{"passed":"false"}'])(
    'reviewer：无布尔结论不算业务打回：%s', async (text) => {
      const r = await rolesReturning(text).reviewer({ task: TASK, profile: PROFILE, diff: 'diff --git a/x b/x' });
      expect(r.passed).toBeNull();
      expect(r.comments).toContain('不可解析');
    },
  );

  it('designer：运行抛错不算业务打回', async () => {
    const roles = makeRoles({ pi: async () => { throw new Error('runner unavailable'); } }, 'pi');
    const r = await roles.designer({ task: TASK, profile: DESIGN_PROFILE, diff: 'diff' });
    expect(r.passed).toBeNull();
    expect(r.comments).toContain('runner unavailable');
  });

  it('reviewer：判定字符串里含花括号（如代码片段）→ 不影响配平提取', async () => {
    const r = await rolesReturning('{"passed": true, "comments": "新解析器 firstJsonObjectWithKeys(text, keys) 里 `if (ch === \'{\') depth++` 写法正确", "score": 3}\n{"note":"尾注"}').reviewer({ task: TASK, profile: PROFILE, diff: 'diff --git a/x b/x' });
    expect(r.passed).toBe(true);
    expect(r.comments).toContain('depth++');
  });

  it('designer：多块输出同样取含 passed 的块', async () => {
    const r = await rolesReturning(`{"检查单": ["布局", "对比度"]}\n{"passed": true, "comments": "UI 无回归", "score": 5}`).designer({ task: TASK, profile: DESIGN_PROFILE, diff: 'diff --git a/web/a.vue b/web/a.vue' });
    expect(r.passed).toBe(true);
    expect(r.comments).toBe('UI 无回归');
  });
});

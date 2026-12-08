// 角色层输出解析对账：模型输出「裁决 JSON 后跟含 } 的散文」时贪婪正则 \{[\s\S]*\}
// 会跨到散文的 } 上，JSON.parse 抛 "Unexpected non-whitespace character after JSON"，
// 评审侧直接变成打回意见、PM 侧静默按 pass 放行（2026-11-13 双工位同拍打回事故）。
import { describe, it, expect } from 'vitest';
import { makeRoles } from '../harness/roles.js';

const task = { id: 't1', title: '补 Scout 侦察工位', acceptanceCriteria: '进件→侦察→PM 初审' };
const profile = { name: '评审官', role: 'reviewer', domain: 'general', modelRef: 'glm-5.3' };

function rolesReturning(text: string) {
  return makeRoles({ pi: async () => ({ text, usage: { input: 1, output: 1 } }) }, 'pi');
}

describe('角色输出解析：JSON 后跟含 } 的散文不得炸穿', () => {
  it('reviewer：裁决 JSON 后跟散文（含 }）→ 按裁决解析，不是 Unexpected non-whitespace 打回', async () => {
    const text = '{"passed": true, "comments": "过：侦察工位链路/卡档/位置均合验收", "score": 5}\n补充：dev.json 侦察节点 parameters={card: scout} 与卡对齐，无返工项。';
    const r = await rolesReturning(text).reviewer({ task, profile, diff: 'diff --git a/workflows/dev.json' });
    expect(r.passed, `应按裁决放行，实际 comments=${r.comments}`).toBe(true);
    expect(r.comments).toContain('过：侦察工位');
    expect(r.score).toBe(5);
  });

  it('reviewer：字符串值里带 { } 的裁决照常解析（字符串感知不回归）', async () => {
    const text = '{"passed": false, "comments": "侦察节点 parameters 应为 {\\"card\\": \\"scout\\"}，当前缺失", "score": 2}';
    const r = await rolesReturning(text).reviewer({ task, profile, diff: 'diff' });
    expect(r.passed).toBe(false);
    expect(r.comments).toContain('scout');
  });

  it('reviewer：全文无 JSON → 维持「不可解析」降级语义', async () => {
    const r = await rolesReturning('整体合格，没有结构化输出。').reviewer({ task, profile, diff: 'diff' });
    expect(r.passed).toBeNull();
    expect(r.comments).toContain('不可解析');
  });

  it('pm：决策 JSON 后跟散文（含 }）→ 按决策解析，不是「PM 调用失败，按 pass 放行」静默降级', async () => {
    const text = '{"action": "pass", "reason": "侦察工位链路核对无误"}\n旁注：管线清单已同步（见 {管线} 表）。';
    const r = await rolesReturning(text).pm({ task, profile: { ...profile, role: 'pm' } });
    expect(r.decision.action).toBe('pass');
    expect(r.decision.reason, `应取裁决 reason，实际=${r.decision.reason}`).toBe('侦察工位链路核对无误');
  });
});

// 阵列分诊（2026-11-17）：PM 初审对 workflows/ 清单逐线比对——有适配=routed 例行走线，
// 明确无适配=novel 带标记进人审组装阵列，不硬塞现成管线。解析层契约：
// 缺 fit/非法 fit= routed（旧样例兼容）；未注入清单（legacy 形态）恒 routed；novel 时 workflow 强制清空。
describe('PM 阵列分诊：fit 解析（routed 例行 | novel 需组装）', () => {
  const WFS = [
    { file: 'dev', name: '开发线', description: '代码施工' },
    { file: 'copy', name: '内容线', description: '文案产出' },
  ];
  const pmProfile = { ...profile, role: 'pm' };

  it('fit:novel（清单已注入）→ decision.fit=novel 且 workflow 强制清空（模型硬填管线也不认——novel 单不硬塞）', async () => {
    const text = JSON.stringify({ action: 'pass', fit: 'novel', reason: '清单内两线均不适配：需新阵列', workflow: 'dev', subtasks: [] });
    const r = await rolesReturning(text).pm({ task, profile: pmProfile, workflows: WFS });
    expect(r.decision.fit).toBe('novel');
    expect((r.decision as Record<string, unknown>).workflow).toBeUndefined();
  });

  it('缺 fit（旧样例）→ routed（兼容零变化），workflow 白名单选择照旧', async () => {
    const text = JSON.stringify({ action: 'pass', reason: '常规单', workflow: 'copy', subtasks: [] });
    const r = await rolesReturning(text).pm({ task, profile: pmProfile, workflows: WFS });
    expect(r.decision.fit).toBe('routed');
    expect(r.decision.workflow).toBe('copy');
  });

  it('非法 fit → routed（保守默认）', async () => {
    const text = JSON.stringify({ action: 'pass', fit: 'weird', reason: '乱填', subtasks: [] });
    const r = await rolesReturning(text).pm({ task, profile: pmProfile, workflows: WFS });
    expect(r.decision.fit).toBe('routed');
  });

  it('未注入 workflows（legacy 形态）→ 恒 routed（模型喊 novel 也不认——无清单即无分诊）', async () => {
    const text = JSON.stringify({ action: 'pass', fit: 'novel', reason: '不适配', subtasks: [] });
    const r = await rolesReturning(text).pm({ task, profile: pmProfile });
    expect(r.decision.fit).toBe('routed');
  });

  it('声明 workflow 非白名单 → 静默丢弃不变（既有行为），fit 照常解析', async () => {
    const text = JSON.stringify({ action: 'pass', fit: 'routed', reason: '选线', workflow: 'ghost', subtasks: [] });
    const r = await rolesReturning(text).pm({ task, profile: pmProfile, workflows: WFS });
    expect((r.decision as Record<string, unknown>).workflow).toBeUndefined();
    expect(r.decision.fit).toBe('routed');
  });
});

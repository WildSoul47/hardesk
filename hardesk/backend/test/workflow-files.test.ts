// 已入库工作流文件对账（workflows/*.json × 校验器 × hardesk.json 卡）：文件即真相，
// 入库文件必须过合同校验（SCHEMA.md）；Scout 侦察工位（进件→侦察→PM 初审）在此锁定。
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseWorkflowDoc, type WorkflowDoc } from '../workflow.js';

const repoRoot = path.resolve(import.meta.dirname, '../../..'); // backend/test → 仓根（workflows/、hardesk.json 所在）

function loadWorkflow(file: 'dev.json' | 'copy.json'): WorkflowDoc {
  return parseWorkflowDoc(JSON.parse(readFileSync(path.join(repoRoot, 'workflows', file), 'utf8')));
}

function node(doc: WorkflowDoc, name: string) {
  return doc.nodes.find(n => n.name === name);
}

/** 源节点全部出边目标名（跨出口摊平） */
function targetsOf(doc: WorkflowDoc, name: string): string[] {
  const outputs = doc.connections[name]?.main ?? [];
  return outputs.flatMap(out => (out ?? []).map(c => c.node));
}

describe('已入库工作流文件：Scout 侦察工位（进件→侦察→PM 初审）', () => {
  for (const file of ['dev.json', 'copy.json'] as const) {
    it(`${file}：过合同校验；侦察工位在进件与 PM 初审之间；直连改经侦察`, () => {
      const doc = loadWorkflow(file); // 入库文件过不了校验器=直接红（文件即真相，校验不炸是底线）
      const scout = node(doc, '侦察');
      expect(scout, 'nodes 须含「侦察」工位').toBeTruthy();
      expect(scout!.type).toBe('hardesk.station.scout');
      expect(scout!.parameters).toEqual({ card: 'scout' });
      const intake = node(doc, '进件')!;
      const pm = node(doc, 'PM 初审')!;
      const [sx, sy] = scout!.position;
      expect(sx, '侦察 x 须在进件右侧').toBeGreaterThan(intake.position[0]);
      expect(sx, '侦察 x 须在 PM 初审左侧').toBeLessThan(pm.position[0]);
      expect(sy, '侦察须与主线同行').toBe(intake.position[1]);
      // 链路：进件出边只指侦察（原直连 PM 已拆除）；侦察出边只指 PM 初审
      expect(targetsOf(doc, '进件')).toEqual(['侦察']);
      expect(targetsOf(doc, '侦察')).toEqual(['PM 初审']);
    });
  }

  it('hardesk.json：agents 含 scout 卡（侦察者·轻档侦察）', () => {
    const conf = JSON.parse(readFileSync(path.join(repoRoot, 'hardesk.json'), 'utf8'));
    const card = (conf.agents as Record<string, unknown>[]).find(a => a.slug === 'scout');
    expect(card, 'agents 须含 slug=scout 卡').toBeTruthy();
    expect(card!.name).toBe('侦察者');
    expect(card!.role).toBe('scout');
    expect(card!.modelRef).toBe('glm-5.3-flash');
    expect(card!.description).toBe('轻档侦察：实地看仓产简报喂规划者');
  });
});

describe('已入库工作流文件：整合工位与合并闸冲突恢复边（平台自编辑第一案，2026-11-16）', () => {
  it('dev.json：合并闸 outputs 类型化声明（0=flow:合并成功→完成，1=flow:冲突恢复→整合工位），文件过合同校验', () => {
    const doc = loadWorkflow('dev.json'); // 过不了校验器=直接红（合并闸出口 ≥1 必须声明 outputs 且边必指整合工位）
    const merge = node(doc, '合并闸')!;
    expect(merge.type).toBe('hardesk.gate.merge');
    expect((merge.parameters as Record<string, unknown>).outputs).toEqual(['flow:合并成功', 'flow:冲突恢复']);
    const outputs = doc.connections['合并闸']?.main ?? [];
    expect((outputs[0] ?? []).map(c => c.node)).toEqual(['完成']);     // 出口 0=通过→完成
    expect((outputs[1] ?? []).map(c => c.node)).toEqual(['整合工位']); // 出口 1=冲突恢复→整合工位
  });

  it('dev.json：整合工位挂 integrator 卡、位于合并闸正下（语义布局），main[0] 回合并闸重合', () => {
    const doc = loadWorkflow('dev.json');
    const st = node(doc, '整合工位');
    expect(st, 'nodes 须含「整合工位」').toBeTruthy();
    expect(st!.type).toBe('hardesk.station.integrator');
    expect((st!.parameters as Record<string, unknown>).card).toBe('integrator');
    expect(targetsOf(doc, '整合工位')).toEqual(['合并闸']); // 判定完回合并闸再试（重合拓扑，非自环）
    const merge = node(doc, '合并闸')!;
    expect(st!.position[0]).toBe(merge.position[0]);      // 合并闸正下
    expect(st!.position[1]).toBeGreaterThan(merge.position[1]); // 主线之下（同毙单退回层）
  });

  it('hardesk.json：agents 含 integrator 卡（harness=pi、mode=auto 即 agentic、铁律+验证框架写进卡面）', () => {
    const conf = JSON.parse(readFileSync(path.join(repoRoot, 'hardesk.json'), 'utf8'));
    const card = (conf.agents as Record<string, unknown>[]).find(a => a.slug === 'integrator');
    expect(card, 'agents 须含 slug=integrator 卡').toBeTruthy();
    expect(card!.role).toBe('integrator');
    expect(card!.harness).toBe('pi');
    expect(card!.mode).toBe('auto'); // agentic（缺省同义，显式声明让验收自明）
    expect(String(card!.description)).toContain('只准碰冲突文件');       // 铁律
    expect(String(card!.description)).toContain('双分支测试基线');       // 验证框架
  });
});

// 工作流校验器测试（Slice 2.7）：合同执行器——结构/引用完整性/人话报错。
// SCHEMA.md 的最小骨架样例在此锁定（文档腐烂=测试红）。
import { describe, it, expect } from 'vitest';
import { collectStationBreakIssues, collectWorkflowIssues, edgeKindsOf, parseWorkflowDoc, validateWorkflowDoc, workflowDocSchema, type WorkflowIssue } from '../workflow.js';

function minimal(): unknown {
  return {
    name: 'demo',
    nodes: [
      { name: '进件', type: 'hardesk.station.intake', typeVersion: 1, position: [0, 0], parameters: {} },
      { name: '施工', type: 'hardesk.station.implementer', typeVersion: 1, position: [240, 0], parameters: { card: 'implementer' } },
      { name: '评审', type: 'hardesk.station.reviewer', typeVersion: 1, position: [480, 0], parameters: { outputs: ['flow:通过', 'reject:打回'] } },
      { name: '便签', type: 'hardesk.note.sticky', typeVersion: 1, position: [0, 200], parameters: { content: '最小骨架', width: 200, height: 100, color: 1 } },
    ],
    connections: {
      进件: { main: [[{ node: '施工', type: 'main', index: 0 }]] },
      施工: { main: [[{ node: '评审', type: 'main', index: 0 }]] }, // 干完送审：驳回边要真的走得回来（批 B）
      评审: { main: [[{ node: '施工', type: 'main', index: 0 }], [{ node: '施工', type: 'main', index: 0 }]] },
    },
  };
}

describe('工作流校验器（Agent 导入合同）', () => {
  it('SCHEMA.md 最小骨架样例通过（文档-校验器同构锁定）', () => {
    const doc = parseWorkflowDoc(minimal());
    expect(doc.name).toBe('demo');
    expect(doc.nodes).toHaveLength(4);
  });

  it('顶层缺字段 / nodes 空 → 人话', () => {
    expect(() => parseWorkflowDoc({})).toThrow(/顶层缺必填字段 name/);
    expect(() => parseWorkflowDoc({ name: 'x', nodes: [], connections: {} })).toThrow(/nodes 须为非空数组/);
  });

  it('节点缺字段 / position 形状错 → 带路径人话', () => {
    const bad = minimal() as any;
    delete bad.nodes[1].position;
    expect(() => parseWorkflowDoc(bad)).toThrow(/nodes\[1\].*缺必填字段 position/);
    const bad2 = minimal() as any;
    bad2.nodes[0].position = [1, 'x'];
    expect(() => parseWorkflowDoc(bad2)).toThrow(/position 须为 \[x, y\]/);
  });

  it('name 重复 → 拒（connections 键语义保护）', () => {
    const bad = minimal() as any;
    bad.nodes[1].name = '进件';
    expect(() => parseWorkflowDoc(bad)).toThrow(/name 重复/);
  });

  it('非法 type → 报类型表', () => {
    const bad = minimal() as any;
    bad.nodes[0].type = 'hardesk.station.hacker';
    expect(() => parseWorkflowDoc(bad)).toThrow(/type 非法/);
  });

  it('连接悬空引用（源/目标不存在）→ 人话拒', () => {
    const bad = minimal() as any;
    bad.connections['幽灵节点'] = { main: [[{ node: '施工' }]] };
    expect(() => parseWorkflowDoc(bad)).toThrow(/源节点不存在：「幽灵节点」/);
    const bad2 = minimal() as any;
    bad2.connections.进件 = { main: [[{ node: '不存在的人' }]] };
    expect(() => parseWorkflowDoc(bad2)).toThrow(/引用不存在的节点：「不存在的人」/);
  });

  it('便签不得参与连接（源与目标双侧）', () => {
    const bad = minimal() as any;
    bad.connections.便签 = { main: [[{ node: '施工' }]] };
    expect(() => parseWorkflowDoc(bad)).toThrow(/便签「便签」不得作为连接源/);
    const bad2 = minimal() as any;
    bad2.connections.进件 = { main: [[{ node: '便签' }]] };
    expect(() => parseWorkflowDoc(bad2)).toThrow(/指向便签/);
  });

  it('非 main 输出类型 / index 负数 → 拒', () => {
    const bad = minimal() as any;
    bad.connections.进件 = { ai_tool: [[{ node: '施工' }]] };
    expect(() => parseWorkflowDoc(bad)).toThrow(/输出类型非法/);
    const bad2 = minimal() as any;
    bad2.connections.进件 = { main: [[{ node: '施工', index: -1 }]] };
    expect(() => parseWorkflowDoc(bad2)).toThrow(/index 须为 ≥0 整数/);
  });
});

// —— 整合工位与合并闸冲突恢复边（2026-11-13 双自愈 roles.ts 碰撞案的合同层）——
// 语义：合并闸 outputs 下标声明（0=通过 / 1=冲突→整合工位）；整合工位消化两边产出产判定书。
function integratorDoc(): unknown {
  return {
    name: 'demo',
    nodes: [
      { name: '进件', type: 'hardesk.station.intake', typeVersion: 1, position: [0, 0], parameters: {} },
      { name: '整合', type: 'hardesk.station.integrator', typeVersion: 1, position: [240, 180], parameters: { card: 'integrator' } },
      { name: '合并闸', type: 'hardesk.gate.merge', typeVersion: 1, position: [240, 0], parameters: { outputs: ['flow:合并成功', 'flow:冲突恢复'] } },
      { name: '完成', type: 'hardesk.station.done', typeVersion: 1, position: [480, 0], parameters: {} },
    ],
    connections: {
      进件: { main: [[{ node: '合并闸', type: 'main', index: 0 }]] },
      合并闸: {
        main: [
          [{ node: '完成', type: 'main', index: 0 }],
          [{ node: '整合', type: 'main', index: 0 }], // 冲突恢复边：main[1]→整合工位
        ],
      },
      整合: { main: [[{ node: '合并闸', type: 'main', index: 0 }]] }, // 整合完回合并闸重合
    },
  };
}

describe('整合工位与合并闸冲突恢复边（合同扩展）', () => {
  it('hardesk.station.integrator 在类型表；合并闸 outputs 下标声明+main[1]→整合 合法', () => {
    const doc = parseWorkflowDoc(integratorDoc());
    expect(doc.nodes.find(n => n.name === '整合')!.type).toBe('hardesk.station.integrator');
    expect(doc.connections['合并闸'].main).toHaveLength(2);
  });

  it('main[1] 出边但未声明 parameters.outputs → 人话拒（下标语义必须显式声明）', () => {
    const bad = integratorDoc() as any;
    delete bad.nodes.find((n: any) => n.name === '合并闸').parameters.outputs;
    expect(() => parseWorkflowDoc(bad)).toThrow(/outputs.*下标.*声明|声明.*outputs/);
  });

  it('outputs 声明长度盖不住出边下标 → 人话拒', () => {
    const bad = integratorDoc() as any;
    bad.nodes.find((n: any) => n.name === '合并闸').parameters.outputs = ['flow:合并成功'];
    expect(() => parseWorkflowDoc(bad)).toThrow(/outputs.*长度|长度.*outputs/);
  });

  it('合并闸 main[0] 不能接到另一个 Agent 工位', () => {
    const bad = integratorDoc() as any;
    bad.connections['合并闸'].main[0] = [{ node: '整合', type: 'main', index: 0 }];
    expect(() => parseWorkflowDoc(bad)).toThrow(/出口 0 只能指向完成工位/);
  });

  it('合并闸 main[1] 指向非整合工位 → 人话拒（冲突恢复出口的语义锁）', () => {
    const bad = integratorDoc() as any;
    bad.connections['合并闸'].main[1] = [{ node: '完成', type: 'main', index: 0 }];
    expect(() => parseWorkflowDoc(bad)).toThrow(/冲突恢复.*整合|main\[1\].*hardesk\.station\.integrator/);
  });

  it('边指向进件 → 人话拒（进件是唯一入口，保 entryStation 恰 1 无入边）', () => {
    const bad = integratorDoc() as any;
    bad.connections['整合'].main = [[{ node: '进件', type: 'main', index: 0 }]];
    expect(() => parseWorkflowDoc(bad)).toThrow(/进件.*入口|指.*进件/);
  });

  it('自环边（源=目标）→ 人话拒', () => {
    const bad = integratorDoc() as any;
    bad.connections['整合'].main = [[{ node: '整合', type: 'main', index: 0 }]];
    expect(() => parseWorkflowDoc(bad)).toThrow(/自环|自指/);
  });
});

// —— 类型化出口（批 B，2026-11-24）：边的类型 ≡ 源工位出口的类型，写在 parameters.outputs（"<kind>:<中文名字>"）——
// 照 n8n 对齐：不禁止环；画布上连得出来的线引擎都得认（只放行引擎现在就走的四种）；没有旧写法兼容层。
describe('类型化出口（批 B）', () => {
  const node = (doc: any, name: string) => doc.nodes.find((n: any) => n.name === name);

  it('类型化声明通过；edgeKindsOf 给出每个节点的出口类型（未声明的给默认出口，便签没有出口）', () => {
    const k = edgeKindsOf(parseWorkflowDoc(minimal()));
    expect(k['评审']).toEqual({ '0': { kind: 'flow', label: '通过' }, '1': { kind: 'reject', label: '打回' } });
    expect(k['进件']).toEqual({ '0': { kind: 'trigger', label: null } }); // 进件恒为触发
    expect(k['施工']).toEqual({ '0': { kind: 'flow', label: null } });    // 未声明 = 传递
    expect(k['便签']).toBeUndefined();
    expect(edgeKindsOf(parseWorkflowDoc(integratorDoc()))['合并闸']).toEqual({
      '0': { kind: 'flow', label: '合并成功' },
      '1': { kind: 'flow', label: '冲突恢复' },
    });
  });

  it('旧标签（pass / design_reject / conflict）→ 拒，并教怎么写', () => {
    const bad = minimal() as any;
    node(bad, '评审').parameters.outputs = ['pass', 'reject'];
    expect(() => parseWorkflowDoc(bad)).toThrow(/outputs\[0\]「pass」 不是可用的出口类型.*"flow:通过"/);
    const bad2 = integratorDoc() as any;
    node(bad2, '合并闸').parameters.outputs = ['pass', 'conflict'];
    const issues = collectWorkflowIssues(bad2).join('\n');
    expect(issues).toMatch(/「pass」 不是可用的出口类型/);
    expect(issues).toMatch(/「conflict」 不是可用的出口类型/);
    const bad3 = minimal() as any;
    node(bad3, '评审').parameters.outputs = ['flow:通过', 'design_reject'];
    expect(collectWorkflowIssues(bad3).join('\n')).toMatch(/「design_reject」 不是可用的出口类型/);
  });

  it('outputs 不是字符串数组 → 拒', () => {
    const bad = minimal() as any;
    node(bad, '评审').parameters.outputs = 'flow:通过';
    expect(() => parseWorkflowDoc(bad)).toThrow(/parameters\.outputs 须为字符串数组/);
  });

  it('上抛 / 拆解：引擎还没接线 → 拒并点名后续批次', () => {
    const bad = integratorDoc() as any;
    node(bad, '合并闸').parameters.outputs = ['flow:合并成功', 'escalate:上抛'];
    expect(() => parseWorkflowDoc(bad)).toThrow(/「escalate:上抛」 的类型「escalate」引擎还没接线/);
    node(bad, '合并闸').parameters.outputs = ['flow:合并成功', 'delegate:拆解'];
    expect(collectWorkflowIssues(bad).join('\n')).toMatch(/「delegate:拆解」 的类型「delegate」引擎还没接线/);
  });

  it('驳回只许是评审/设计评审的第 2 个出口；评审/设计评审的第 2 个出口必须是驳回', () => {
    const offStation = integratorDoc() as any; // 合并闸不是评审，不许有驳回出口
    node(offStation, '合并闸').parameters.outputs = ['flow:合并成功', 'reject:打回'];
    expect(() => parseWorkflowDoc(offStation)).toThrow(/outputs\[1\]「reject:打回」 用了驳回类型.*只许是评审\/设计评审的第 2 个出口/);
    const wrongSlot = minimal() as any; // 评审的驳回放到了第 1 个出口
    node(wrongSlot, '评审').parameters.outputs = ['reject:打回', 'flow:通过'];
    expect(() => parseWorkflowDoc(wrongSlot)).toThrow(/驳回出口只许是评审\/设计评审的第 2 个出口/);
    const notReject = minimal() as any; // 评审的第 2 个出口不是驳回
    node(notReject, '评审').parameters.outputs = ['flow:通过', 'flow:再来'];
    expect(() => parseWorkflowDoc(notReject)).toThrow(/outputs\[1\]「flow:再来」：评审\/设计评审的第 2 个出口必须是驳回/);
  });

  it('审批边只能指向人审闸（拆解闸）或人审节点', () => {
    const doc = integratorDoc() as any;
    doc.nodes.push(
      { name: 'PM', type: 'hardesk.station.pm', typeVersion: 1, position: [0, 120], parameters: { outputs: ['approve:提交拆解'] } },
      { name: '拆解闸', type: 'hardesk.gate.decompose', typeVersion: 1, position: [100, 120], parameters: {} },
    );
    doc.connections['PM'] = { main: [[{ node: '拆解闸', type: 'main', index: 0 }]] };
    expect(() => parseWorkflowDoc(doc)).not.toThrow();
    expect(edgeKindsOf(parseWorkflowDoc(doc))['PM']).toEqual({ '0': { kind: 'approve', label: '提交拆解' } });
    doc.connections['PM'].main = [[{ node: '完成', type: 'main', index: 0 }]];
    expect(() => parseWorkflowDoc(doc)).toThrow(/main\[0\]\[0\] 指向「完成」，审批边只能指向/);
  });

  it('触发只属于进件：进件不得声明 outputs；别的工位声明触发 → 拒', () => {
    const bad = minimal() as any;
    node(bad, '进件').parameters.outputs = ['trigger:触发'];
    expect(() => parseWorkflowDoc(bad)).toThrow(/（进件） 是进件，不得声明 outputs/);
    const bad2 = minimal() as any;
    node(bad2, '施工').parameters.outputs = ['trigger:触发'];
    expect(() => parseWorkflowDoc(bad2)).toThrow(/「trigger:触发」：触发类型只属于进件/);
  });

  it('驳回边必须真的往回走：沿非驳回的边，目标要走得回源', () => {
    expect(() => parseWorkflowDoc(minimal())).not.toThrow(); // 施工→评审 走得回来
    const bad = minimal() as any;
    bad.connections['施工'].main = []; // 断掉回来的路
    expect(collectWorkflowIssues(bad).join('\n')).toMatch(/main\[1\]\[0\] 是驳回边，但「施工」沿连线走不回「评审」/);
  });

  it('一个出口只许连一根线（引擎只走第一根）', () => {
    const bad = minimal() as any;
    bad.connections['进件'].main = [[{ node: '施工', type: 'main', index: 0 }, { node: '评审', type: 'main', index: 0 }]];
    expect(() => parseWorkflowDoc(bad)).toThrow(/main\[0\] 连了 2 根线/);
  });

  it('不禁止环：合并闸→整合→合并闸 的回路原样合法（照 n8n）', () => {
    expect(collectWorkflowIssues(integratorDoc())).toEqual([]);
  });

  it('一次收集全部问题；parseWorkflowDoc 只抛第一条', () => {
    const bad = integratorDoc() as any;
    node(bad, '合并闸').parameters.outputs = ['pass', 'conflict']; // 两处声明问题
    bad.connections['进件'].main = [[{ node: '施工x', type: 'main', index: 0 }, { node: '完成', type: 'main' }]]; // 一出口两根线 + 悬空目标
    const issues = collectWorkflowIssues(bad);
    expect(issues).toHaveLength(4);
    expect(issues[0]).toMatch(/「pass」 不是可用的出口类型/);
    expect(issues[1]).toMatch(/「conflict」 不是可用的出口类型/);
    expect(issues[2]).toMatch(/main\[0\] 连了 2 根线/);
    expect(issues[3]).toMatch(/引用不存在的节点：「施工x」/);
    expect(() => parseWorkflowDoc(bad)).toThrow(issues[0]);
    expect(collectWorkflowDoc_roundtrip(minimal())).toEqual([]);
  });
});

// —— 批 D 保存守卫（2026-11-25）：在途单停着的工位不许被这次保存删掉/改名（REST/tRPC 写产道同源）——
// 只认「在途单还引用着的节点名」：旧档有而新档没有 → 拦并点名；旧档就没有的既有孤儿不当新阻塞。
describe('保存守卫：在途单工位引用（批 D）', () => {
  const UUID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const ref = (station: string, taskId = UUID) => ({ taskId, station });

  it('在途单停着的工位被删/改名（旧档有、新档没有）→ 拦并点名短号与指路；工位还在 → 放行', () => {
    const oldDoc = minimal(); // 进件/施工/评审/便签
    const removed = JSON.parse(JSON.stringify(oldDoc)) as any;
    removed.nodes = removed.nodes.filter((n: any) => n.name !== '施工');
    removed.connections['进件'].main = [[{ node: '评审', type: 'main', index: 0 }]];
    delete removed.connections['施工'];
    delete removed.connections['评审'];
    const issues = collectStationBreakIssues([ref('施工')], oldDoc, parseWorkflowDoc(removed));
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatch(/^工位「施工」/); // 涉事工位名放第一个「」（画布按此定位）
    expect(issues[0]).toContain('#aaaaaaaa');
    expect(issues[0]).toMatch(/走完\/废弃/); // 指路：先处置在途单
    expect(collectStationBreakIssues([ref('施工')], oldDoc, parseWorkflowDoc(oldDoc))).toEqual([]);
    // 多张在途单同停一个工位：合并进一条，人话点名
    const two = collectStationBreakIssues([ref('施工'), ref('施工', '11111111-2222-3333-4444-555555555555')], oldDoc, parseWorkflowDoc(removed));
    expect(two).toHaveLength(1);
    expect(two[0]).toContain('#aaaaaaaa');
    expect(two[0]).toContain('#11111111');
  });

  it('既有孤儿不当新阻塞：旧档就没有的引用放行（不替历史买单）；旧档读不了/空引用集也让路', () => {
    const oldDoc = minimal();
    const removed = JSON.parse(JSON.stringify(oldDoc)) as any;
    removed.nodes = removed.nodes.filter((n: any) => n.name !== '施工');
    removed.connections['进件'].main = [[{ node: '评审', type: 'main', index: 0 }]];
    delete removed.connections['施工'];
    delete removed.connections['评审'];
    const next = parseWorkflowDoc(removed);
    expect(collectStationBreakIssues([ref('幽灵')], oldDoc, next)).toEqual([]); // 旧档没有=既有孤儿
    expect(collectStationBreakIssues([ref('施工')], null, next)).toEqual([]); // 无旧档无从比对
    expect(collectStationBreakIssues([], oldDoc, next)).toEqual([]);
    expect(collectStationBreakIssues([ref('施工')], 'not-json-object', next)).toEqual([]); // 坏旧档让路
  });
});

/** 好文档：收集器给空，parse 不抛 */
function collectWorkflowDoc_roundtrip(raw: unknown): string[] {
  expect(() => parseWorkflowDoc(raw)).not.toThrow();
  return collectWorkflowIssues(raw);
}

// 批 8：校验器住在仓库根 shared/，画布在前端跑同一份做即时校验。每条问题除了人话消息还带结构化位置——
// 画布据此标红与定位，不再拿正则解析消息文字。这里锁住三级位置与 Zod 入口给出的 path。
describe('校验问题的结构化位置与 Zod 入口', () => {
  type Doc = { nodes: Record<string, unknown>[]; connections: Record<string, { main: unknown[] }> };
  const broken = (patch: (d: Doc) => void): WorkflowIssue[] => {
    const d = minimal() as Doc;
    patch(d);
    const r = validateWorkflowDoc(d);
    return r.ok ? [] : r.issues;
  };

  it('节点级问题指向那个节点；消息与原口径逐字相同', () => {
    expect(broken(d => { d.nodes[2]!.typeVersion = 1.5; })).toEqual([
      { message: 'nodes[2]（评审）.typeVersion 须为整数', where: { node: '评审' } },
    ]);
  });

  it('边级问题给出源节点与出口下标；消息里点名了目标就带目标', () => {
    expect(broken(d => { d.connections['评审']!.main[1] = [{ node: '幽灵', type: 'main', index: 0 }]; })).toEqual([
      { message: 'connections["评审"].main[1][0].node 引用不存在的节点：「幽灵」——目标必须在 nodes[] 里', where: { node: '评审', edge: { source: '评审', outlet: 1, target: '幽灵' } } },
    ]);
    expect(broken(d => { d.connections['评审']!.main[1] = [{ node: '施工', type: 'main', index: -1 }]; })).toEqual([
      { message: 'connections["评审"].main[1][0].index 须为 ≥0 整数', where: { node: '评审', edge: { source: '评审', outlet: 1 } } },
    ]);
  });

  it('源头级问题给出从哪个出口起（整条出边表出事）', () => {
    expect(broken(d => { d.connections['评审']!.main.push([{ node: '施工', type: 'main', index: 0 }]); })).toEqual([
      { message: 'connections["评审"].main[2] 超出 outputs 声明长度（2，声明为 ["flow:通过","reject:打回"]）——先在 parameters.outputs 补齐下标语义', where: { node: '评审', outletsFrom: 2 } },
    ]);
  });

  it('顶层问题没有可标的位置；消息数组与结构化清单一一对应', () => {
    const r = validateWorkflowDoc({ nodes: [] });
    expect(r).toEqual({
      ok: false,
      issues: [
        { message: '顶层缺必填字段 name（合同见 workflows/SCHEMA.md）', where: {} },
        { message: '顶层缺必填字段 connections（合同见 workflows/SCHEMA.md）', where: {} },
      ],
    });
    expect(collectWorkflowIssues({ nodes: [] })).toEqual(['顶层缺必填字段 name（合同见 workflows/SCHEMA.md）', '顶层缺必填字段 connections（合同见 workflows/SCHEMA.md）']);
  });

  it('Zod 入口：通过给类型化文档；不通过的每条 issue 带指向出错位置的 path 与同一条人话', () => {
    const ok = workflowDocSchema.safeParse(minimal());
    expect(ok.success && ok.data.name).toBe('demo');
    const d = minimal() as Doc;
    d.nodes[2]!.typeVersion = 1.5;
    d.connections['评审']!.main[1] = [{ node: '幽灵', type: 'main', index: 0 }];
    const bad = workflowDocSchema.safeParse(d);
    expect(bad.success).toBe(false);
    expect(!bad.success && bad.error.issues.map(i => [i.path, i.message])).toEqual([
      [['nodes', 2], 'nodes[2]（评审）.typeVersion 须为整数'],
      [['connections', '评审', 'main', 1], 'connections["评审"].main[1][0].node 引用不存在的节点：「幽灵」——目标必须在 nodes[] 里'],
    ]);
  });
});

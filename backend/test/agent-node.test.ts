// Agent 节点的三种写法（2026-12-21 甲档）：内联／引用／引用并覆盖——合同层怎么读、保存时怎么解析与检查。
// 规格见 docs/agent-definition/02-agent.md 第六节、04-workflow.md 第三节。
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb, type DB } from '../db.js';
import { shutdownPool } from '../db/pg.js';
import { writeTestProject } from './project-fixture.js';
import { archiveLibraryAgent, saveLibraryAgent } from '../agents-library.js';
import { collectProjectIssues, resolveNodeAgent } from '../workflow-project.js';
import { agentProfileOf, toolsOf } from '../engine.js';
import { agentWritesWorkspace, applyAgentOverrides, readAgentRef, type AgentDefinition, type AgentInline } from '../../shared/schemas/agentDef.js';
import { collectWorkflowIssues, agentSpecOf, deliverablesOf, type WorkflowDoc, type WorkflowNode } from '../workflow.js';

let repoRoot = '';
let db: DB;
const dirs: string[] = [];

beforeAll(async () => {
  repoRoot = mkdtempSync(path.join(tmpdir(), 'hardesk-agent-node-'));
  dirs.push(repoRoot);
  mkdirSync(path.join(repoRoot, '.git'), { recursive: true });
  mkdirSync(path.join(repoRoot, 'SKILLS', 'demo-skill'), { recursive: true });
  writeFileSync(path.join(repoRoot, 'SKILLS', 'demo-skill', 'SKILL.md'), '---\nname: demo-skill\ndescription: 测试技能\n---\n');
  writeTestProject(repoRoot, { agents: [] });
  db = await openDb(':memory:');
});

afterAll(async () => {
  await shutdownPool();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const inline = {
  type: 'inline', name: '撰稿', model: { id: 'glm-5.4', effort: 'low' }, harness: 'pi', mode: 'implement',
  tools: [{ type: 'builtin' }], system: '你是撰稿。', skills: [{ id: 'demo-skill' }],
} as unknown as AgentInline;
const node = (name: string, parameters: Record<string, unknown>): WorkflowNode => ({ name, type: 'hardesk.station.agent', typeVersion: 1, position: [0, 0], parameters });
const intake: WorkflowNode = { name: '进件', type: 'hardesk.station.intake', typeVersion: 1, position: [0, 0], parameters: {} };
const done: WorkflowNode = { name: '完成', type: 'hardesk.station.done', typeVersion: 1, position: [600, 0], parameters: {} };
/** 进件 → names… → 完成 的一条直线 */
const line = (names: string[]): WorkflowDoc => {
  const chain = ['进件', ...names, '完成'];
  return {
    name: 'line', nodes: [intake, ...names.map(n => node(n, {})), done],
    connections: Object.fromEntries(chain.slice(0, -1).map((from, i) => [from, { main: [[{ node: chain[i + 1]!, type: 'main', index: 0 }]] }])),
  };
};

describe('合同层：节点参数里的 agent 三种写法', () => {
  it('内联：读出完整定义，缺省补齐；没选模型／执行器／行为档各有一句指路', () => {
    const ok = readAgentRef(inline);
    expect(ok.problems).toEqual([]);
    expect(ok.ref).toMatchObject({ type: 'inline', name: '撰稿', description: '', metadata: {}, harness: 'pi', mode: 'implement', tools: [{ type: 'builtin' }], memory: [], limits: {} });
    const bad = readAgentRef({ type: 'inline', tools: [] });
    expect(bad.ref).toBeNull();
    expect(bad.problems).toEqual([
      '内联的 Agent 没选模型（parameters.agent.model.id）',
      '内联的 Agent 没选执行器（parameters.agent.harness 只认 pi/dsh）',
      '内联的 Agent 没选行为档（parameters.agent.mode 只认 auto/plan/ask/implement）',
    ]);
  });

  it('引用：id 合规、版本可省；引用并覆盖只认 Agent 定义里的字段', () => {
    expect(readAgentRef({ type: 'agent', id: 'writer' })).toEqual({ ref: { type: 'agent', id: 'writer' }, problems: [] });
    expect(readAgentRef({ type: 'agent', id: 'writer', version: 3 })).toEqual({ ref: { type: 'agent', id: 'writer', version: 3 }, problems: [] });
    expect(readAgentRef({ type: 'agent', id: 'Writer' }).problems).toContain('parameters.agent.id id 只能用小写字母、数字、连字符，以字母或数字开头，最长 64 个字符');
    expect(readAgentRef({ type: 'agent', id: 'writer', version: 0 }).problems).toContain('parameters.agent.version 须为正整数（不写＝跟随最新）');
    const over = readAgentRef({ type: 'agent_with_overrides', id: 'writer', model: { id: 'glm-5.3-flash' }, instruction: '不是 Agent 的字段' });
    expect(over.ref).toBeNull();
    expect(over.problems).toEqual(['parameters.agent.instruction 不是 Agent 的字段——引用并覆盖只能改 Agent 定义里的字段']);
    expect(readAgentRef({ type: 'agent_with_overrides', id: 'writer', model: { id: 'glm-5.3-flash' } }).ref).toEqual({ type: 'agent_with_overrides', id: 'writer', model: { id: 'glm-5.3-flash' } });
    expect(readAgentRef({ type: 'copy' }).problems).toContain('parameters.agent.type 只认 inline（内联）、agent（引用）、agent_with_overrides（引用并覆盖）');
    expect(readAgentRef(undefined).ref).toBeNull();
    // 运行上限写错要点名到那一项，不能静默丢弃
    expect(readAgentRef({ ...inline, limits: { maxCredits: -1, foo: 1 } })).toEqual({ ref: null, problems: ['parameters.agent.limits 不认识的键：foo（只认 maxCredits、maxRetries）', 'parameters.agent.limits maxCredits 须为大于 0 的整数'] });
  });

  it('流程合同：Agent 节点没有 agent 报问题；旧的平铺字段被指路；旧字段不再是合法写法', () => {
    const doc = line(['甲']);
    doc.nodes[1]!.parameters = { instruction: '写一句', delivers: [{ name: '稿', kind: 'doc' }], modelRef: 'glm-5.4', access: 'write' };
    const messages = collectWorkflowIssues(doc);
    expect(messages).toContainEqual(expect.stringContaining('parameters.agent 须为对象'));
    expect(messages).toContainEqual(expect.stringContaining('还留着旧的平铺字段（modelRef、access）'));
    // 运行上限早期的平铺写法：引擎只读 Agent 定义上的 limits，写在节点参数上不生效——要点名指路，不能放行
    doc.nodes[1]!.parameters = { agent: inline, instruction: '写一句', delivers: [{ name: '稿', kind: 'doc' }], maxCredits: 6000000, maxRetries: 1 };
    const flatLimits = collectWorkflowIssues(doc);
    expect(flatLimits).toHaveLength(1);
    expect(flatLimits[0]).toContain('运行上限写错了位置（maxCredits、maxRetries 写在节点参数上，不会生效）');
    expect(flatLimits[0]).toContain('parameters.agent.limits');
    // 上限放进 Agent 定义就是合法写法
    doc.nodes[1]!.parameters = { agent: { ...inline, limits: { maxCredits: 6000000, maxRetries: 1 } }, instruction: '写一句', delivers: [{ name: '稿', kind: 'doc' }] };
    expect(collectWorkflowIssues(doc)).toEqual([]);
    doc.nodes[1]!.parameters = { agent: inline, instruction: '写一句', delivers: [{ name: '稿', kind: 'doc' }] };
    expect(collectWorkflowIssues(doc)).toEqual([]);
  });

  it('「本步改动」：内联带内置工具集且行为档 auto／implement 才多交；plan／ask、不带工具的不交；引用的先按会交算', () => {
    const names = (parameters: Record<string, unknown>) => deliverablesOf(node('甲', { delivers: [{ name: '稿', kind: 'doc' }], ...parameters })).map(d => d.name);
    expect(names({ agent: inline })).toEqual(['稿', '本步改动（甲）']);
    expect(names({ agent: { ...inline, mode: 'plan' } })).toEqual(['稿']);
    expect(names({ agent: { ...inline, tools: [] } })).toEqual(['稿']);
    expect(names({ agent: { type: 'agent', id: 'writer' } })).toEqual(['稿', '本步改动（甲）']);
    expect(agentWritesWorkspace(inline)).toBe(true);
    // 给执行器的是 Pi 的工具名：list 对应 Pi 的 ls 与 find 两个（与改造前只读预设的 read,grep,find,ls 一致）
    expect(toolsOf({ ...inline, id: 'x', version: 1 } as unknown as AgentDefinition)).toEqual({ access: 'write', allowed: ['read', 'grep', 'ls', 'find', 'write', 'edit', 'bash'], withheld: [] });
    expect(toolsOf({ ...inline, id: 'x', version: 1, mode: 'ask' } as unknown as AgentDefinition)).toEqual({ access: 'read', allowed: ['read', 'grep', 'ls', 'find'], withheld: [] });
    expect(toolsOf({ ...inline, id: 'x', version: 1, tools: [] } as unknown as AgentDefinition).access).toBe('none');
    // 逐工具开关与审批：enabled:false 的拿掉；always_ask 的这次不放行（列进 withheld），人批准后放行那一个
    const gated = { ...inline, id: 'x', version: 1, tools: [{ type: 'builtin', configs: [{ name: 'edit', enabled: false }, { name: 'bash', permission_policy: { type: 'always_ask' } }] }] } as unknown as AgentDefinition;
    expect(toolsOf(gated)).toEqual({ access: 'write', allowed: ['read', 'grep', 'ls', 'find', 'write'], withheld: [{ name: 'bash' }] });
    expect(toolsOf(gated, 'bash')).toEqual({ access: 'write', allowed: ['read', 'grep', 'ls', 'find', 'write', 'bash'], withheld: [] });
    // 只读档里把三个写工具都关掉＝只读（能不能改工作区按这次实际放行的算）；全关＝不带工具
    const readOnly = { ...inline, id: 'x', version: 1, tools: [{ type: 'builtin', configs: ['write', 'edit', 'bash'].map(name => ({ name, enabled: false })) }] } as unknown as AgentDefinition;
    expect(toolsOf(readOnly).access).toBe('read');
    expect(agentWritesWorkspace(readOnly)).toBe(false);
  });
});

describe('保存时的解析与项目级检查', () => {
  it('内联原样；引用读库（不钉＝最新，钉了＝那一版快照）；引用并覆盖按字段整体替换', async () => {
    const { agent: v1 } = await saveLibraryAgent({ repoRoot, db, patch: { id: 'writer', name: '撰稿', harness: 'pi', mode: 'implement', model: { id: 'glm-5.4', effort: 'low', params: { temperature: 0.3 } }, tools: [{ type: 'builtin' }], system: '第一版' }, actor: 't', via: 'test' });
    await saveLibraryAgent({ repoRoot, db, patch: { id: 'writer', system: '第二版' }, actor: 't', via: 'test' });
    expect(await resolveNodeAgent(db, repoRoot, node('甲', { agent: inline }))).toMatchObject({ ok: true, resolved: { agent: { name: '撰稿', system: '你是撰稿。', mode: 'implement' } } });
    expect(await resolveNodeAgent(db, repoRoot, node('甲', { agent: { type: 'agent', id: 'writer' } }))).toMatchObject({ ok: true, resolved: { agent: { version: 2, system: '第二版' } } });
    expect(await resolveNodeAgent(db, repoRoot, node('甲', { agent: { type: 'agent', id: 'writer', version: 1 } }))).toMatchObject({ ok: true, resolved: { agent: { version: 1, system: '第一版' } } });
    // 覆盖是整体替换：写了 model 就把 model 整只换掉（params 不保留），没写的跟随库里的
    const over = await resolveNodeAgent(db, repoRoot, node('甲', { agent: { type: 'agent_with_overrides', id: 'writer', model: { id: 'glm-5.3-flash' }, mode: 'plan' } }));
    expect(over).toMatchObject({ ok: true, resolved: { agent: { model: { id: 'glm-5.3-flash' }, mode: 'plan', system: '第二版', name: '撰稿' } } });
    expect((over as { resolved: { agent: AgentDefinition } }).resolved.agent.model.params).toBeUndefined();
  });

  it('匿名内联：没写 name 的显示名取节点名，保存和运行都认', async () => {
    const { name: _name, ...anonymous } = inline;
    expect(await resolveNodeAgent(db, repoRoot, node('撰稿位', { agent: anonymous }))).toMatchObject({ ok: true, resolved: { agent: { name: '撰稿位' } } });
    const doc = line(['撰稿位']);
    doc.nodes[1]!.parameters = { agent: anonymous, instruction: '写', delivers: [{ name: '稿', kind: 'doc' }] };
    expect(await collectProjectIssues(repoRoot, db, doc)).toEqual([]);
  });

  it('库里没有、没有那一版、已归档、覆盖把定义改坏——各有一句人话', async () => {
    expect(await resolveNodeAgent(db, repoRoot, node('甲', { agent: { type: 'agent', id: 'nobody' } }))).toMatchObject({ ok: false, problems: ['Agent 库里没有「nobody」'] });
    expect(await resolveNodeAgent(db, repoRoot, node('甲', { agent: { type: 'agent', id: 'writer', version: 9 } }))).toMatchObject({ ok: false, problems: ['Agent「writer」没有第 9 版'] });
    expect(await resolveNodeAgent(db, repoRoot, node('甲', { agent: { type: 'agent_with_overrides', id: 'writer', mode: '随便' } }))).toMatchObject({ ok: false, problems: [expect.stringContaining('parameters.agent.mode')] });
    await saveLibraryAgent({ repoRoot, db, patch: { id: 'retired', name: '退役', harness: 'pi', mode: 'auto', model: { id: 'glm-5.4' } }, actor: 't', via: 'test' });
    await archiveLibraryAgent({ repoRoot, db, id: 'retired', actor: 't', via: 'test' });
    expect(await resolveNodeAgent(db, repoRoot, node('甲', { agent: { type: 'agent', id: 'retired' } }))).toMatchObject({ ok: false, problems: ['引用的 Agent「retired」已归档，不能再被新的引用——换一份，或另存一份新的'] });
  });

  it('项目级检查：内联的模型要绑供应商；下游不能接收一个不改工作区的 Agent 交不出的「本步改动」；不带工具的读不了文件类产物', async () => {
    const doc = line(['甲', '乙']);
    doc.nodes[1]!.parameters = { agent: { ...inline, model: { id: 'ghost-model' } }, instruction: '写', delivers: [{ name: '稿', kind: 'doc' }] };
    doc.nodes[2]!.parameters = { agent: inline, instruction: '审', delivers: [{ name: '意见', kind: 'doc' }], receives: ['稿'] };
    expect(await collectProjectIssues(repoRoot, db, doc)).toEqual([expect.stringContaining('的模型「ghost-model」没有绑定供应商')]);

    const doc2 = line(['甲', '乙']);
    doc2.nodes[1]!.parameters = { agent: { type: 'agent_with_overrides', id: 'writer', mode: 'plan' }, instruction: '出方案', delivers: [{ name: '方案', kind: 'doc' }] };
    doc2.nodes[2]!.parameters = { agent: inline, instruction: '照着做', delivers: [{ name: '稿', kind: 'doc' }], receives: ['本步改动（甲）'] };
    expect(await collectProjectIssues(repoRoot, db, doc2)).toEqual([expect.stringContaining('那个节点的 Agent 不改工作区，交不出这份产物')]);

    const doc3 = line(['甲', '乙']);
    doc3.nodes[1]!.parameters = { agent: { ...inline, tools: [{ type: 'builtin', configs: [] }] }, instruction: '产文件', delivers: [{ name: '附件', kind: 'file' }] };
    doc3.nodes[2]!.parameters = { agent: { ...inline, tools: [], mode: 'ask' }, instruction: '读文件', delivers: [{ name: '读后感', kind: 'doc' }], receives: ['附件'] };
    expect(await collectProjectIssues(repoRoot, db, doc3)).toEqual([expect.stringContaining('不带内置工具集，读不了')]);

    const doc4 = line(['甲']);
    doc4.nodes[1]!.parameters = { agent: { type: 'agent', id: 'writer' }, instruction: '写', delivers: [{ name: '稿', kind: 'doc' }] };
    expect(await collectProjectIssues(repoRoot, db, doc4)).toEqual([]);
  });
});

describe('运行档案', () => {
  it('从 Agent 定义建档案：模型、推理强度、模型参数、执行器、运行上限；名字缺省取节点名', () => {
    const agent: AgentDefinition = { id: 'x', name: '', description: '', metadata: {}, model: { id: 'glm-5.4', effort: 'high', params: { topP: 0.9 } }, harness: 'dsh', mode: 'auto', tools: [], system: '', skills: [], memory: [], limits: { maxCredits: 500 }, version: 1 };
    expect(agentProfileOf('节点甲', agent)).toEqual({ name: '节点甲', modelRef: 'glm-5.4', harness: 'dsh', thinking: 'high', params: { topP: 0.9 }, limits: { maxCredits: 500 } });
    expect(applyAgentOverrides(agent, { system: '换提示词', mode: 'plan' })).toMatchObject({ system: '换提示词', mode: 'plan', model: { id: 'glm-5.4' }, id: 'x', version: 1 });
    expect(agentSpecOf(node('甲', { agent: inline })).instruction).toBe('');
  });
});

describe('人工节点的打回意见不当接收清单选', () => {
  it('下游把人工节点的意见写进 receives：合同拦下并说明它是自动带回的返工材料', () => {
    const doc = line(['甲']);
    doc.nodes[1]!.parameters = { agent: inline, instruction: '写', delivers: [{ name: '稿', kind: 'doc' }], outputs: ['flow:通过', 'reject:打回'] };
    doc.nodes.push({ name: '签收', type: 'hardesk.human', typeVersion: 1, position: [300, 0], parameters: { outputs: ['flow:通过', 'reject:打回'], views: ['稿'] } });
    doc.nodes.push({ name: '完成', type: 'hardesk.station.done', typeVersion: 1, position: [600, 0], parameters: {} });
    doc.nodes = doc.nodes.filter(n => !(n.name === '完成' && n.position[0] === 600 && doc.nodes.filter(x => x.name === '完成').length > 1));
    doc.nodes[1]!.parameters.receives = ['验收意见'];
    doc.connections['甲'] = { main: [[{ node: '签收', type: 'main', index: 0 }], [{ node: '签收', type: 'main', index: 0 }]] };
    doc.connections['签收'] = { main: [[{ node: '完成', type: 'main', index: 0 }], [{ node: '甲', type: 'main', index: 0 }]] };
    const issues = collectWorkflowIssues(doc);
    expect(issues).toContainEqual(expect.stringContaining('是人工节点打回时自动带上的返工材料，不用在接收清单里选'));
  });
});

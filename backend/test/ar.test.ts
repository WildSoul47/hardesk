import { afterAll, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb } from '../db.js';
import { shutdownPool } from '../db/pg.js';
import { AR_ROLES, createArConfigStore, pillarSetHash } from '../ar-config.js';
import { arPrompt, checkArPillar, createArSession, listArSessions, updateArSession, type ArContext } from '../ar.js';
import type { ProviderConfig } from '../harness/registry.js';
import { memoryArConfigPort, envWithProviders, readyArConfig, testPillars, testProviders } from './ar-config-fixture.js';

afterAll(async () => { await shutdownPool(); });
const node = (name: string) => ({ name, type: 'hardesk.station.done', typeVersion: 1, position: [300, 0], parameters: {} });
const text = (value: unknown) => JSON.stringify(value);
const edgeList = (doc: { connections: Record<string, Record<string, ({ node: string }[] | null)[]>> }) =>
  Object.entries(doc.connections).flatMap(([from, types]) => (types.main ?? []).flatMap((targets, index) => [`${from}[${index}] → ${targets?.[0]?.node ?? '∅'}`]));
const entry = () => ({ name: '进件', type: 'hardesk.station.intake', typeVersion: 1, position: [0, 0], parameters: {} });
const terminal = () => ({ name: '完成', type: 'hardesk.station.done', typeVersion: 1, position: [400, 0], parameters: {} });
const worker = (name: string) => ({ name, type: 'hardesk.station.agent', typeVersion: 1, position: [200, 0],
  parameters: { instruction: name, delivers: [{ name, kind: 'doc' }],
    agent: { type: 'inline', name, model: { id: 'm' }, harness: 'pi', mode: 'ask', tools: [] } } });

describe('AR 建线会话', () => {
  it('给支柱的提示词写明运行上限的落点：内联 Agent 的 limits，不写在节点参数上（2026-12-23 实测：提示词漏了这一项，支柱把上限写成平铺的节点参数）', () => {
    const prompt = arPrompt('coe', { goal: '自迭代线', doc: { name: 'self-iteration', nodes: [], connections: {} }, decisions: [], round: 1, mode: 'design',
      humanKeys: [], priorIssues: [], facts: { taskSheet: '任务单', models: [], skills: [], commands: [], mcps: [], agents: [],
        project: { baseBranch: 'master', autoMerge: false, checks: [], keyedProviders: [] } } });
    expect(prompt).toContain('"limits":{"maxCredits"');
    expect(prompt).toContain('不要写到节点参数上');
  });

  it('坏 JSON 只重试出错的支柱，扁平差量与旧格式一起合并', async () => {
    const db = await openDb(':memory:');
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'hardesk-ar-format-'));
    const seen: string[] = [];
    const ctx: ArContext = { db, repoRoot, actor: 'owner', config: readyArConfig(), run: async role => {
      if (role === 'arbp' && !seen.includes(role)) {
        seen.push(role);
        // 真实失败形状：两个相邻改动之间少了包装对象的右花括号。
        return '{"message":"起草","changes":[{"op":"node","value":{"name":"进件"},{"op":"node","value":{"name":"完成"}}]}';
      }
      seen.push(role);
      if (role === 'arbp') return text({ message: '加入口', nodes: [{ ...node('进件'), type: 'hardesk.station.intake' }] });
      // CoE 排在后面，看得到「进件」：由它补终点并接线（连线只能连图里已有的节点）
      if (role === 'coe') return text({ message: '补上终点并接好线', changes: [{ op: 'node', value: node('完成') }, { op: 'wire', from: '进件', index: 0, to: '完成' }] });
      return text({ message: '没有其他修改' });
    } };
    try {
      const draft = await createArSession(ctx, { goal: '从选题到交稿', name: 'seo' });
      const next = await updateArSession(ctx, draft.id, { action: 'round', revision: draft.revision });
      expect(seen).toEqual(['arbp', 'arbp', 'coe', 'services']);
      expect(next).toMatchObject({ round: 1, doc: { connections: { 进件: { main: [[{ node: '完成' }]] } } } });
      expect(next.doc.nodes.map(n => n.name)).toEqual(['进件', '完成']);
      expect(next.designIssues.join(' ')).not.toContain('有冲突');
    } finally { rmSync(repoRoot, { recursive: true, force: true }); }
  });

  it.each([
    ['混用新旧字段', '{"message":"建议","changes":[],"nodes":[]}', 0, 2, /字段、类型或改动数/],
    ['预算不足以重试', '{"private-probe"', 180_000, 1, /JSON 语法无效/],
    ['执行超时', 'ETIMEDOUT', 0, 1, /模型等待超时/],
    ['Pi 事件流损坏', 'PI_INVALID_JSON', 0, 1, /无效的事件流/],
    ['输出超限', 'x'.repeat(160_001), 0, 1, /输出超出大小上限/],
  ] as const)('%s：不把其他支柱的改动写入草稿', async (_label, raw, elapsed, attempts, reason) => {
    const db = await openDb(':memory:');
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'hardesk-ar-failed-format-'));
    const now = performance.now.bind(performance);
    let shift = 0;
    const timeouts: number[] = [];
    const ctx: ArContext = { db, repoRoot, actor: 'owner', config: readyArConfig(), run: async (role, _input, _pillar, timeoutMs) => {
      if (role !== 'services') return text({ message: '补一个节点', nodes: [node('完成')] });
      timeouts.push(timeoutMs);
      if (raw === 'ETIMEDOUT' || raw === 'PI_INVALID_JSON') throw Object.assign(new Error('private-probe'), { code: raw });
      shift += elapsed || 2_000;
      return raw;
    } };
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now() + shift);
    try {
      const draft = await createArSession(ctx, { goal: '从选题到交稿', name: 'seo' });
      const next = await updateArSession(ctx, draft.id, { action: 'round', revision: draft.revision });
      expect(next).toMatchObject({ status: 'failed', round: 0, version: draft.version, doc: draft.doc });
      expect(next.messages.at(-1)).toMatchObject({ role: 'services', text: expect.stringMatching(reason) });
      expect(next.messages.at(-1)?.text).not.toContain('private-probe');
      expect(timeouts).toHaveLength(attempts);
      expect(timeouts[0]).toBe(180_000);
      if (attempts === 2) {
        expect(timeouts[1]).toBeGreaterThan(0);
        expect(timeouts[1]).toBeLessThanOrEqual(178_000);
      }
    } finally { clock.mockRestore(); rmSync(repoRoot, { recursive: true, force: true }); }
  });

  it.each([
    ['供应商余额不足', 'HTTP 402', '模型供应商余额不足（HTTP 402），请充值或更换 Key', false],
    ['供应商拒绝了 Key', 'HTTP 401', '模型供应商拒绝了这把 Key（HTTP 401），请检查凭据', false],
    ['供应商限流', 'HTTP 429', '模型供应商限流或过载', true],
    ['其它未完成', 'HTTP 500', '模型调用未完成', true],
    ['凭据没配好', 'NOT_CONFIGURED', '请检查模型绑定和凭据', false],
  ] as const)('%s：说清原因，只给重试有用的失败写「可重试」', async (_label, status, reason, retryable) => {
    const db = await openDb(':memory:');
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'hardesk-ar-provider-failure-'));
    const ctx: ArContext = { db, repoRoot, actor: 'owner', config: readyArConfig(), run: async role => {
      if (role !== 'services') return text({ message: '补一个节点', nodes: [node('完成')] });
      // 执行器原话里带着供应商的状态码，还有一段不该给用户看的细节（private-probe）。
      if (status === 'NOT_CONFIGURED') throw new Error('Pi 规划供应商未设置 API Key，private-probe');
      throw Object.assign(new Error(`Pi 模型调用未完成（stopReason=error）：${status} private-probe`), { code: 'PI_STOP_REASON' });
    } };
    try {
      const draft = await createArSession(ctx, { goal: '从选题到交稿', name: 'seo' });
      const next = await updateArSession(ctx, draft.id, { action: 'round', revision: draft.revision });
      expect(next).toMatchObject({ status: 'failed', doc: draft.doc });
      expect(next.messages.at(-1)).toEqual({ role: 'services', text: `${reason}；草稿未改${retryable ? '，可重试' : ''}。` });
    } finally { rmSync(repoRoot, { recursive: true, force: true }); }
  });

  it('启用演练的失败原因用同一套文案', async () => {
    const db = await openDb(':memory:');
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'hardesk-ar-check-billing-'));
    const store = createArConfigStore(memoryArConfigPort({ draft: testPillars() }), repoRoot, envWithProviders(testProviders()));
    try {
      const result = await checkArPillar(store, { repoRoot, db, role: 'arbp', actor: 'admin', run: async () => {
        throw Object.assign(new Error('Pi 模型调用未完成（stopReason=error）：HTTP 402 private-probe'), { code: 'PI_STOP_REASON' });
      } });
      expect(result).toMatchObject({ ok: false, message: '模型供应商余额不足（HTTP 402），请充值或更换 Key' });
    } finally { rmSync(repoRoot, { recursive: true, force: true }); }
  });

  it('模型推理耗时会波动：单次调用超过旧的 60 秒也能采纳，演练同样放宽', async () => {
    const db = await openDb(':memory:');
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'hardesk-ar-slow-model-'));
    const now = performance.now.bind(performance);
    // 模拟每根支柱都想了 90 秒才回（deepseek-flash 跑真实建线任务实测 31–77 秒）
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now() + 90_000);
    const timeouts: number[] = [];
    const ctx: ArContext = { db, repoRoot, actor: 'owner', config: readyArConfig(), run: async (_role, _input, _pillar, timeoutMs) => {
      timeouts.push(timeoutMs);
      return text({ message: '想清楚之后的建议', nodes: [node('完成')] });
    } };
    try {
      const draft = await createArSession(ctx, { goal: '从选题到交稿', name: 'seo' });
      const next = await updateArSession(ctx, draft.id, { action: 'round', revision: draft.revision });
      expect(next).toMatchObject({ status: 'idle', round: 1 });
      expect(next.doc.nodes.map(n => n.name)).toEqual(['完成']);
      expect(timeouts).toEqual([180_000, 180_000, 180_000]);
      const store = createArConfigStore(memoryArConfigPort({ draft: testPillars() }), repoRoot, envWithProviders(testProviders()));
      const result = await checkArPillar(store, { repoRoot, db, role: 'arbp', actor: 'admin', run: async (_role, _input, _pillar, timeoutMs) => {
        timeouts.push(timeoutMs);
        return text({ message: '演练通过' });
      } });
      expect(result).toMatchObject({ ok: true, message: '演练通过' });
      expect(timeouts[3]).toBe(180_000);
    } finally { clock.mockRestore(); rmSync(repoRoot, { recursive: true, force: true }); }
  });

  it('三支柱依次在同一份草稿上工作：后者看得到前者的改动和已提的问题；人拍板后同一草稿继续', async () => {
    const db = await openDb(':memory:');
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'hardesk-ar-'));
    const seen: { role: string; doc: string[]; earlier: string[]; open: string[] }[] = [];
    const ctx: ArContext = { db, repoRoot, actor: 'owner', config: readyArConfig(), run: async (role, input) => {
      seen.push({ role, doc: input.doc.nodes.map(n => n.name), earlier: (input.earlier ?? []).map(e => e.role), open: (input.openQuestions ?? []).map(q => q.id) });
      if (role === 'arbp' && !input.decisions.length) return text({ message: '需要确定交付边界。', questions: [{ id: 'scope', text: '只交稿吗？', recommendation: '只交稿', impact: '不加发布节点', dependsOn: [] }] });
      if (role === 'coe') return text({ message: '补上完成节点。', changes: [{ op: 'node', value: node('完成') }] });
      return text({ message: '无其他补充。' });
    } };
    try {
      const draft = await createArSession(ctx, { goal: '从选题到交稿', name: 'seo' });
      const first = await updateArSession(ctx, draft.id, { action: 'round', revision: draft.revision });
      expect(seen).toEqual([
        { role: 'arbp', doc: [], earlier: [], open: [] },
        { role: 'coe', doc: [], earlier: ['arbp'], open: ['arbp:scope'] },
        { role: 'services', doc: ['完成'], earlier: ['arbp', 'coe'], open: ['arbp:scope'] },
      ]);
      expect(first.status).toBe('waiting');
      expect(first.doc.nodes.some(n => n.name === '完成')).toBe(true);
      await expect(updateArSession(ctx, draft.id, { action: 'round', revision: first.revision })).rejects.toMatchObject({ status: 409 });
      expect(seen).toHaveLength(3);
      await expect(updateArSession(ctx, draft.id, { action: 'answer', revision: first.revision, answers: {} })).rejects.toMatchObject({ status: 400 });
      const answered = await updateArSession(ctx, draft.id, { action: 'answer', revision: first.revision, answers: { [first.questions[0]!.id]: '只交稿' } });
      const next = await updateArSession(ctx, draft.id, { action: 'round', revision: answered.revision });
      expect(next.round).toBe(2);
      expect(next.decisions[0]?.answer).toBe('只交稿');
      expect((await listArSessions(db, 'owner'))[0]).toMatchObject({ id: draft.id, revision: next.revision });
      expect(await listArSessions(db, 'other')).toEqual([]);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('重开父决定时仅作废依赖分支，保留独立的待答问题', async () => {
    const db = await openDb(':memory:');
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'hardesk-ar-reopen-'));
    const q = (id: string, dependsOn: string[] = []) => ({ id, text: id, recommendation: '建议', impact: '影响', dependsOn });
    const ctx: ArContext = { db, repoRoot, actor: 'owner', config: readyArConfig(), run: async (role, input) => text({ message: '一轮意见', questions:
      input.round === 1 && role === 'arbp' ? [q('parent')] : input.round === 2 && role === 'coe' ? [q('child', ['arbp:parent'])]
        : input.round >= 3 && role === 'services' ? [q('independent')] : [],
    }) };
    try {
      let s = await createArSession(ctx, { goal: '新线', name: 'reopen' });
      const act = async (action: string, extra: object = {}) => { s = await updateArSession(ctx, s.id, { action, revision: s.revision, ...extra }); };
      await act('round');
      await act('answer', { answers: { 'arbp:parent': '旧决定' } });
      await act('round');
      await act('answer', { answers: { 'coe:child': '旧子决定' } });
      await act('round');
      await act('reopen', { questionId: 'coe:child' });
      expect(s.questions.map(item => item.id)).toEqual(['services:independent', 'coe:child']);
      expect(s.questions[1]?.dependsOn).toEqual(['arbp:parent']);
      await act('answer', { answers: { 'services:independent': '独立决定', 'coe:child': '重答子决定' } });
      await act('reopen', { questionId: 'arbp:parent' });
      expect(s.decisions.map(d => d.id)).toEqual(['services:independent']);
      expect(s.messages.some(m => m.text.includes('旧子决定'))).toBe(true);
    } finally { rmSync(repoRoot, { recursive: true, force: true }); }
  });

  it('后面的支柱调整前面的改动会被采纳并留痕；模型失败不覆盖草稿，迟到结果不能覆盖画布', async () => {
    const db = await openDb(':memory:');
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'hardesk-ar-race-'));
    const ctx: ArContext = { db, repoRoot, actor: 'owner', config: readyArConfig() };
    const act = (s: { id: string; revision: number }, action: string, extra: object = {}) => updateArSession(ctx, s.id, { action, revision: s.revision, ...extra });
    try {
      const s = await createArSession(ctx, { goal: '新线', name: 'draft' });
      // CoE 看得到 ARBP 刚加的「结束」，在它的基础上调整：同一轮里后者为准，不算支柱冲突，但要留痕。
      ctx.run = async role => text({ message: '建议', changes: role === 'services' ? [] : [{ op: 'node', value: { ...node('结束'), parameters: { role } } }] });
      const adjusted = await act(s, 'round');
      expect(adjusted.doc.nodes).toHaveLength(1);
      expect(adjusted.doc.nodes[0]?.parameters).toEqual({ role: 'coe' });
      expect(adjusted.designIssues).not.toContainEqual(expect.stringContaining('有冲突'));
      expect(adjusted.messages).toContainEqual({ role: 'system', text: '本轮 CoE 调整了 ARBP 提出的「结束」（节点）。' });
      ctx.run = async role => role === 'services' ? 'invalid' : text({ message: '建议', changes: [{ op: 'node', value: node('结束') }] });
      const failed = await act(adjusted, 'round');
      expect(failed.status).toBe('failed');
      expect(failed.doc).toEqual(adjusted.doc);
      let signalEntered!: () => void, signalUnblock!: () => void;
      const entered = new Promise<void>(resolve => { signalEntered = resolve; });
      const unblock = new Promise<void>(resolve => { signalUnblock = resolve; });
      ctx.run = async role => {
        if (role === 'arbp') { signalEntered(); await unblock; }
        return text({ message: '迟到的建议', changes: [{ op: 'node', value: node('结束') }] });
      };
      const running = act(failed, 'round');
      const rejected = expect(running).rejects.toMatchObject({ status: 409 });
      await entered;
      const [latest] = await listArSessions(db, 'owner');
      expect(latest?.status).toBe('running');
      try { await act(latest!, 'save', { doc: { ...failed.doc, nodes: [node('人工版')] } }); }
      finally { signalUnblock(); }
      await rejected;
      expect((await listArSessions(db, 'owner'))[0]?.doc.nodes.map(n => n.name)).toEqual(['人工版']);
      expect(existsSync(path.join(repoRoot, 'workflows'))).toBe(false);
    } finally { rmSync(repoRoot, { recursive: true, force: true }); }
  });

  it('附议：同一个问题只留一条，并记下哪几根都问过', async () => {
    const db = await openDb(':memory:');
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'hardesk-ar-echo-'));
    const q = () => ({ id: 'scope', text: '只交稿，不发布吗？', recommendation: '只交稿', impact: '不加发布节点', dependsOn: [] });
    const ctx: ArContext = { db, repoRoot, actor: 'owner', config: readyArConfig(), run: async role => {
      if (role === 'arbp') return text({ message: '先定范围。', questions: [q()] });
      if (role === 'coe') return text({ message: '我也认为要先定范围。', echoes: ['arbp:scope'] });
      return text({ message: '同样需要先回答。', questions: [q()] }); // 文字完全相同＝附议
    } };
    try {
      const draft = await createArSession(ctx, { goal: '从选题到交稿', name: 'seo' });
      const next = await updateArSession(ctx, draft.id, { action: 'round', revision: draft.revision });
      expect(next.questions).toHaveLength(1);
      expect(next.questions[0]).toMatchObject({ id: 'arbp:scope', role: 'arbp', raisedBy: ['arbp', 'coe', 'services'] });
      expect(next.messages.filter(m => m.text.includes('只交稿，不发布吗？'))).toHaveLength(1);
    } finally { rmSync(repoRoot, { recursive: true, force: true }); }
  });

  it('复诊：后者看得到前面的诊断意见，即使提议了改动也不改图', async () => {
    const db = await openDb(':memory:');
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'hardesk-ar-diagnose-'));
    const seen: string[][] = [];
    const ctx: ArContext = { db, repoRoot, actor: 'owner', config: readyArConfig(), run: async (role, input) => {
      seen.push((input.earlier ?? []).map(e => e.role));
      return text({ message: `诊断 ${role}`, nodes: [node(`${role}的建议`)] });
    } };
    try {
      const draft = await createArSession(ctx, { goal: '新线', name: 'diag' });
      const next = await updateArSession(ctx, draft.id, { action: 'diagnose', revision: draft.revision });
      expect(next.doc).toEqual(draft.doc);
      expect(seen).toEqual([[], ['arbp'], ['arbp', 'coe']]);
      expect(next.diagnosis.map(d => d.text)).toEqual(['诊断 arbp', '诊断 coe', '诊断 services']);
    } finally { rmSync(repoRoot, { recursive: true, force: true }); }
  });

  it('后面的支柱可以删掉不再用的节点：进出两侧的连线一起清掉，并留痕', async () => {
    const db = await openDb(':memory:');
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'hardesk-ar-remove-'));
    // 真实跑里的情形：CoE 调整结构后，ARBP 的「选题短名单」不再有任何线连过去。
    const ctx: ArContext = { db, repoRoot, actor: 'owner', config: readyArConfig(), run: async role => role === 'arbp' ? text({ message: '先画一版骨架。',
      nodes: [entry(), worker('机会盘点'), worker('选题短名单'), terminal()],
      wires: [{ from: '进件', index: 0, to: '机会盘点' }, { from: '机会盘点', index: 0, to: '选题短名单' }, { from: '选题短名单', index: 0, to: '完成' }] })
      : role === 'coe' ? text({ message: '机会这一段先不建。', removed: ['选题短名单'], wires: [{ from: '机会盘点', index: 0, to: '完成' }] })
      : text({ message: '没有其他修改。' }) };
    try {
      const draft = await createArSession(ctx, { goal: '新线', name: 'remove' });
      const next = await updateArSession(ctx, draft.id, { action: 'round', revision: draft.revision });
      expect(next.doc.nodes.map(n => n.name)).toEqual(['进件', '机会盘点', '完成']);
      expect(edgeList(next.doc)).toEqual(['进件[0] → 机会盘点', '机会盘点[0] → 完成']);
      expect(next.designIssues).not.toContainEqual(expect.stringContaining('无法从进件到达'));
      expect(next.messages).toContainEqual({ role: 'system', text: '本轮 CoE 移除了 ARBP 提出的「选题短名单」（节点）。' });
    } finally { rmSync(repoRoot, { recursive: true, force: true }); }
  });

  it('人工改过的节点、或连着它的连线，不能被支柱删掉；进件不能删', async () => {
    const db = await openDb(':memory:');
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'hardesk-ar-remove-guard-'));
    const ctx: ArContext = { db, repoRoot, actor: 'owner', config: readyArConfig(), run: async role => role === 'arbp' ? text({ message: '骨架。',
      nodes: [entry(), worker('甲'), worker('乙'), terminal()],
      wires: [{ from: '进件', index: 0, to: '甲' }, { from: '甲', index: 0, to: '乙' }, { from: '乙', index: 0, to: '完成' }] })
      : text({ message: '没有其他修改。' }) };
    const act = (s: { id: string; revision: number }, action: string, extra: object = {}) => updateArSession(ctx, s.id, { action, revision: s.revision, ...extra });
    try {
      const draft = await createArSession(ctx, { goal: '新线', name: 'guard' });
      const first = await act(draft, 'round');
      // 人改过「乙」的指令，也把「甲」出口 0 的连线改到了「完成」
      await act(first, 'save', { doc: { ...first.doc,
        nodes: first.doc.nodes.map(n => n.name === '乙' ? { ...n, parameters: { ...n.parameters, instruction: '人工改过的指令' } } : n),
        connections: { ...first.doc.connections, 甲: { main: [[{ node: '完成', type: 'main', index: 0 }]] } } } });
      const saved = (await listArSessions(db, 'owner'))[0]!;
      ctx.run = async role => role === 'coe' ? text({ message: '清掉旧的。', removed: ['甲', '乙', '进件'] }) : text({ message: '没有其他修改。' });
      const next = await act(saved, 'round');
      expect(next.doc.nodes.map(n => n.name)).toEqual(['进件', '甲', '乙', '完成']);
      // 挡下删除时点名是哪一处人工决定：「乙」本身、「甲」出口 0 那根线。
      expect(next.designIssues).toEqual(expect.arrayContaining([
        '「wire:甲:0」已有人工决定，已保留人工改动。', '「node:乙」已有人工决定，已保留人工改动。', '「进件」是进件入口，不能删除。',
      ]));
      expect(next.messages.some(m => m.text.includes('移除了'))).toBe(false);
    } finally { rmSync(repoRoot, { recursive: true, force: true }); }
  });

  it('启用演练里删掉骨架的进件或终点，判不通过', async () => {
    const db = await openDb(':memory:');
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'hardesk-ar-remove-check-'));
    const store = createArConfigStore(memoryArConfigPort({ draft: testPillars() }), repoRoot, envWithProviders(testProviders()));
    try {
      const noTerminal = await checkArPillar(store, { repoRoot, db, role: 'arbp', actor: 'admin', run: async () => text({ message: '换个终点。', removed: ['完成'] }) });
      expect(noTerminal).toMatchObject({ ok: false, message: expect.stringContaining('删掉了终点节点') });
      const noEntry = await checkArPillar(store, { repoRoot, db, role: 'arbp', actor: 'admin', run: async () => text({ message: '不要入口。', changes: [], removed: ['进件'] }) });
      expect(noEntry).toMatchObject({ ok: false, message: expect.stringContaining('不符合建线要求') });
    } finally { rmSync(repoRoot, { recursive: true, force: true }); }
  });

  it('未就绪不开新会话、不起轮次，草稿照旧可存；换配置下一轮才生效并留提示', async () => {
    const db = await openDb(':memory:');
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'hardesk-ar-config-'));
    const providers: Record<string, ProviderConfig> = {
      a: { apiKeyEnv: 'HARDESK_PI_KEY_A_TEST', baseURL: 'https://example.test/v1', models: ['m-arbp'] },
      b: { apiKeyEnv: 'HARDESK_PI_KEY_B_TEST', baseURL: 'https://example.test/v1', models: ['m-coe'] },
      c: { apiKeyEnv: 'HARDESK_PI_KEY_C_TEST', baseURL: 'https://example.test/v1', models: ['m-services'] },
    };
    const port = memoryArConfigPort({
      enabled: { version: 1, pillars: testPillars(), verifiedAt: '2026-12-09T00:00:00.000Z', verifiedBy: 'admin' },
    });
    const config = createArConfigStore(port, repoRoot, envWithProviders(providers));
    const used: { role: string; model: string; responsibility: string | undefined }[] = [];
    const ctx: ArContext = { db, repoRoot, actor: 'owner', config, run: async (role, _input, pillar) => {
      used.push({ role, model: pillar.modelRef, responsibility: pillar.responsibility });
      return text({ message: '按角色给的结论', changes: [{ op: 'node', value: node('完成') }] });
    } };
    try {
      delete providers.b;
      await expect(createArSession(ctx, { goal: '新线', name: 'gated' })).rejects.toMatchObject({
        name: 'ArNotReadyError', problems: [{ role: 'coe', text: expect.stringContaining('不在本项目任何供应商的模型列表里') }],
      });
      expect(await listArSessions(db, 'owner')).toEqual([]);
      providers.b = { apiKeyEnv: 'HARDESK_PI_KEY_B_TEST', baseURL: 'https://example.test/v1', models: ['m-coe'] };
      const s = await createArSession(ctx, { goal: '新线', name: 'gated' });
      expect(s.configVersion).toBe(1);
      // 启用第 2 版：换执行条件之外还给 CoE 钉住库里第 2 版，下一轮就该按新的引用来
      const next = { ...testPillars(), coe: { id: 'coe' as const, version: 2 } };
      await config.saveDraft(next, (await config.state()).revision);
      for (const role of AR_ROLES) await config.recordCheck(role, pillarSetHash(next), { ok: true, message: '通过' }, 'admin');
      await config.enable('admin', (await config.state()).revision);
      delete providers.c;
      await expect(updateArSession(ctx, s.id, { action: 'round', revision: s.revision })).rejects.toMatchObject({
        name: 'ArNotReadyError', problems: [{ role: 'services', text: expect.stringContaining('不在本项目任何供应商的模型列表里') }],
      });
      expect((await listArSessions(db, 'owner'))[0]).toMatchObject({ revision: s.revision, round: 0, status: 'idle' });
      const saved = await updateArSession(ctx, s.id, { action: 'save', revision: s.revision, doc: { name: 'gated', nodes: [node('人工版')], connections: {} } });
      expect(saved.doc.nodes.map(n => n.name)).toEqual(['人工版']);
      providers.c = { apiKeyEnv: 'HARDESK_PI_KEY_C_TEST', baseURL: 'https://example.test/v1', models: ['m-services'] };
      const round = await updateArSession(ctx, saved.id, { action: 'round', revision: saved.revision });
      expect(round.configVersion).toBe(2);
      expect(round.messages.filter(m => m.role === 'system')).toEqual([{ role: 'system', text: '本轮起使用第 2 版三支柱配置。' }]);
      expect(used.map(u => [u.role, u.model])).toEqual([
        ['arbp', 'm-arbp'], ['coe', 'm-coe'], ['services', 'm-services'],
      ]);
      // 职责说明不再随配置行走：来自库里那份 Agent 的 system（夹具替身的占位文案）
      expect(used.map(u => u.responsibility?.slice(0, 2))).toEqual(['职责', '职责', '职责']);
      const again = await updateArSession(ctx, round.id, { action: 'round', revision: round.revision });
      expect(again.messages.filter(m => m.role === 'system')).toHaveLength(1); // 版本没变就不再重复提示
    } finally { rmSync(repoRoot, { recursive: true, force: true }); }
  });

  it('同一根支柱对同一出口先拆后接：采纳最后一次，不算支柱冲突', async () => {
    const db = await openDb(':memory:');
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'hardesk-ar-rewire-'));
    const ctx: ArContext = { db, repoRoot, actor: 'owner', config: readyArConfig(), run: async (role, input) => text({ message: '补上起草节点。',
      // 骨架也由支柱自己搭（人工保存过的连线受保护，本来就不会被改走）
      changes: role !== 'arbp' ? [] : input.round === 1 ? [
        { op: 'node', value: { name: '进件', type: 'hardesk.station.intake', typeVersion: 1, position: [0, 0], parameters: {} } },
        { op: 'node', value: { ...node('完成'), position: [480, 0] } },
        { op: 'wire', from: '进件', index: 0, to: '完成' },
      ] : [
        // 真实模型（DeepSeek）实测的常见写法：先把「进件→完成」拆掉，再把进件接到新节点
        { op: 'wire', from: '进件', index: 0, to: null },
        { op: 'node', value: { ...node('起草'), type: 'hardesk.station.agent', parameters: { instruction: '起草周报', delivers: [{ name: '周报', kind: 'doc' }], agent: { type: 'inline', name: '起草', model: { id: 'm' }, harness: 'pi', mode: 'ask', tools: [] } } } },
        { op: 'wire', from: '进件', index: 0, to: '起草' },
        { op: 'wire', from: '起草', index: 0, to: '完成' },
      ] }) };
    const wiresOf = (doc: { connections: Record<string, Record<string, ({ node: string }[] | null)[]>> }) =>
      Object.entries(doc.connections).flatMap(([from, types]) => (types.main ?? []).flatMap((targets, index) => [`${from}[${index}] → ${targets?.[0]?.node ?? '∅'}`]));
    try {
      const s = await createArSession(ctx, { goal: '新线', name: 'rewire' });
      expect(wiresOf(s.doc)).toEqual([]);
      const first = await updateArSession(ctx, s.id, { action: 'round', revision: s.revision });
      expect(wiresOf(first.doc)).toEqual(['进件[0] → 完成']);
      const round = await updateArSession(ctx, s.id, { action: 'round', revision: first.revision });
      expect(wiresOf(round.doc)).toEqual(['进件[0] → 起草', '起草[0] → 完成']);
      expect(round.designIssues).not.toContainEqual(expect.stringContaining('有冲突'));
    } finally { rmSync(repoRoot, { recursive: true, force: true }); }
  });

  it('验证演练：先拆后接与悬空连线放行，脚本与写入提议照收，真越界与坏输出给出具体原因', async () => {
    const db = await openDb(':memory:');
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'hardesk-ar-verify-'));
    const store = createArConfigStore(memoryArConfigPort({ draft: testPillars() }), repoRoot, envWithProviders(testProviders()));
    const agent = (name: string, extra: Record<string, unknown> = {}) => ({ op: 'node', value: { ...node(name), type: 'hardesk.station.agent',
      parameters: { instruction: '起草', delivers: [{ name: '周报', kind: 'doc' }],
        agent: { type: 'inline', name, model: { id: 'm-arbp' }, harness: 'pi', mode: 'ask', tools: [], ...extra } } } });
    const cases: { name: string; output: unknown; ok: boolean; message: string | RegExp }[] = [
      { name: '先拆后接同一出口', ok: true, message: '补上起草节点。', output: { message: '补上起草节点。', changes: [
        { op: 'wire', from: '进件', index: 0, to: null }, agent('起草'),
        { op: 'wire', from: '进件', index: 0, to: '起草' }, { op: 'wire', from: '起草', index: 0, to: '完成' } ] } },
      { name: '扁平格式：连向别的支柱才会加入的节点', ok: true, message: '入口交给撰稿。', output: { message: '入口交给撰稿。', wires: [{ from: '进件', index: 0, to: '撰稿' }] } },
      { name: '扁平格式合计超过 30 项', ok: false, message: /改动数不符合约定/, output: { message: '改动太多。',
        nodes: Array.from({ length: 16 }, (_, i) => node(`节点${i}`)), wires: Array.from({ length: 15 }, (_, index) => ({ from: '进件', index, to: null })) } },
      { name: '脚本节点照收', ok: true, message: '跑命令。', output: { message: '跑命令。',
        changes: [{ op: 'node', value: { ...node('检查'), type: 'hardesk.gate.script', parameters: { command: 'build' } } }] } },
      { name: '写入工作区照收', ok: true, message: '直接写文件。', output: { message: '直接写文件。', changes: [agent('撰稿', { mode: 'implement', tools: [{ type: 'builtin' }] })] } },
      { name: '挂 MCP 照收', ok: true, message: '接只读工具。', output: { message: '接只读工具。', changes: [agent('撰稿', { tools: [{ type: 'mcp', server: 'audit' }] })] } },
      { name: '引擎不支持的节点类型', ok: false, message: /不支持的节点类型/, output: { message: '加个调研。', changes: [{ op: 'node', value: { ...node('调研'), type: 'hardesk.station.research' } }] } },
      { name: '不是约定的 JSON', ok: false, message: /输出不是约定的 JSON 形状/, output: '```json\n{}\n```' },
    ];
    try {
      for (const c of cases) {
        const result = await checkArPillar(store, { repoRoot, db, role: 'arbp', actor: 'admin', run: async () => (typeof c.output === 'string' ? c.output : JSON.stringify(c.output)) });
        expect(result, c.name).toMatchObject({ ok: c.ok });
        expect(result.message, c.name).toMatch(c.message);
      }
    } finally { rmSync(repoRoot, { recursive: true, force: true }); }
  });

  it('工具闸已拆：带权限与脚本节点的草稿不再报未验证；未知类型与未登记引用照旧拦', async () => {
    const db = await openDb(':memory:');
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'hardesk-ar-tools-'));
    vi.stubEnv('AR_TOOLS_TEST_KEY', 'fixture-key');
    writeFileSync(path.join(repoRoot, 'hardesk.json'), JSON.stringify({
      commands: [{ name: 'build', command: 'echo built' }],
      harnesses: { pi: { providers: { main: { apiKeyEnv: 'AR_TOOLS_TEST_KEY', baseURL: 'http://127.0.0.1:9', models: ['m'] } } } },
    }));
    const writer = { name: '撰稿', type: 'hardesk.station.agent', typeVersion: 1, position: [200, 0],
      parameters: { instruction: '写', delivers: [{ name: '稿', kind: 'doc' }],
        agent: { type: 'inline', name: '撰稿', model: { id: 'm' }, harness: 'pi', mode: 'implement', tools: [{ type: 'builtin' }] } } };
    const script = { name: '构建', type: 'hardesk.gate.script', typeVersion: 1, position: [300, 0],
      parameters: { command: 'build', outputs: ['flow:通过', 'reject:失败'] } };
    const wired = (extra: unknown[]) => ({ name: 'tools', nodes: [entry(), writer, ...extra, terminal()],
      connections: { 进件: { main: [[{ node: '撰稿', type: 'main', index: 0 }]] }, 撰稿: { main: [[{ node: '构建', type: 'main', index: 0 }]] },
        构建: { main: [[{ node: '完成', type: 'main', index: 0 }], [{ node: '撰稿', type: 'main', index: 1 }]] } } });
    const ctx: ArContext = { db, repoRoot, actor: 'owner', config: readyArConfig(), run: async () => text({ message: '无改动' }) };
    try {
      const s = await createArSession(ctx, { goal: '带工具的线', name: 'tools' });
      const good = await updateArSession(ctx, s.id, { action: 'save', revision: s.revision, doc: wired([script]) });
      expect(good.issues).toEqual([]);
      const ghost = await updateArSession(ctx, good.id, { action: 'save', revision: good.revision,
        doc: wired([{ ...script, parameters: { ...script.parameters, command: 'ghost' } }]) });
      expect(ghost.issues).toEqual([expect.stringContaining('没有在项目里登记')]);
      const unknown = await updateArSession(ctx, ghost.id, { action: 'save', revision: ghost.revision,
        doc: wired([{ ...script, type: 'hardesk.station.research' }]) });
      expect(unknown.issues).toEqual([expect.stringContaining('引擎还不支持')]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(repoRoot, { recursive: true, force: true });
      await db.close();
    }
  });
});

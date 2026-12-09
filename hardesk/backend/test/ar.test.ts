import { afterAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb } from '../db.js';
import { shutdownPool } from '../db/pg.js';
import { AR_ROLES, createArConfigStore, pillarSetHash } from '../ar-config.js';
import { checkArPillar, createArSession, listArSessions, updateArSession, type ArContext } from '../ar.js';
import { memoryArConfigPort, providerRow, readyArConfig, testEnv, testPillars } from './ar-config-fixture.js';

afterAll(async () => { await shutdownPool(); });
const node = (name: string) => ({ name, type: 'hardesk.station.done', typeVersion: 1, position: [300, 0], parameters: {} });
const text = (value: unknown) => JSON.stringify(value);

describe('AR 建线会话', () => {
  it('三支柱独立提议；人拍板后同一草稿继续，等待期间不空跑', async () => {
    const db = await openDb(':memory:');
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'hardesk-ar-'));
    const seen: string[] = [];
    const ctx: ArContext = { db, repoRoot, actor: 'owner', config: readyArConfig(), run: async (role, input) => {
      seen.push(role);
      if (role === 'arbp' && !input.decisions.length) return text({ message: '需要确定交付边界。', questions: [{ id: 'scope', text: '只交稿吗？', recommendation: '只交稿', impact: '不加发布节点', dependsOn: [] }] });
      if (role === 'coe') return text({ message: '补上完成节点。', changes: [{ op: 'node', value: node('完成') }] });
      return text({ message: '无其他补充。' });
    } };
    try {
      const draft = await createArSession(ctx, { goal: '从选题到交稿', name: 'seo' });
      const first = await updateArSession(ctx, draft.id, { action: 'round', revision: draft.revision });
      expect(seen).toEqual(['arbp', 'coe', 'services']);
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

  it('合并冲突不投票，模型失败不覆盖草稿，迟到结果不能覆盖画布', async () => {
    const db = await openDb(':memory:');
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'hardesk-ar-race-'));
    const ctx: ArContext = { db, repoRoot, actor: 'owner', config: readyArConfig() };
    const act = (s: { id: string; revision: number }, action: string, extra: object = {}) => updateArSession(ctx, s.id, { action, revision: s.revision, ...extra });
    try {
      const s = await createArSession(ctx, { goal: '新线', name: 'draft' });
      ctx.run = async role => text({ message: '建议', changes: role === 'services' ? [] : [{ op: 'node', value: { ...node('结束'), parameters: { role } } }] });
      const conflict = await act(s, 'round');
      expect(conflict.doc.nodes).toEqual([]);
      expect(conflict.designIssues).toContainEqual(expect.stringContaining('有冲突'));
      ctx.run = async role => role === 'services' ? 'invalid' : text({ message: '建议', changes: [{ op: 'node', value: node('结束') }] });
      const failed = await act(conflict, 'round');
      expect(failed.status).toBe('failed');
      expect(failed.doc).toEqual(conflict.doc);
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

  it('未就绪不开新会话、不起轮次，草稿照旧可存；换配置下一轮才生效并留提示', async () => {
    const db = await openDb(':memory:');
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'hardesk-ar-config-'));
    const port = memoryArConfigPort({
      providers: [providerRow('a', ['m-arbp']), providerRow('b', ['m-coe']), providerRow('c', ['m-services'])],
      enabled: { version: 1, pillars: testPillars(), verifiedAt: '2026-12-09T00:00:00.000Z', verifiedBy: 'admin' },
    });
    const config = createArConfigStore(port, testEnv);
    const used: { role: string; model: string; provider: string; responsibility: string | undefined }[] = [];
    const ctx: ArContext = { db, repoRoot, actor: 'owner', config, run: async (role, _input, pillar) => {
      used.push({ role, model: pillar.modelRef, provider: pillar.provider.name, responsibility: pillar.responsibility });
      return text({ message: '按角色给的结论', changes: [{ op: 'node', value: node('完成') }] });
    } };
    try {
      await port.deleteProviderRow('b');
      await expect(createArSession(ctx, { goal: '新线', name: 'gated' })).rejects.toMatchObject({
        name: 'ArNotReadyError', problems: [{ role: 'coe', text: expect.stringContaining('没有对应的供应商') }],
      });
      expect(await listArSessions(db, 'owner')).toEqual([]);
      await port.upsertProviderRow(providerRow('b', ['m-coe']));
      const s = await createArSession(ctx, { goal: '新线', name: 'gated' });
      expect(s.configVersion).toBe(1);
      // 启用第 2 版：换执行条件之外还改了 CoE 的职责说明，下一轮就该按新的来
      const next = { ...testPillars(), coe: { harness: 'pi' as const, modelRef: 'm-coe', responsibility: '只负责证据' } };
      await config.saveDraft(next, (await config.state()).revision);
      for (const role of AR_ROLES) await config.recordCheck(role, pillarSetHash(next), { ok: true, message: '通过' }, 'admin');
      await config.enable('admin', (await config.state()).revision);
      await port.deleteProviderRow('c');
      await expect(updateArSession(ctx, s.id, { action: 'round', revision: s.revision })).rejects.toMatchObject({
        name: 'ArNotReadyError', problems: [{ role: 'services', text: expect.stringContaining('没有对应的供应商') }],
      });
      expect((await listArSessions(db, 'owner'))[0]).toMatchObject({ revision: s.revision, round: 0, status: 'idle' });
      const saved = await updateArSession(ctx, s.id, { action: 'save', revision: s.revision, doc: { name: 'gated', nodes: [node('人工版')], connections: {} } });
      expect(saved.doc.nodes.map(n => n.name)).toEqual(['人工版']);
      await port.upsertProviderRow(providerRow('c', ['m-services']));
      const round = await updateArSession(ctx, saved.id, { action: 'round', revision: saved.revision });
      expect(round.configVersion).toBe(2);
      expect(round.messages.filter(m => m.role === 'system')).toEqual([{ role: 'system', text: '本轮起使用第 2 版三支柱配置。' }]);
      expect(used.map(u => [u.role, u.model, u.provider, u.responsibility])).toEqual([
        ['arbp', 'm-arbp', 'a', undefined], ['coe', 'm-coe', 'b', '只负责证据'], ['services', 'm-services', 'c', undefined],
      ]);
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
        { op: 'node', value: { ...node('起草'), type: 'hardesk.station.agent', parameters: { instruction: '起草周报', modelRef: 'm', access: 'none', delivers: [{ name: '周报', kind: 'doc' }] } } },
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

  it('验证演练：先拆后接与悬空连线放行，越界提议与坏输出给出具体原因', async () => {
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'hardesk-ar-verify-'));
    const store = createArConfigStore(memoryArConfigPort({ draft: testPillars(), providers: [providerRow('main', ['m-arbp', 'm-coe', 'm-services'])] }), testEnv);
    const agent = (name: string, extra: Record<string, unknown> = {}) => ({ op: 'node', value: { ...node(name), type: 'hardesk.station.agent',
      parameters: { instruction: '起草', modelRef: 'm-arbp', access: 'none', delivers: [{ name: '周报', kind: 'doc' }], ...extra } } });
    const cases: { name: string; output: unknown; ok: boolean; message: string | RegExp }[] = [
      { name: '先拆后接同一出口', ok: true, message: '补上起草节点。', output: { message: '补上起草节点。', changes: [
        { op: 'wire', from: '进件', index: 0, to: null }, agent('起草'),
        { op: 'wire', from: '进件', index: 0, to: '起草' }, { op: 'wire', from: '起草', index: 0, to: '完成' } ] } },
      { name: '连向别的支柱才会加入的节点', ok: true, message: '入口交给撰稿。', output: { message: '入口交给撰稿。', changes: [{ op: 'wire', from: '进件', index: 0, to: '撰稿' }] } },
      { name: '未验证的节点类型', ok: false, message: /提议了首批未验证的节点类型/, output: { message: '加一个脚本。', changes: [{ op: 'node', value: { ...node('检查'), type: 'hardesk.gate.script' } }] } },
      { name: '写入能力', ok: false, message: /提议了写入或外部工具/, output: { message: '直接写文件。', changes: [agent('撰稿', { access: 'write' })] } },
      { name: '不是约定的 JSON', ok: false, message: /输出不是约定的 JSON 形状/, output: '```json\n{}\n```' },
    ];
    try {
      for (const c of cases) {
        const result = await checkArPillar(store, { repoRoot, role: 'arbp', actor: 'admin', run: async () => (typeof c.output === 'string' ? c.output : JSON.stringify(c.output)) });
        expect(result, c.name).toMatchObject({ ok: c.ok });
        expect(result.message, c.name).toMatch(c.message);
      }
    } finally { rmSync(repoRoot, { recursive: true, force: true }); }
  });
});

import { afterAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb } from '../db.js';
import { shutdownPool } from '../db/pg.js';
import { createArSession, listArSessions, updateArSession, type ArContext } from '../ar.js';

afterAll(async () => { await shutdownPool(); });
const node = (name: string) => ({ name, type: 'hardesk.station.done', typeVersion: 1, position: [300, 0], parameters: {} });
const text = (value: unknown) => JSON.stringify(value);

describe('AR 建线会话', () => {
  it('三支柱独立提议；人拍板后同一草稿继续，等待期间不空跑', async () => {
    const db = await openDb(':memory:');
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'hardesk-ar-'));
    const seen: string[] = [];
    const ctx: ArContext = { db, repoRoot, actor: 'owner', run: async (role, input) => {
      seen.push(role);
      if (role === 'arbp' && !input.decisions.length) return text({ message: '需要确定交付边界。', questions: [{ id: 'scope', text: '只交稿吗？', recommendation: '只交稿', impact: '不加发布节点', dependsOn: [] }] });
      if (role === 'coe') return text({ message: '补上完成节点。', changes: [{ op: 'node', value: node('完成') }] });
      return text({ message: '无其他补充。' });
    } };
    try {
      const draft = await createArSession(ctx, { goal: '从选题到交稿', name: 'seo', modelRef: 'm' });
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
    const ctx: ArContext = { db, repoRoot, actor: 'owner', run: async (role, input) => text({ message: '一轮意见', questions:
      input.round === 1 && role === 'arbp' ? [q('parent')] : input.round === 2 && role === 'coe' ? [q('child', ['arbp:parent'])]
        : input.round >= 3 && role === 'services' ? [q('independent')] : [],
    }) };
    try {
      let s = await createArSession(ctx, { goal: '新线', name: 'reopen', modelRef: 'm' });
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
    const ctx: ArContext = { db, repoRoot, actor: 'owner' };
    const act = (s: { id: string; revision: number }, action: string, extra: object = {}) => updateArSession(ctx, s.id, { action, revision: s.revision, ...extra });
    try {
      const s = await createArSession(ctx, { goal: '新线', name: 'draft', modelRef: 'm' });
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
});

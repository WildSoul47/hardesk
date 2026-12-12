// 军团关系模型（M7c）测试：九类+on 解析 / 未知 type·端点报人话 / 默认合成全量 / 一致性警告 / /api/legion 形状。
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { parseRelations, defaultRelations, RELATION_TYPES, type Relation } from '../relations.js';
import type { AgentRow } from '../db.js';
import { shutdownPool } from '../db/pg.js';

function card(slug: string, role: string): AgentRow {
  return { slug, name: slug, role, description: null, model_ref: 'glm-5.3', harness: 'pi', props: null, mcps: null, skills: null, mode: null, source: 'declared', status: 'active', created_at: '', updated_at: '' };
}
const fiveCards = ['planner', 'implementer', 'reviewer', 'pm', 'proposer'].map(s => card(s, s));

describe('parseRelations', () => {
  it('九类全过+on 条件保留+note 保留', () => {
    const declared = [
      { type: 'reports_to', from: 'implementer', to: 'pm' },
      { type: 'delegates', from: 'pm', to: 'implementer' },
      { type: 'hands_off', from: 'reviewer', to: 'implementer', on: 'reject' },
      { type: 'hands_off', from: 'reviewer', to: 'merge', on: 'pass' },
      { type: 'feeds', from: 'planner', to: 'reviewer' },
      { type: 'adversarial', from: 'reviewer', to: 'implementer' },
      { type: 'vetoes', from: 'human', to: 'merge' },
      { type: 'escalates_to', from: 'reviewer', to: 'human' },
      { type: 'watches', from: 'watchdog', to: 'loop' },
      { type: 'consults', from: 'human', to: 'pm', note: 'ask 窗' },
    ];
    const r = parseRelations(declared, fiveCards);
    expect(r.defaultsApplied).toBe(false);
    expect(r.relations).toHaveLength(10); // 九类+hands_off 双条件（pass/reject）
    expect(r.relations.find(x => x.type === 'hands_off' && x.on === 'reject')?.to).toBe('implementer');
    expect(r.relations.find(x => x.type === 'consults')?.note).toBe('ask 窗');
  });

  it('未知 type/端点报人话；adversarial 与 workflow 实绑不一致只警告', () => {
    expect(() => parseRelations([{ type: 'love', from: 'pm', to: 'human' }], fiveCards)).toThrow(/九类/);
    expect(() => parseRelations([{ type: 'reports_to', from: 'nope', to: 'pm' }], fiveCards)).toThrow(/nope.*特殊节点/);
    expect(() => parseRelations([{ type: 'reports_to', from: 'pm', to: 'ghost' }], fiveCards)).toThrow(/ghost/);
    const r = parseRelations([{ type: 'adversarial', from: 'pm', to: 'implementer' }], fiveCards, { planner: 'planner', implementer: 'implementer', reviewer: 'reviewer' });
    expect(r.warnings.some(w => w.includes('不一致'))).toBe(true);
  });

  it('默认合成：九类齐+reject 回边+watchdog 边+汇报链到人；端点不存在的边自动跳过', () => {
    const rels = defaultRelations(fiveCards);
    const types = new Set(rels.map(x => x.type));
    for (const t of RELATION_TYPES) if (t !== 'feeds') expect(types.has(t)).toBe(true); // feeds 依赖 scout 卡，本夹具无
    expect(rels.some(x => x.type === 'hands_off' && x.on === 'reject' && x.to === 'implementer')).toBe(true);
    expect(rels.some(x => x.type === 'watches' && x.from === 'watchdog' && x.to === 'loop')).toBe(true);
    expect(rels.some(x => x.type === 'reports_to' && x.from === 'pm' && x.to === 'human')).toBe(true); // M12 秘书退役：PM 直连人
    // 无 scout 卡：feeds 边不出现（端点跳过）
    expect(rels.some(x => x.type === 'feeds')).toBe(false);
    const empty = parseRelations(undefined, fiveCards);
    expect(empty.defaultsApplied).toBe(true);
  });
});

describe('/api/legion', () => {
  const servers: Server[] = [];
  afterAll(async () => { for (const s of servers) s.close(); await shutdownPool(); });
  it('返回 cards+relations+defaultsApplied（serve 单仓注入 legion）', async () => {
    const { createTestServer } = await import('./serve-fixture.js');
    const { openDb, syncAgentCards } = await import('../db.js');
    const db = await openDb(':memory:');
    await syncAgentCards(db, []);
    const legion = parseRelations(undefined, await (await import('../db.js')).listAgents(db));
    const s = await createTestServer({ db, cfg: { repoRoot: '/nonexistent', baseBranch: 'master', checks: [] }, legion });
    servers.push(s);
    await new Promise<void>(r => s.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(s.address() as any).port}`;
    const r = await (await fetch(`${base}/api/legion`)).json();
    expect(r.cards.length).toBeGreaterThanOrEqual(3);
    expect(r.defaultsApplied).toBe(true);
    expect((r.relations as Relation[]).some(x => x.type === 'adversarial')).toBe(true);
  }, 30_000); // 超时宽限：并行负载下 createHardeskServer（PG 建库+角色）易超 5s 默认
});

// 军团关系模型（M7c）测试：九类+on 解析 / 未知 type·端点报人话 / 默认合成全量 / 一致性警告 /
// relations.json 读写产道（2026-12-20 项目化：缺文件=默认合成，写后校验失败回滚）/ tRPC legion 形状。
import { describe, it, expect, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { parseRelations, defaultRelations, readRelationsFile, writeRelationsFile, RELATION_TYPES, RELATIONS_FILE, type Relation } from '../relations.js';
import type { AgentRow } from '../db.js';
import { openDb } from '../db.js';
import { resolveCfg } from '../config.js';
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

describe('relations.json（项目根独立文件）', () => {
  it('缺文件=未声明（默认合成）；坏 JSON/非数组=人话 400', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'hardesk-relations-read-'));
    try {
      expect(readRelationsFile(root)).toBeUndefined();
      writeFileSync(path.join(root, RELATIONS_FILE), '{broken', 'utf8');
      expect(() => readRelationsFile(root)).toThrow(/relations.json 读取\/解析失败/);
      writeFileSync(path.join(root, RELATIONS_FILE), '{"type":"reports_to"}', 'utf8');
      expect(() => readRelationsFile(root)).toThrow(/须为关系声明的 JSON 数组/);
      writeFileSync(path.join(root, RELATIONS_FILE), '[]', 'utf8');
      expect(readRelationsFile(root)).toEqual([]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('写产道：合法声明落盘并返回解析结果；不合法端点回滚不认账', async () => {
    const db = await openDb(':memory:');
    const root = mkdtempSync(path.join(tmpdir(), 'hardesk-relations-write-'));
    try {
      // 端点用特殊节点（不需要卡表）：写读往返一致
      const first = [
        { type: 'vetoes', from: 'human', to: 'merge', note: '人有一票否决' },
        { type: 'escalates_to', from: 'merge', to: 'human' },
      ];
      const meta = await writeRelationsFile({ repoRoot: root, db, next: first });
      expect(meta.defaultsApplied).toBe(false);
      expect(meta.relations).toEqual(first);
      expect(JSON.parse(readFileSync(path.join(root, RELATIONS_FILE), 'utf8'))).toEqual(first);
      // 端点不在卡表也不是特殊节点：抛人话，文件回到上一版
      await expect(writeRelationsFile({ repoRoot: root, db, next: [{ type: 'reports_to', from: 'ghost', to: 'human' }] }))
        .rejects.toThrow(/ghost/);
      expect(JSON.parse(readFileSync(path.join(root, RELATIONS_FILE), 'utf8'))).toEqual(first);
      // 空数组=合法（默认合成）
      const empty = await writeRelationsFile({ repoRoot: root, db, next: [] });
      expect(empty.defaultsApplied).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('没有 relations.json 的项目：resolveCfg 合成默认关系（defaultsApplied=true）', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'hardesk-relations-default-'));
    mkdirSync(path.join(root, '.git'), { recursive: true });
    try {
      const resolved = await resolveCfg(root);
      expect(resolved.legion?.defaultsApplied).toBe(true);
      // 空白项目没有卡：默认合成里只剩特殊节点之间的边（端点不存在的边自动跳过）
      expect(resolved.legion?.relations).toEqual(expect.arrayContaining([
        { type: 'vetoes', from: 'human', to: 'merge' },
        { type: 'watches', from: 'watchdog', to: 'loop' },
        { type: 'escalates_to', from: 'merge', to: 'human' },
      ]));
      // 落一份声明再解析：defaultsApplied 翻转，声明按文件走
      writeFileSync(path.join(root, RELATIONS_FILE), JSON.stringify([{ type: 'vetoes', from: 'human', to: 'merge' }]), 'utf8');
      const declared = await resolveCfg(root);
      expect(declared.legion?.defaultsApplied).toBe(false);
      expect(declared.legion?.relations).toEqual([{ type: 'vetoes', from: 'human', to: 'merge' }]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe('tRPC legion', () => {
  const servers: Server[] = [];
  afterAll(async () => { for (const s of servers) s.close(); await shutdownPool(); });
  it('返回 cards+relations+defaultsApplied（serve 单仓注入 legion）', async () => {
    const { createTestServer, callerOf } = await import('./serve-fixture.js');
    const { openDb, syncAgentCards } = await import('../db.js');
    const db = await openDb(':memory:');
    // 默认卡不再播种：声明三张卡让默认合成有真实端点（对抗线在 reviewer↔implementer 之间）
    await syncAgentCards(db, ['planner', 'implementer', 'reviewer'].map(slug => ({ slug, modelRef: 'glm-5.3', harness: 'pi' })));
    const legion = parseRelations(undefined, await (await import('../db.js')).listAgents(db));
    const s = await createTestServer({ db, cfg: { repoRoot: '/nonexistent', baseBranch: 'master', checks: [] }, legion });
    servers.push(s);
    const r = await callerOf(s).legion();
    expect(r.cards.length).toBeGreaterThanOrEqual(3);
    expect(r.defaultsApplied).toBe(true);
    expect((r.relations as Relation[]).some(x => x.type === 'adversarial')).toBe(true);
  }, 30_000); // 超时宽限：并行负载下 createHardeskServer（PG 建库+角色）易超 5s 默认

  it('relations/relationsSave：读=管理权；写走产道（校验失败回滚），过了就地刷新', async () => {
    const { createTestServer, callerOf } = await import('./serve-fixture.js');
    const { openDb } = await import('../db.js');
    const root = mkdtempSync(path.join(tmpdir(), 'hardesk-relations-trpc-'));
    mkdirSync(path.join(root, '.git'), { recursive: true });
    const db = await openDb(path.join(root, '.hardesk', 'state.db'));
    const s = await createTestServer({ db, cfg: { repoRoot: root, baseBranch: 'master', checks: [] } });
    servers.push(s);
    const c = callerOf(s);
    try {
      // 起初没有声明文件：relations 查询=空（defaultsApplied 在 legion 里另给）
      expect(await c.relations()).toEqual({ relations: [] });
      // 端点用特殊节点（不依赖卡表），resolveCfg 写后全链校验才过得去
      const declared = [{ type: 'vetoes', from: 'human', to: 'merge' }];
      const saved = await c.relationsSave({ relations: declared });
      expect(saved).toMatchObject({ saved: true, defaultsApplied: false, relations: declared });
      expect(JSON.parse(readFileSync(path.join(root, RELATIONS_FILE), 'utf8'))).toEqual(declared);
      expect(await c.relations()).toEqual({ relations: declared });
      // 不合法的声明：400 人话，文件原样
      await expect(c.relationsSave({ relations: [{ type: 'love', from: 'human', to: 'merge' }] })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(JSON.parse(readFileSync(path.join(root, RELATIONS_FILE), 'utf8'))).toEqual(declared);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 60_000);
});

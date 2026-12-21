// HR（军团架构师）的数据层：给 HR prompt 打包的分析材料（执行台账聚合 + 最近事件 + 可用模型）、提案的落档与读取。
// 批 6e 数据层重写时补——此前这三个函数没有任何用例，聚合口径（求和、平均、空值）改写前后对不上也不会有人知道。
// 2026-12-20 起：没有内置默认厂商——项目必须自己配供应商，HR 材料多带一段「可用模型」（提案 modelRef 只能从中选）。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { insertEvent, listEvents, openDb, recordOp, syncAgentCards, type DB } from '../db.js';
import { assembleHrMaterial, latestHrProposals, recordHrProposal, resolveHrProposal, type HrAnalysisResult } from '../hr.js';
import { writeTestProject } from './project-fixture.js';
import { shutdownPool } from '../db/pg.js';

afterAll(async () => { await shutdownPool(); });

async function memDb(): Promise<DB> { return openDb(':memory:'); }
// 有供应商的仓（夹具：pi 与 deepseek-harness 各一家测试供应商）；analyze 要求项目至少配了一家
const providerRepo = () => { const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-hr-')); writeTestProject(repo); return repo; };
const clean = async (repo: string, db: DB) => { rmSync(repo, { recursive: true, force: true }); await db.close(); };
const proposal = (analysis: string): HrAnalysisResult => ({
  analysis,
  proposals: [{ action: 'create', card: { slug: `${analysis}-scout`, name: '侦察者', role: 'scout', modelRef: 'glm-5.3-flash' }, reason: '缺一双眼睛' }],
});

describe('assembleHrMaterial：HR prompt 的材料', () => {
  it('空仓：台账为空、无技能无管线、无事件；军团卡照常列出；可用模型=项目供应商的全部模型', async () => {
    const db = await memDb();
    const repo = providerRepo();
    try {
      expect(await assembleHrMaterial(db, repo)).toEqual({
        cards: '', insights: '（台账为空）', skills: '（无技能）', workflows: '（无管线）', recentEvents: '（无事件）',
        models: '- glm-5.4\n- glm-5.3-flash\n- deepseek-flash\n- deepseek-v4-pro', // 按 执行器/供应商 顺序铺开
      });
      await syncAgentCards(db, [{ slug: 'scout', name: '侦察者', role: 'scout', modelRef: 'glm-5.3-flash' }]);
      expect((await assembleHrMaterial(db, repo)).cards).toContain('- scout（侦察者/scout/glm-5.3-flash）');
    } finally { await clean(repo, db); }
  });

  it('一个供应商都没配的项目：入口就喊人话（先去项目设置配模型），不产空材料', async () => {
    const db = await memDb();
    const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-hr-bare-')); // 没有 hardesk.json：没有任何供应商
    try {
      await expect(assembleHrMaterial(db, repo)).rejects.toThrow(/还没有配任何模型供应商/);
      await expect(assembleHrMaterial(db, repo)).rejects.toThrow(/模型/); // 人话里指路：项目设置的「模型」分区
    } finally { await clean(repo, db); }
  });

  it('执行台账按 工位×模型×执行器 聚合：次数、千 token、通过率、均分；均分只算打了分的，全空的行显示「—」', async () => {
    const db = await memDb();
    const repo = providerRepo();
    try {
      await recordOp(db, null, 'plan', { input: 2000, output: 1000 }, { modelRef: 'glm-5.4', ok: true, score: 4, harness: 'pi' });
      await recordOp(db, null, 'plan', { input: 3000, output: 2000 }, { modelRef: 'glm-5.4', ok: false, harness: 'pi' });
      await recordOp(db, null, 'plan', { input: 2500, output: 1500 }, { modelRef: 'glm-5.4', ok: true, score: 5, harness: 'pi' });
      // 一行什么都没记的台账（模型、token、成败、分数全空）
      await db.d.insert(db.t.operations).values({ stage: 'review', created_at: '2026-12-19T00:00:00.000Z' });
      const lines = (await assembleHrMaterial(db, repo)).insights.split('\n').sort();
      expect(lines).toEqual([
        '- plan/glm-5.4: 3次 12k tokens 通过率67% 均分4.5', // 有模型就只显示模型；(2000+1000 + 3000+2000 + 2500+1500) = 12000；(4+5)/2
        '- review/null: 1次 0k tokens 通过率— 均分—', // 没模型退回显示执行器，执行器也没有
      ].sort());
    } finally { await clean(repo, db); }
  });

  it('最近事件：只取 流转备注 与 升级 两类，两类合起来最新在前至多十件；载荷截到 200 字', async () => {
    const db = await memDb();
    const repo = providerRepo();
    try {
      const ev = db.t.events;
      const stamp = (day: number) => `2026-12-${String(day).padStart(2, '0')}T08:00:00.000Z`;
      // 12 条流转备注，日期各不相同（1 日到 12 日）；之后一条过长的备注（13 日）、一条升级（14 日）
      await db.d.insert(ev).values(Array.from({ length: 12 }, (_, i) => ({
        task_id: 'legion', kind: 'transition_note' as const, payload: JSON.stringify({ note: `备注${i + 1}` }), created_at: stamp(i + 1),
      })));
      const long = JSON.stringify({ note: '长'.repeat(300) });
      await db.d.insert(ev).values([
        { task_id: 'legion', kind: 'transition_note', payload: long, created_at: stamp(13) },
        { task_id: 'legion', kind: 'escalation', payload: JSON.stringify({ reason: '升级了' }), created_at: stamp(14) },
      ]);
      await insertEvent(db, 'legion', 'cost', { stage: 'plan' }); // 不属于这两类：不进来
      const lines = (await assembleHrMaterial(db, repo)).recentEvents.split('\n');
      expect(lines).toHaveLength(10); // 两类合起来取最新的十件：升级 1 + 过长备注 1 + 备注 12 到 5；备注 4 及更早的不进来
      expect(lines[0]).toBe('- [2026-12-14] escalation: {"reason":"升级了"}');
      expect(lines[1]).toBe(`- [2026-12-13] transition_note: ${long.slice(0, 200)}`); // 原文 309 字，只带前 200
      expect(lines[2]).toBe('- [2026-12-12] transition_note: {"note":"备注12"}');
      expect(lines[9]).toBe('- [2026-12-05] transition_note: {"note":"备注5"}');
    } finally { await clean(repo, db); }
  });
});

describe('HR 提案的落档与读取', () => {
  it('落档返回事件号；读出的是最近一次处理之后落档的那批，最新在前，至多五条；坏载荷跳过', async () => {
    const db = await memDb();
    try {
      const first = await recordHrProposal(db, proposal('第一批'));
      const stored = await listEvents(db, 'legion', 'hr_proposal');
      expect(stored.map(e => e.id)).toEqual([first]);
      expect(stored[0]!.payload).toEqual(proposal('第一批'));

      const ids: number[] = [];
      for (let i = 1; i <= 6; i++) ids.push(await recordHrProposal(db, proposal(`草稿${i}`)));
      const open = await latestHrProposals(db);
      expect(open.map(p => p.eventId)).toEqual([ids[5], ids[4], ids[3], ids[2], ids[1]]);
      expect(open[0]).toEqual({ ...proposal('草稿6'), eventId: ids[5], createdAt: expect.any(String) });

      // 处理一次：标记之前落档的全部算处理过，读出来是空的；之后新落的才读得到
      await resolveHrProposal(db, ids[3]!, 'approve');
      expect(await latestHrProposals(db)).toEqual([]);
      const after = await recordHrProposal(db, proposal('处理之后新落的'));
      expect((await latestHrProposals(db)).map(p => [p.eventId, p.analysis])).toEqual([[after, '处理之后新落的']]);

      // 坏载荷（不是 JSON）：跳过它，不拖垮整批
      await db.d.insert(db.t.events).values({ task_id: 'legion', kind: 'hr_proposal', payload: '{坏的', created_at: '2026-12-19T00:00:00.000Z' });
      const last = await recordHrProposal(db, proposal('坏载荷之后'));
      expect((await latestHrProposals(db)).map(p => [p.eventId, p.analysis])).toEqual([[last, '坏载荷之后'], [after, '处理之后新落的']]);
    } finally { await db.close(); }
  });
});

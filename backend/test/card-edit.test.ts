// 军团卡编辑产道（2026-11-13 动机案固化，a848d23）：PM 卡 harness deepseek-harness→pi 当年由
// 坞长手改 hardesk.json 完成——本单把这条路收进平台产道：军团页编辑 → PUT /api/config →
// 落盘 + PG 卡表同步 + events 留痕（谁/何时/改了什么）+ 卡级字段免重启（resolveSlot 每拍现读 DB）。
// 断言全走纯函数/config 读回 + 真 serve 口，不 spawn 任何 harness（C-001）。
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { asc, eq } from 'drizzle-orm';
import { openDb, getAgent, syncAgentCards, DB, AgentCardDecl } from '../db.js';
import { resolveSlot } from '../engine.js';
import { recordHrProposal } from '../hr.js';
import { callerOf, createTestServer } from './serve-fixture.js';
import { TEST_PROVIDER, TEST_DEEPSEEK_PROVIDER } from './project-fixture.js';
import { shutdownPool } from '../db/pg.js';
import { createTRPCProxyClient, httpBatchLink } from '@trpc/client';
import type { AppRouter } from '../trpc/router.js';

// 动机案还原（a848d23 前):PM 卡 deepseek 轨 + plan 模式（DS key 未贴前初审降级空转的处境）。
// 没有内置供应商：卡的 modelRef 必须绑定到本项目（卡级执行器下）某家供应商的模型列表——
// PM 卡两轨都要有模型可绑（glm-5.4 同时挂在两家测试供应商下，deepseek→pi 一键切换才过得了全链校验）。
const PM_CARD: AgentCardDecl = { slug: 'pm', name: '项目经理', role: 'pm', modelRef: 'glm-5.4', harness: 'deepseek-harness', mode: 'plan' };
const PLANNER_CARD: AgentCardDecl = { slug: 'planner', name: '规划者', role: 'planner', modelRef: 'glm-5.3-flash' };
const BASE_CONF = {
  pm: 'pm',
  agents: [PM_CARD, PLANNER_CARD],
  relations: [],
  harnesses: {
    pi: { providers: { test: TEST_PROVIDER } },
    // PM 卡的用例模型（glm-5.4 / glm-5.3-flash）在两轨供应商里都挂上：deepseek→pi 切换与 modelRef 热改都要过绑定校验
    'deepseek-harness': { providers: { test: { ...TEST_DEEPSEEK_PROVIDER, models: ['glm-5.4', 'glm-5.3-flash'] } } },
  },
};

function tmpRepo(): { repo: string; dbPath: string } {
  const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-card-edit-'));
  mkdirSync(path.join(repo, '.git'), { recursive: true });
  writeFileSync(path.join(repo, 'hardesk.json'), JSON.stringify(BASE_CONF, null, 2));
  mkdirSync(path.join(repo, 'SKILLS', 'tdd-red-green'), { recursive: true });
  writeFileSync(path.join(repo, 'SKILLS', 'tdd-red-green', 'SKILL.md'), '---\nname: TDD 红绿重构\ndescription: 先写失败测试再实现的纪律\n---\n\n# TDD\n先红后绿。\n');
  return { repo, dbPath: path.join(repo, '.hardesk', 'state.db') };
}

const servers: Server[] = [];
async function bootServe(repo: string, db: DB): Promise<{ base: string; s: Server }> {
  const s = await createTestServer({
    db,
    cfg: { repoRoot: repo, baseBranch: 'master', checks: [] } as never,
    policy: { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 20000, pm: 'pm' } as never,
    overrides: {},
  });
  servers.push(s);
  await new Promise<void>(r => s.listen(0, '127.0.0.1', () => r()));
  return { base: `http://127.0.0.1:${(s.address() as { port: number }).port}`, s };
}

async function bootTrpc(repo: string, db: DB) {
  const s = await createTestServer({
    db,
    cfg: { repoRoot: repo, baseBranch: 'master', checks: [] } as never,
    policy: { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 20000, pm: 'pm' } as never,
    overrides: {},
  });
  servers.push(s);
  await new Promise<void>(r => s.listen(0, '127.0.0.1', () => r()));
  return createTRPCProxyClient<AppRouter>({ links: [httpBatchLink({ url: `http://127.0.0.1:${(s.address() as { port: number }).port}/trpc` })] });
}

async function setup(): Promise<{ repo: string; db: DB }> {
  const { repo, dbPath } = tmpRepo();
  const db = await openDb(dbPath); // 与 PUT 内 resolveCfg 同路径派生同一 PG schema（缓存同实例）——卡表同步即写这只 db
  await syncAgentCards(db, BASE_CONF.agents); // 种卡表（镜像 serve 起服时 resolveCfg 的同步）
  return { repo, db };
}

async function agentEvents(db: DB) {
  const ev = db.t.events;
  return db.d.select().from(ev).where(eq(ev.kind, 'agent_config_updated')).orderBy(asc(ev.id));
}

async function getConfig(base: string): Promise<Record<string, any>> {
  return (await (await fetch(`${base}/api/config`)).json()).config;
}

afterAll(async () => {
  for (const s of servers) s.close();
  await shutdownPool();
});

describe('军团卡编辑产道（REST PUT /api/config）', () => {
  it('2026-11-13 案：PM 卡 deepseek-harness→pi 一键切换——落盘/卡表/留痕/免重启四处一致', async () => {
    const { repo, db } = await setup();
    const { base } = await bootServe(repo, db);
    // 切换前：工位现读到 deepseek 轨
    expect((await resolveSlot(db, 'pm', repo)).harness).toBe('deepseek-harness');

    const conf = await getConfig(base);
    conf.agents = conf.agents.map((a: any) => (a.slug === 'pm' ? { ...a, harness: 'pi' } : a));
    const res = await fetch(`${base}/api/config`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(conf) });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.saved).toBe(true);
    expect(body.restartRequired).toBe(false); // 卡级字段免重启（AC2：resolveSlot 每拍现读 DB）

    // ① hardesk.json 落盘（不再手改文件）
    const onDisk = JSON.parse(readFileSync(path.join(repo, 'hardesk.json'), 'utf8'));
    expect(onDisk.agents.find((a: any) => a.slug === 'pm').harness).toBe('pi');
    // ② PG agents 表同步（syncAgentCards 经 resolveCfg 生效）
    expect((await getAgent(db, 'pm'))!.harness).toBe('pi');
    // ③ 免重启生效：下一次 resolveSlot 即新轨（pi=默认轨，字段缺省回落）
    expect((await resolveSlot(db, 'pm', repo)).harness).toBeUndefined();
    // ④ 留痕：events 出现 agent_config_updated（谁 local/何时 created_at/改了什么=字段级 diff）
    const evs = await agentEvents(db);
    expect(evs).toHaveLength(1);
    expect(evs[0].task_id).toBe('legion');
    expect(evs[0].created_at).toBeTruthy();
    const payload = JSON.parse(evs[0].payload);
    expect(payload.actor).toBe('test-operator'); // injected test session
    expect(payload.changes).toContainEqual({ slug: 'pm', field: 'harness', from: 'deepseek-harness', to: 'pi' });
  });

  it('卡级 harness 拼写错（deepseek_harness）：PUT 400 人话 + 文件回滚 + 零留痕', async () => {
    const { repo, db } = await setup();
    const { base } = await bootServe(repo, db);
    const before = readFileSync(path.join(repo, 'hardesk.json'), 'utf8');
    const conf = await getConfig(base);
    conf.agents = conf.agents.map((a: any) => (a.slug === 'pm' ? { ...a, harness: 'deepseek_harness' } : a));
    const res = await fetch(`${base}/api/config`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(conf) });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain('harness');
    expect(readFileSync(path.join(repo, 'hardesk.json'), 'utf8')).toBe(before); // 回滚不认账
    expect(await agentEvents(db)).toHaveLength(0); // 拒绝的变更不留痕
  });

  it('modelRef/mode/skills 卡级四字段同产道：diff 逐字段留痕，卡表与工位解析同步', async () => {
    const { repo, db } = await setup();
    const { base } = await bootServe(repo, db);
    const conf = await getConfig(base);
    conf.agents = conf.agents.map((a: any) => (a.slug === 'pm'
      ? { ...a, modelRef: 'glm-5.3-flash', mode: 'implement', skills: [{ identifier: 'tdd-red-green', mode: 'pinned' }] }
      : a));
    const res = await fetch(`${base}/api/config`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(conf) });
    expect(res.status).toBe(200);
    const card = (await getAgent(db, 'pm'))!;
    expect(card.model_ref).toBe('glm-5.3-flash');
    expect(card.mode).toBe('implement');
    expect(card.skills).toEqual([{ identifier: 'tdd-red-green', mode: 'pinned' }]);
    const slot = await resolveSlot(db, 'pm', repo);
    expect(slot.modelRef).toBe('glm-5.3-flash');
    expect(slot.mode).toBe('implement');
    const payload = JSON.parse((await agentEvents(db))[0].payload);
    const fields = payload.changes.map((c: any) => c.field);
    expect(fields).toEqual(expect.arrayContaining(['modelRef', 'mode', 'skills']));
    expect(payload.changes).toContainEqual({ slug: 'pm', field: 'mode', from: 'plan', to: 'implement' });
  });

  it('触及启动快照段（pm 指向）：restartRequired=true 明示需重启；卡字段未动则不写留痕', async () => {
    const { repo, db } = await setup();
    const { base } = await bootServe(repo, db);
    const conf = await getConfig(base);
    conf.pm = 'planner'; // 快照段：引擎 start 时的 policy 快照，热改无效
    const res = await fetch(`${base}/api/config`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(conf) });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.restartRequired).toBe(true);
    expect(await agentEvents(db)).toHaveLength(0); // 留痕只记卡字段变更
    const onDisk = JSON.parse(readFileSync(path.join(repo, 'hardesk.json'), 'utf8'));
    expect(onDisk.pm).toBe('planner'); // 落盘照常（只是要重启）
  });
});

describe('三写路径同产道（不旁路）', () => {
  it('tRPC putConfig：同校验同留痕（via=trpc-config）', async () => {
    const { repo, db } = await setup();
    const c = await bootTrpc(repo, db);
    const { config } = await c.config.query();
    config.agents = config.agents?.map((a) => (a.slug === 'pm' ? { ...a, harness: 'pi' } : a));
    const r = await c.putConfig.mutate({ config });
    expect(r.saved).toBe(true);
    expect(r.restartRequired).toBe(false);
    const evs = await agentEvents(db);
    expect(evs).toHaveLength(1);
    expect(JSON.parse(evs[0].payload).via).toBe('trpc-config');
    expect((await getAgent(db, 'pm'))!.harness).toBe('pi');
  });

  it('HR 提案 approve 应用：走同一产道（落盘+留痕 via=hr-approve）', async () => {
    const { repo, db } = await setup();
    const { s } = await bootServe(repo, db);
    const evId = await recordHrProposal(db, { analysis: '', proposals: [{ action: 'modify', card: { slug: 'pm', harness: 'pi' }, reason: 'DS key 未贴前初审切 pi' }] });
    const r = await callerOf(s).hrResolve({ id: evId, action: 'approve' });
    expect(r.applied).toBe(1);
    expect(r.restartRequired).toBe(false);
    const onDisk = JSON.parse(readFileSync(path.join(repo, 'hardesk.json'), 'utf8'));
    expect(onDisk.agents.find((a: any) => a.slug === 'pm').harness).toBe('pi');
    const evs = await agentEvents(db);
    expect(evs).toHaveLength(1);
    const payload = JSON.parse(evs[0].payload);
    expect(payload.via).toBe('hr-approve');
    expect(payload.changes).toContainEqual({ slug: 'pm', field: 'harness', from: 'deepseek-harness', to: 'pi' });
  });
});

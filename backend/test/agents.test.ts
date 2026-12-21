// Agent 卡注册表（军团化地基）测试：DDL 幂等 / 声明式同步 upsert+local 保留 /
// 新项目空白起步（2026-12-20：不再种默认三卡）/ props JSON 往返 / HarnessAdapter DI 委托 / resolveCfg 落表（CLI 集成冒烟）。
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { and, eq, sql } from 'drizzle-orm';
import { openDb, syncAgentCards, listAgents, getAgent, type AgentCardDecl, type DB } from '../db.js';
import { seedAgentDecls } from '../harness/provider-config.js';
import { createHarness } from '../harness/adapter.js';
import { writeTestProject, testCards } from './project-fixture.js';
import { shutdownPool } from '../db/pg.js';

afterAll(async () => { await shutdownPool(); });

async function tmpDb(): Promise<{ dir: string; db: DB }> {
  const dir = mkdtempSync(path.join(tmpdir(), 'hardesk-agents-test-'));
  return { dir, db: await openDb(path.join(dir, 'state.db')) }; // 路径派生 PG schema：同路径重开=同 schema（DDL 幂等）
}

describe('agents 表 DDL 与同步', () => {
  it('DDL 幂等：同库 openDb 两次无错且表存在', async () => {
    const { dir, db } = await tmpDb();
    await db.close();
    const db2 = await openDb(path.join(dir, 'state.db')); // 第二次开机
    const tables = await db2.d.select({ name: sql<string>`table_name` }).from(sql`information_schema.tables`)
      .where(and(eq(sql`table_schema`, db2.schema), eq(sql`table_name`, 'agents')));
    expect(tables.length).toBe(1);
    await db2.close();
  });

  it('syncAgentCards：声明卡新增+同 slug 更新，local 卡不被删', async () => {
    const { db } = await tmpDb();
    // 手插一张 local 试验卡（模拟 DB 手工添加）
    const now = new Date().toISOString();
    await db.d.insert(db.t.agents).values({ slug: 'lab-rat', name: '试验卡', role: 'scout', model_ref: 'glm-5.3-flash', source: 'local', status: 'active', created_at: now, updated_at: now });

    const decl: AgentCardDecl[] = [{ slug: 'red-team', name: '红队评审', role: 'reviewer', modelRef: 'glm-5.3' }];
    await syncAgentCards(db, decl);
    expect((await getAgent(db, 'red-team'))?.model_ref).toBe('glm-5.3');
    expect((await getAgent(db, 'lab-rat'))?.source).toBe('local'); // 未声明≠被删

    // 同 slug 再声明=更新（upsert），created_at 不变 updated_at 刷新
    const first = (await getAgent(db, 'red-team'))!;
    await syncAgentCards(db, [{ slug: 'red-team', name: '红队评审·凶', role: 'reviewer', modelRef: 'glm-5.3' }]);
    const second = (await getAgent(db, 'red-team'))!;
    expect(second.name).toBe('红队评审·凶');
    expect(second.created_at).toBe(first.created_at);
    expect((await listAgents(db)).filter(a => a.slug === 'red-team').length).toBe(1); // 无重复行
    await db.close();
  });

  it('新项目空白起步：无内置默认卡——syncAgentCards(db, []) 后表 0 行；seedAgentDecls 无声明无卡返回 null', async () => {
    const { db } = await tmpDb();
    await syncAgentCards(db, []); // 以前这里会种默认三卡；现在没有任何内置卡
    expect(await listAgents(db)).toEqual([]);
    await syncAgentCards(db, []); // 再拍：同样为空（不存在「表非空→跳过」的种子逻辑了）
    expect((await listAgents(db)).length).toBe(0);
    // 军团声明补种：库里也没有 declared 卡（新项目空白起步）→ null，不落任何默认卡
    expect(await seedAgentDecls({}, db)).toBeNull();
    await db.close();
  });

  it('props/mcps/skills JSON 往返', async () => {
    const { db } = await tmpDb();
    const decl: AgentCardDecl = {
      slug: 'pm-01', name: '项目大脑', role: 'pm', modelRef: 'glm-5.3',
      props: { systemPrompt: '你是项目经理，只拆单不写码', params: { temperature: 0.2 } },
      mcps: ['github'], skills: ['tdd'],
    };
    await syncAgentCards(db, [decl]);
    const a = (await getAgent(db, 'pm-01'))!;
    expect(a.props?.systemPrompt).toBe('你是项目经理，只拆单不写码');
    expect((a.props?.params as any)?.temperature).toBe(0.2);
    expect(a.mcps).toEqual(['github']);
    expect(a.skills).toEqual(['tdd']);
    await db.close();
  });
});

describe('HarnessAdapter DI', () => {
  it('createHarness 注入 fake 执行原语：12 角色共用 run 且不 spawn 真进程', async () => {
    const calls: string[] = [];
    const h = createHarness('pi', {
      run: async (prompt, opts) => {
        calls.push(`${opts.profile.role}:${prompt.includes('评审') ? 'rev' : 'other'}`);
        return { text: '{"passed": true, "comments": "ok"}', usage: { input: 1, output: 1 } };
      },
    });
    const task = { id: 't1', title: 'T', acceptanceCriteria: 'AC' } as any;
    const profile = { name: 'n', role: 'planner', domain: 'general', modelRef: 'glm-5.3' };
    expect((await h.planner({ task, profile })).plan).toContain('passed'); // 原语文本直通为 plan
    expect((await h.implementer({ task, profile, worktreePath: '/wt' })).finished).toBe(true);
    expect((await h.reviewer({ task, profile, diff: 'd' })).passed).toBe(true); // JSON 判定走通
    expect(calls).toHaveLength(3);
  });
});

describe('resolveCfg 声明式落表（CLI 集成冒烟）', () => {
  it('hardesk.json agents 段 → agent list 输出含声明卡', () => {
    const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-cfg-test-'));
    mkdirSync(path.join(repo, '.git'), { recursive: true }); // resolveCfg 只探 .git 存在性
    // 供应商没有内置缺省：模型绑定校验要求卡用的模型在本项目某家供应商的列表里（夹具带测试供应商）
    writeTestProject(repo, {
      agents: [{ slug: 'scout-01', name: '侦察员', role: 'scout', modelRef: 'glm-5.3-flash' }],
    });
    const tsxCli = path.resolve('node_modules', 'tsx', 'dist', 'cli.mjs');
    const entry = path.resolve('backend', 'cli.ts');
    const r = spawnSync(process.execPath, [tsxCli, entry, 'agent', 'list', '--repo', repo], { encoding: 'utf8', timeout: 60_000 });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('scout-01');
    expect(r.stdout).not.toContain('planner'); // 声明了 agents 段=全自定义团队，不混入别的卡（计划语义）
    rmSync(repo, { recursive: true, force: true });
  }, 90_000);
});

describe('卡生命周期（M12：declared 不再声明→删；local 永不动）', () => {
  it('二次声明去掉某卡 → declared 残留行被清；local 卡幸存', async () => {
    const { db } = await tmpDb();
    await syncAgentCards(db, [{ slug: 'a-1', name: '卡一', role: 'reviewer', modelRef: 'glm-5.3' }, { slug: 'b-2', name: '卡二', role: 'reviewer', modelRef: 'glm-5.3' }]);
    const now = new Date().toISOString();
    await db.d.insert(db.t.agents).values({ slug: 'lab-rat', name: '试验卡', role: 'scout', model_ref: 'glm-5.3-flash', source: 'local', status: 'active', created_at: now, updated_at: now });
    await syncAgentCards(db, [{ slug: 'b-2', name: '卡二', role: 'reviewer', modelRef: 'glm-5.3' }]);
    expect(await getAgent(db, 'a-1')).toBeUndefined(); // 不再声明 → 删
    expect(await getAgent(db, 'b-2')).toBeDefined(); // 仍声明 → 留
    expect((await getAgent(db, 'lab-rat'))?.source).toBe('local'); // local 永不动
    await db.close();
  });

  it('declared=[]（未声明 agents 段）不触发清仓——已在表里的卡存活', async () => {
    const { db } = await tmpDb();
    await syncAgentCards(db, testCards().slice(0, 2)); // 先声明两张（planner/implementer）
    await syncAgentCards(db, []); // 未声明 agents 段=「回默认」不是「清仓」：什么都不删
    expect((await listAgents(db)).length).toBe(2);
    await db.close();
  });
});

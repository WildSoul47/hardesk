// 多项目工作区（M7a）测试：注册表往返+非 git 报人话 / serve 聚合模式双仓数据隔离 / ask 跨项目会话隔离 / 无注册表时单仓直达。
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { Server } from 'node:http';
import { addWorkspace, listWorkspaces, removeWorkspace, workspacesPath } from '../workspace.js';
import { callerOf, createTestServer, rest } from './serve-fixture.js';
import { openDb } from '../db.js';
import { shutdownPool } from '../db/pg.js';
import { writeTestProject } from './project-fixture.js';

const tmps: string[] = [];
const servers: Server[] = [];
afterAll(async () => {
  for (const s of servers) s.close();
  for (const t of tmps) { try { rmSync(t, { recursive: true, force: true }); } catch { /* WAL 锁残留容忍 */ } }
  delete process.env.HARDESK_WORKSPACES;
  await shutdownPool();
});

async function gitRepo(withTask?: string): Promise<string> {
  const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-ws-test-'));
  tmps.push(repo);
  mkdirSync(path.join(repo, '.git'), { recursive: true }); // resolveCfg 只探 .git 存在性；数据走注入 db
  if (withTask) {
    const db = await openDb(path.join(repo, '.hardesk', 'state.db'));
    const now = new Date().toISOString();
    await db.d.insert(db.t.tasks).values({ id: withTask, title: `${withTask} 的任务`, acceptance_criteria: '验收', status: 'merged', retries: 0, created_at: now, updated_at: now });
    await db.close();
  }
  return repo;
}

async function boot(registry: any, overrides?: any): Promise<{ s: Server; base: string }> {
  const s = await createTestServer({ db: await openDb(':memory:'), cfg: { repoRoot: registry?.[0]?.repoRoot ?? '/nonexistent', baseBranch: 'master', checks: [] }, registry, overrides });
  servers.push(s);
  await new Promise<void>(r => s.listen(0, '127.0.0.1', () => r()));
  const addr = s.address() as { port: number };
  return { s, base: `http://127.0.0.1:${addr.port}` };
}

describe('workspace 注册表', () => {
  it('add/list/remove 往返；非 git 路径与人名冲突都报人话', async () => {
    const regFile = mkdtempSync(path.join(tmpdir(), 'hardesk-reg-'));
    tmps.push(regFile);
    process.env.HARDESK_WORKSPACES = path.join(regFile, 'workspaces.json');
    expect(workspacesPath()).toContain('hardesk-reg');
    const repo = await gitRepo();
    let list = addWorkspace('alpha', repo);
    expect(list).toHaveLength(1);
    expect(listWorkspaces()[0].name).toBe('alpha');
    const repo2 = await gitRepo();
    expect(() => addWorkspace('alpha', repo2)).toThrow(/已被占用/);
    expect(() => addWorkspace('beta', path.join(regFile, 'not-git'))).toThrow(/不是 git 仓库/);
    list = removeWorkspace('alpha');
    expect(list).toHaveLength(0);
  });
});

describe('serve 多项目聚合模式', () => {
  // 这条要开两个项目库再起聚合服务，空载也要三秒半——机器被别的会话挤着时会越过 vitest 缺省的 5 秒上限
  //（2026-12-22 合并闸里实测超时一次，单跑 3.6 秒过），上限放到 30 秒
  it('projects 列双仓；board 按 project 取数互不串；未知项目/裸 REST 路径 404', async () => {
    const repoA = await gitRepo('aaaa');
    const repoB = await gitRepo('bbbb');
    const { s, base } = await boot([{ name: 'alpha', repoRoot: repoA }, { name: 'beta', repoRoot: repoB }]);
    const c = callerOf(s);
    const projects = await c.projects();
    expect(projects.map((x: any) => x.name).sort()).toEqual(['alpha', 'beta']);
    const boardA = await c.board({ project: 'alpha' });
    const boardB = await c.board({ project: 'beta' });
    expect(boardA.every((t: any) => t.id === 'aaaa')).toBe(true);
    expect(boardB.every((t: any) => t.id === 'bbbb')).toBe(true);
    // REST 只留认证与文件合同：命名空间下的未知项目、多项目模式下的裸路径都走兜底 404
    const noProject = await fetch(`${base}/api/p/nosuch/workflow`);
    expect(noProject.status).toBe(404);
    const bare = await fetch(`${base}/api/workflow`);
    expect(bare.status).toBe(404); // 多项目模式下裸路由不再提供
    const body = await bare.json();
    expect(body.error).toContain('/api/p/');
  }, 30_000);

  it('ask 问库里的 Agent 跨项目隔离：alpha 库里的 Agent 在 beta 不存在 → 404（各仓 agents/ 独立）', async () => {
    const { saveLibraryAgent } = await import('../agents-library.js');
    const repoA = await gitRepo();
    const repoB = await gitRepo();
    writeTestProject(repoA);
    writeTestProject(repoB);
    const adb = await openDb(path.join(repoA, '.hardesk', 'state.db'));
    await saveLibraryAgent({ repoRoot: repoA, db: adb, patch: { id: 'brain', name: '大脑', harness: 'pi', mode: 'ask', model: { id: 'glm-5.4' } }, actor: 't', via: 'test' });
    const fake = { ask: async () => ({ answer: '答', spawn: {} }) };
    const { s } = await boot([{ name: 'alpha', repoRoot: repoA }, { name: 'beta', repoRoot: repoB }], fake);
    const c = callerOf(s);
    const ok = await rest(c.ask({ project: 'alpha', q: '?', agentId: 'brain' }));
    expect(ok.status).toBe(200);
    const cross = await rest(c.ask({ project: 'beta', q: '?', agentId: 'brain' }));
    expect(cross.status).toBe(404); // beta 库里没有这份 Agent（各仓 agents/ 独立）
  }, 30_000); // 同上：两个项目库＋聚合服务，满载时会越过 5 秒

  it('无注册表=单仓模式，board 不带 project 直达', async () => {
    await gitRepo('cccc');
    const { s } = await boot(undefined);
    // boot 注入的是 :memory: db（空），验证 procedure 行为而非数据
    const board = await callerOf(s).board();
    expect(Array.isArray(board)).toBe(true);
  });
});

describe('tRPC knowledge（M8c）', () => {
  it('全量+搜索：真实仓 KNOWLEDGE/ 可读，q 过滤命中', async () => {
    const { createTestServer, callerOf } = await import('./serve-fixture.js');
    const { openDb } = await import('../db.js');
    const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-kbserve-'));
    tmps.push(repo);
    mkdirSync(path.join(repo, '.git'), { recursive: true });
    mkdirSync(path.join(repo, 'KNOWLEDGE'));
    writeFileSync(path.join(repo, 'KNOWLEDGE', 'decisions.md'), '# 拍板\n\n### [D-001] 2026-10-23 用 SQLite\n理由：单写者。\n');
    const db = await openDb(':memory:');
    const s = await createTestServer({ db, cfg: { repoRoot: repo, baseBranch: 'master', checks: [] } });
    servers.push(s);
    const c = callerOf(s);
    const all = await c.knowledge();
    expect(all.entries).toHaveLength(1);
    expect(all.entries[0].id).toBe('D-001');
    const hit = await c.knowledge({ q: 'SQLite' });
    expect(hit.entries).toHaveLength(1);
    const miss = await c.knowledge({ q: '不存在词' });
    expect(miss.entries).toHaveLength(0);
  });
});

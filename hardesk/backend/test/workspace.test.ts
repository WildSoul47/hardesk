// 多项目工作区（M7a）测试：注册表往返+非 git 报人话 / serve 聚合模式双仓数据隔离 / tell 跨项目会话隔离 / 无注册表时旧路由不变。
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { Server } from 'node:http';
import { addWorkspace, listWorkspaces, removeWorkspace, workspacesPath } from '../workspace.js';
import { createTestServer } from './serve-fixture.js';
import { openDb } from '../db.js';
import { shutdownPool } from '../db/pg.js';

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
    await db.sql`INSERT INTO tasks (id, title, acceptance_criteria, status, retries, created_at, updated_at) VALUES (${withTask}, ${withTask + ' 的任务'}, ${'验收'}, ${'merged'}, ${0}, ${now}, ${now})`;
    await db.close();
  }
  return repo;
}

async function boot(registry: any, overrides?: any): Promise<string> {
  const s = await createTestServer({ db: await openDb(':memory:'), cfg: { repoRoot: registry?.[0]?.repoRoot ?? '/nonexistent', baseBranch: 'master', checks: [] }, registry, overrides });
  servers.push(s);
  await new Promise<void>(r => s.listen(0, '127.0.0.1', () => r()));
  const addr = s.address() as { port: number };
  return `http://127.0.0.1:${addr.port}`;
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
  it('/api/projects 列双仓；/api/p/<name>/board 数据互不串', async () => {
    const repoA = await gitRepo('aaaa');
    const repoB = await gitRepo('bbbb');
    const base = await boot([{ name: 'alpha', repoRoot: repoA }, { name: 'beta', repoRoot: repoB }]);
    const projects = await (await fetch(`${base}/api/projects`)).json();
    expect(projects.map((x: any) => x.name).sort()).toEqual(['alpha', 'beta']);
    const boardA = await (await fetch(`${base}/api/p/alpha/board`)).json();
    const boardB = await (await fetch(`${base}/api/p/beta/board`)).json();
    expect(boardA.every((t: any) => t.id === 'aaaa')).toBe(true);
    expect(boardB.every((t: any) => t.id === 'bbbb')).toBe(true);
    const noProject = await fetch(`${base}/api/p/nosuch/board`);
    expect(noProject.status).toBe(404);
    const bare = await fetch(`${base}/api/board`);
    expect(bare.status).toBe(404); // 多项目模式下裸路由不再提供
    const body = await bare.json();
    expect(body.error).toContain('/api/p/');
  });

  it('ask 选卡跨项目隔离：alpha 声明的卡在 beta 不存在 → 400（各仓卡表独立）', async () => {
    const repoA = await gitRepo();
    const repoB = await gitRepo();
    writeFileSync(path.join(repoA, 'hardesk.json'), JSON.stringify({
      agents: [{ slug: 'planner', name: '规划', role: 'planner', modelRef: 'glm-5.3-flash' }, { slug: 'pm', name: '大脑', role: 'pm', modelRef: 'glm-5.3' }],
      pm: 'pm',
    }));
    writeFileSync(path.join(repoB, 'hardesk.json'), JSON.stringify({
      agents: [{ slug: 'planner', name: '规划', role: 'planner', modelRef: 'glm-5.3-flash' }],
    }));
    const fake = { ask: async () => ({ answer: '答', spawn: {} }) };
    const base = await boot([{ name: 'alpha', repoRoot: repoA }, { name: 'beta', repoRoot: repoB }], fake);
    const ok = await fetch(`${base}/api/p/alpha/ask`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ q: '?', slug: 'pm' }) });
    expect(ok.status).toBe(200);
    const cross = await fetch(`${base}/api/p/beta/ask`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ q: '?', slug: 'pm' }) });
    expect(cross.status).toBe(400); // beta 无此卡（各仓 hardesk.json 独立）
  });

  it('无注册表=单仓模式，旧路由原样（/api/board 直达）', async () => {
    const repo = await gitRepo('cccc');
    const base = await boot(undefined);
    // boot 注入的是 :memory: db（空），验证路由行为而非数据
    const board = await (await fetch(`${base}/api/board`)).json();
    expect(Array.isArray(board)).toBe(true);
  });
});

describe('serve /api/knowledge（M8c）', () => {
  it('全量+搜索：真实仓 KNOWLEDGE/ 可读，q 过滤命中', async () => {
    const { createTestServer } = await import('./serve-fixture.js');
    const { openDb } = await import('../db.js');
    const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-kbserve-'));
    tmps.push(repo);
    mkdirSync(path.join(repo, '.git'), { recursive: true });
    mkdirSync(path.join(repo, 'KNOWLEDGE'));
    writeFileSync(path.join(repo, 'KNOWLEDGE', 'decisions.md'), '# 拍板\n\n### [D-001] 2026-10-23 用 SQLite\n理由：单写者。\n');
    const db = await openDb(':memory:');
    const s = await createTestServer({ db, cfg: { repoRoot: repo, baseBranch: 'master', checks: [] } });
    servers.push(s);
    await new Promise<void>(r => s.listen(0, '127.0.0.1', () => r()));
    const base = `http://127.0.0.1:${(s.address() as any).port}`;
    const all = await (await fetch(`${base}/api/knowledge`)).json();
    expect(all.entries).toHaveLength(1);
    expect(all.entries[0].id).toBe('D-001');
    const hit = await (await fetch(`${base}/api/knowledge?q=SQLite`)).json();
    expect(hit.entries).toHaveLength(1);
    const miss = await (await fetch(`${base}/api/knowledge?q=不存在词`)).json();
    expect(miss.entries).toHaveLength(0);
  });
});

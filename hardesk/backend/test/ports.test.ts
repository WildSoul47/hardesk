// 端口四层防线（M9a）测试：领海解析 / OS 仲裁决策 / 名册 / 安全杀闸。
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  parsePortClaims, decidePort, registerLivePort, unregisterLivePort, isHardeskOwned,
  classifyPort, safeKillPort, type Listener,
} from '../ports.js';
import { shutdownPool } from '../db/pg.js';

afterAll(async () => { await shutdownPool(); });

const ledger = [
  '## 端口速查',
  '| 端口 | 项目 | 说明 |',
  '| 5555 | index-only | 速查 |',
  '## 项目目录',
  '| # | 项目 | 简介 | 路径 | 占用端口 |',
  '| 1 | **sample-db** | 示例数据库 | `C:/fixtures/sample-db` | 5433, 6433，7433、8443 |',
  '| 2 | sample-app | 示例应用 | | 8080, 待定, 0 |',
  '| 3 | no-ports | 尚未分配 | | 待定 |',
  '## 已知被非 docker 进程占用',
  '| 端口 | 进程 | PID | 说明 |',
  '| 9001 | fixture-service.exe | 301 | 示例勿动 |',
].join('\n');

const tempRoots: string[] = [];
function makeTempRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'hardesk-ports-'));
  tempRoots.push(root);
  return root;
}

function useLedgerFixture(root: string): void {
  const file = path.join(root, 'docker-ports.md');
  writeFileSync(file, ledger, 'utf8');
  vi.stubEnv('HARDESK_PORT_LEDGER', file);
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('L3 领海登记簿解析', () => {
  it('解析目录和勿动表，跳过速查行与未分配端口', () => {
    expect(parsePortClaims(ledger)).toEqual({
      claims: [
        { project: 'sample-db', repoPath: 'C:/fixtures/sample-db', ports: [5433, 6433, 7433, 8443] },
        { project: 'sample-app', ports: [8080] },
      ],
      forbidden: [{ port: 9001, process: 'fixture-service.exe', note: '示例勿动' }],
    });
  });

  it('格式漂移容错：空文本/乱表=空结果不炸', () => {
    expect(parsePortClaims('')).toEqual({ claims: [], forbidden: [] });
    expect(parsePortClaims('|--|--|\n|a|b|')).toEqual({ claims: [], forbidden: [] });
  });
});

describe('L2 OS 仲裁', () => {
  const li = (port: number, pid = 1): Listener => ({ port, pid, process: 'x.exe', cmdline: 'C:/x' });

  it('首选口空闲=钉首选；被占（未显式）=端口 0 让 OS 分配并带占用者', () => {
    expect(decidePort(undefined, [])).toEqual({ port: 4319, mode: 'preferred' });
    const d = decidePort(undefined, [li(4319, 777)]);
    expect(d.port).toBe(0);
    expect(d.mode).toBe('os-assigned');
    expect(d.blockedBy?.pid).toBe(777);
  });

  it('显式指定被占=直接报占用者身份（不自动避让）', () => {
    expect(() => decidePort(4319, [li(4319, 42)])).toThrow(/PID 42/);
  });
});

describe('L1 名册 + 分类', () => {
  it('登记/查属/摘除幂等', () => {
    const root = makeTempRoot();
    registerLivePort(root, { port: 4321, pid: 111, component: 'test', startedAt: new Date().toISOString() });
    registerLivePort(root, { port: 4321, pid: 111, component: 'test', startedAt: new Date().toISOString() }); // 幂等
    expect(isHardeskOwned(root, 4321, 111)).toBe(true);
    expect(isHardeskOwned(root, 4321, 999)).toBe(false); // 同口不同 PID=不是我的（旧进程死了）
    unregisterLivePort(root, 4321, 111);
    expect(isHardeskOwned(root, 4321, 111)).toBe(false);
  });

  it('classify 四类：hardesk/领海/勿动/其他', () => {
    const root = makeTempRoot();
    registerLivePort(root, { port: 4319, pid: 5, component: 'serve', startedAt: '' });
    const claims = [{ project: 'hardesk', ports: [5433, 8787] }];
    const forbidden = [{ port: 9001, process: 'trantorAgent.exe', note: '奇安信勿动' }];
    const ctx = { repoRoot: root, claims, forbidden };
    expect(classifyPort({ port: 4319, pid: 5, process: 'node.exe', cmdline: '' }, ctx).cls).toBe('hardesk');
    expect(classifyPort({ port: 5433, pid: 9, process: 'postgres', cmdline: '' }, ctx)).toEqual({ cls: 'claimed', owner: 'hardesk', note: '领海，勿动' });
    expect(classifyPort({ port: 9001, pid: 3, process: 'trantorAgent.exe', cmdline: '' }, ctx).cls).toBe('forbidden');
    expect(classifyPort({ port: 55555, pid: 8, process: 'someapp.exe', cmdline: '' }, ctx).cls).toBe('other');
  });
});

describe('L4 安全杀闸', () => {
  const owned = { port: 4319, pid: 100, process: 'fixture-node.exe', cmdline: 'serve' };
  const claimed = { port: 5433, pid: 200, process: 'fixture-db.exe', cmdline: 'fixture-db --serve' };
  const listeners: Listener[] = [owned, claimed];
  let root: string;

  beforeEach(() => {
    root = makeTempRoot();
    useLedgerFixture(root);
  });

  it('名册内的端口与 PID 匹配才放行', () => {
    registerLivePort(root, { port: 4319, pid: 100, component: 'serve', startedAt: '' });
    expect(safeKillPort(4319, { repoRoot: root, listeners })).toMatchObject({ ok: true, target: owned });
    const replacement = { ...owned, pid: 101 };
    expect(safeKillPort(4319, { repoRoot: root, listeners: [replacement] })).toMatchObject({
      ok: false,
      reason: expect.stringContaining('PID 101 fixture-node.exe'),
      target: replacement,
    });
  });

  it('名册外拒杀并显示登记簿的归属；--force 才放行', () => {
    const refuse = safeKillPort(5433, { repoRoot: root, listeners });
    expect(refuse).toMatchObject({ ok: false, target: claimed });
    expect(refuse.reason).toContain('拒杀');
    expect(refuse.reason).toContain('PID 200 sample-db（领海）');
    expect(refuse.reason).toContain('fixture-db --serve');
    expect(safeKillPort(5433, { repoRoot: root, listeners, force: true })).toMatchObject({ ok: true, target: claimed });
  });

  it('没有监听进程时，即使 --force 也不放行', () => {
    expect(safeKillPort(9999, { repoRoot: root, listeners, force: true })).toEqual({
      ok: false,
      reason: '端口 9999 无监听进程',
    });
  });
});

describe('serve /api/ports（M9b 集成）', () => {
  it('多项目模式：/api/ports 全局路由可用（机器级视图）', { timeout: 20_000 }, async () => {
    const { createTestServer } = await import('./serve-fixture.js');
    const { openDb } = await import('../db.js');
    const repo = makeTempRoot();
    useLedgerFixture(repo);
    mkdirSync(path.join(repo, '.git'), { recursive: true });
    const s = await createTestServer({ db: await openDb(':memory:'), cfg: { repoRoot: repo, baseBranch: 'master', checks: [] }, registry: [{ name: 'p1', repoRoot: repo }] });
    const p = path.join(repo, '.hardesk-test-servers');
    mkdirSync(p, { recursive: true });
    const server = s;
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as any).port}`;
    const r = await (await fetch(`${base}/api/ports`)).json();
    expect(Array.isArray(r.listeners)).toBe(true);
    expect(Array.isArray(r.claims)).toBe(true);
    expect(typeof r.forbidden).toBe('object');
    server.close();
  });
});

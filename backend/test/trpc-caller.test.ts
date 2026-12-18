// tRPC 测试入口（批 1）：createHardeskServer 在测试环境把 router 挂在返回的 server 上，测试可用
// createCaller 直接调 procedure（不起 HTTP）。上下文只需 { viewer }——权限判定仍走注入的 identity。
import { describe, it, expect, afterAll } from 'vitest';
import type { Server } from 'node:http';
import { openDb, syncAgentCards, type DB } from '../db.js';
import { shutdownPool } from '../db/pg.js';
import { createTestServer } from './serve-fixture.js';
import { testAppRouterOf } from '../serve.js';
import type { Viewer } from '../auth.js';

const servers: Server[] = [];

afterAll(async () => {
  for (const s of servers) s.close();
  await shutdownPool();
});

describe('tRPC 测试入口（createCaller）', () => {
  it('挂在 server 上的 appRouter 可直接 createCaller 调 procedure，口径与 HTTP 面一致', async () => {
    const db: DB = await openDb(':memory:');
    const declared = Array.from({ length: 8 }, (_, i) => ({
      slug: `agent-${i + 1}`, name: `卡${i + 1}`, role: 'implementer', modelRef: 'glm-5.3-flash',
    }));
    await syncAgentCards(db, declared);
    const opts: any = {
      db,
      cfg: { repoRoot: '/nonexistent', baseBranch: 'master', checks: [] },
      policy: { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 20000, pm: 'agent-1' },
      overrides: {},
    };
    const server = await createTestServer(opts);
    servers.push(server);

    const router = testAppRouterOf(server);
    expect(router).toBeDefined();
    const viewer: Viewer = { id: 'test-operator', name: 'test-operator', email: 'operator@example.test', isAdmin: true };
    const caller = router!.createCaller({ viewer });
    const stats = await caller.stats();
    expect(stats.agentCards).toBe(8);
    expect(stats.merged).toBe(0);
    expect(stats.projectName).toBe('nonexistent');
  });
});

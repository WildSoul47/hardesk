// 合线图数据源（M6a）测试：parseGitLogRaw 解析 / buildGitGraph 夹具仓任务映射 / 路由形状。
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { openDb, syncAgentCards, DB } from '../db.js';
import { parseGitLogRaw, buildGitGraph } from '../serve.js';
import { shutdownPool } from '../db/pg.js';

afterAll(async () => { await shutdownPool(); });

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, { cwd, encoding: 'utf8' });
}

/** 夹具仓：master 两笔 + 两个 hardesk 任务分支各一笔并 --no-ff 合入（消息格式仿真链） */
async function fixtureRepo(db: DB): Promise<string> {
  const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-graph-test-'));
  git(repo, ['init', '-b', 'master']);
  git(repo, ['config', 'user.email', 't@t']);
  git(repo, ['config', 'user.name', 't']);
  const commit = (msg: string) => { execFileSync('cmd', ['/c', 'echo.', '>>', 'f.txt'], { cwd: repo }); execFileSync('git', ['add', '-A'], { cwd: repo }); git(repo, ['commit', '-m', msg]); };
  execFileSync('cmd', ['/c', 'echo', 'base', '>', 'f.txt'], { cwd: repo });
  commit('base');
  for (const [id8, taskId] of [['aaaaaaaa', 'aaaaaaaa-0000-0000-0000-000000000001'], ['bbbbbbbb', 'bbbbbbbb-0000-0000-0000-000000000002']] as const) {
    git(repo, ['checkout', '-b', `hardesk/${id8}`]);
    execFileSync('cmd', ['/c', 'echo', id8, '>>', 'f.txt'], { cwd: repo });
    commit(`hardesk(${id8}): 任务 ${id8} 实现`);
    git(repo, ['checkout', 'master']);
    git(repo, ['merge', '--no-ff', `hardesk/${id8}`, '-m', `hardesk(${id8}): merge 任务 ${id8} [task:${taskId}]`]);
  }
  // 夹具库补两张对应任务行（id8 前缀映射用）
  const now = new Date().toISOString();
  await db.sql`INSERT INTO tasks (id, title, acceptance_criteria, status, retries, created_at, updated_at) VALUES (${'aaaaaaaa-0000-0000-0000-000000000001'}, ${'任务A'}, ${'验收'}, ${'merged'}, ${0}, ${now}, ${now})`;
  await db.sql`INSERT INTO tasks (id, title, acceptance_criteria, status, retries, created_at, updated_at) VALUES (${'bbbbbbbb-0000-0000-0000-000000000002'}, ${'任务B'}, ${'验收'}, ${'merged'}, ${0}, ${now}, ${now})`;
  return repo;
}

describe('合线图数据源', () => {
  it('parseGitLogRaw：\x1f 分隔解析，merge 提交双亲识别', () => {
    const raw = ['sha1\x1fs1\x1fsha0\x1falice\x1f1700000000\x1f普通提交', 'sha2\x1fs2\x1fshaX sha1\x1fbob\x1f1700000100\x1fmerge 提交', ''].join('\n');
    const cs = parseGitLogRaw(raw);
    expect(cs).toHaveLength(2);
    expect(cs[0].isMerge).toBe(false);
    expect(cs[1].isMerge).toBe(true);
    expect(cs[1].parents).toEqual(['shaX', 'sha1']);
    expect(cs[1].ts).toBe(1700000100000);
  });

  it('buildGitGraph：夹具仓两个任务——merge 与分支提交都映射到 taskId，tasks 表齐', async () => {
    const db: DB = await openDb(':memory:');
    await syncAgentCards(db, []);
    const repo = await fixtureRepo(db);
    try {
      const g = await buildGitGraph(repo, db, 100);
      expect(g.commits.length).toBeGreaterThanOrEqual(5); // base+2×(分支1笔+merge1笔)
      const merges = g.commits.filter(c => c.isMerge);
      expect(merges).toHaveLength(2);
      const taskIds = new Set(merges.map(c => c.taskId));
      expect(taskIds.has('aaaaaaaa-0000-0000-0000-000000000001')).toBe(true);
      expect(taskIds.has('bbbbbbbb-0000-0000-0000-000000000002')).toBe(true);
      const branchCommits = g.commits.filter(c => !c.isMerge && c.subject.startsWith('hardesk('));
      expect(branchCommits.length).toBe(2);
      expect(branchCommits.every(c => !!c.taskId)).toBe(true); // 分支提交也归属任务
      expect(g.tasks['aaaaaaaa-0000-0000-0000-000000000001'].title).toBe('任务A');
    } finally {
      rmSync(repo, { recursive: true, force: true });
      await db.close();
    }
  }, 30_000); // 超时宽限：并行负载下 git 夹具+PG 建库易超 5s 默认
});

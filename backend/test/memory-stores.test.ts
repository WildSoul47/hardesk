// 记忆库（2026-12-21 丙档提前施工）：Store=项目根 memory/<store>/ 的文本文件。这里测服务层——
// 建库/清单/删库、挂载整份拷进工作树（库不存在＝人话报错）、写回只收 read_write 挂载里新增/有变的文件
// 并逐文件记不可变版本（version=上一版+1）、删除不回传、只读挂载从不写回、单条版本脱敏抹内容留行。
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb, type DB } from '../db.js';
import { shutdownPool } from '../db/pg.js';
import { ContractError } from '../contract-error.js';
import {
  commitMemoryStores, createMemoryStore, deleteMemoryStore, listMemoryStores,
  listMemoryVersions, mountMemoryStores, redactMemoryVersion,
} from '../memory-stores.js';

let repoRoot = '';
let db: DB;
const dirs: string[] = [];

/** 在 base 下按 '/' 相对路径写一个 utf8 文件（按需建目录） */
const write = (base: string, rel: string, content: string) => {
  const fp = path.join(base, rel);
  mkdirSync(path.dirname(fp), { recursive: true });
  writeFileSync(fp, content, 'utf8');
};
const read = (base: string, rel: string) => readFileSync(path.join(base, rel), 'utf8');

/** 干净工作树：先把项目库现状整份挂进去（引擎的真实次序：先 mount 后 commit） */
const freshWorktree = async (access: 'read_only' | 'read_write') => {
  const wt = mkdtempSync(path.join(tmpdir(), 'hardesk-memory-wt-'));
  dirs.push(wt);
  await mountMemoryStores(repoRoot, wt, [{ store: 'notes', access }]);
  return wt;
};

/** 同步调用的 ContractError 断言：回错误本体，逐项查 status 与人话 */
const failOf = (fn: () => unknown): ContractError => {
  try {
    fn();
  } catch (err) {
    return err as ContractError;
  }
  throw new Error('预期这里会抛 ContractError，但没有');
};

/** 异步调用的 ContractError 断言：预期 rejects，回错误本体（直接 .catch 断言会被返回类型的并集卡住，统一走这里） */
const failAsync = async (call: Promise<unknown>): Promise<ContractError> =>
  (await call.catch(e => e)) as ContractError;

beforeAll(async () => {
  repoRoot = mkdtempSync(path.join(tmpdir(), 'hardesk-memory-'));
  dirs.push(repoRoot);
  db = await openDb(':memory:');
});

afterAll(async () => {
  await shutdownPool();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe('记忆库：建库、清单、删库', () => {
  it('新项目是空库；建库=建目录，清单里看得到（文件数与路径跟随内容）', async () => {
    expect(listMemoryStores(repoRoot)).toEqual([]);
    // 挂载只认项目里已建的库：不存在的库＝404 人话
    const missing = await failAsync(mountMemoryStores(repoRoot, repoRoot, [{ store: 'ghost-store', access: 'read_write' }]));
    expect(missing).toBeInstanceOf(ContractError);
    expect(missing.status).toBe(404);
    expect(missing.message).toContain('记忆库「ghost-store」不存在');
    // 建库：目录即库；清单带文件相对路径（'/' 分隔，子目录也算）
    expect(createMemoryStore(repoRoot, 'notes')).toEqual({ store: 'notes', created: true });
    expect(existsSync(path.join(repoRoot, 'memory', 'notes'))).toBe(true);
    expect(listMemoryStores(repoRoot)).toEqual([{ store: 'notes', files: 0, paths: [] }]);
    write(repoRoot, 'memory/notes/notes.md', '第一条。');
    write(repoRoot, 'memory/notes/sub/deep.md', '子目录也算。');
    expect(listMemoryStores(repoRoot)).toEqual([{ store: 'notes', files: 2, paths: ['notes.md', 'sub/deep.md'] }]);
  });

  it('库名不合规格＝400 人话；同名库已存在＝409', () => {
    const bad = failOf(() => createMemoryStore(repoRoot, 'Bad_Name'));
    expect(bad.status).toBe(400);
    expect(bad.message).toContain('记忆库名');
    expect(failOf(() => createMemoryStore(repoRoot, '../escape')).status).toBe(400);
    const dup = failOf(() => createMemoryStore(repoRoot, 'notes'));
    expect(dup.status).toBe(409);
    expect(dup.message).toContain('已存在');
  });

  it('删库删文件夹、versions 历史不动：删掉的库不在清单里，再删一次＝404', () => {
    expect(deleteMemoryStore(repoRoot, 'notes')).toEqual({ store: 'notes', deleted: true });
    expect(existsSync(path.join(repoRoot, 'memory', 'notes'))).toBe(false);
    expect(listMemoryStores(repoRoot)).toEqual([]);
    const gone = failOf(() => deleteMemoryStore(repoRoot, 'notes'));
    expect(gone.status).toBe(404);
    expect(gone.message).toContain('不存在');
  });
});

describe('记忆库：挂载进工作树', () => {
  // 首个 describe 结尾删了 notes 目录——这里按「手摆文件」的原样重摆（库=文件夹，放文件即建库）
  beforeAll(() => {
    write(repoRoot, 'memory/notes/a.md', '版本基准 A');
    write(repoRoot, 'memory/notes/sub/b.md', '版本基准 B');
  });

  it('挂载把库整份拷进工作树 memory/<store>/，回执带文件清单（只读挂载同样拷）', async () => {
    const wt = mkdtempSync(path.join(tmpdir(), 'hardesk-memory-wt-'));
    dirs.push(wt);
    const mounted = await mountMemoryStores(repoRoot, wt, [
      { store: 'notes', access: 'read_write' },
      { store: 'notes', access: 'read_only' },
    ]);
    expect(mounted).toEqual([
      { store: 'notes', access: 'read_write', files: ['a.md', 'sub/b.md'] },
      { store: 'notes', access: 'read_only', files: ['a.md', 'sub/b.md'] },
    ]);
    expect(read(wt, 'memory/notes/a.md')).toBe('版本基准 A');
    expect(read(wt, 'memory/notes/sub/b.md')).toBe('版本基准 B');
  });

  it('挂载项目里没有的库＝404 人话（不建半截目录）', async () => {
    const missing = await failAsync(mountMemoryStores(repoRoot, repoRoot, [{ store: 'no-such', access: 'read_only' }]));
    expect(missing).toBeInstanceOf(ContractError);
    expect(missing.status).toBe(404);
    expect(missing.message).toContain('记忆库「no-such」不存在');
  });
});

describe('记忆库：写回', () => {
  it('可写挂载：新增和有变的文件拷回并各记一条版本（version 从 1 起，内容=新全文，task/actor 随行）', async () => {
    const wt = await freshWorktree('read_write');
    write(wt, 'memory/notes/a.md', '改过的 A'); // 有变
    write(wt, 'memory/notes/c.md', '新文件 C'); // 新增
    rmSync(path.join(wt, 'memory', 'notes', 'sub', 'b.md')); // 删除——不应回传
    const written = await commitMemoryStores(repoRoot, db, wt, [{ store: 'notes', access: 'read_write' }], { taskId: 't-1', actor: 'agent-1' });
    expect(written).toEqual([
      { store: 'notes', path: 'a.md', version: 1 },
      { store: 'notes', path: 'c.md', version: 1 },
    ]);
    expect(read(repoRoot, 'memory/notes/a.md')).toBe('改过的 A');
    expect(read(repoRoot, 'memory/notes/c.md')).toBe('新文件 C');
    expect(read(repoRoot, 'memory/notes/sub/b.md')).toBe('版本基准 B'); // 删除不回传：项目库里原样保留
    const { versions } = await listMemoryVersions(db, { store: 'notes' });
    expect(versions.map(v => [v.path, v.version, v.redacted, v.taskId, v.actor])).toEqual([
      ['a.md', 1, false, 't-1', 'agent-1'],
      ['c.md', 1, false, 't-1', 'agent-1'],
    ]);
    expect(versions.map(v => v.content)).toEqual(['改过的 A', '新文件 C']);
  });

  it('没变的文件不记版本；同一个文件改两次 version 递增（1 → 2），按路径过滤得全史', async () => {
    const wt = await freshWorktree('read_write');
    // 原样写回：无新增无变化＝空回、零新版本
    expect(await commitMemoryStores(repoRoot, db, wt, [{ store: 'notes', access: 'read_write' }], { taskId: 't-2' })).toEqual([]);
    const before = (await listMemoryVersions(db, { store: 'notes' })).versions.length;
    write(wt, 'memory/notes/c.md', '第二次写 C');
    expect(await commitMemoryStores(repoRoot, db, wt, [{ store: 'notes', access: 'read_write' }], { taskId: 't-2' }))
      .toEqual([{ store: 'notes', path: 'c.md', version: 2 }]);
    expect((await listMemoryVersions(db, { store: 'notes' })).versions.length).toBe(before + 1);
    expect((await listMemoryVersions(db, { store: 'notes', path: 'c.md' })).versions.map(v => v.version)).toEqual([2, 1]);
  });

  it('只读挂载从不写回：工作树里的改动原样留在工作树，项目库与版本表零接触', async () => {
    const wt = await freshWorktree('read_only');
    write(wt, 'memory/notes/a.md', '只读挂载里偷改的 A');
    const before = (await listMemoryVersions(db, { store: 'notes' })).versions.length;
    expect(await commitMemoryStores(repoRoot, db, wt, [{ store: 'notes', access: 'read_only' }], { taskId: 't-3' })).toEqual([]);
    expect(read(repoRoot, 'memory/notes/a.md')).toBe('改过的 A');
    expect((await listMemoryVersions(db, { store: 'notes' })).versions.length).toBe(before);
  });
});

describe('记忆库：版本历史与脱敏', () => {
  it('脱敏单条版本（规格 06：抹内容与路径，留审计轨迹）：content 抹成 null、path 抹成空串、redacted 置 true，行保留；别的行不连累；再脱一次幂等；之后编号不断链', async () => {
    const { versions } = await listMemoryVersions(db, { store: 'notes', path: 'a.md' });
    expect(versions.map(v => v.version)).toEqual([1]);
    const target = versions[0]!;
    const redacted = await redactMemoryVersion(db, target.id);
    expect(redacted).toMatchObject({ id: target.id, path: '', version: 1, redacted: true, content: null });
    const after = (await listMemoryVersions(db, { store: 'notes' })).versions;
    expect(after.find(v => v.id === target.id)).toMatchObject({ path: '', redacted: true, content: null, taskId: 't-1', actor: 'agent-1' }); // 行还在、留痕齐全
    expect(after.find(v => v.path === 'c.md' && v.version === 2)).toMatchObject({ redacted: false, content: '第二次写 C' }); // 别的行不连累
    expect(await redactMemoryVersion(db, target.id)).toMatchObject({ path: '', redacted: true, content: null }); // 幂等
    // 不存在的 id＝404；id 不合规＝400
    const gone = await failAsync(redactMemoryVersion(db, 999_999));
    expect(gone).toBeInstanceOf(ContractError);
    expect(gone.status).toBe(404);
    expect((await failAsync(redactMemoryVersion(db, 0))).status).toBe(400);
    // 路径抹了，编号不断链：a.md 再写一次是第 2 版（不是从头再来的第 1 版）；按路径筛 a.md 的历史，脱敏的那一版仍列在里面
    const wt = await freshWorktree('read_write');
    write(wt, 'memory/notes/a.md', '脱敏之后又写的 A');
    expect(await commitMemoryStores(repoRoot, db, wt, [{ store: 'notes', access: 'read_write' }], { taskId: 't-4' }))
      .toEqual([{ store: 'notes', path: 'a.md', version: 2 }]);
    expect((await listMemoryVersions(db, { store: 'notes', path: 'a.md' })).versions.map(v => [v.version, v.redacted, v.path]))
      .toEqual([[2, false, 'a.md'], [1, true, '']]);
    expect((await listMemoryVersions(db, { store: 'notes' })).versions.find(v => v.id === target.id)).toMatchObject({ path: '', version: 1, redacted: true });
  });
});

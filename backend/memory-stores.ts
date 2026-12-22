// 记忆库（Memory Store，2026-12-21 丙档提前施工，批 1B）：Store = 项目根 memory/<store>/ 下的文本文件（markdown）。
// 规格见 docs/agent-definition/06-project.md（记忆库）与 03 章 §6（Agent 上的挂载：store + access + instructions）。
// - 建库/删库：目录即库；删库只删文件夹，memory_versions 里的历史保留（审计轨迹不随库走）。
// - 挂载（mountMemoryStores）：引擎在会话开始时把项目里的库整份拷进工作树 memory/<store>/，Agent 用普通文件工具
//   读写；只读挂载同样拷贝——引擎只是从不把它的改动写回来。
// - 写回（commitMemoryStores）：只处理 read_write 挂载，逐文件与项目库比对，新增或内容有变的文件拷回并记一条
//   不可变版本（memory_versions：version=该 store+path 的上一版 +1，content=新全文）。删除不回传——记忆是
//   只增改的附录，工作树里删掉的文件在项目库里原样保留。
// - 脱敏（redactMemoryVersion）：单条版本抹内容（content=null、redacted=true），行本身保留——审计轨迹不缺号。
// 服务层只抛 ContractError（人话），tRPC 面与引擎两个调用方共用；库清单/建删是同步文件操作，挂载/写回按约定出 Promise。
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { and, asc, desc, eq } from 'drizzle-orm';
import { MEMORY_STORE_PATTERN, MEMORY_STORE_RULE } from '../shared/schemas/memory.js';
import type { MemoryMount } from '../shared/schemas/agentDef.js';
import { ContractError } from './contract-error.js';
import { notify } from './webhooks.js';
import type { ProjectSchema } from './db/project-schema.js';
import type { DbHandle } from './db/pg.js';

export const MEMORY_DIR = 'memory';

export function memoryDir(repoRoot: string): string {
  return path.join(repoRoot, MEMORY_DIR);
}

function storeDir(repoRoot: string, store: string): string {
  return path.join(memoryDir(repoRoot), store);
}

/** 库名先过 shared 的 schema 规则（引擎传来的挂载也没过这道闸——路径安全不托大） */
function assertStore(store: unknown): string {
  const name = String(store ?? '');
  if (!MEMORY_STORE_PATTERN.test(name)) throw new ContractError(400, `记忆库名不合规格：${MEMORY_STORE_RULE}`);
  return name;
}

/** 递归列出目录下的全部文件（相对 dir 的路径，统一 '/' 分隔，排序稳定）；目录不存在＝空数组 */
function walkFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const visit = (rel: string) => {
    for (const name of readdirSync(path.join(dir, rel)).sort()) {
      const relNext = rel ? `${rel}/${name}` : name;
      if (statSync(path.join(dir, relNext)).isDirectory()) visit(relNext);
      else out.push(relNext);
    }
  };
  visit('');
  return out;
}

/** 项目里的记忆库清单：memory/ 下每个子目录一个库，附文件相对路径（files=paths.length）。没有 memory/ 目录＝空库 */
export function listMemoryStores(repoRoot: string): { store: string; files: number; paths: string[] }[] {
  const dir = memoryDir(repoRoot);
  if (!existsSync(dir)) return [];
  const stores: { store: string; files: number; paths: string[] }[] = [];
  for (const name of readdirSync(dir).sort()) {
    const sub = path.join(dir, name);
    if (!statSync(sub).isDirectory() || name.startsWith('.')) continue;
    const paths = walkFiles(sub);
    stores.push({ store: name, files: paths.length, paths });
  }
  return stores;
}

/** 建库：目录即库（memory/<store>/）。同名库已存在＝409——建库是显式动作，不静默吞并 */
export function createMemoryStore(repoRoot: string, rawStore: unknown): { store: string; created: true } {
  const store = assertStore(rawStore);
  const dir = storeDir(repoRoot, store);
  if (existsSync(dir)) throw new ContractError(409, `记忆库「${store}」已存在——要放文件就直接编辑 memory/${store}/ 文件夹`, { reason: 'store_exists' });
  mkdirSync(dir, { recursive: true });
  return { store, created: true };
}

/** 删库：删 memory/<store>/ 文件夹（Agent 的挂载从此刻起指空）；memory_versions 里的历史不动 */
export function deleteMemoryStore(repoRoot: string, rawStore: unknown): { store: string; deleted: true } {
  const store = assertStore(rawStore);
  const dir = storeDir(repoRoot, store);
  if (!existsSync(dir)) throw new ContractError(404, `记忆库「${store}」不存在——项目里的库见 memory/ 目录`);
  rmSync(dir, { recursive: true, force: true });
  return { store, deleted: true };
}

export interface MemoryMountResult {
  store: string;
  access: string;
  /** 拷进工作树的文件（库内相对路径，'/' 分隔） */
  files: string[];
}

/** 会话开始：把项目里的库逐份拷进工作树（<worktreePath>/memory/<store>/，按需建目录）。
 *  库不存在＝404 人话——挂载只认项目里已建的库；只读挂载同样拷（引擎不写回它，见 commitMemoryStores）。 */
export async function mountMemoryStores(repoRoot: string, worktreePath: string, mounts: readonly MemoryMount[]): Promise<MemoryMountResult[]> {
  const out: MemoryMountResult[] = [];
  for (const mount of mounts) {
    const store = assertStore(mount?.store);
    const src = storeDir(repoRoot, store);
    if (!existsSync(src)) {
      throw new ContractError(404, `记忆库「${store}」不存在——挂载只认项目里已建的库，先到设置的「记忆库」分区建库，或去掉这条挂载`);
    }
    const files = walkFiles(src);
    for (const rel of files) {
      const dst = path.join(worktreePath, MEMORY_DIR, store, rel);
      mkdirSync(path.dirname(dst), { recursive: true });
      copyFileSync(path.join(src, rel), dst);
    }
    out.push({ store, access: mount.access, files });
  }
  return out;
}

export interface MemoryCommitMeta {
  taskId: string;
  actor?: string;
}

/** 记一条不可变版本：version = 该 store＋文件（file_key）的上一版 +1，content = 新全文，来源（task/actor）随行留痕 */
async function recordMemoryVersion(db: DbHandle, store: string, rel: string, content: string, meta: MemoryCommitMeta): Promise<number> {
  const mv = db.t.memory_versions;
  const [prev] = await db.d.select({ version: mv.version }).from(mv)
    .where(and(eq(mv.store, store), eq(mv.file_key, rel))).orderBy(desc(mv.version)).limit(1);
  const version = (prev?.version ?? 0) + 1;
  await db.d.insert(mv).values({
    store, file_key: rel, path: rel, version, content,
    redacted: false, task_id: meta.taskId, actor: meta.actor ?? null,
  });
  return version;
}

/** 会话结束写回：只处理 read_write 挂载；每个新增或内容有变的文件拷回项目库并记一条版本。
 *  - 删除不回传：只比对工作树里还存在的文件——工作树里删掉的，项目库里原样保留（记忆只增改，见文件头注释）；
 *  - 只读挂载从不写回（引擎那边也不该写它——这里再拦一道，双保险）；
 *  - 工作树里没有这个库的目录（挂载后一个字都没写、或目录被清了）＝无物可比，原样空回。 */
export async function commitMemoryStores(repoRoot: string, db: DbHandle, worktreePath: string, mounts: readonly MemoryMount[], meta: MemoryCommitMeta): Promise<{ store: string; path: string; version: number }[]> {
  const out: { store: string; path: string; version: number }[] = [];
  for (const mount of mounts) {
    if (mount?.access !== 'read_write') continue;
    const store = assertStore(mount.store);
    for (const rel of walkFiles(path.join(worktreePath, MEMORY_DIR, store))) {
      const projectFile = path.join(storeDir(repoRoot, store), rel);
      const content = readFileSync(path.join(worktreePath, MEMORY_DIR, store, rel), 'utf8');
      if (existsSync(projectFile) && readFileSync(projectFile, 'utf8') === content) continue; // 没变的文件不记版本
      mkdirSync(path.dirname(projectFile), { recursive: true });
      writeFileSync(projectFile, content, 'utf8');
      const version = await recordMemoryVersion(db, store, rel, content, meta);
      out.push({ store, path: rel, version });
      // Webhook 通知（丁档）：记忆库多了一版——通知不放正文，只放库、路径、版本与来源任务
      void notify(db, 'memory.written', { store, path: rel, version, taskId: meta.taskId }).catch(() => {});
    }
  }
  return out;
}

/** 主仓根目录里跑的一轮（定时任务、渠道，2026-12-22 丁档）开跑前的记忆快照：记下可写库里各个文件的内容指纹
 *  （键＝「库/相对路径」）。这类运行没有任务工作区——Agent 直接读写项目库，写回不是「拷回项目」，而是「认出哪些变了」。 */
export function snapshotMemoryStores(repoRoot: string, mounts: readonly MemoryMount[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const mount of mounts) {
    if (mount?.access !== 'read_write') continue;
    const store = assertStore(mount.store);
    for (const rel of walkFiles(storeDir(repoRoot, store))) {
      out.set(`${store}/${rel}`, createHash('sha256').update(readFileSync(path.join(storeDir(repoRoot, store), rel), 'utf8')).digest('hex'));
    }
  }
  return out;
}

/** 上面那份快照的收尾：可写库里新增或内容有变的文件各记一条版本（文件本来就在项目库里，不用拷）。
 *  记过版本的文件同时更新快照——同一份快照再收尾一次只会看到这之后的新变化。
 *  调用方拿到清单后只把这些路径提交到主仓当前分支（见 engine.ts 的 commitMemoryPaths）。 */
export async function commitRootMemoryChanges(
  repoRoot: string, db: DbHandle, mounts: readonly MemoryMount[], before: Map<string, string>, meta: MemoryCommitMeta,
): Promise<{ store: string; path: string; version: number }[]> {
  const out: { store: string; path: string; version: number }[] = [];
  for (const mount of mounts) {
    if (mount?.access !== 'read_write') continue;
    const store = assertStore(mount.store);
    for (const rel of walkFiles(storeDir(repoRoot, store))) {
      const content = readFileSync(path.join(storeDir(repoRoot, store), rel), 'utf8');
      const digest = createHash('sha256').update(content).digest('hex');
      if (before.get(`${store}/${rel}`) === digest) continue; // 没变的文件不记版本
      const version = await recordMemoryVersion(db, store, rel, content, meta);
      before.set(`${store}/${rel}`, digest);
      out.push({ store, path: rel, version });
      void notify(db, 'memory.written', { store, path: rel, version, taskId: meta.taskId }).catch(() => {});
    }
  }
  return out;
}
export interface MemoryVersionRow {
  id: number;
  store: string;
  path: string;
  version: number;
  redacted: boolean;
  taskId: string | null;
  actor: string | null;
  createdAt: string;
  /** 该版本全文；脱敏后恒 null（内容抹了，行保留） */
  content: string | null;
}

/** memory_versions 的行形状（列名 → 值，由表定义推导——行读取不做任何转换，见 project-schema.ts 头注释） */
type MemoryVersionDbRow = ProjectSchema['memory_versions']['$inferSelect'];

const rowOf = (r: MemoryVersionDbRow): MemoryVersionRow => ({
  id: r.id, store: r.store, path: r.path, version: r.version, redacted: r.redacted,
  taskId: r.task_id, actor: r.actor, createdAt: r.created_at.toISOString(), content: r.content,
});

/** 版本历史：按库（必填）与路径（可选）过滤，同一文件的版本连着排、新的在前。
 *  脱敏过的行路径已抹成空串，但仍算在它那个文件的历史里（按 file_key 筛）——看单个文件也看得出「第 1 版已脱敏」，编号不缺。 */
export async function listMemoryVersions(db: DbHandle, opts: { store: string; path?: string }): Promise<{ versions: MemoryVersionRow[] }> {
  const store = assertStore(opts.store);
  const mv = db.t.memory_versions;
  const rows = await db.d.select().from(mv)
    .where(opts.path ? and(eq(mv.store, store), eq(mv.file_key, opts.path)) : eq(mv.store, store))
    .orderBy(asc(mv.file_key), desc(mv.version));
  return { versions: rows.map(rowOf) };
}

/** 脱敏单条版本（规格 06：对单个版本抹除内容与路径，保留审计轨迹）：content 置 null、path 抹成空串、redacted 置 true，
 *  行保留；file_key 不动，所以这个文件之后的版本号照常顺延、不重号。幂等——已脱敏的再脱一次原样返回 */
export async function redactMemoryVersion(db: DbHandle, rawId: unknown): Promise<MemoryVersionRow> {
  const id = Number(rawId);
  if (!Number.isInteger(id) || id <= 0) throw new ContractError(400, '版本 id 须为正整数');
  const mv = db.t.memory_versions;
  const [row] = await db.d.update(mv).set({ redacted: true, content: null, path: '' }).where(eq(mv.id, id)).returning();
  if (!row) throw new ContractError(404, `没有第 ${id} 条记忆版本——版本历史里查一下，可能已随清理删除`);
  return rowOf(row);
}

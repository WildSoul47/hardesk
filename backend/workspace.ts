// 多项目工作区注册表（M7a，2026-10-23 拍板）：~/.hardesk/workspaces.json——控制面聚合层。
// 分布式原则不动：各成员仓自带 hardesk.json/state.db/军团；serve 只做聚合与命名空间路由。
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { workspaceEntrySchema, workspacesFileSchema, type WorkspaceEntry } from '../shared/schemas/workspace.js';

// 条目的形状在仓库根 shared/schemas/workspace.ts；这里原样转出，调用方的导入路径不变。
export type { WorkspaceEntry };

export function workspacesPath(): string {
  return process.env.HARDESK_WORKSPACES ?? path.join(os.homedir(), '.hardesk', 'workspaces.json');
}

export function listWorkspaces(): WorkspaceEntry[] {
  const p = workspacesPath();
  if (!existsSync(p)) return [];
  try {
    const file = workspacesFileSchema.safeParse(JSON.parse(readFileSync(p, 'utf8')));
    if (!file.success) return [];
    const entries = Array.isArray(file.data) ? file.data : file.data.projects;
    // 条目逐条过 schema：坏条目丢弃，不连累整份注册表（一条坏记录不该把人挡在多项目模式外面）
    return entries.flatMap((entry) => {
      const parsed = workspaceEntrySchema.safeParse(entry);
      return parsed.success ? [parsed.data] : [];
    });
  } catch {
    return []; // 注册表坏了=按无注册表处理，serve 退单仓模式
  }
}

export function saveWorkspaces(list: WorkspaceEntry[]): void {
  const p = workspacesPath();
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify({ projects: list }, null, 2));
}

export function addWorkspace(name: string, repoRoot: string): WorkspaceEntry[] {
  if (!name.trim()) throw new Error('项目名不能为空');
  const abs = path.resolve(repoRoot);
  if (!existsSync(path.join(abs, '.git'))) throw new Error(`${abs} 不是 git 仓库（workspace 只收 git 仓）`);
  const list = listWorkspaces();
  if (list.some(w => w.name === name)) throw new Error(`项目名 ${name} 已被占用（先 remove 或换名）`);
  if (list.some(w => path.resolve(w.repoRoot) === abs)) throw new Error(`${abs} 已注册过（先 remove 再改名重加）`);
  const next = [...list, { name, repoRoot: abs }];
  saveWorkspaces(next);
  return next;
}

export function removeWorkspace(name: string): WorkspaceEntry[] {
  const list = listWorkspaces();
  const next = list.filter(w => w.name !== name);
  if (next.length === list.length) throw new Error(`注册表里没有项目 ${name}`);
  saveWorkspaces(next);
  return next;
}

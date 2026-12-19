// 知识库（M8→Slice 5-β 双层化 2026-11-11）：
// 项目层：仓根 KNOWLEDGE/（git 版本化，与代码同走评审/合并/回滚）
// 全局层：~/.hardesk/KNOWLEDGE/（机器级——环境坑/平台惯例/跨项目经验；两项目并行后不再 YAGNI）
// 三文件：decisions.md 拍板(D-xxx) / pitfalls.md 坑(P-xxx) / conventions.md 约定(C-xxx)。
// 条目头固定 `### [D-001] 2026-10-23 标题`，正文自由 markdown——人可读，机器可解析。
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { KNOWLEDGE_FILES, KNOWLEDGE_PREFIX_FILE, knowledgeEntrySchema, type KnowledgeEntry, type KnowledgeFile } from '../shared/schemas/knowledge.js';

// 三份文件的名字、前缀对应与条目的形状在仓库根 shared/schemas/knowledge.ts；这里原样转出，调用方的导入路径不变。
export { KNOWLEDGE_FILES };
export type { KnowledgeEntry, KnowledgeFile };
export type KnowledgeScope = 'project' | 'global';

const ENTRY_RE = /^### \[([DPC])-(\d{3,})\] (\d{4}-\d{2}-\d{2}) (.+)$/;

/** 全局知识目录（机器级——与 workspaces.json 同层） */
export function globalKnowledgeDir(): string {
  return path.join(os.homedir(), '.hardesk', 'KNOWLEDGE');
}

function dirFor(repoRoot: string, scope: KnowledgeScope): string {
  return scope === 'global' ? globalKnowledgeDir() : path.join(repoRoot, 'KNOWLEDGE');
}

/** 解析一个知识目录的三文件（内部共用；无目录=空数组不炸） */
function parseDir(dir: string): KnowledgeEntry[] {
  const out: KnowledgeEntry[] = [];
  if (!existsSync(dir)) return out;
  for (const file of KNOWLEDGE_FILES) {
    const p = path.join(dir, `${file}.md`);
    if (!existsSync(p)) continue;
    const text = readFileSync(p, 'utf8');
    let cur: KnowledgeEntry | null = null;
    const lines = text.split('\n');
    const body: string[] = [];
    const flush = () => {
      if (cur) { cur.body = body.join('\n').trim(); out.push(cur); }
      body.length = 0;
    };
    for (const line of lines) {
      const m = line.match(ENTRY_RE);
      // 条目头逐行解析后过 shared 的 schema（编号、日期、标题）；形状不对的这一头不算条目，正文仍归上一条
      if (m) {
        flush();
        const entry = knowledgeEntrySchema.safeParse({ id: `${m[1]}-${m[2]}`, file, date: m[3], title: m[4].trim(), body: '' });
        cur = entry.success ? entry.data : null;
      } else if (cur) { body.push(line); }
    }
    flush();
  }
  return out;
}

/** 解析项目知识（仓根 KNOWLEDGE/） */
export function parseKnowledge(repoRoot: string): KnowledgeEntry[] {
  return parseDir(path.join(repoRoot, 'KNOWLEDGE'));
}

/** 解析全局知识（~/.hardesk/KNOWLEDGE/） */
export function parseGlobalKnowledge(): KnowledgeEntry[] {
  return parseDir(globalKnowledgeDir());
}

/** 追加条目（scope=project|global）：id = 同前缀同层最大号+1；目录不存在则建 */
export function appendKnowledge(repoRoot: string, file: KnowledgeFile, entry: { title: string; body: string }, scope: KnowledgeScope = 'project'): string {
  const dir = dirFor(repoRoot, scope);
  mkdirSync(dir, { recursive: true });
  const prefix = file[0].toUpperCase();
  const existing = parseDir(dir).filter(e => e.file === file);
  const maxNum = existing.reduce((mx, e) => Math.max(mx, Number(e.id.split('-')[1]) || 0), 0);
  const id = `${prefix}-${String(maxNum + 1).padStart(3, '0')}`;
  const date = new Date().toISOString().slice(0, 10);
  const p = path.join(dir, `${file}.md`);
  const prev = existsSync(p) ? readFileSync(p, 'utf8').replace(/\n+$/, '') : `# ${scope === 'global' ? '全局' : ''}${file === 'decisions' ? '拍板记录' : file === 'pitfalls' ? '坑与解法' : '工程约定'}\n`;
  const body = entry.body.trim().split('\n').map(l => (l.trim() ? l : '')).join('\n');
  writeFileSync(p, `${prev}\n\n### [${id}] ${date} ${entry.title.trim()}\n${body}\n`, 'utf8');
  return id;
}

/** 检索：标题+正文关键词朴素命中（条目量级几十条，够用；查询按空白切词，全部命中才计分） */
export function searchKnowledge(entries: KnowledgeEntry[], q: string): KnowledgeEntry[] {
  const terms = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return entries;
  return entries
    .map(e => {
      const hay = `${e.title}\n${e.body}`.toLowerCase();
      const hits = terms.reduce((n, t) => n + (hay.includes(t) ? 1 : 0), 0);
      return { e, hits };
    })
    .filter(x => x.hits === terms.length)
    .sort((a, b) => b.hits - a.hits)
    .map(x => x.e);
}

/** prompt 注入摘要（单层）：相关性取前 cap 条，每条截 200 字 */
export function knowledgeBrief(entries: KnowledgeEntry[], query: string, cap = 3): string | null {
  const picked = searchKnowledge(entries, query).slice(0, cap);
  if (picked.length === 0) return null;
  return picked.map(e => `- [${e.id}] ${e.title}：${e.body.replace(/\s+/g, ' ').slice(0, 200)}`).join('\n');
}

/** 双层注入摘要（Slice 5-β）：项目在前（优先），全局殿后（兜底）——冲突时以本仓为准 */
export function knowledgeBriefTwoLayer(projectEntries: KnowledgeEntry[], globalEntries: KnowledgeEntry[], query: string, cap = 3): string | null {
  const p = knowledgeBrief(projectEntries, query, cap);
  const g = knowledgeBrief(globalEntries, query, cap);
  if (!p && !g) return null;
  const parts: string[] = [];
  if (p) parts.push(p);
  if (g) parts.push(`[全局惯例/坑——冲突时以本仓为准]\n${g}`);
  return parts.join('\n');
}

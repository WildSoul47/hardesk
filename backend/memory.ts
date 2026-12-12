// Agent 记忆（Slice 6a-A2）：per-card 经验积累——干过的活学到的个人教训存
// `.hardesk/memory/<slug>.md`（仓级、人可看可改、syncAgentCards 不碰）。
// 注入：profileOf 时读文件追加到 systemPrompt 尾部（【本卡经验】段，截 2000 字）。
// 写入：knowledgeDraft scope='agent' 时 sedimentKnowledge 路由到此文件。
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';

export const MEMORY_DIR = 'memory';
const MAX_MEMORY_CHARS = 2000;

function memoryDir(repoRoot: string): string {
  return path.join(repoRoot, '.hardesk', MEMORY_DIR);
}

function memoryFile(repoRoot: string, slug: string): string {
  return path.join(memoryDir(repoRoot), `${slug.replace(/[^-\w]/g, '_')}.md`);
}

/** 读卡的记忆（截 MAX_CHARS 防膨胀；无文件=空串） */
export function readAgentMemory(repoRoot: string, slug: string): string {
  const p = memoryFile(repoRoot, slug);
  if (!existsSync(p)) return '';
  try {
    const text = readFileSync(p, 'utf8').trim();
    return text.length > MAX_MEMORY_CHARS ? text.slice(-MAX_MEMORY_CHARS) : text; // 尾部=最新
  } catch { return ''; }
}

/** 追加一条经验到卡的记忆文件 */
export function appendAgentMemory(repoRoot: string, slug: string, note: string): void {
  const p = memoryFile(repoRoot, slug);
  mkdirSync(path.dirname(p), { recursive: true });
  const prev = existsSync(p) ? readFileSync(p, 'utf8').replace(/\n+$/, '') : `# ${slug} 的经验\n`;
  const date = new Date().toISOString().slice(0, 10);
  writeFileSync(p, `${prev}\n\n- ${date} ${note.trim()}\n`, 'utf8');
}

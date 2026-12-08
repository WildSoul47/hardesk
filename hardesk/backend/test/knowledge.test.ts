// 知识库核心（M8a）测试：解析/容错/id 自增追加/检索命中/摘要硬帽。
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseKnowledge, appendKnowledge, searchKnowledge, knowledgeBrief } from '../knowledge.js';

const tmps: string[] = [];
afterAll(() => { for (const t of tmps) { try { rmSync(t, { recursive: true, force: true }); } catch { /* 锁容忍 */ } } });

function repoWithKnowledge(): string {
  const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-kb-'));
  tmps.push(repo);
  mkdirSync(path.join(repo, 'KNOWLEDGE'));
  writeFileSync(path.join(repo, 'KNOWLEDGE', 'decisions.md'),
    '# 拍板记录\n\n### [D-001] 2026-10-23 数据库用 SQLite 不切 PG\n- 决定：单文件 WAL\n- 理由：单写者甜区\n');
  writeFileSync(path.join(repo, 'KNOWLEDGE', 'pitfalls.md'),
    '# 坑与解法\n\n### [P-001] 2026-10-22 stale base 污染评审\n解法：diff 基准永远 merge-base。\n');
  return repo;
}

describe('knowledge 核心', () => {
  it('parseKnowledge：三文件解析+条目字段齐；无目录=空数组不炸', () => {
    const repo = repoWithKnowledge();
    const entries = parseKnowledge(repo);
    expect(entries).toHaveLength(2);
    const d = entries.find(e => e.id === 'D-001')!;
    expect(d.file).toBe('decisions');
    expect(d.date).toBe('2026-10-23');
    expect(d.title).toContain('SQLite');
    expect(d.body).toContain('单写者甜区');
    const empty = mkdtempSync(path.join(tmpdir(), 'hardesk-kb-empty-'));
    tmps.push(empty);
    expect(parseKnowledge(empty)).toEqual([]);
  });

  it('appendKnowledge：id 自增、格式头正确、可连续追加', () => {
    const repo = repoWithKnowledge();
    const id1 = appendKnowledge(repo, 'decisions', { title: '第二条拍板', body: '- 决定：X\n- 理由：Y' });
    expect(id1).toBe('D-002');
    const id2 = appendKnowledge(repo, 'decisions', { title: '第三条', body: 'Z' });
    expect(id2).toBe('D-003');
    const pid = appendKnowledge(repo, 'pitfalls', { title: '新坑', body: 'W' });
    expect(pid).toBe('P-002');
    const entries = parseKnowledge(repo);
    expect(entries.find(e => e.id === 'D-003')!.date).toBe(new Date().toISOString().slice(0, 10));
  });

  it('searchKnowledge 全词命中才返回；knowledgeBrief 硬帽（3 条×200 字）', () => {
    const repo = repoWithKnowledge();
    appendKnowledge(repo, 'decisions', { title: 'PG 触发线', body: '多机 Agent 或远程中央状态才切 PG。' });
    const entries = parseKnowledge(repo);
    expect(searchKnowledge(entries, 'PG')).toHaveLength(2); // D-001 与 D-002 都提 PG
    expect(searchKnowledge(entries, 'PG merge-base')).toHaveLength(0); // 无单条同时命中两词
    const brief = knowledgeBrief(entries, 'SQLite');
    expect(brief).toContain('[D-001]');
    const many: any[] = [];
    for (let i = 0; i < 6; i++) many.push({ id: `D-1${i}`, file: 'decisions', date: '2026-10-23', title: `数据库 ${i}`, body: 'x'.repeat(500) });
    const capped = knowledgeBrief(many, '数据库')!;
    expect(capped.split('\n')).toHaveLength(3); // cap=3
    expect(capped.length).toBeLessThan(3 * 260);
    expect(knowledgeBrief(entries, '完全不存在的词')).toBeNull();
  });
});

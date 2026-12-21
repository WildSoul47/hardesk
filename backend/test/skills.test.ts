// Slice 2.8b 测试：技能解析（frontmatter/H1 兜底/资源名册）/ pinned+模式注入 / 绑定与 mode 入口校验 / tRPC skills / 工具编解码与归一化。
import { describe, it, expect, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { eq } from 'drizzle-orm';
import { openDb, DB } from '../db.js';
import { loadSkills, pinnedSkillPrompt, modePrompt, normalizeBindings, invalidateSkillsCache } from '../skills.js';
import { encodeToolName, decodeToolName, normalizeToolParameters } from '../tools/codec.js';
import { callerOf, createTestServer } from './serve-fixture.js';
import { testHarnesses } from './project-fixture.js';
import { shutdownPool } from '../db/pg.js';

const servers: Server[] = [];
async function boot(opts: any): Promise<Server> {
  const s = await createTestServer(opts);
  servers.push(s);
  return s;
}
afterAll(async () => {
  for (const s of servers) s.close();
  await shutdownPool();
});

function repoWithSkills(): string {
  const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-skills-'));
  mkdirSync(path.join(repo, '.git'), { recursive: true });
  mkdirSync(path.join(repo, 'SKILLS', 'tdd-red-green'), { recursive: true });
  writeFileSync(path.join(repo, 'SKILLS', 'tdd-red-green', 'SKILL.md'),
    `---\nname: TDD 红绿\ndescription: 施工纪律\n---\n# 红→绿→重构\n先写失败测试`);
  mkdirSync(path.join(repo, 'SKILLS', 'bare-skill'), { recursive: true }); // 无 frontmatter → H1+首段兜底
  writeFileSync(path.join(repo, 'SKILLS', 'bare-skill', 'SKILL.md'), `# 裸技能标题\n\n首段当描述。正文内容。`);
  mkdirSync(path.join(repo, 'SKILLS', 'with-res'), { recursive: true });
  writeFileSync(path.join(repo, 'SKILLS', 'with-res', 'SKILL.md'), `---\nname: 带资源\ndescription: 有参考文件\nversion: 2\n---\n正文`);
  writeFileSync(path.join(repo, 'SKILLS', 'with-res', 'checklist.md'), '- 项');
  return repo;
}

describe('技能解析（Anthropic 格式 + hub 兜底规则）', () => {
  it('frontmatter 正常解析；无 frontmatter H1+首段兜底；资源名册收录', () => {
    const repo = repoWithSkills();
    const skills = loadSkills(repo, { warn: () => {} });
    const tdd = skills.find(s => s.identifier === 'tdd-red-green')!;
    expect(tdd.name).toBe('TDD 红绿');
    expect(tdd.description).toBe('施工纪律');
    expect(tdd.content).toContain('红→绿→重构');
    expect(tdd.version).toBe('1'); // 版本缺省 '1'（甲档）
    const bare = skills.find(s => s.identifier === 'bare-skill')!;
    expect(bare.name).toBe('裸技能标题');
    expect(bare.description).toContain('首段当描述');
    const withRes = skills.find(s => s.identifier === 'with-res')!;
    expect(withRes.resources).toEqual(['checklist.md']);
    expect(withRes.version).toBe('2'); // frontmatter 的 version 键
    expect(loadSkills('/nonexistent')).toEqual([]); // 无目录不炸
  });

  it('pinnedSkillPrompt：pinned 全文/裸串=pinned/auto 与 disabled 不进/未知跳过', () => {
    const repo = repoWithSkills();
    const skills = loadSkills(repo);
    const prompt = pinnedSkillPrompt(skills, ['tdd-red-green', { identifier: 'bare-skill', mode: 'auto' }, { identifier: 'with-res', mode: 'disabled' }, 'ghost-skill']);
    expect(prompt).toContain('## 技能：TDD 红绿');
    expect(prompt).not.toContain('裸技能标题');
    expect(prompt).not.toContain('带资源');
    expect(prompt).not.toContain('ghost-skill');
    expect(normalizeBindings(['a', { identifier: 'b', mode: 'auto' }])).toEqual([
      { identifier: 'a', mode: 'pinned' }, { identifier: 'b', mode: 'auto' },
    ]);
    expect(modePrompt('plan')).toContain('只出方案不动工');
  });
});

describe('tRPC skills（2026-12-21 卡绑定退役）：列表+池+版本', () => {
  it('列表=项目技能库（带现版本与已记录快照）；绑定段恒空（卡层退役），池=全部已知技能', async () => {
    invalidateSkillsCache();
    const repo = repoWithSkills();
    const db: DB = await openDb(':memory:');
    const s = await boot({ db, cfg: { repoRoot: repo, baseBranch: 'master', checks: [] }, policy: { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 1 }, overrides: {} });
    const r = await callerOf(s).skills();
    const tdd = r.skills.find((s: any) => s.identifier === 'tdd-red-green');
    expect(tdd).toMatchObject({ version: '1', versions: ['1'] }); // 查询即首见录快照
    expect(r.skills.find((s: any) => s.identifier === 'with-res')!.version).toBe('2');
    expect(r.bindings).toEqual([]);
    expect(r.pool).toContain('tdd-red-green');
    expect(Array.isArray(r.warnings)).toBe(true);
  });
});

describe('工具底层件（G5/G6 防腐）', () => {
  it('encodeToolName：常规直连；超长 MD5 压缩；非 ASCII 哈希', () => {
    expect(encodeToolName('plane', 'create_issue')).toBe('plane____create_issue');
    const long = encodeToolName('a'.repeat(40), 'b'.repeat(40));
    expect(long.length).toBeLessThanOrEqual(64);
    const zh = encodeToolName('飞书', '发消息');
    expect(/^[\w-]+____[\w-]+$/.test(zh)).toBe(true); // 中文组件被哈希成安全名
  });

  it('decodeToolName：四下划线正解；错分隔符在已知集内容错还原；歧义返回 null', () => {
    expect(decodeToolName('plane____create_issue')).toEqual({ identifier: 'plane', apiName: 'create_issue' });
    const known = [{ identifier: 'plane', apiName: 'create_issue' }, { identifier: 'n8n', apiName: 'run_wf' }];
    expect(decodeToolName('plane__create_issue', known)).toEqual({ identifier: 'plane', apiName: 'create_issue' });
    expect(decodeToolName('plane____no_such_api', known)).toBeNull();
  });

  it('normalizeToolParameters：object 缺 required 强制补 []，递归 properties（GLM 兼容）', () => {
    const out = normalizeToolParameters({ type: 'object', properties: { q: { type: 'string' }, nested: { type: 'object', properties: { x: { type: 'number' } } } } });
    expect(out.required).toEqual([]);
    expect((out.properties as any).nested.required).toEqual([]);
    expect((out.properties as any).nested.properties.x).toEqual({ type: 'number' });
    expect(normalizeToolParameters(undefined)).toEqual({ type: 'object', properties: {}, required: [] });
  });
});

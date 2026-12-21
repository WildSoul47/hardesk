// Slice 2.8b 测试：技能解析（frontmatter/H1 兜底/资源名册）/ pinned+模式注入 / 绑定与 mode 入口校验 / tRPC skills / 工具编解码与归一化。
import { describe, it, expect, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { eq } from 'drizzle-orm';
import { openDb, DB, syncAgentCards } from '../db.js';
import { loadSkills, pinnedSkillPrompt, modePrompt, normalizeBindings, validateBindings, invalidateSkillsCache } from '../skills.js';
import { resolveSlot } from '../engine.js';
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
  writeFileSync(path.join(repo, 'SKILLS', 'with-res', 'SKILL.md'), `---\nname: 带资源\ndescription: 有参考文件\n---\n正文`);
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
    const bare = skills.find(s => s.identifier === 'bare-skill')!;
    expect(bare.name).toBe('裸技能标题');
    expect(bare.description).toContain('首段当描述');
    expect(skills.find(s => s.identifier === 'with-res')!.resources).toEqual(['checklist.md']);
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

describe('卡片注入与入口校验', () => {
  it('resolveSlot 带 repoRoot：pinned 正文+模式档进 systemPrompt，mode/skills 透传', async () => {
    invalidateSkillsCache();
    const db: DB = await openDb(':memory:');
    const repo = repoWithSkills();
    await syncAgentCards(db, [{ slug: 'impl-x', name: '实现X', role: 'implementer', modelRef: 'glm-5.3', skills: ['tdd-red-green'], mode: 'implement' }]);
    const slot = await resolveSlot(db, 'impl-x', repo);
    expect(slot.systemPrompt).toContain('## 技能：TDD 红绿');
    expect(slot.systemPrompt).toContain('【行为模式：implement】');
    expect(slot.mode).toBe('implement');
    expect(slot.skills).toEqual([{ identifier: 'tdd-red-green', mode: 'pinned' }]);
    const bare = await resolveSlot(db, 'impl-x'); // 不带 repoRoot=零变化（纯 db 用法兼容）
    expect(bare.systemPrompt).toBeUndefined();
  });

  it('validateBindings：未知 identifier 与坏 mode 报人话；mode 枚举在 resolveCfg 把关', async () => {
    const repo = repoWithSkills();
    const problems = validateBindings(repo, [
      { slug: 'impl-x', bindings: ['ghost-skill'] },
      { slug: 'pm-x', bindings: [{ identifier: 'tdd-red-green', mode: 'sometimes' as never }] },
    ]);
    expect(problems.some(p => p.includes('未知技能「ghost-skill」'))).toBe(true);
    expect(problems.some(p => p.includes('mode 只认 pinned/auto/disabled'))).toBe(true);
    // resolveCfg 全链：坏 mode 拒、好绑定过（卡的 modelRef 须在本项目供应商列表里——夹具供应商 + 它的模型）
    const { resolveCfg } = await import('../config.js');
    const confWith = (mode: string) => JSON.stringify({
      harnesses: testHarnesses(),
      agents: [{ slug: 'impl-x', name: '实现X', role: 'implementer', modelRef: 'glm-5.3-flash', skills: ['tdd-red-green'], mode }],
    });
    writeFileSync(path.join(repo, 'hardesk.json'), confWith('maybe'));
    invalidateSkillsCache(repo);
    await expect(resolveCfg(repo)).rejects.toThrow(/mode 只认/);
    writeFileSync(path.join(repo, 'hardesk.json'), confWith('implement'));
    invalidateSkillsCache(repo);
    const r = await resolveCfg(repo);
    const ag = r.db.t.agents;
    const rows = await r.db.d.select({ skills: ag.skills }).from(ag).where(eq(ag.slug, 'impl-x'));
    expect(rows[0]).toBeTruthy();
    await r.db.close();
  });

  it('旧桥配置和技能不阻启动、不再生效，也不改写旧配置', async () => {
    const repo = repoWithSkills();
    const cfgFile = path.join(repo, 'hardesk.json');
    mkdirSync(path.join(repo, 'SKILLS', 'plane-tools'));
    writeFileSync(path.join(repo, 'SKILLS', 'plane-tools', 'SKILL.md'), '# 旧 Plane 操作\n\n不再注入。');
    const raw = JSON.stringify({
      bridge: { enabled: true },
      harnesses: testHarnesses(), // 没有内置供应商：卡 modelRef 的绑定校验要求项目自己带供应商
      agents: [{ slug: 'impl-x', name: '实现X', role: 'implementer', modelRef: 'glm-5.3-flash',
        skills: ['plane-tools', { identifier: 'plane-signoff', mode: 'auto' }, 'tdd-red-green'], mcps: ['plane', 'dbx'] }],
    });
    writeFileSync(cfgFile, raw);
    const { resolveCfg } = await import('../config.js');
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('配置启动不应访问网络'));
    try {
      const r = await resolveCfg(repo);
      try {
        expect(fetch).not.toHaveBeenCalled();
        const slot = await resolveSlot(r.db, 'impl-x', repo);
        expect(slot.skills).toEqual([{ identifier: 'tdd-red-green', mode: 'pinned' }]);
        expect(slot.systemPrompt).not.toContain('旧 Plane 操作');
        expect(slot.systemPrompt).not.toContain('可用 MCP 工具');
        expect(loadSkills(repo).map(s => s.identifier)).not.toContain('plane-tools');
        const { getAgent } = await import('../db.js');
        expect((await getAgent(r.db, 'impl-x'))?.mcps).toEqual(['plane', 'dbx']);
        expect(readFileSync(cfgFile, 'utf8')).toBe(raw);
      } finally {
        await r.db.close();
      }
    } finally {
      fetch.mockRestore();
    }
  });

  it('tRPC skills：列表+绑定+军团技能池', async () => {
    invalidateSkillsCache();
    const repo = repoWithSkills();
    const db: DB = await openDb(':memory:');
    await syncAgentCards(db, [{ slug: 'impl-x', name: '实现X', role: 'implementer', modelRef: 'glm-5.3', skills: ['tdd-red-green'] }]);
    const s = await boot({ db, cfg: { repoRoot: repo, baseBranch: 'master', checks: [] }, policy: { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 1 }, overrides: {} });
    const r = await callerOf(s).skills();
    expect(r.skills.map((s: any) => s.identifier)).toContain('tdd-red-green');
    expect(r.bindings).toEqual([{ card: 'impl-x', identifier: 'tdd-red-green', mode: 'pinned' }]);
    expect(r.pool).toEqual(['tdd-red-green']);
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

// 技能版本（2026-12-21 甲档）：版本读取/快照幂等与不可变/钉版解析（正文+物化目录）/未知钉版报错/
// 上传新版本/摘牌后钉版照常解析/保存期钉版核对/tRPC 上传与摘牌。全部走一次性 PG schema + 临时仓根。
import { afterAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { eq } from 'drizzle-orm';
import { dropPg, openPg, schemaKeyOfPath, shutdownPool, type PgDb } from '../db/pg.js';
import { ContractError } from '../contract-error.js';
import {
  invalidateSkillsCache, loadSkills, resolveSkillMounts, retireSkill,
  skillFileVersion, skillVersionProblems, snapshotSkillVersions, uploadSkillVersion,
} from '../skills.js';
import { callerOf, createTestServer } from './serve-fixture.js';

const keys: string[] = [];
const servers: Server[] = [];
/** 一次性项目库（schemaKeyOfPath(':memory:') 同款随机键；收尾 dropPg） */
async function freshDb(): Promise<PgDb> {
  const key = schemaKeyOfPath(':memory:');
  keys.push(key);
  return openPg(key);
}
afterAll(async () => {
  for (const s of servers) s.close();
  for (const key of keys.splice(0)) { try { await dropPg(key); } catch { /* 清理尽力而为 */ } }
  await shutdownPool();
});

let n = 0;
/** 临时仓根：tdd 无 version 键（→'1'），report-gen 带 version: 2 */
function repoWithSkills(): string {
  const repo = mkdtempSync(path.join(tmpdir(), `hardesk-skillver-${++n}-`));
  mkdirSync(path.join(repo, '.git'), { recursive: true });
  mkdirSync(path.join(repo, 'SKILLS', 'tdd'), { recursive: true });
  writeFileSync(path.join(repo, 'SKILLS', 'tdd', 'SKILL.md'), '---\nname: TDD 红绿\ndescription: 施工纪律\n---\n# 红→绿→重构\n先写失败测试');
  mkdirSync(path.join(repo, 'SKILLS', 'report-gen'), { recursive: true });
  writeFileSync(path.join(repo, 'SKILLS', 'report-gen', 'SKILL.md'), '---\nname: 报告生成\ndescription: 汇总成文\nversion: 2\n---\n正文 v2');
  return repo;
}

async function snapshotRows(db: PgDb, skillId: string): Promise<{ version: string; content: string }[]> {
  const sv = db.t.skill_versions;
  return db.d.select({ version: sv.version, content: sv.content }).from(sv).where(eq(sv.skill_id, skillId));
}

describe('技能版本（frontmatter version 键，缺省 1）', () => {
  it('版本读取：缺 version 键=1，写了=原值；skillFileVersion 同规', () => {
    const repo = repoWithSkills();
    const skills = loadSkills(repo);
    expect(skills.find(s => s.identifier === 'tdd')!.version).toBe('1');
    expect(skills.find(s => s.identifier === 'report-gen')!.version).toBe('2');
    expect(skillFileVersion('---\nname: x\nversion: 3\n---\nbody')).toBe('3');
    expect(skillFileVersion('---\nname: x\n---\nbody')).toBe('1');
    expect(skillFileVersion('---\nname: x\nversion:\n---\nbody')).toBe('1'); // 空值当没写
  });
});

describe('快照（首见记录，幂等，版本不可变）', () => {
  it('同版本重复快照只记一行；内容不一致保留首份并告警', async () => {
    const repo = repoWithSkills();
    const db = await freshDb();
    const skills = loadSkills(repo);
    await snapshotSkillVersions(db, skills);
    await snapshotSkillVersions(db, skills); // 幂等：再录一遍不增行
    expect((await snapshotRows(db, 'report-gen'))).toHaveLength(1);
    expect((await snapshotRows(db, 'report-gen'))[0]!.content).toContain('正文 v2');
    // 文件悄悄改了（同版本不同内容）→ 告警 + 保留首份
    writeFileSync(path.join(repo, 'SKILLS', 'report-gen', 'SKILL.md'), '---\nname: 报告生成\ndescription: 汇总成文\nversion: 2\n---\n被篡改的正文');
    invalidateSkillsCache(repo);
    const warnings: string[] = [];
    await snapshotSkillVersions(db, loadSkills(repo), { warn: m => warnings.push(m) });
    expect(warnings.join('\n')).toContain('report-gen');
    expect(warnings.join('\n')).toContain('2');
    expect((await snapshotRows(db, 'report-gen'))[0]!.content).toContain('正文 v2');
  });
});

describe('resolveSkillMounts（跟随最新=现文件；钉版=快照+物化目录）', () => {
  it('latest：text=正文、dir=SKILLS/<id>，顺带首见录快照', async () => {
    const repo = repoWithSkills();
    const db = await freshDb();
    const resolved = await resolveSkillMounts(repo, db, [{ id: 'tdd' }, { id: 'report-gen', version: 'latest' }]);
    expect(resolved).toHaveLength(2);
    expect(resolved[0]).toMatchObject({ id: 'tdd', version: '1', text: expect.stringContaining('先写失败测试') });
    expect(resolved[0]!.dir).toBe(path.join(repo, 'SKILLS', 'tdd'));
    expect(resolved[1]!.version).toBe('2');
    expect(resolved[1]!.text).not.toContain('---'); // 正文不含 frontmatter
    expect((await snapshotRows(db, 'tdd'))).toHaveLength(1); // 解析即首见录快照
  });

  it('pinned：text=快照正文、SKILL.md 物化到 .hardesk/skill-versions/<id>/<version>/（幂等复用）；mode 原样带出', async () => {
    const repo = repoWithSkills();
    const db = await freshDb();
    await snapshotSkillVersions(db, loadSkills(repo));
    const resolved = await resolveSkillMounts(repo, db, [{ id: 'report-gen', version: '2', mode: 'auto' }]);
    expect(resolved).toHaveLength(1);
    const r = resolved[0]!;
    expect(r.id).toBe('report-gen');
    expect(r.version).toBe('2');
    expect(r.mode).toBe('auto');
    expect(r.text).toContain('正文 v2');
    expect(r.dir).toBe(path.join(repo, '.hardesk', 'skill-versions', 'report-gen', '2'));
    const materialized = path.join(r.dir, 'SKILL.md');
    expect(existsSync(materialized)).toBe(true);
    expect(readFileSync(materialized, 'utf8')).toContain('version: 2'); // 全文照抄快照
    // 再解析一次：文件已在，原样复用（幂等，不重写）
    const again = await resolveSkillMounts(repo, db, [{ id: 'report-gen', version: '2' }]);
    expect(readFileSync(path.join(again[0]!.dir, 'SKILL.md'), 'utf8')).toBe(readFileSync(materialized, 'utf8'));
  });

  it('未知技能与不存在的钉版都报人话（点名技能、版本与已记录的版本）', async () => {
    const repo = repoWithSkills();
    const db = await freshDb();
    await snapshotSkillVersions(db, loadSkills(repo));
    await expect(resolveSkillMounts(repo, db, [{ id: 'ghost' }])).rejects.toThrow(/ghost.*不在技能库/);
    // 钉版不存在：点名技能、版本与已记录的全部版本（ContractError 404）
    const err = await resolveSkillMounts(repo, db, [{ id: 'report-gen', version: '9' }]).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(ContractError);
    expect((err as ContractError).status).toBe(404);
    expect((err as Error).message).toContain('report-gen');
    expect((err as Error).message).toContain('「9」');
    expect((err as Error).message).toContain('2'); // 已记录的版本点名
  });
});

describe('上传新版本与摘牌（技能库写操作）', () => {
  it('uploadSkillVersion：整份文件落盘 + 录快照；版本对不上/同版本不同内容都拒收', async () => {
    const repo = repoWithSkills();
    const db = await freshDb();
    const content3 = '---\nname: TDD 红绿\ndescription: 施工纪律\nversion: 3\n---\n第三版正文';
    const saved = await uploadSkillVersion(repo, db, 'tdd', content3);
    expect(saved).toEqual({ identifier: 'tdd', version: '3' });
    invalidateSkillsCache(repo);
    expect(loadSkills(repo).find(s => s.identifier === 'tdd')!.version).toBe('3'); // 缓存已失效，读到新文
    const rows = await snapshotRows(db, 'tdd');
    expect(rows.find(r => r.version === '3')!.content).toBe(content3);
    expect(readFileSync(path.join(repo, 'SKILLS', 'tdd', 'SKILL.md'), 'utf8')).toBe(content3);
    // 版本号入参与文件 frontmatter 对不上 → 拒收
    await expect(uploadSkillVersion(repo, db, 'tdd', content3, '9')).rejects.toThrow(/不一致/);
    // 同版本已有快照且内容不同 → 版本不可变，拒收
    await expect(uploadSkillVersion(repo, db, 'tdd', content3.replace('第三版', '换掉'), '3')).rejects.toThrow(/不可变/);
    // 同版本同内容 = 幂等放行
    await expect(uploadSkillVersion(repo, db, 'tdd', content3)).resolves.toEqual({ identifier: 'tdd', version: '3' });
    // 未知技能与坏标识
    await expect(uploadSkillVersion(repo, db, 'ghost', content3)).rejects.toThrow(/不在 SKILLS/);
    await expect(uploadSkillVersion(repo, db, '../escape', content3)).rejects.toThrow(/不合法/);
  });

  it('retireSkill：目录移出 SKILLS/；钉版照常解析（快照+物化目录），latest 报不在技能库', async () => {
    const repo = repoWithSkills();
    const db = await freshDb();
    await snapshotSkillVersions(db, loadSkills(repo));
    expect(existsSync(path.join(repo, 'SKILLS', 'report-gen'))).toBe(true);
    retireSkill(repo, 'report-gen');
    expect(existsSync(path.join(repo, 'SKILLS', 'report-gen'))).toBe(false);
    invalidateSkillsCache(repo);
    expect(loadSkills(repo).find(s => s.identifier === 'report-gen')).toBeUndefined(); // 清单里没了
    const pinned = await resolveSkillMounts(repo, db, [{ id: 'report-gen', version: '2' }]); // 钉版照常
    expect(pinned[0]!.text).toContain('正文 v2');
    expect(existsSync(path.join(pinned[0]!.dir, 'SKILL.md'))).toBe(true);
    await expect(resolveSkillMounts(repo, db, [{ id: 'report-gen' }])).rejects.toThrow(/report-gen.*不在技能库/); // latest 失效
    expect(existsSync(path.join(repo, 'SKILLS', 'tdd'))).toBe(true); // 别的技能不受连坐
  });
});

describe('保存期钉版核对（skillVersionProblems）', () => {
  it('钉住的版本必须有快照；latest 不查；报错点名已记录的版本', async () => {
    const repo = repoWithSkills();
    const db = await freshDb();
    // 快照未录：钉 2 也算没记录
    expect(await skillVersionProblems(db, [{ id: 'report-gen', version: '2' }], 'Agent「a」')).toHaveLength(1);
    await snapshotSkillVersions(db, loadSkills(repo));
    expect(await skillVersionProblems(db, [{ id: 'report-gen', version: '2' }], 'Agent「a」')).toEqual([]);
    expect(await skillVersionProblems(db, [{ id: 'report-gen' }, { id: 'tdd', version: 'latest' }], 'Agent「a」')).toEqual([]); // latest 不查
    const problems = await skillVersionProblems(db, [{ id: 'report-gen', version: '7' }], 'Agent「a」');
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('Agent「a」');
    expect(problems[0]).toContain('report-gen');
    expect(problems[0]).toContain('「7」');
    expect(problems[0]).toContain('2'); // 点名已记录的版本
  });
});

describe('tRPC 技能库写操作（skillVersionUpload / skillRetire）', () => {
  it('上传走 tRPC 落盘录快照；摘牌走 tRPC 移目录；清单带版本与快照列表', async () => {
    invalidateSkillsCache();
    const repo = repoWithSkills();
    const db = await freshDb();
    const s = await createTestServer({ db, cfg: { repoRoot: repo, baseBranch: 'master', checks: [] }, policy: { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 1 }, overrides: {} });
    servers.push(s);
    const r = callerOf(s);
    const listed = await r.skills();
    expect(listed.skills.find((x: any) => x.identifier === 'tdd')).toMatchObject({ version: '1', versions: ['1'] });
    expect(Array.isArray(listed.warnings)).toBe(true);
    const uploaded = await r.skillVersionUpload({ identifier: 'tdd', content: '---\nname: TDD 红绿\ndescription: 施工纪律\nversion: 3\n---\n第三版正文' });
    expect(uploaded.version).toBe('3');
    const after = await r.skills();
    expect(after.skills.find((x: any) => x.identifier === 'tdd')).toMatchObject({ version: '3', versions: ['1', '3'] });
    await r.skillRetire({ identifier: 'tdd' });
    const retired = await r.skills();
    expect(retired.skills.find((x: any) => x.identifier === 'tdd')).toBeUndefined();
    expect((await snapshotRows(db, 'tdd')).map(r => r.version)).toEqual(['1', '3']); // 摘牌不删快照
  });
});

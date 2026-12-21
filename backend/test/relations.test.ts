// 军团关系模型（M7c）测试（2026-12-21 改读 Agent 库）：九类+on 解析 / 未知 type·端点报人话 /
// 端点=agents/*.json 的 id 或特殊节点 / 缺文件或空数组=没有关系（不再合成默认）/
// relations.json 读写产道（写后校验失败回滚）/ tRPC legion 形状。
import { describe, it, expect, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { parseRelations, readRelationsFile, writeRelationsFile, RELATIONS_FILE } from '../relations.js';
import { openDb } from '../db.js';
import { saveLibraryAgent } from '../agents-library.js';
import { resolveCfg } from '../config.js';
import { writeTestProject } from './project-fixture.js';
import { shutdownPool } from '../db/pg.js';

/** 临时仓：供应商配置齐（Agent 定义的模型要绑供应商），agents/ 由各用例自建 */
function repoForLibrary(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'hardesk-relations-'));
  mkdirSync(path.join(root, '.git'), { recursive: true }); // resolveCfg 要 git 仓
  writeTestProject(root);
  return root;
}

async function seedWriter(root: string, db: Awaited<ReturnType<typeof openDb>>): Promise<void> {
  await saveLibraryAgent({ repoRoot: root, db, patch: { id: 'writer', name: '撰稿', harness: 'pi', mode: 'implement', model: { id: 'glm-5.4' } }, actor: 't', via: 'test' });
}

describe('parseRelations', () => {
  it('九类全过+on 条件保留+note 保留；端点=库 id 或特殊节点', () => {
    const declared = [
      { type: 'reports_to', from: 'writer', to: 'human' },
      { type: 'hands_off', from: 'writer', to: 'merge', on: 'pass' },
      { type: 'adversarial', from: 'human', to: 'writer' },
      { type: 'vetoes', from: 'human', to: 'merge' },
      { type: 'consults', from: 'human', to: 'writer', note: 'ask 窗' },
    ];
    const r = parseRelations(declared, new Set(['writer']));
    expect(r.warnings).toEqual([]);
    expect(r.relations).toHaveLength(5);
    expect(r.relations.find(x => x.type === 'hands_off' && x.on === 'pass')?.to).toBe('merge');
    expect(r.relations.find(x => x.type === 'consults')?.note).toBe('ask 窗');
  });

  it('未知 type/端点报人话', () => {
    expect(() => parseRelations([{ type: 'love', from: 'writer', to: 'human' }], new Set(['writer']))).toThrow(/九类/);
    expect(() => parseRelations([{ type: 'reports_to', from: 'ghost', to: 'human' }], new Set(['writer']))).toThrow(/ghost.*特殊节点/);
    expect(() => parseRelations([{ type: 'reports_to', from: 'writer', to: 'ghost' }], new Set(['writer']))).toThrow(/ghost/);
  });

  it('缺文件或空数组=没有关系（不再合成默认）；库文件读不了只警告不拦', () => {
    expect(parseRelations(undefined, new Set(['writer']))).toEqual({ relations: [], warnings: [] });
    expect(parseRelations([], new Set(['writer']))).toEqual({ relations: [], warnings: [] });
    const withWarning = parseRelations([{ type: 'vetoes', from: 'human', to: 'merge' }], new Set(['writer']), ['Agent 库文件 x.json 读不了']);
    expect(withWarning.relations).toHaveLength(1);
    expect(withWarning.warnings).toEqual(['Agent 库文件 x.json 读不了']);
  });
});

describe('relations.json（项目根独立文件）', () => {
  it('缺文件=未声明（空关系）；坏 JSON/非数组=人话 400', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'hardesk-relations-read-'));
    try {
      expect(readRelationsFile(root)).toBeUndefined();
      writeFileSync(path.join(root, RELATIONS_FILE), '{broken', 'utf8');
      expect(() => readRelationsFile(root)).toThrow(/relations.json 读取\/解析失败/);
      writeFileSync(path.join(root, RELATIONS_FILE), '{"type":"reports_to"}', 'utf8');
      expect(() => readRelationsFile(root)).toThrow(/须为关系声明的 JSON 数组/);
      writeFileSync(path.join(root, RELATIONS_FILE), '[]', 'utf8');
      expect(readRelationsFile(root)).toEqual([]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('写产道：端点用库 id 落盘并返回解析结果；端点不在库里回滚不认账', async () => {
    const root = repoForLibrary();
    const db = await openDb(':memory:');
    try {
      await seedWriter(root, db);
      const first = [
        { type: 'vetoes', from: 'human', to: 'merge', note: '人有一票否决' },
        { type: 'reports_to', from: 'writer', to: 'human' },
      ];
      const meta = await writeRelationsFile({ repoRoot: root, db, next: first });
      expect(meta.relations).toEqual(first);
      expect(JSON.parse(readFileSync(path.join(root, RELATIONS_FILE), 'utf8'))).toEqual(first);
      // 端点不在 Agent 库也不是特殊节点：抛人话，文件回到上一版
      await expect(writeRelationsFile({ repoRoot: root, db, next: [{ type: 'reports_to', from: 'ghost', to: 'human' }] }))
        .rejects.toThrow(/ghost/);
      expect(JSON.parse(readFileSync(path.join(root, RELATIONS_FILE), 'utf8'))).toEqual(first);
      // 空数组=合法（没有关系）
      const empty = await writeRelationsFile({ repoRoot: root, db, next: [] });
      expect(empty.relations).toEqual([]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('没有 relations.json 的项目：resolveCfg 给空关系（不合成默认）；声明了就按文件走', async () => {
    const root = repoForLibrary();
    try {
      const resolved = await resolveCfg(root);
      expect(resolved.legion.relations).toEqual([]);
      // 落一份声明再解析：按声明走，端点必须真在库里
      writeFileSync(path.join(root, RELATIONS_FILE), JSON.stringify([{ type: 'reports_to', from: 'ghost', to: 'human' }]), 'utf8');
      await expect(resolveCfg(root)).rejects.toThrow(/ghost/);
      writeFileSync(path.join(root, RELATIONS_FILE), JSON.stringify([{ type: 'vetoes', from: 'human', to: 'merge' }]), 'utf8');
      const declared = await resolveCfg(root);
      expect(declared.legion.relations).toEqual([{ type: 'vetoes', from: 'human', to: 'merge' }]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe('tRPC legion', () => {
  const servers: Server[] = [];
  afterAll(async () => { for (const s of servers) s.close(); await shutdownPool(); });
  it('返回库清单+关系+警告（serve 单仓注入 legion）', async () => {
    const { createTestServer, callerOf } = await import('./serve-fixture.js');
    const root = repoForLibrary();
    const db = await openDb(path.join(root, '.hardesk', 'state.db'));
    try {
      await seedWriter(root, db);
      const legion = await resolveCfg(root).then(r => r.legion);
      const s = await createTestServer({ db, cfg: { repoRoot: root, baseBranch: 'master', checks: [] }, legion });
      servers.push(s);
      const r = await callerOf(s).legion();
      expect(r.agents.map((a: { id: string }) => a.id)).toContain('writer');
      expect(r.relations).toEqual([]); // 没声明=没有关系（不再合成默认）
      expect(r.warnings).toEqual([]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 30_000); // 超时宽限：并行负载下 createHardeskServer（PG 建库+角色）易超 5s 默认

  it('relations/relationsSave：读=管理权；写走产道（校验失败回滚），过了就地刷新', async () => {
    const { createTestServer, callerOf } = await import('./serve-fixture.js');
    const root = repoForLibrary();
    const db = await openDb(path.join(root, '.hardesk', 'state.db'));
    const s = await createTestServer({ db, cfg: { repoRoot: root, baseBranch: 'master', checks: [] } });
    servers.push(s);
    const c = callerOf(s);
    try {
      // 起初没有声明文件：relations 查询=空
      expect(await c.relations()).toEqual({ relations: [] });
      // 端点用特殊节点（不依赖库），resolveCfg 写后全链校验才过得去
      const declared = [{ type: 'vetoes', from: 'human', to: 'merge' }];
      const saved = await c.relationsSave({ relations: declared });
      expect(saved).toMatchObject({ saved: true, relations: declared });
      expect(JSON.parse(readFileSync(path.join(root, RELATIONS_FILE), 'utf8'))).toEqual(declared);
      expect(await c.relations()).toEqual({ relations: declared });
      // 不合法的声明：400 人话，文件原样
      await expect(c.relationsSave({ relations: [{ type: 'love', from: 'human', to: 'merge' }] })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(JSON.parse(readFileSync(path.join(root, RELATIONS_FILE), 'utf8'))).toEqual(declared);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 60_000);
});

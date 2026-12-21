// 项目化收口（2026-12-20）：AR 三支柱配置与 MCP 登记各自按项目隔离——两个项目互不可见；
// 三张退役的实例级 public 表在开库引导后被幂等 DROP（不迁移数据）。
// 2026-12-21 起三支柱各是库里一份带版本的 Agent：先各自存进本项目的 agents/（模型选本项目的），
// 草稿只存库引用，启用把验证过的版本钉进 enabled——两个项目同名 id（arbp/coe/ssc）互不相干。
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { getIdentitySql, shutdownPool } from '../db/pg.js';
import { AR_RESPONSIBILITIES } from '../ar.js';
import { createHardeskServer } from '../serve.js';
import { callerOf } from './serve-fixture.js';

// 多项目聚合：两个真实仓根（resolveCfg 要求 .git），各自的 proj_<name> schema 由默认产道建出
const roots: string[] = [];
const servers: Server[] = [];
let alpha: ReturnType<typeof callerOf>;
let beta: ReturnType<typeof callerOf>;
let s: Server;

const git = (root: string, args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
/** 草稿＝三根对库里固定 id 那份的引用（不钉版本＝跟随最新） */
const pillars = { arbp: { id: 'arbp' as const }, coe: { id: 'coe' as const }, services: { id: 'ssc' as const } };
/** 启用后 enabled 钉住验证过的版本（两边各自第 1 版） */
const pinned = { arbp: { id: 'arbp', version: 1 }, coe: { id: 'coe', version: 1 }, services: { id: 'ssc', version: 1 } };
const providers = { harnesses: { pi: { providers: { local: { baseURL: 'https://example.test/v1', apiKeyEnv: 'SCOPE_TEST_KEY', models: ['m'] } } } } };
/** 三支柱的内置定义存进本项目的 Agent 库（id 固定；模型选本项目的，职责说明＝内置文案） */
const saveAgents = async (project: string) => {
  const who = project === 'alpha' ? alpha : beta;
  for (const [id, name, responsibility] of [
    ['arbp', 'ARBP · Business Partner', AR_RESPONSIBILITIES.arbp],
    ['coe', 'Agent CoE', AR_RESPONSIBILITIES.coe],
    ['ssc', 'SSC', AR_RESPONSIBILITIES.services],
  ] as const) {
    await who.agentsSave({ project, agent: { id, name, model: { id: 'm' }, harness: 'pi', mode: 'ask', tools: [], system: responsibility } });
  }
};
/** 存草稿→三根验证→启用（「验证并启用」的模型调用是测试替身，不真调 Pi） */
// 多项目模式下 createCaller 没有 projectLink：入参显式带 project
const enablePillars = async (project: string) => {
  const who = project === 'alpha' ? alpha : beta;
  await who.arConfigDraft({ project, config: pillars, revision: (await who.arConfig({ project })).state.revision });
  for (const role of ['arbp', 'coe', 'services'] as const) await who.arConfigCheck({ project, role });
  const { state } = await who.arConfigEnable({ project, revision: (await who.arConfig({ project })).state.revision });
  return state;
};

beforeAll(async () => {
  // 供应商的键走真实探针：环境变量给值，readiness 的 key 检查才过得去
  vi.stubEnv('SCOPE_TEST_KEY', 'fixture-key');
  const registry = ['alpha', 'beta'].map(name => {
    const root = mkdtempSync(path.join(tmpdir(), `hardesk-scope-${name}-`));
    roots.push(root);
    mkdirSync(path.join(root, '.git'), { recursive: true });
    git(root, ['init', '-b', 'master']);
    git(root, ['config', 'user.email', 'scope@example.test']);
    git(root, ['config', 'user.name', 'Scope Test']);
    return { name, repoRoot: root };
  });
  // 默认产道：每个项目一个 PG 端口的 AR store（生产路径）；验证的模型调用按测试纪律注入替身
  s = await createHardeskServer({
    db: undefined as never, cfg: { repoRoot: registry[0]!.repoRoot, baseBranch: 'master', checks: [] },
    registry, arCheckRun: async () => JSON.stringify({ message: '演练通过' }),
  });
  servers.push(s);
  alpha = callerOf(s);
  beta = callerOf(s);
});

afterAll(async () => {
  vi.unstubAllEnvs();
  for (const server of servers) await new Promise<void>(resolve => server.close(() => resolve()));
  await shutdownPool();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

it('两个项目的 AR 三支柱配置互不相干：A 启用后 B 仍是未配置，B 自己启用不动 A', async () => {
  // A 配供应商、把三份支柱 Agent 存进自己的 agents/、验证、启用；B 什么都没有
  writeFileSync(path.join(roots[0]!, 'hardesk.json'), JSON.stringify(providers));
  await saveAgents('alpha');
  expect(await enablePillars('alpha')).toMatchObject({ enabled: { version: 1, pillars: pinned } });
  expect((await alpha.arConfig({ project: 'alpha' })).readiness).toMatchObject({ ready: true, version: 1 });
  expect((await beta.arConfig({ project: 'beta' })).readiness).toEqual({ ready: false, problems: [{ text: '尚未配置并启用 AR 三支柱' }] });
  // B 连供应商都没有：草稿检查直接指路 B 自己的项目设置（A 的供应商帮不了 B）
  await beta.arConfigDraft({ project: 'beta', config: pillars, revision: (await beta.arConfig({ project: 'beta' })).state.revision });
  await expect(beta.arConfigCheck({ project: 'beta', role: 'arbp' })).resolves.toMatchObject({
    ok: false, message: '本项目还没有配任何模型供应商——到项目设置的「模型」分区配一个（名字、API 地址、模型列表、钥匙）',
  });
  // B 补上自己的供应商、存自己那份 Agent 库并启用：A 的已启用版本原样
  writeFileSync(path.join(roots[1]!, 'hardesk.json'), JSON.stringify(providers));
  await saveAgents('beta');
  expect(await enablePillars('beta')).toMatchObject({ enabled: { version: 1, pillars: pinned } });
  expect((await alpha.arConfig({ project: 'alpha' })).readiness).toMatchObject({ ready: true, version: 1 });
  expect((await alpha.arConfig({ project: 'alpha' })).state.enabled?.pillars).toEqual(pinned);
  expect((await beta.arConfig({ project: 'beta' })).state.enabled?.pillars).toEqual(pinned);
}, 60_000);

it('两个项目的 MCP 登记互不相干：A 登记并启用，B 的清单为空；同 id 在 B 可另建', async () => {
  const server = await alpha.mcpCreate({ project: 'alpha', body: { id: 'scope-only', name: 'Scope Only', url: 'https://mcp.example.test/mcp', enabled: true } });
  expect(server).toMatchObject({ server: { id: 'scope-only', enabled: true } });
  expect((await alpha.mcp({ project: 'alpha' })).servers.map(x => x.id)).toEqual(['scope-only']);
  expect((await beta.mcp({ project: 'beta' })).servers).toEqual([]);
  const again = await beta.mcpCreate({ project: 'beta', body: { id: 'scope-only', name: 'Beta Copy', url: 'https://mcp.example.test/mcp', enabled: false } });
  expect(again.server).toMatchObject({ id: 'scope-only', name: 'Beta Copy' });
  expect((await alpha.mcp({ project: 'alpha' })).servers[0]).toMatchObject({ name: 'Scope Only' });
}, 30_000);

it('三张退役的 public 表在开库引导后不存在', async () => {
  const admin = getIdentitySql();
  const rows = await admin`SELECT to_regclass('public.hardesk_mcp_server') AS mcp,
    to_regclass('public.hardesk_ar_provider') AS ar_provider, to_regclass('public.hardesk_ar_config') AS ar_config`;
  expect(rows[0]).toEqual({ mcp: null, ar_provider: null, ar_config: null });
});

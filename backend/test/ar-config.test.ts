// AR 三支柱配置的状态机：就绪判定（引用的库 Agent 都能解析、模型配了钥匙）、草稿与已启用分离、
// 验证绑定草稿指纹、启用即钉版本。PG 端口只在独占的一次性测试库上验（与 auth.test 同一道门控）：
// 那一行是真实项目的配置，不能被测试改写。
import { afterAll, describe, expect, it } from 'vitest';
import {
  AR_ROLES, ArConfigError, ArNotReadyError, createArConfigStore, pgArConfigPort, pillarSetHash, requireArReady,
  type ArConfigEnv,
} from '../ar-config.js';
import { DATABASE_URL, openPg, shutdownPool, type PgDb } from '../db/pg.js';
import {
  fakeAgent, fakeResolveAgent, memoryArConfigPort, envWithProviders, pinnedPillars, testEnv, testPillars, testProviders,
} from './ar-config-fixture.js';

const enabledSet = (pillars = testPillars(), version = 4) => ({ version, pillars, verifiedAt: '2026-12-09T00:00:00.000Z', verifiedBy: 'admin' });
const rejected = async (promise: Promise<unknown>, status: number, fragment: string): Promise<ArConfigError> => {
  const error: unknown = await promise.then(() => { throw new Error('应当拒绝'); }, (e: unknown) => e);
  expect(error).toBeInstanceOf(ArConfigError);
  expect(error).toMatchObject({ status });
  expect((error as ArConfigError).message).toContain(fragment);
  return error as ArConfigError;
};

afterAll(async () => { await shutdownPool(); });

describe('就绪判定', () => {
  it('什么都没配：一条人话；新建前的统一检查抛 ArNotReadyError', async () => {
    const store = createArConfigStore(memoryArConfigPort(), '/nonexistent', testEnv);
    expect(await store.readiness()).toEqual({ ready: false, problems: [{ text: '尚未配置并启用 AR 三支柱' }] });
    await expect(requireArReady(store)).rejects.toBeInstanceOf(ArNotReadyError);
  });

  it('项目一个供应商都没有：一句话指路项目设置，不逐根复读', async () => {
    const store = createArConfigStore(memoryArConfigPort({ enabled: enabledSet() }), '/nonexistent', testEnv);
    expect(await store.readiness()).toEqual({
      ready: false,
      problems: [{ text: '本项目还没有配任何模型供应商——到项目设置的「模型」分区配一个（名字、API 地址、模型列表、钥匙）' }],
    });
  });

  it('引用的库 Agent 不在库里、已归档：逐根给一句人话，指到能修的地方', async () => {
    const providers = testProviders();
    // 只有 coe 的替身存在：arbp、ssc 各报一句「不在库里」；coe 解析得到、模型也在供应商里＝不报
    const partly = createArConfigStore(memoryArConfigPort({ enabled: enabledSet() }), '/nonexistent',
      { ...envWithProviders(providers), resolveAgent: fakeResolveAgent({ coe: 'm-coe' }) });
    const missing = await partly.readiness();
    expect(missing.ready).toBe(false);
    if (!missing.ready) expect(missing.problems.map(p => [p.role, p.text])).toEqual([
      ['arbp', 'ARBP：库 Agent「arbp」不在本项目的 Agent 库里——在三支柱配置里选好模型并「存入 Agent 库」'],
      ['services', 'SSC：库 Agent「ssc」不在本项目的 Agent 库里——在三支柱配置里选好模型并「存入 Agent 库」'],
    ]);
    // coe 已归档（生产 resolver 折算过的人话原样进 problems）
    const archivedEnv: ArConfigEnv = { ...envWithProviders(providers), resolveAgent: async ref => ref.id === 'coe'
      ? { ok: false, text: '库 Agent「coe」已归档，不能再被三支柱引用——到 Agent 页恢复它，或另存一份新的再引用' }
      : { ok: true, agent: fakeAgent(ref.id, 'm-arbp') } };
    const archived = await createArConfigStore(memoryArConfigPort({ enabled: enabledSet() }), '/nonexistent', archivedEnv).readiness();
    expect(archived.ready).toBe(false);
    if (!archived.ready) expect(archived.problems).toEqual([
      { role: 'coe', text: 'Agent CoE：库 Agent「coe」已归档，不能再被三支柱引用——到 Agent 页恢复它，或另存一份新的再引用' },
    ]);
  });

  it('钉住的版本原样送到解析探针：就绪与 resolve 都用那一版', async () => {
    const providers = testProviders();
    const seen: (number | undefined)[] = [];
    const env: ArConfigEnv = { ...envWithProviders(providers), resolveAgent: async ref => {
      seen.push(ref.version);
      return { ok: true, agent: { ...fakeAgent(ref.id, 'm-arbp'), version: ref.version ?? 7 } };
    } };
    const store = createArConfigStore(memoryArConfigPort({ draft: pinnedPillars(3) }), '/nonexistent', env);
    const found = await store.resolve(pinnedPillars(3));
    expect(seen).toEqual([3, 3, 3]);
    expect(found).toMatchObject({ ok: true, agents: { arbp: { version: 3 }, coe: { version: 3 }, services: { version: 3 } } });
  });

  it('逐根指出缺什么：模型不在项目供应商列表、撞车、Key 没设、Pi 没装、凭据库坏档', async () => {
    const providers = testProviders(['m-arbp'], 'a');
    providers.b = { apiKeyEnv: 'HARDESK_PI_KEY_B_TEST', baseURL: 'https://example.test/v1', models: ['m-coe'] };
    providers.c = { apiKeyEnv: 'HARDESK_PI_KEY_C_TEST', baseURL: 'https://example.test/v1', models: ['m-services'] };
    const store = createArConfigStore(memoryArConfigPort({ enabled: enabledSet() }), '/nonexistent', envWithProviders(providers));
    expect(await store.readiness()).toMatchObject({ ready: true, config: { version: 4 } });
    delete providers.b;
    expect(await store.readiness()).toEqual({ ready: false, problems: [
      { role: 'coe', text: 'Agent CoE：模型「m-coe」不在本项目任何供应商的模型列表里——到项目设置的「模型」分区把它加进对应供应商，或到 Agent 页给「coe」换一个列表里的模型' },
    ] });
    providers.b = { apiKeyEnv: 'HARDESK_PI_KEY_B_TEST', baseURL: 'https://example.test/v1', models: ['m-coe'] };
    providers.b2 = { apiKeyEnv: 'HARDESK_PI_KEY_B2_TEST', baseURL: 'https://example.test/v1', models: ['m-coe'] };
    expect(await store.readiness()).toEqual({ ready: false, problems: [
      { role: 'coe', text: 'Agent CoE：模型「m-coe」同时配置在多个供应商（b、b2）——每个模型只能属于一家' },
    ] });
    delete providers.b2;
    const noKey = (env: string) => (env === 'HARDESK_PI_KEY_B_TEST' ? 'none' as const : 'file' as const);
    expect(await createArConfigStore(memoryArConfigPort({ enabled: enabledSet() }), '/nonexistent', { ...envWithProviders(providers), keySource: noKey }).readiness())
      .toEqual({ ready: false, problems: [{ role: 'coe', text: 'Agent CoE：供应商「b」未设置 API Key——到项目设置的「模型」分区给它填上' }] });
    const missingPi = await createArConfigStore(memoryArConfigPort({ enabled: enabledSet() }), '/nonexistent', { ...envWithProviders(providers), harnessInstalled: () => false }).readiness();
    expect(missingPi.ready).toBe(false);
    if (!missingPi.ready) expect(missingPi.problems.map(p => p.text)).toEqual([
      'ARBP：建线执行器 Pi 未安装', 'Agent CoE：建线执行器 Pi 未安装', 'SSC：建线执行器 Pi 未安装',
    ]);
    const brokenVault = await createArConfigStore(memoryArConfigPort({ enabled: enabledSet() }), '/nonexistent', { ...envWithProviders(providers), vaultIntact: () => false }).readiness();
    expect(brokenVault.ready).toBe(false);
    if (!brokenVault.ready) expect(brokenVault.problems.every(p => p.text === '凭据库无法解析，请先修复 credentials.json')).toBe(true);
  });
});

describe('草稿、验证与启用', () => {
  it('旧形状的配置行（每根自带模型与职责）读作未配置：不迁移，界面上从零再来', async () => {
    const legacy = { arbp: { harness: 'pi', modelRef: 'm-arbp' }, coe: { harness: 'pi', modelRef: 'm-coe' }, services: { harness: 'pi', modelRef: 'm-services' } };
    const store = createArConfigStore(memoryArConfigPort({
      draft: legacy as unknown as ReturnType<typeof testPillars>,
      enabled: { version: 4, pillars: legacy as unknown as ReturnType<typeof testPillars>, verifiedAt: '2026-12-09T00:00:00.000Z', verifiedBy: 'admin' },
    }), '/nonexistent', envWithProviders(testProviders()));
    const state = await store.state();
    expect(state.draft).toBeNull();
    expect(state.enabled).toBeNull();
    expect(await store.readiness()).toEqual({ ready: false, problems: [{ text: '尚未配置并启用 AR 三支柱' }] });
  });

  it('改草稿不动已启用的那套；验证绑定草稿指纹；三根都过才能启用，启用即钉版本', async () => {
    const providers = testProviders();
    const store = createArConfigStore(memoryArConfigPort(), '/nonexistent', envWithProviders(providers));
    await rejected(store.enable('admin', 1), 409, '请先保存三支柱配置');
    let state = await store.saveDraft(testPillars(), 1);
    expect(state).toMatchObject({ revision: 2, draft: testPillars(), enabled: null, checks: {} });
    expect(await store.readiness()).toMatchObject({ ready: false }); // 存了草稿但没启用：还是没就绪
    await rejected(store.saveDraft(testPillars(), 1), 409, '已被更新');
    await rejected(store.saveDraft({ ...testPillars(), arbp: { id: 'nope' as never } }, 2), 400, '三支柱配置无效');
    await rejected(store.saveDraft({ ...testPillars(), coe: { id: 'coe', version: 0 } }, 2), 400, '三支柱配置无效');
    const hash = pillarSetHash(testPillars());
    state = await store.recordCheck('arbp', hash, { ok: true, message: 'ARBP 就绪' }, 'admin');
    expect(state.checks).toMatchObject({ arbp: { hash, ok: true, message: 'ARBP 就绪', by: 'admin' } });
    await rejected(store.enable('admin', state.revision), 409, '还有支柱没有验证通过：Agent CoE、SSC');
    state = await store.recordCheck('coe', hash, { ok: true, message: 'CoE 就绪' }, 'admin');
    state = await store.recordCheck('services', hash, { ok: true, message: 'SSC 就绪' }, 'admin');
    state = await store.enable('admin', state.revision);
    // 启用即钉版：草稿没写版本，写进去的是解析时那份定义的版本（替身恒第 1 版）
    expect(state.enabled).toMatchObject({ version: 1, pillars: pinnedPillars(1), verifiedBy: 'admin' });
    expect(await store.readiness()).toMatchObject({ ready: true, config: { version: 1 } });
    // 改草稿：验证清空；已启用的第 1 版原样在用（这次给 CoE 换钉第 2 版）
    const next = { ...testPillars(), coe: { id: 'coe' as const, version: 2 } };
    state = await store.saveDraft(next, state.revision);
    expect(state).toMatchObject({ draft: next, enabled: { version: 1, pillars: pinnedPillars(1) }, checks: {} });
    expect(await store.readiness()).toMatchObject({ ready: true, config: { version: 1 } });
    // 迟到的旧验证（指纹还是旧草稿的）：不记
    const before = state.revision;
    state = await store.recordCheck('arbp', hash, { ok: true, message: '旧结果' }, 'admin');
    expect(state.checks).toEqual({});
    expect(state.revision).toBe(before);
    for (const role of AR_ROLES) state = await store.recordCheck(role, pillarSetHash(next), { ok: true, message: '通过' }, 'admin');
    state = await store.enable('admin', state.revision);
    // CoE 钉的第 2 版原样进 enabled；另两根跟随最新（替身第 1 版）
    expect(state.enabled).toMatchObject({ version: 2, pillars: { arbp: { id: 'arbp', version: 1 }, coe: { id: 'coe', version: 2 }, services: { id: 'ssc', version: 1 } } });
    expect(await store.readiness()).toMatchObject({ ready: true, config: { version: 2 } });
  });

  it('验证通过后运行条件变了：启用前再查一次，不让带病的配置生效', async () => {
    const providers = testProviders();
    const store = createArConfigStore(memoryArConfigPort(), '/nonexistent', envWithProviders(providers));
    let state = await store.saveDraft(testPillars(), 1);
    for (const role of AR_ROLES) state = await store.recordCheck(role, pillarSetHash(testPillars()), { ok: true, message: '通过' }, 'admin');
    delete providers.main; // 项目里唯一的供应商没了（改 hardesk.json 的同效替身）
    const error = await rejected(store.enable('admin', state.revision), 409, '启用前的运行条件检查未通过');
    expect(error.problems).toEqual([{ text: '本项目还没有配任何模型供应商——到项目设置的「模型」分区配一个（名字、API 地址、模型列表、钥匙）' }]);
    expect((await store.state()).enabled).toBeNull();
  });
});

describe.skipIf(process.env.HARDESK_IDENTITY_TEST !== '1')('PG 端口（独占一次性库）', () => {
  it('配置行落在项目 schema（恒一行）；版本号不符的写入返回 false', async () => {
    if (new URL(DATABASE_URL).pathname !== '/hardesk_identity_test') throw new Error('仅在一次性 hardesk_identity_test 数据库运行');
    const db: PgDb = await openPg(':memory:'); // 触发建库：ar_config 随项目 schema 幂等创建
    const port = pgArConfigPort(db);
    // 项目角色对 ar_config 只授 SELECT/INSERT/UPDATE（应用不删配置行）；测试 schema 收尾时随 schema 一起 DROP，无需清行
    expect(await port.read()).toEqual({ revision: 1, draft: null, enabled: null, checks: {} });
    expect(await port.update(1, { draft: testPillars(), enabled: enabledSet(pinnedPillars(3), 3), checks: { arbp: { hash: 'h', at: '2026-12-09T00:00:00.000Z', by: 'a', ok: true, message: 'm' } } })).toBe(true);
    expect(await port.update(1, { draft: null, enabled: null, checks: {} })).toBe(false); // 版本号已被上一次写走
    expect(await port.read()).toEqual({ revision: 2, draft: testPillars(), enabled: enabledSet(pinnedPillars(3), 3), checks: { arbp: { hash: 'h', at: '2026-12-09T00:00:00.000Z', by: 'a', ok: true, message: 'm' } } });
  });
});

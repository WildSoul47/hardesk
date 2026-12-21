// AR 三支柱配置的状态机：就绪判定、草稿与已启用分离、验证绑定草稿指纹、供应商从本项目选路。
// PG 端口只在独占的一次性测试库上验（与 auth.test 同一道门控）：那一行是真实项目的配置，不能被测试改写。
import { afterAll, describe, expect, it } from 'vitest';
import {
  AR_ROLES, ArConfigError, ArNotReadyError, createArConfigStore, pgArConfigPort, pillarSetHash, requireArReady,
} from '../ar-config.js';
import { DATABASE_URL, openPg, shutdownPool, type PgDb } from '../db/pg.js';
import { memoryArConfigPort, envWithProviders, testEnv, testPillars, testProviders } from './ar-config-fixture.js';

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

  it('逐根指出缺什么：模型不在项目供应商列表、撞车、Key 没设、Pi 没装、凭据库坏档', async () => {
    const providers = testProviders(['m-arbp'], 'a');
    providers.b = { apiKeyEnv: 'HARDESK_PI_KEY_B_TEST', baseURL: 'https://example.test/v1', models: ['m-coe'] };
    providers.c = { apiKeyEnv: 'HARDESK_PI_KEY_C_TEST', baseURL: 'https://example.test/v1', models: ['m-services'] };
    const store = createArConfigStore(memoryArConfigPort({ enabled: enabledSet() }), '/nonexistent', envWithProviders(providers));
    expect(await store.readiness()).toMatchObject({ ready: true, config: { version: 4 } });
    delete providers.b;
    expect(await store.readiness()).toEqual({ ready: false, problems: [
      { role: 'coe', text: 'Agent CoE：模型「m-coe」不在本项目任何供应商的模型列表里——到项目设置的「模型」分区把它加进对应供应商，或给这根支柱换一个列表里的模型' },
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
  it('改草稿不动已启用的那套；验证绑定草稿指纹；三根都过才能启用', async () => {
    const providers = testProviders();
    const store = createArConfigStore(memoryArConfigPort(), '/nonexistent', envWithProviders(providers));
    await rejected(store.enable('admin', 1), 409, '请先保存三支柱配置');
    let state = await store.saveDraft(testPillars(), 1);
    expect(state).toMatchObject({ revision: 2, draft: testPillars(), enabled: null, checks: {} });
    expect(await store.readiness()).toMatchObject({ ready: false }); // 存了草稿但没启用：还是没就绪
    await rejected(store.saveDraft(testPillars(), 1), 409, '已被更新');
    await rejected(store.saveDraft({ ...testPillars(), arbp: { harness: 'claude' as never, modelRef: 'x' } }, 2), 400, '三支柱配置无效');
    await rejected(store.saveDraft({ ...testPillars(), coe: { harness: 'pi', modelRef: '' } }, 2), 400, '三支柱配置无效');
    const hash = pillarSetHash(testPillars());
    state = await store.recordCheck('arbp', hash, { ok: true, message: 'ARBP 就绪' }, 'admin');
    expect(state.checks).toMatchObject({ arbp: { hash, ok: true, message: 'ARBP 就绪', by: 'admin' } });
    await rejected(store.enable('admin', state.revision), 409, '还有支柱没有验证通过：Agent CoE、SSC');
    state = await store.recordCheck('coe', hash, { ok: true, message: 'CoE 就绪' }, 'admin');
    state = await store.recordCheck('services', hash, { ok: true, message: 'SSC 就绪' }, 'admin');
    state = await store.enable('admin', state.revision);
    expect(state.enabled).toMatchObject({ version: 1, pillars: testPillars(), verifiedBy: 'admin' });
    expect(await store.readiness()).toMatchObject({ ready: true, config: { version: 1 } });
    // 改草稿：验证清空；已启用的第 1 版原样在用
    const next = { ...testPillars(), coe: { harness: 'pi' as const, modelRef: 'm-services', responsibility: '换一个模型' } };
    state = await store.saveDraft(next, state.revision);
    expect(state).toMatchObject({ draft: next, enabled: { version: 1, pillars: testPillars() }, checks: {} });
    expect(await store.readiness()).toMatchObject({ ready: true, config: { version: 1 } });
    // 迟到的旧验证（指纹还是旧草稿的）：不记
    const before = state.revision;
    state = await store.recordCheck('arbp', hash, { ok: true, message: '旧结果' }, 'admin');
    expect(state.checks).toEqual({});
    expect(state.revision).toBe(before);
    for (const role of AR_ROLES) state = await store.recordCheck(role, pillarSetHash(next), { ok: true, message: '通过' }, 'admin');
    state = await store.enable('admin', state.revision);
    expect(state.enabled).toMatchObject({ version: 2, pillars: next });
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
    expect(await port.update(1, { draft: testPillars(), enabled: enabledSet(testPillars(), 3), checks: { arbp: { hash: 'h', at: '2026-12-09T00:00:00.000Z', by: 'a', ok: true, message: 'm' } } })).toBe(true);
    expect(await port.update(1, { draft: null, enabled: null, checks: {} })).toBe(false); // 版本号已被上一次写走
    expect(await port.read()).toEqual({ revision: 2, draft: testPillars(), enabled: enabledSet(testPillars(), 3), checks: { arbp: { hash: 'h', at: '2026-12-09T00:00:00.000Z', by: 'a', ok: true, message: 'm' } } });
  });
});

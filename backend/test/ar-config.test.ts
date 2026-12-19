// AR 三支柱配置的状态机：就绪判定、草稿与已启用分离、验证绑定草稿指纹、实例级供应商规则。
// PG 端口只在独占的一次性测试库上验（与 auth.test 同一道门控）：那一行是真实实例的配置，不能被测试改写。
import { afterAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  AR_ROLES, ArConfigError, ArNotReadyError, createArConfigStore, pgArConfigPort, pillarSetHash, requireArReady,
} from '../ar-config.js';
import { providerKeyRef } from '../harness/provider-config.js';
import { openDb } from '../db.js';
import { DATABASE_URL, getIdentityDb, shutdownPool } from '../db/pg.js';
import { identitySchema } from '../db/project-schema.js';
import { memoryArConfigPort, providerRow, testEnv, testPillars } from './ar-config-fixture.js';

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
    const store = createArConfigStore(memoryArConfigPort(), testEnv);
    expect(await store.readiness()).toEqual({ ready: false, problems: [{ text: '尚未配置并启用 AR 三支柱' }] });
    await expect(requireArReady(store)).rejects.toBeInstanceOf(ArNotReadyError);
  });

  it('逐根指出缺什么：供应商没了、模型撞车、Key 没设、Pi 没装、凭据库坏档', async () => {
    const port = memoryArConfigPort({ enabled: enabledSet(), providers: [
      providerRow('a', ['m-arbp']), providerRow('b', ['m-coe']), providerRow('c', ['m-services']),
    ] });
    const store = createArConfigStore(port, testEnv);
    expect(await store.readiness()).toMatchObject({
      ready: true, config: { version: 4 }, providers: { arbp: { name: 'a' }, coe: { name: 'b' }, services: { name: 'c' } },
    });
    await port.deleteProviderRow('b');
    expect(await store.readiness()).toEqual({ ready: false, problems: [{ role: 'coe', text: 'Agent CoE：模型「m-coe」没有对应的供应商' }] });
    await port.upsertProviderRow(providerRow('b', ['m-coe']));
    await port.upsertProviderRow(providerRow('b2', ['m-coe']));
    expect(await store.readiness()).toEqual({ ready: false, problems: [{ role: 'coe', text: 'Agent CoE：模型「m-coe」配置在多个供应商' }] });
    await port.deleteProviderRow('b2');
    const noKey = (env: string) => (env === providerRow('b', []).apiKeyEnv ? 'none' as const : 'file' as const);
    expect(await createArConfigStore(port, { ...testEnv, keySource: noKey }).readiness())
      .toEqual({ ready: false, problems: [{ role: 'coe', text: 'Agent CoE：供应商「b」未设置 API Key' }] });
    const missingPi = await createArConfigStore(port, { ...testEnv, harnessInstalled: () => false }).readiness();
    expect(missingPi.ready).toBe(false);
    if (!missingPi.ready) expect(missingPi.problems.map(p => p.text)).toEqual([
      'ARBP：建线执行器 Pi 未安装', 'Agent CoE：建线执行器 Pi 未安装', 'SSC：建线执行器 Pi 未安装',
    ]);
    const brokenVault = await createArConfigStore(port, { ...testEnv, vaultIntact: () => false }).readiness();
    expect(brokenVault.ready).toBe(false);
    if (!brokenVault.ready) expect(brokenVault.problems.every(p => p.text === '凭据库无法解析，请先修复 credentials.json')).toBe(true);
  });
});

describe('草稿、验证与启用', () => {
  it('改草稿不动已启用的那套；验证绑定草稿指纹；三根都过才能启用', async () => {
    const port = memoryArConfigPort({ providers: [providerRow('main', ['m-arbp', 'm-coe', 'm-services'])] });
    const store = createArConfigStore(port, testEnv);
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
    const port = memoryArConfigPort({ providers: [providerRow('main', ['m-arbp', 'm-coe', 'm-services'])] });
    const store = createArConfigStore(port, testEnv);
    let state = await store.saveDraft(testPillars(), 1);
    for (const role of AR_ROLES) state = await store.recordCheck(role, pillarSetHash(testPillars()), { ok: true, message: '通过' }, 'admin');
    await port.deleteProviderRow('main');
    const error = await rejected(store.enable('admin', state.revision), 409, '启用前的运行条件检查未通过');
    expect(error.problems.map(p => p.role)).toEqual(['arbp', 'coe', 'services']);
    expect((await store.state()).enabled).toBeNull();
  });

  it('实例级供应商：规则与项目供应商同口径，key 只进凭据库，删除时一并清掉', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'hardesk-ar-vault-'));
    const vault = path.join(dir, 'credentials.json');
    vi.stubEnv('HARDESK_CREDENTIALS', vault);
    try {
      const store = createArConfigStore(memoryArConfigPort()); // 真实环境探针 + 重定向的凭据库
      const baseURL = 'https://example.test/v1';
      await rejected(store.upsertProvider({ name: 'relay', baseURL: 'ftp://x', models: ['m'], apiKey: 'k' }, 'admin'), 400, 'baseURL');
      await rejected(store.upsertProvider({ name: 'relay', baseURL, models: [], apiKey: 'k' }, 'admin'), 400, 'models');
      await rejected(store.upsertProvider({ name: 'relay', baseURL, models: ['m'] }, 'admin'), 400, '请填写此供应商的 API Key');
      await rejected(store.upsertProvider({ name: 'relay', baseURL, models: ['m'], apiKey: 'has space' }, 'admin'), 400, 'apiKey 形状');
      const created = await store.upsertProvider({ name: 'relay', baseURL, models: ['m', 'm'], apiKey: 'secret-relay-key' }, 'admin');
      expect(created).toMatchObject({ name: 'relay', baseURL, models: ['m'], keySource: 'file', keyMasked: 'secr****-key' });
      const apiKeyEnv = providerKeyRef('instance', 'relay');
      expect(created.apiKeyEnv).toBe(apiKeyEnv);
      expect(JSON.parse(readFileSync(vault, 'utf8'))).toEqual({ [apiKeyEnv]: 'secret-relay-key' });
      // 重存不带 key=保持已存；换地址必须重新填写该地址的 key
      expect(await store.upsertProvider({ name: 'relay', baseURL, models: ['m', 'm2'] }, 'admin')).toMatchObject({ models: ['m', 'm2'], keyConfigured: true });
      await rejected(store.upsertProvider({ name: 'relay', baseURL: 'https://other.example/v1', models: ['m'] }, 'admin'), 400, '更换供应商地址时');
      expect(await store.upsertProvider({ name: 'relay', baseURL: 'https://other.example/v1', models: ['m'], apiKey: 'new-key-for-other' }, 'admin'))
        .toMatchObject({ baseURL: 'https://other.example/v1' });
      // 同一模型只能属于一家；别名的键引用已被占用时拒绝覆盖
      await rejected(store.upsertProvider({ name: 'other', baseURL, models: ['m'], apiKey: 'another-key-1' }, 'admin'), 400, '模型已属于其他供应商');
      vi.stubEnv(providerKeyRef('instance', 'taken'), 'someone-elses-key');
      await rejected(store.upsertProvider({ name: 'taken', baseURL, models: ['x'], apiKey: 'my-key-123456' }, 'admin'), 409, '拒绝覆盖');
      expect((await store.listProviders()).map(p => p.name)).toEqual(['relay']);
      await store.deleteProvider('relay');
      expect(await store.listProviders()).toEqual([]);
      expect(JSON.parse(readFileSync(vault, 'utf8'))).toEqual({});
      await rejected(store.deleteProvider('relay'), 404, '未找到该供应商');
      // 凭据库坏档：拒绝写 key，也不留半条供应商
      writeFileSync(vault, '{broken', 'utf8');
      await rejected(store.upsertProvider({ name: 'broken', baseURL, models: ['m'], apiKey: 'another-key-2' }, 'admin'), 409, '凭据 vault 无法解析');
      expect(await store.listProviders()).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(process.env.HARDESK_IDENTITY_TEST !== '1')('PG 端口（独占一次性库）', () => {
  it('单行配置与供应商行落在 public 表；版本号不符的写入返回 false', async () => {
    if (new URL(DATABASE_URL).pathname !== '/hardesk_identity_test') throw new Error('仅在一次性 hardesk_identity_test 数据库运行');
    await openDb(':memory:'); // 触发 AUTH_DDL：两张新表随建库幂等创建
    const port = pgArConfigPort();
    const db = getIdentityDb();
    const { hardesk_ar_config: config, hardesk_ar_provider: provider } = identitySchema;
    const checks = { arbp: { hash: 'h', at: '2026-12-09T00:00:00.000Z', by: 'a', ok: true, message: 'm' } };
    try {
      await db.delete(config);
      await db.delete(provider);
      expect(await port.read()).toEqual({ revision: 1, draft: null, enabled: null, checks: {} });
      expect(await port.update(1, { draft: testPillars(), enabled: enabledSet(testPillars(), 3), checks })).toBe(true);
      expect(await port.update(1, { draft: null, enabled: null, checks: {} })).toBe(false); // 版本号已被上一次写走
      expect(await port.read()).toEqual({ revision: 2, draft: testPillars(), enabled: enabledSet(testPillars(), 3), checks });
      await port.upsertProviderRow({ ...providerRow('relay', ['m', 'n'], 'https://example.test/v1'), apiKeyEnv: 'X_KEY' });
      await port.upsertProviderRow({ ...providerRow('relay', ['m'], 'https://example.test/v2'), apiKeyEnv: 'X_KEY' });
      expect(await port.listProviderRows()).toEqual([
        { name: 'relay', baseURL: 'https://example.test/v2', models: ['m'], apiKeyEnv: 'X_KEY', updatedBy: 'test', updatedAt: '2026-12-09T00:00:00.000Z' },
      ]);
      await port.deleteProviderRow('relay');
      expect(await port.listProviderRows()).toEqual([]);
    } finally {
      await db.delete(config);
      await db.delete(provider);
    }
  });
});

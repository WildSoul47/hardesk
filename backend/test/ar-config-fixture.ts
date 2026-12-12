// AR 三支柱配置的测试夹具：内存端口 + 确定的环境探针——不读写真实凭据库、不依赖本机执行器，
// 也不碰 public.hardesk_ar_config 里真实实例的那一行。
import {
  createArConfigStore, type ArConfigEnv, type ArConfigPort, type ArConfigState, type ArConfigStore,
  type EnabledPillars, type PillarSet, type ProviderRow,
} from '../ar-config.js';

export const testEnv: ArConfigEnv = { keySource: () => 'file', vaultIntact: () => true, harnessInstalled: () => true };

export function providerRow(name: string, models: string[], baseURL = 'https://example.test/v1'): ProviderRow {
  return {
    name, baseURL, models, apiKeyEnv: `HARDESK_PI_KEY_${name.toUpperCase()}_TEST`,
    updatedBy: 'test', updatedAt: '2026-12-09T00:00:00.000Z',
  };
}

export const testPillars = (models: string[] = ['m-arbp', 'm-coe', 'm-services']): PillarSet => ({
  arbp: { harness: 'pi', modelRef: models[0]! }, coe: { harness: 'pi', modelRef: models[1]! }, services: { harness: 'pi', modelRef: models[2]! },
});

type Initial = { draft?: PillarSet | null; enabled?: EnabledPillars | null; providers?: ProviderRow[] };

export function memoryArConfigPort(initial: Initial = {}): ArConfigPort {
  let state: ArConfigState = { revision: 1, draft: initial.draft ?? null, enabled: initial.enabled ?? null, checks: {} };
  const providers = new Map((initial.providers ?? []).map(r => [r.name, r]));
  return {
    async read() { return structuredClone(state); },
    async update(expected, next) {
      if (expected !== state.revision) return false;
      state = { ...structuredClone(next), revision: state.revision + 1 };
      return true;
    },
    async listProviderRows() { return structuredClone([...providers.values()]); },
    async upsertProviderRow(row) { providers.set(row.name, row); },
    async deleteProviderRow(name) { providers.delete(name); },
  };
}

/** 直接可用的「已就绪」存储：三根各绑一个模型、已启用第 1 版（模型调用本身由各测试自己注入） */
export function readyArConfig(models: string[] = ['m-arbp', 'm-coe', 'm-services']): ArConfigStore {
  const pillars = testPillars(models);
  return createArConfigStore(memoryArConfigPort({
    draft: pillars, providers: [providerRow('main', models)],
    enabled: { version: 1, pillars, verifiedAt: '2026-12-09T00:00:00.000Z', verifiedBy: 'test' },
  }), testEnv);
}

/** 什么都没配的存储：三支柱未就绪（界面应先弹出配置） */
export function emptyArConfig(): ArConfigStore {
  return createArConfigStore(memoryArConfigPort(), testEnv);
}

// AR 三支柱配置的测试夹具：内存端口 + 确定的环境探针——不读写真实凭据库、不依赖本机执行器，
// 也不碰真实项目 proj_<name>.ar_config 里那一行。
// 供应商探针（env.providers）同样注入确定值：生产从项目 hardesk.json 读（readProjectHarnessConfig），
// 测试直接给模型表，不必在临时仓里摆配置文件。
import {
  createArConfigStore, type ArConfigEnv, type ArConfigPort, type ArConfigState, type ArConfigStore,
  type EnabledPillars, type PillarSet,
} from '../ar-config.js';
import type { ProviderConfig } from '../harness/registry.js';

export const testEnv: ArConfigEnv = { keySource: () => 'file', vaultIntact: () => true, harnessInstalled: () => true, providers: () => ({}) };

/** 确定的项目供应商清单：形状与项目 hardesk.json 的 harnesses.pi.providers 一致（键引用是假名，key 恒可用） */
export function testProviders(models: string[] = ['m-arbp', 'm-coe', 'm-services'], name = 'main'): Record<string, ProviderConfig> {
  return { [name]: { apiKeyEnv: `HARDESK_PI_KEY_${name.toUpperCase()}_TEST`, baseURL: 'https://example.test/v1', models } };
}

export const testPillars = (models: string[] = ['m-arbp', 'm-coe', 'm-services']): PillarSet => ({
  arbp: { harness: 'pi', modelRef: models[0]! }, coe: { harness: 'pi', modelRef: models[1]! }, services: { harness: 'pi', modelRef: models[2]! },
});

type Initial = { draft?: PillarSet | null; enabled?: EnabledPillars | null };

export function memoryArConfigPort(initial: Initial = {}): ArConfigPort {
  let state: ArConfigState = { revision: 1, draft: initial.draft ?? null, enabled: initial.enabled ?? null, checks: {} };
  return {
    async read() { return structuredClone(state); },
    async update(expected, next) {
      if (expected !== state.revision) return false;
      state = { ...structuredClone(next), revision: state.revision + 1 };
      return true;
    },
  };
}

/** env 的可变供应商替身：测试在用例中途增删供应商，readiness 下一次现算就跟上（与项目改 hardesk.json 同效） */
export function envWithProviders(providers: Record<string, ProviderConfig>): ArConfigEnv {
  return { ...testEnv, providers: () => providers };
}

/** 直接可用的「已就绪」存储：三根各绑一个模型、已启用第 1 版（模型调用本身由各测试自己注入） */
export function readyArConfig(models: string[] = ['m-arbp', 'm-coe', 'm-services']): ArConfigStore {
  const pillars = testPillars(models);
  return createArConfigStore(memoryArConfigPort({
    draft: pillars,
    enabled: { version: 1, pillars, verifiedAt: '2026-12-09T00:00:00.000Z', verifiedBy: 'test' },
  }), '/nonexistent', envWithProviders(testProviders(models)));
}

/** 什么都没配的存储：三支柱未就绪（界面应先弹出配置） */
export function emptyArConfig(): ArConfigStore {
  return createArConfigStore(memoryArConfigPort(), '/nonexistent', testEnv);
}

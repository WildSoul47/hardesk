// AR 三支柱配置的测试夹具：内存端口 + 确定的环境探针——不读写真实凭据库、不依赖本机执行器，
// 也不碰真实项目 proj_<name>.ar_config 里那一行。
// 供应商探针（env.providers）同样注入确定值：生产从项目 hardesk.json 读（readProjectHarnessConfig），
// 测试直接给模型表，不必在临时仓里摆配置文件。
// 2026-12-21 起配置只存库引用：解析探针（env.resolveAgent）给三根支柱各配一份库 Agent 替身——
// 要测真解析（版本快照、归档）的用例改用 ar-config.ts 的 libraryAgentResolver + 真实临时仓。
import {
  createArConfigStore, type ArConfigEnv, type ArConfigPort, type ArConfigState, type ArConfigStore,
  type EnabledPillars, type PillarConfig, type PillarSet,
} from '../ar-config.js';
import type { AgentDefinition } from '../../shared/schemas/agentDef.js';
import type { DbHandle } from '../db/pg.js';
import type { ProviderConfig } from '../harness/registry.js';

/** 三根支柱的库 id 按约定固定（services 这根的库 id 是 ssc）；替身与测试里的引用都以它为准 */
export const PILLAR_AGENT_IDS: Record<string, string> = { arbp: 'arbp', coe: 'coe', services: 'ssc' };
/** 与 testProviders 缺省模型表同一套名字：每根支柱的替身 Agent 各挂一个模型 */
const PILLAR_MODELS: Record<string, string> = { arbp: 'm-arbp', coe: 'm-coe', ssc: 'm-services' };

/** 库 Agent 替身：形状与 agents-library 存出的定义一致（模型各用各的，职责说明占位一句） */
export function fakeAgent(id: string, model: string): AgentDefinition {
  return {
    id, name: `替身 ${id}`, description: '', metadata: {}, model: { id: model }, harness: 'pi', mode: 'ask',
    tools: [], system: `职责（${id}）：用 ${model} 按角色答建线演练。`, skills: [], memory: [], limits: {}, version: 1,
  };
}

/** 确定的解析探针：三根恒可解析（钉了版本就回那一版，与生产的快照行为同构）；
 *  models 缺了哪根就报那句「不在库里」（生产 resolver 的同款人话） */
export function fakeResolveAgent(models: Record<string, string> = PILLAR_MODELS): ArConfigEnv['resolveAgent'] {
  return async (ref: PillarConfig) => {
    const model = models[ref.id];
    return model ? { ok: true, agent: { ...fakeAgent(ref.id, model), version: ref.version ?? 1 } }
      : { ok: false, text: `库 Agent「${ref.id}」不在本项目的 Agent 库里——在三支柱配置里选好模型并「存入 Agent 库」` };
  };
}

export const testEnv: ArConfigEnv = {
  keySource: () => 'file', vaultIntact: () => true, harnessInstalled: () => true,
  providers: () => ({}), resolveAgent: fakeResolveAgent(),
};

/** 确定的项目供应商清单：形状与项目 hardesk.json 的 harnesses.pi.providers 一致（键引用是假名，key 恒可用） */
export function testProviders(models: string[] = ['m-arbp', 'm-coe', 'm-services'], name = 'main'): Record<string, ProviderConfig> {
  return { [name]: { apiKeyEnv: `HARDESK_PI_KEY_${name.toUpperCase()}_TEST`, baseURL: 'https://example.test/v1', models } };
}

/** 一套草稿：三根各引用库里固定 id 的那份（models 参数只为兼容旧调用点，引用本身不带模型） */
export const testPillars = (_models: string[] = ['m-arbp', 'm-coe', 'm-services']): PillarSet => ({
  arbp: { id: 'arbp' }, coe: { id: 'coe' }, services: { id: 'ssc' },
});

/** 钉住版本的变体：验证「钉版本取快照」用（替身的版本恒是 1，解析探针原样收到 ref.version） */
export const pinnedPillars = (version = 1): PillarSet => ({
  arbp: { id: 'arbp', version }, coe: { id: 'coe', version }, services: { id: 'ssc', version },
});

type Initial = { draft?: PillarSet | null; enabled?: EnabledPillars | null };

export function memoryArConfigPort(initial: Initial = {}, db?: DbHandle): ArConfigPort {
  let state: ArConfigState = { revision: 1, draft: initial.draft ?? null, enabled: initial.enabled ?? null, checks: {} };
  return {
    ...(db ? { db } : {}),
    async read() { return structuredClone(state); },
    async update(expected, next) {
      if (expected !== state.revision) return false;
      state = { ...structuredClone(next), revision: state.revision + 1 };
      return true;
    },
  };
}

/** env 的可变供应商替身：测试在用例中途增删供应商，readiness 下一次现算就跟上（与项目改 hardesk.json 同效）。
 *  解析探针配的替身 Agent 各挂一个模型 id（缺省=与 testProviders 缺省同一套名字； readyArConfig 按需换）。 */
export function envWithProviders(providers: Record<string, ProviderConfig>, models: Record<string, string> = PILLAR_MODELS): ArConfigEnv {
  return { ...testEnv, providers: () => providers, resolveAgent: fakeResolveAgent(models) };
}

/** 直接可用的「已就绪」存储：三根各引用库里一份替身 Agent、已启用第 1 版（模型调用本身由各测试自己注入） */
export function readyArConfig(models: string[] = ['m-arbp', 'm-coe', 'm-services']): ArConfigStore {
  const pillars = testPillars(models);
  return createArConfigStore(memoryArConfigPort({
    draft: pillars,
    enabled: { version: 1, pillars, verifiedAt: '2026-12-09T00:00:00.000Z', verifiedBy: 'test' },
  }), '/nonexistent', envWithProviders(testProviders(models), { arbp: models[0]!, coe: models[1]!, ssc: models[2]! }));
}

/** 什么都没配的存储：三支柱未就绪（界面应先弹出配置） */
export function emptyArConfig(): ArConfigStore {
  return createArConfigStore(memoryArConfigPort(), '/nonexistent', testEnv);
}

// harness 注册表（Slice 7）：可插拔 harness 架构——每个 harness 一个 adapter，
// 引擎按卡片的 harness 字段路由到正确的 CLI 工具。
// 参考 dsh 的 Provider 中立核心 + DeepTutor 的静态 Spec 注册表模式。
// 密钥按引用（apiKeyEnv 名），真钥从 env 运行时解析，永不落配置文件。
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { ModelThinking, ThinkingLevel } from '../thinking.js';
import { modelListSchema } from '../../shared/schemas/provider.js';

export interface ProviderConfig {
  apiKeyEnv: string;       // 环境变量名（如 'HARDESK_GLM_KEY'），真钥从 env 读
  baseURL: string;         // API 端点
  models: string[];        // 可用模型列表
  /** 各模型支持的思考档位（{ "<模型 id>": ["low","high","max"] }，第一个是缺省档）；没声明的模型不传档位 */
  thinking?: ModelThinking;
}

/** 智谱 GLM-5.x 的思考档位：官方只认 low／high／max（medium 等不在支持列表），缺省用 low */
const GLM_THINKING: ThinkingLevel[] = ['low', 'high', 'max'];

export interface HarnessConfig {
  providers: Record<string, ProviderConfig>;
}

export interface HarnessSpec {
  name: string;            // 'pi' | 'deepseek-harness' | 将来更多
  displayName: string;     // 人读名
  installCmd: string;      // 安装命令（doctor 用）
  binaryName: string;      // node_modules/.bin/ 下的命令名
}

/** 已注册的 harness（静态注册表——加新 harness = 加一个 Spec + 一个 adapter 文件） */
export const HARNESS_SPECS: Record<string, HarnessSpec> = {
  pi: {
    name: 'pi',
    displayName: 'Pi Coding Agent',
    installCmd: 'npm install @earendil-works/pi-coding-agent',
    binaryName: 'pi',
  },
  'deepseek-harness': {
    name: 'deepseek-harness',
    displayName: 'DeepSeek Harness',
    installCmd: 'npm install @deepseek-ai/dsh',
    binaryName: 'dsh',
  },
};

/** harness 配置的默认值（hardesk.json 可覆盖） */
export const DEFAULT_HARNESS_CONFIGS: Record<string, HarnessConfig> = {
  pi: {
    providers: {
      zhipu: {
        apiKeyEnv: 'HARDESK_GLM_KEY',
        baseURL: 'https://open.bigmodel.cn/api/anthropic',
        models: ['glm-5.4', 'glm-5.3-flash'],
        thinking: { 'glm-5.4': GLM_THINKING, 'glm-5.3-flash': GLM_THINKING },
      },
    },
  },
  'deepseek-harness': {
    providers: {
      deepseek: {
        apiKeyEnv: 'DEEPSEEK_API_KEY',
        baseURL: 'https://api.deepseek.com',
        models: ['deepseek-flash', 'deepseek-v4-pro'],
      },
    },
  },
};

/** harness 的 JS 入口（node 直跑——Windows 下 execFile 禁 spawn .cmd，JS 入口跨平台零坑） */
const HARNESS_BIN_SCRIPTS: Record<string, string> = {
  pi: 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js',
  'deepseek-harness': 'node_modules/@deepseek-ai/dsh/lib/bin.js',
};

/**
 * 解析 harness 可执行路径：优先 JS 入口（node 直跑，Windows 兼容）；
 * 无 JS 入口的 harness 回退 node_modules/.bin（仅 Unix 适用）。
 */
export function harnessBinary(spec: HarnessSpec): string | null {
  const script = HARNESS_BIN_SCRIPTS[spec.name];
  const roots = [process.cwd(), process.cwd() + (process.platform === 'win32' ? '\\..' : '/..')];
  if (script) {
    for (const root of roots) {
      const p = root + (process.platform === 'win32' ? '\\' : '/') + script;
      try { if (statSync(p).isFile()) return p; } catch { /* 不存在继续找 */ }
    }
    return null;
  }
  const bin = spec.binaryName + (process.platform === 'win32' ? '.cmd' : '');
  for (const root of roots) {
    const p = root + (process.platform === 'win32' ? '\\node_modules\\.bin\\' : '/node_modules/.bin/') + bin;
    try { if (statSync(p).isFile()) return p; } catch { /* 不存在继续找 */ }
  }
  return null;
}

/** harness 是否为 node 直跑的 JS 入口（runner 用：execFile(node, [script, ...])） */
export function isNodeScriptBinary(spec: HarnessSpec): boolean {
  return Boolean(HARNESS_BIN_SCRIPTS[spec.name]);
}

/** 获取 harness 配置（hardesk.json harnesses 节覆盖默认） */
export function resolveHarnessConfig(
  harnessName: string,
  userConfig?: Record<string, unknown>,
): HarnessConfig {
  const defaults = DEFAULT_HARNESS_CONFIGS[harnessName];
  if (!defaults) return { providers: {} };
  if (!userConfig || typeof userConfig !== 'object') return defaults;
  // 浅覆盖：用户提供的 providers 替换同名 provider，其他保留默认
  const userProviders = (userConfig as any).providers ?? {};
  const merged: Record<string, ProviderConfig> = { ...defaults.providers };
  for (const [name, pc] of Object.entries(userProviders)) {
    if (pc && typeof pc === 'object') {
      merged[name] = { ...merged[name], ...(pc as Partial<ProviderConfig>) } as ProviderConfig;
    }
  }
  // 模型表换了、thinking 段沿用默认时：默认里属于别的模型的档位不跟着留下来。
  // 自己写了 thinking 段的不动——写错的键交给入口校验报人话，不在这里悄悄抹掉。
  for (const [name, pc] of Object.entries(merged)) {
    if (Object.hasOwn(userProviders[name] ?? {}, 'thinking')) continue;
    const stale = Object.keys(pc.thinking ?? {}).filter(m => !pc.models.includes(m));
    if (stale.length) pc.thinking = Object.fromEntries(Object.entries(pc.thinking!).filter(([m]) => !stale.includes(m)));
  }
  return { providers: merged };
}

/** 读项目 hardesk.json 里指定 harness 的配置节点（harnesses[harnessName]，浅合并默认）。
 *  修 provider config mismatch：旧调用点把整个 harnesses 映射直接喂 resolveHarnessConfig
 *  （它要的是单 harness 节），其 .providers 恒空 → 项目覆盖被静默忽略（设置页改的
 *  baseURL/models 不可见、探针打错地址）。无文件/坏 JSON/无该节点 → 默认值。 */
export function readProjectHarnessConfig(repoRoot: string, harnessName: string): HarnessConfig {
  let node: unknown;
  try {
    const raw = JSON.parse(readFileSync(path.join(repoRoot, 'hardesk.json'), 'utf8'));
    node = (raw as Record<string, any>)?.harnesses?.[harnessName];
  } catch { /* 无文件/坏 JSON → 走默认 */ }
  return resolveHarnessConfig(
    harnessName,
    node && typeof node === 'object' ? (node as Record<string, unknown>) : undefined,
  );
}

/** OpenAI 兼容 baseURL 归一（探针与 Pi runner 共用口径）：裸根补 /v1，已带不重复，
 *  自定义版本根（/v2、/v4 等结尾）保留不叠 /v1，尾斜杠清掉。
 *  例：api.deepseek.com → /v1；…/v1 原样；…/api/paas/v4 原样（bigmodel 自定义版本根）。 */
export function normalizeOpenAIBaseURL(baseURL: string): string {
  const trimmed = baseURL.trim().replace(/\/+$/, '');
  let pathname = '';
  try { pathname = new URL(trimmed).pathname; } catch { /* 非 URL 形状：按相对路径处理，下面统一补 /v1 */ }
  const last = pathname.split('/').filter(Boolean).pop() ?? '';
  if (/^v\d+$/.test(last)) return trimmed; // 已带版本段（含 /v1）——不重复叠加
  return `${trimmed}/v1`;
}

/** 探测 provider 连通性（只读 /models 请求，不透传含 key 的上游错误）。
 *  URL 走 normalizeOpenAIBaseURL 归一（裸根补 /v1、已带不重复、自定义版本根保留）；
 *  响应必须是模型清单（JSON 且含 data 数组）才算 connected——HTML 欢迎页/反爬页
 *  的 200 绝不算连通（旧实现把非 JSON 200 误报 connected + 空模型表）。 */
export async function probeProvider(
  baseURL: string,
  apiKey: string,
): Promise<{ status: 'connected' | 'auth_error' | 'unreachable'; models?: string[]; detail?: string }> {
  try {
    const url = `${normalizeOpenAIBaseURL(baseURL)}/models`;
    const res = await fetch(url, {
      headers: { authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 401 || res.status === 403) {
      return { status: 'auth_error', detail: `HTTP ${res.status}：API key 无效或无权限` };
    }
    if (!res.ok) {
      return { status: 'unreachable', detail: `HTTP ${res.status}` };
    }
    const body = await res.text();
    let json: unknown = null;
    try { json = JSON.parse(body); } catch { /* HTML/纯文本：非模型清单 */ }
    const list = modelListSchema.safeParse(json);
    if (!list.success) {
      return { status: 'unreachable', detail: '响应不是模型清单（HTML/非 JSON 或缺 data 数组）——确认 baseURL 是 OpenAI 兼容 API 根' };
    }
    const models = list.data.data.flatMap((model) => (model?.id ? [model.id] : []));
    return { status: 'connected', models };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('timeout') || msg.includes('abort')) {
      return { status: 'unreachable', detail: '连接超时（10 秒）' };
    }
    return { status: 'unreachable', detail: msg.slice(0, 100) };
  }
}

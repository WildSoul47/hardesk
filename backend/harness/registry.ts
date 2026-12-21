// harness 注册表（Slice 7）：可插拔 harness 架构——每个 harness 一个 adapter，
// 引擎按卡片的 harness 字段路由到正确的 CLI 工具。
// 参考 dsh 的 Provider 中立核心 + DeepTutor 的静态 Spec 注册表模式。
// 密钥按引用（apiKeyEnv 名），真钥从用户级保险箱（或环境变量）运行时解析，永不落配置文件。
// 供应商没有内置缺省：全部来自项目 hardesk.json 的 harnesses 节（新项目空白起步）。
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { ModelThinking } from '../thinking.js';
import { modelListSchema } from '../../shared/schemas/provider.js';

export interface ProviderConfig {
  apiKeyEnv: string;       // 钥匙引用名（如项目级的 HARDESK_PI_KEY_xxx），真钥从用户级保险箱读
  baseURL: string;         // API 端点
  models: string[];        // 可用模型列表
  /** 各模型支持的思考档位（{ "<模型 id>": ["low","high","max"] }，第一个是缺省档）；没声明的模型不传档位 */
  thinking?: ModelThinking;
}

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

/**
 * 解析 harness 的供应商配置：只有项目 hardesk.json 的 harnesses[harness] 节里写着的才算数。
 * 没有内置的缺省供应商——新项目从空白起步，一个供应商都没配就是空（调用方据此提示去项目设置里配）。
 */
export function resolveHarnessConfig(
  _harnessName: string,
  userConfig?: Record<string, unknown>,
): HarnessConfig {
  if (!userConfig || typeof userConfig !== 'object') return { providers: {} };
  const userProviders = (userConfig as any).providers ?? {};
  const providers: Record<string, ProviderConfig> = {};
  for (const [name, pc] of Object.entries(userProviders)) {
    if (pc && typeof pc === 'object') providers[name] = { ...(pc as ProviderConfig) };
  }
  return { providers };
}

/** 读项目 hardesk.json 里指定 harness 的供应商节点（harnesses[harnessName]）。
 *  无文件／坏 JSON／无该节点 → 空（没有任何内置供应商）。形状不合由入口校验报人话。 */
export function readProjectHarnessConfig(repoRoot: string, harnessName: string): HarnessConfig {
  let node: unknown;
  try {
    const raw = JSON.parse(readFileSync(path.join(repoRoot, 'hardesk.json'), 'utf8'));
    node = (raw as Record<string, any>)?.harnesses?.[harnessName];
  } catch { /* 无文件/坏 JSON → 空 */ }
  return resolveHarnessConfig(
    harnessName,
    node && typeof node === 'object' ? (node as Record<string, unknown>) : undefined,
  );
}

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

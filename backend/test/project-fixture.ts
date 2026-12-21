// 测试项目夹具：显式的「模型供应商」（2026-12-21：老开发线的三张基础卡随卡层退役——不再往 hardesk.json
// 塞 agents；Agent 定义按需写进项目根 agents/<id>.json，见 agents-library 或各测试自备）。
// 用法：建仓后调一次 writeTestProject(repoRoot, { …要合并进 hardesk.json 的键 })。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** 测试供应商：钥匙引用指向测试专用的 env 名（runner-provider 等测试会 stub 它）；地址指向本机不存在的端口 */
export const TEST_KEY_ENV = 'TEST_PROVIDER_KEY';
export const TEST_PROVIDER = {
  apiKeyEnv: TEST_KEY_ENV,
  baseURL: 'http://127.0.0.1:9/v1',
  models: ['glm-5.4', 'glm-5.3-flash'],
  thinking: { 'glm-5.4': ['low', 'high', 'max'], 'glm-5.3-flash': ['low', 'high', 'max'] },
};

/** 测试里出现过的 DeepSeek Harness 模型，也摆一家测试供应商 */
export const TEST_DEEPSEEK_PROVIDER = {
  apiKeyEnv: 'TEST_DEEPSEEK_KEY',
  baseURL: 'http://127.0.0.1:9/v1',
  models: ['deepseek-flash', 'deepseek-v4-pro'],
};

type TestProvider = { apiKeyEnv: string; baseURL: string; models: string[]; thinking?: Record<string, string[]> };

export function testHarnesses(): Record<string, { providers: Record<string, TestProvider> }> {
  return {
    pi: { providers: { test: { ...TEST_PROVIDER, thinking: { ...TEST_PROVIDER.thinking } } } },
    'dsh': { providers: { test: { ...TEST_DEEPSEEK_PROVIDER } } },
  };
}

type Json = Record<string, unknown>;

/** 把测试项目配置写进仓根的 hardesk.json：供应商总是写上。文件里已有的键保留（浅合并，harnesses 以传入的为准）。 */
export function writeTestProject(repoRoot: string, extra: Json = {}): Json {
  const file = path.join(repoRoot, 'hardesk.json');
  let current: Json = {};
  if (existsSync(file)) {
    try { current = JSON.parse(readFileSync(file, 'utf8')) as Json; } catch { current = {}; }
  }
  const next: Json = {
    ...current,
    harnesses: { ...testHarnesses(), ...((extra.harnesses as Json | undefined) ?? {}) },
    ...extra,
  };
  if (!existsSync(repoRoot)) mkdirSync(repoRoot, { recursive: true });
  writeFileSync(file, JSON.stringify(next, null, 2));
  return next;
}

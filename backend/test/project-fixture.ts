// 测试项目夹具：显式的「模型供应商 + 三张基础卡」。
// 背景（2026-12-20，规格第一步）：没有内置的缺省供应商，也不再自动种默认 Agent 卡——新项目从空白起步。
// 于是凡是要让引擎真跑起来的测试，建好临时仓后都得先写一份项目配置，否则工位解析不到卡／模型。
// 用法：建仓后调一次 writeTestProject(repoRoot, { …要合并进 hardesk.json 的键 })；
// 自己声明了 agents 的测试传 { agents: [...] }，没传就落下面这三张基础卡。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { AgentCardDecl } from '../db.js';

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
    'deepseek-harness': { providers: { test: { ...TEST_DEEPSEEK_PROVIDER } } },
  };
}

/** 三张基础卡：规划／施工／评审，对应以前自动种下的默认三卡（模型换成测试供应商列表里的） */
export function testCards(): AgentCardDecl[] {
  const low = { thinking: 'low' };
  return [
    { slug: 'planner', name: '测试规划者', role: 'planner', modelRef: 'glm-5.3-flash', props: low, description: '测试用：规划' },
    { slug: 'implementer', name: '测试实现者', role: 'implementer', modelRef: 'glm-5.4', props: low, description: '测试用：施工' },
    { slug: 'reviewer', name: '测试评审者', role: 'reviewer', modelRef: 'glm-5.3-flash', props: low, description: '测试用：评审' },
  ];
}

type Json = Record<string, unknown>;

/** 把测试项目配置写进仓根的 hardesk.json：供应商总是写上；agents 没传且文件里也没有时落三张基础卡。
 *  文件里已有的键保留（浅合并，harnesses / agents 以传入的为准）。 */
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
  if (!Array.isArray(next.agents) || next.agents.length === 0) next.agents = testCards();
  if (!existsSync(repoRoot)) mkdirSync(repoRoot, { recursive: true });
  writeFileSync(file, JSON.stringify(next, null, 2));
  return next;
}

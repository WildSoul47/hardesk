// zcode harness（M11）单测：stream-json 解析（真机样本形状）/ 模型名映射 / 入口解析 /
// provider 环境组装 / 模型路由 config 副本。全 mock 路径与文件系统，不 spawn 真进程。
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  mapZcodeModelName, parseZcodeStream, resolveZcodeBuiltinProviderConfig, resolveZcodePersonalProviderConfig, resolveZcodeEnv, buildZcodeModelConfig,
} from '../harness/zcode.js';
import { shutdownPool } from '../db/pg.js';

afterAll(async () => { await shutdownPool(); });

// 真机样本（2026-10-23 Desktop bundle 0.17.0 无头四发验证）：尾行 type=result 带
// response + usage（inputTokens/outputTokens 驼峰）——解析器的契约基准。
const SAMPLE_RESULT_LINE = JSON.stringify({
  type: 'result',
  sessionId: 'sess_93e6a81c-32ef-40f3-a71b-d6d006853c3f',
  turnId: 'turn_4da7e0',
  response: 'OK',
  usage: {
    source: 'provider', modelRequestCount: 1,
    inputTokens: 27118, outputTokens: 31, totalTokens: 27149,
    cacheReadTokens: 7424, cacheWriteTokens: 0, reasoningTokens: 0,
  },
  eventCount: 45,
});

describe('parseZcodeStream（真机样本形状）', () => {
  it('尾行 result：取 response + usage（驼峰 → {input,output}）', () => {
    const stream = [
      JSON.stringify({ eventId: 'e1', payload: { previousTitle: '', source: 'first_input', title: '只回复' }, seq: 1 }),
      JSON.stringify({ eventId: 'e2', type: 'model_request_started', payload: {} }),
      SAMPLE_RESULT_LINE,
    ].join('\n');
    const r = parseZcodeStream(stream);
    expect(r).toEqual({ text: 'OK', usage: { input: 27118, output: 31 } });
  });

  it('无 result 行（如报错早退）→ null（上层报人话带 stderr）', () => {
    expect(parseZcodeStream('普通文本\n{"foo":1}')).toBeNull();
    expect(parseZcodeStream('')).toBeNull();
  });

  it('result.response 为空串 → null（不算产出）', () => {
    const line = JSON.stringify({ type: 'result', response: '', usage: { inputTokens: 1, outputTokens: 0 } });
    expect(parseZcodeStream(line)).toBeNull();
  });
});

describe('mapZcodeModelName（卡裸名 → zcode 官方 id）', () => {
  it('已知映射表命中（大小写不敏感）', () => {
    expect(mapZcodeModelName('glm-5.4')).toBe('GLM-5.4');
    expect(mapZcodeModelName('glm-5.3')).toBe('glm-5.3'); // 5.3 不再使用：映射已撤，原样透传
    expect(mapZcodeModelName('GLM-5.3-Flash')).toBe('GLM-5.3-Flash');
    expect(mapZcodeModelName('glm-5.3-flash')).toBe('GLM-5.3-Flash');
    expect(mapZcodeModelName('glm-4.7')).toBe('GLM-4.7');
  });
  it('未知模型原样透传（zcode 侧报错人话可见）', () => {
    expect(mapZcodeModelName('glm-9.9')).toBe('glm-9.9');
  });
});

describe('provider 环境发现', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'hardesk-zcode-test-'));

  function seedProviderTree(versions: string[], endpointDir = 'endpoint-abc', withFile = true) {
    const root = path.join(home, '.zcode', 'v2', 'runtime', 'provider', 'windows-x86_64');
    for (const v of versions) {
      const ep = path.join(root, v, endpointDir);
      mkdirSync(ep, { recursive: true });
      if (withFile) writeFileSync(path.join(ep, 'zcode-builtin.json'), '{"schemaVersion":1}');
    }
    return root;
  }

  beforeEach(() => {
    rmSync(path.join(home, '.zcode'), { recursive: true, force: true });
  });

  it('builtin：多版本目录取最新（3.16.3 > 3.9.1 > 0.0.0-dev）', () => {
    seedProviderTree(['3.9.1', '3.16.3', '0.0.0-dev']);
    const p = resolveZcodeBuiltinProviderConfig({ home });
    expect(p).toContain(path.join('3.16.3', 'endpoint-abc', 'zcode-builtin.json'));
  });

  it('目录不存在 → undefined（doctor 报人话）', () => {
    expect(resolveZcodeBuiltinProviderConfig({ home })).toBeUndefined();
  });

  it('personal：~/.zcode/v2/provider_config.json 存在即返回', () => {
    expect(resolveZcodePersonalProviderConfig({ home })).toBeUndefined(); // 假 home 下不存在
    mkdirSync(path.join(home, '.zcode', 'v2'), { recursive: true });
    writeFileSync(path.join(home, '.zcode', 'v2', 'provider_config.json'), '{}');
    expect(resolveZcodePersonalProviderConfig({ home })).toContain('provider_config.json');
  });

  it('resolveZcodeEnv：env 显式值优先于本机发现', () => {
    const prevB = process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE;
    process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = 'C:/explicit/builtin.json';
    const env = resolveZcodeEnv();
    expect(env.builtinConfig).toBe('C:/explicit/builtin.json');
    expect(env.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE).toBe('C:/explicit/builtin.json');
    if (prevB === undefined) delete process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE;
    else process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = prevB;
  });
});

describe('buildZcodeModelConfig（--model 缺位的路由副本）', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'hardesk-zcode-modelcfg-'));

  function seedPersonal(defaultSelection: unknown) {
    const src = path.join(dir, 'provider_config.json');
    writeFileSync(src, JSON.stringify({ schemaVersion: 1, config: { defaultModelSelection: defaultSelection } }));
    const prev = process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE;
    process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = src;
    return { src, restore: () => { if (prev === undefined) delete process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE; else process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = prev; } };
  }

  it('改写 defaultModelSelection.modelId（真机验证的路由机制）', () => {
    const { restore } = seedPersonal({ providerId: 'account:bigmodel-individual-coding-plan', modelId: 'GLM-5.3', options: { reasoningLevel: 'max' } });
    try {
      const f = buildZcodeModelConfig('glm-5.3-flash')!;
      expect(f).toBeTruthy();
      const c = JSON.parse(readFileSync(f, 'utf8'));
      expect(c.config.defaultModelSelection.modelId).toBe('GLM-5.3-Flash');
      expect(c.config.defaultModelSelection.providerId).toBe('account:bigmodel-individual-coding-plan'); // 凭据轨不动
      expect(c.config.defaultModelSelection.options).toEqual({ reasoningLevel: 'max' }); // 推理档保留
      rmSync(path.dirname(f), { recursive: true, force: true });
    } finally {
      restore();
    }
  });

  it('源缺失 defaultModelSelection → undefined（回退默认模型）', () => {
    const { restore } = seedPersonal(undefined);
    try {
      expect(buildZcodeModelConfig('glm-5.3')).toBeUndefined();
    } finally {
      restore();
    }
  });
});

describe('config harness 选择器（三态：zcode/pi/异值报人话）', () => {
  function repoWith(json: string): string {
    const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-hcfg-'));
    mkdirSync(path.join(repo, '.git'), { recursive: true });
    writeFileSync(path.join(repo, 'hardesk.json'), json);
    return repo;
  }
  it('声明 zcode → resolveCfg 返回 zcode；未声明 → 默认 pi（老仓行为不变）', async () => {
    const { resolveCfg } = await import('../config.js');
    expect((await resolveCfg(repoWith('{"harness":"zcode"}'))).harness).toBe('zcode');
    expect((await resolveCfg(repoWith('{}'))).harness).toBe('pi');
    rmSync(repoWith('{"harness":"zcode"}'), { recursive: true, force: true });
  });
  it('异值 → 入口报人话', async () => {
    const { resolveCfg } = await import('../config.js');
    await expect(resolveCfg(repoWith('{"harness":"claude"}'))).rejects.toThrow(/harness 字段只认/);
  });
});

describe('roles 卡级执行器路由（profile.harness 覆盖全局默认）', () => {
  it('全局 pi + 卡声明 zcode → 走 zcode 原语；未声明卡 → 走全局 pi', async () => {
    const { makeRoles } = await import('../harness/roles.js');
    const calls: string[] = [];
    const piRun = async () => { calls.push('pi'); return { text: 'pi-ok', usage: { input: 0, output: 0 } }; };
    const zcodeRun = async () => { calls.push('zcode'); return { text: 'zcode-ok', usage: { input: 0, output: 0 } }; };
    const roles = makeRoles({ pi: piRun, zcode: zcodeRun }, 'pi');
    const task = { id: 't1', title: 'T', acceptanceCriteria: 'AC' };
    await roles.planner({ task, profile: { name: 'p', role: 'planner', domain: 'general', modelRef: 'glm-5.3', harness: 'zcode' } });
    await roles.planner({ task, profile: { name: 'p', role: 'planner', domain: 'general', modelRef: 'glm-5.3' } });
    expect(calls).toEqual(['zcode', 'pi']);
  });
  it('卡声明 zcode 但 zcode 原语未注册 → 人话报错（不静默回退）', async () => {
    const { makeRoles } = await import('../harness/roles.js');
    const roles = makeRoles({ pi: async () => ({ text: 'x', usage: { input: 0, output: 0 } }) }, 'pi');
    const task = { id: 't1', title: 'T', acceptanceCriteria: 'AC' };
    await expect(roles.planner({ task, profile: { name: 'p', role: 'planner', domain: 'general', modelRef: 'glm-5.3', harness: 'zcode' } }))
      .rejects.toThrow(/harness=zcode 但该执行器不可用/);
  });
});

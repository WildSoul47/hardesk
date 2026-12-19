// 思考强度（2026-12-13）：档位在模型设置里按模型声明，每个 Agent（卡片／管线节点／AR 支柱）自己选。
// 这里覆盖纯函数与入口校验；Pi 参数与每轮配置在 runner-provider.test.ts，供应商落库在 harness-providers.test.ts。
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { THINKING_LEVELS, checkAgentThinking, parseModelLevels, parseProviderThinking, thinkingLevelMap } from '../thinking.js';
import { DEFAULT_HARNESS_CONFIGS, resolveHarnessConfig } from '../harness/registry.js';
import { collectProjectIssues } from '../workflow-project.js';
import { AGENT_NODE, agentSpecOf, type WorkflowDoc } from '../workflow.js';
import { pillarSet } from '../ar-config.js';
import { eq } from 'drizzle-orm';
import { defaultAgentCards } from '../db.js';
import { ROLE_TEMPLATES } from '../hr.js';

const GLM = DEFAULT_HARNESS_CONFIGS.pi!.providers.zhipu!;
const providers = { zhipu: GLM };
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe('档位声明', () => {
  it('默认智谱供应商：两个模型都声明 low／high／max，第一个是缺省档', () => {
    expect(GLM.models).toEqual(['glm-5.4', 'glm-5.3-flash']);
    expect(GLM.thinking).toEqual({ 'glm-5.4': ['low', 'high', 'max'], 'glm-5.3-flash': ['low', 'high', 'max'] });
    expect(THINKING_LEVELS).toContain('low');
  });

  it('parseModelLevels：非空、不重复、只认 Pi 的档位名', () => {
    expect(parseModelLevels(['low', 'max'], 'x')).toEqual({ ok: true, levels: ['low', 'max'] });
    for (const bad of ['low', [], ['low', 'low'], ['low', 'ultra'], ['medium']]) {
      if (JSON.stringify(bad) === JSON.stringify(['medium'])) continue; // medium 是 Pi 的档位，只是 GLM 不支持
      expect(parseModelLevels(bad, 'x').ok).toBe(false);
    }
    expect(parseModelLevels('low', 'x')).toMatchObject({ ok: false, error: expect.stringContaining('x') });
  });

  it('parseProviderThinking：键必须是该供应商的模型；缺省＝空', () => {
    expect(parseProviderThinking(undefined, ['m'])).toEqual({ ok: true, thinking: {} });
    expect(parseProviderThinking({ m: ['low'] }, ['m'])).toEqual({ ok: true, thinking: { m: ['low'] } });
    expect(parseProviderThinking({ other: ['low'] }, ['m'])).toMatchObject({ ok: false, error: expect.stringContaining('other') });
    expect(parseProviderThinking({ m: [] }, ['m'])).toMatchObject({ ok: false, error: expect.stringContaining('至少') });
  });

  it('checkAgentThinking：没选＝放行；模型声明了档位时所选必须在其中；找不到供应商不加限制', () => {
    expect(checkAgentThinking(undefined, providers, 'glm-5.4', 'a')).toBeNull();
    expect(checkAgentThinking('low', providers, 'glm-5.4', 'a')).toBeNull();
    expect(checkAgentThinking('medium', providers, 'glm-5.4', '卡.props')).toMatch('不在模型');
    expect(checkAgentThinking('medium', providers, 'glm-5.4', '卡.props')).toContain('卡.props');
    expect(checkAgentThinking('ultra', providers, 'glm-5.4', 'a')).toContain('不是思考档位');
    expect(checkAgentThinking('medium', providers, '别的模型', 'a')).toBeNull();
  });

  it('thinkingLevelMap：声明的档位 1:1 透传（max 不被 Pi 压成 high），off 发 none；没声明＝全档位', () => {
    expect(thinkingLevelMap(['low', 'high', 'max'])).toEqual({ low: 'low', high: 'high', max: 'max' });
    expect(thinkingLevelMap(null)).toMatchObject({ off: 'none', minimal: 'minimal', medium: 'medium', xhigh: 'xhigh', max: 'max' });
  });

  it('项目换了模型表、没写 thinking：默认里属于别的模型的档位不跟着留下来', () => {
    const merged = resolveHarnessConfig('pi', { providers: { zhipu: { models: ['glm-5.3-flash'] } } }).providers.zhipu!;
    expect(merged.thinking).toEqual({ 'glm-5.3-flash': ['low', 'high', 'max'] });
    expect(resolveHarnessConfig('pi', { providers: { zhipu: { models: ['relay-x'], thinking: { 'relay-x': ['low'] } } } }).providers.zhipu!.thinking)
      .toEqual({ 'relay-x': ['low'] });
    expect(resolveHarnessConfig('pi').providers.zhipu!.thinking).toEqual(GLM.thinking); // 没覆盖＝默认原样
  });
});

const nodeDoc = (thinking: unknown): WorkflowDoc => ({
  name: '线', nodes: [{ name: '写手', type: AGENT_NODE, typeVersion: 1, position: [0, 0],
    parameters: { instruction: '写', modelRef: 'glm-5.4', access: 'write', delivers: [{ name: '稿', kind: 'doc' }], ...(thinking !== undefined ? { thinking } : {}) } }],
  connections: {},
} as unknown as WorkflowDoc);

describe('Agent 自己选档位', () => {
  it('手搭管线 Agent 节点：节点参数带 thinking，保存前的项目检查按模型声明拦', async () => {
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'hardesk-thinking-'));
    dirs.push(repoRoot);
    mkdirSync(path.join(repoRoot, '.git'), { recursive: true });
    expect(agentSpecOf(nodeDoc('low').nodes[0]!).thinking).toBe('low');
    expect(agentSpecOf(nodeDoc(undefined).nodes[0]!).thinking).toBeUndefined();
    expect(await collectProjectIssues(repoRoot, nodeDoc('low'))).toEqual([]);
    expect(await collectProjectIssues(repoRoot, nodeDoc(undefined))).toEqual([]);
    const bad = await collectProjectIssues(repoRoot, nodeDoc('medium'));
    expect(bad).toHaveLength(1);
    expect(bad[0]).toContain('写手');
    expect(bad[0]).toContain('思考强度');
  });

  it('AR 三支柱：支柱可带 thinking（只认档位名），不认的拒', () => {
    const base = { harness: 'pi', modelRef: 'glm-5.4' };
    expect(pillarSet.safeParse({ arbp: { ...base, thinking: 'low' }, coe: base, services: base }).success).toBe(true);
    expect(pillarSet.safeParse({ arbp: { ...base, thinking: 'ultra' }, coe: base, services: base }).success).toBe(false);
  });

  it('默认三卡与角色模板都选 low（GLM 的第一个声明档）', () => {
    for (const c of [...defaultAgentCards(), ...Object.values(ROLE_TEMPLATES)]) {
      expect(c.props?.thinking).toBe('low');
    }
    expect(defaultAgentCards().map(c => c.modelRef).some(m => m.includes('glm-5.3') && !m.endsWith('flash'))).toBe(false);
  });

  it('卡片声明的档位不对：resolveCfg 在入口就报人话（写后校验即拦，PUT 回滚）', async () => {
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'hardesk-thinking-cfg-'));
    dirs.push(repoRoot);
    mkdirSync(path.join(repoRoot, '.git'), { recursive: true });
    const card = (thinking: string) => ({ slug: 'writer', name: '写手', role: 'implementer', modelRef: 'glm-5.4', props: { thinking } });
    writeFileSync(path.join(repoRoot, 'hardesk.json'), JSON.stringify({ agents: [card('medium')] }));
    const { resolveCfg } = await import('../config.js');
    const { schemaKeyOfPath, dropPg } = await import('../db/pg.js');
    const key = schemaKeyOfPath(path.join(repoRoot, '.hardesk', 'state.db'));
    try {
      await expect(resolveCfg(repoRoot)).rejects.toThrow(/agents\.writer\.props\.thinking.*不在模型/);
      writeFileSync(path.join(repoRoot, 'hardesk.json'), JSON.stringify({ agents: [card('low')] }));
      const ok = await resolveCfg(repoRoot);
      const cards = ok.db.t.agents;
      expect((await ok.db.d.select({ props: cards.props }).from(cards).where(eq(cards.slug, 'writer')))[0]).toMatchObject({ props: JSON.stringify({ thinking: 'low' }) });
      // 供应商的 thinking 段同样过闸：键不是自己的模型
      writeFileSync(path.join(repoRoot, 'hardesk.json'), JSON.stringify({ agents: [card('low')],
        harnesses: { pi: { providers: { zhipu: { models: ['glm-5.4'], apiKeyEnv: 'HARDESK_GLM_KEY', thinking: { ghost: ['low'] } } } } } }));
      await expect(resolveCfg(repoRoot)).rejects.toThrow(/harnesses\.pi\.providers\.zhipu.*ghost/);
    } finally {
      try { await dropPg(key); } catch { /* 清理尽力而为 */ }
    }
  }, 60_000);
});

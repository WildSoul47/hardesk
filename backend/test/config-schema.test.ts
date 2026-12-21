// hardesk.json 的形状（hardeskConfigSchema）、卡片声明与供应商保存体：哪些该过、哪些该拒、报什么；
// 外加一条编译期守卫——配置经 tRPC 推导到前端时已知键不能丢。
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import type { inferRouterOutputs } from '@trpc/server';
import { hardeskConfigSchema, type HardeskConfig } from '../../shared/schemas/config.js';
import { agentCardDeclSchema, agentPropsSchema } from '../../shared/schemas/agent.js';
import { providerSaveBodySchema } from '../../shared/schemas/provider.js';
import { mcpApproveBodySchema, mcpCreateBodySchema, mcpIdSchema, mcpSettingsSchema } from '../../shared/schemas/mcp.js';
import { formatZodError } from '../../shared/schemas/format.js';
import type { AppRouter } from '../trpc/router.js';

const MCP_ID_RULE = 'MCP ID 须为 1–64 个小写英文字母、数字、短横线或下划线，并以字母或数字开头';
const MCP_NAME_RULE = 'MCP 名称须为 1–100 个字符，不含控制字符';
const MCP_URL_RULE = 'MCP 地址须为长度不超过 2048 的 HTTP(S) URL，且不含凭据、查询参数或片段';

function errors(schema: z.ZodType, value: unknown): string[] | null {
  const parsed = schema.safeParse(value);
  return parsed.success ? null : formatZodError(parsed.error).errors;
}

// —— 编译期守卫（跑测试时什么都不做，编译不过才算红）——
// tRPC 推导输出类型时会过一遍「JSON 序列化」的类型变换：对象里带 unknown（索引签名是 unknown、或有 unknown 值）就会在那一关
// 丢掉已知键，只剩索引签名——前端拿到的 config 就又成了「什么都不确定」，只能回头手抄。所以配置相关 schema 的未知键
// 一律用 z.json() 兜底。下面这一行编译不过＝又丢键了（见 shared/schemas/config.ts 顶部的说明）。
// relations 不在清单里：组织关系已搬去项目根的 relations.json，不再是 hardesk.json 的键（2026-12-20 项目化）。
type ConfigOverTrpc = inferRouterOutputs<AppRouter>['config']['config'];
const configKeysSurviveTrpc: Pick<HardeskConfig, 'agents' | 'harnesses' | 'commands' | 'workflow'> = null as unknown as ConfigOverTrpc;
void configKeysSurviveTrpc;

describe('hardesk.json 的形状', () => {
  it('已知键定型；不知道的键原样保留——配置页是整份读出来、改一处、原样回传，不能替人丢东西', () => {
    const parsed = hardeskConfigSchema.parse({
      baseBranch: 'main', checks: [], checkDir: 'hardesk', autoMerge: true, sensitivePaths: ['a'], maxAutoDiffChars: 20000, designPaths: ['web/*'],
      agents: [{ slug: 'pm', name: 'PM', role: 'pm', modelRef: 'glm-5.4', props: null, skills: ['tdd'], someDay: 'kept' }],
      workflow: { planner: 'p', implementer: 'i', reviewer: 'r', reviewRejectCap: 3 },
      pm: 'pm', proposer: 'proposer', gatekeeper: 'gatekeeper', proposerMaxBacklog: 3, harness: 'pi',
      relations: [{ type: 'reports_to', from: 'a', to: 'b' }],
      commands: [{ name: 'build', command: 'pnpm build' }],
      harnesses: { pi: { providers: { zhipu: { apiKeyEnv: 'K', baseURL: 'https://x', models: ['m'], thinking: { m: ['low'] } }, legacy: { note: 'kept' } } } },
      totallyUnknown: { nested: [1, 2, 3] },
    });
    expect(parsed.agents?.[0]).toMatchObject({ slug: 'pm', props: null, skills: ['tdd'], someDay: 'kept' });
    expect(parsed.harnesses?.pi?.providers?.legacy).toEqual({ note: 'kept' });
    // 顶层 harness 键已随 zcode 轨从 schema 删除：不再定型校验，存量档里的值按未知键由 catchall 原样保留
    expect(parsed).toMatchObject({ harness: 'pi', checks: [], totallyUnknown: { nested: [1, 2, 3] } });
  });

  it('空文件、没写 agents、props 为空——都合法', () => {
    expect(hardeskConfigSchema.parse({})).toEqual({});
    expect(errors(hardeskConfigSchema, { agents: [] })).toBeNull();
  });

  it('形状错了：一次列全，带位置；顶层 harness 键已不校验（收进 catchall，异值不再报错）', () => {
    const found = errors(hardeskConfigSchema, {
      agents: 5, autoMerge: 'yes', proposerMaxBacklog: '3',
      harnesses: { pi: { providers: { zhipu: { models: 'm', thinking: { m: ['ultra'] } } } } },
    });
    expect(found).toHaveLength(5);
    expect(found).toEqual(expect.arrayContaining([
      'agents 须为数组（收到 数字）',
      'autoMerge 须为布尔值（收到 字符串）',
      'proposerMaxBacklog 须为数字（收到 字符串）',
      'harnesses.pi.providers.zhipu.models 须为数组（收到 字符串）',
      'harnesses.pi.providers.zhipu.thinking.m[0]「ultra」不是思考档位（可选：off、minimal、low、medium、high、xhigh、max）',
    ]));
    // 顶层 harness 不在 schema 里了：写什么都过（按未知键保留，语义由 resolveCfg/引擎侧管）
    expect(errors(hardeskConfigSchema, { harness: 'nope' })).toBeNull();
  });

  it('不是对象的值（数组、字符串）也拒', () => {
    expect(errors(hardeskConfigSchema, [1])).toEqual(['须为对象（收到 数组）']);
    expect(errors(hardeskConfigSchema, 'x')).toEqual(['须为对象（收到 字符串）']);
  });

  it('卡片写坏了：按位置点名到那张卡的那一项', () => {
    expect(errors(hardeskConfigSchema, { agents: [{ slug: 'ok', modelRef: 'm' }, { slug: 'pm', modelRef: '' }] }))
      .toEqual(['agents[1].modelRef 须为非空字符串（收到 ""）']);
  });
});

describe('卡片声明（agents[]）', () => {
  it('必填的只有 slug 与 modelRef——引擎本来就要求这两样；其余可省', () => {
    expect(agentCardDeclSchema.parse({ slug: 'pm', modelRef: 'glm-5.4' })).toEqual({ slug: 'pm', modelRef: 'glm-5.4' });
    expect(errors(agentCardDeclSchema, { slug: 'pm' })).toEqual(['modelRef 须为非空字符串（收到 undefined）']);
    expect(errors(agentCardDeclSchema, { slug: 'pm', modelRef: '  ' })).toBeNull(); // 非空只看有没有；两端空白不替人改
    expect(errors(agentCardDeclSchema, { slug: '', modelRef: 'm' })).toEqual(['slug 须为非空字符串']);
  });

  it('mode 是封闭的四档、status 两档；harness 只要是字符串（在不在注册表由 resolveCfg 查）', () => {
    expect(errors(agentCardDeclSchema, { slug: 'a', modelRef: 'm', mode: 'sometimes' })).toEqual(['mode 只认 auto/plan/ask/implement（收到 "sometimes"）']);
    expect(errors(agentCardDeclSchema, { slug: 'a', modelRef: 'm', status: 'fired' })).toEqual(['status 只认 active/retired（收到 "fired"）']);
    expect(errors(agentCardDeclSchema, { slug: 'a', modelRef: 'm', harness: 'no-such-harness' })).toBeNull();
  });

  it('props：null 合法（仓库自己的配置里就有）；props 里的 limits 写错点名到那一项', () => {
    expect(agentCardDeclSchema.parse({ slug: 'a', modelRef: 'm', props: null })).toMatchObject({ props: null });
    expect(errors(agentPropsSchema, { limits: { maxRetries: 99 } })).toEqual(['limits.maxRetries 须为 0–10 的整数']);
    expect(errors(agentPropsSchema, { params: { temperature: 0.7 }, anything: { a: [1] } })).toBeNull();
    expect(errors(agentPropsSchema, { params: 3 })).toEqual(['params 须为对象（收到 数字）']);
  });
});

describe('MCP 连接登记的 body（mcpSettingsSchema / mcpCreateBodySchema / mcpApproveBodySchema）', () => {
  const settings = { name: ' 站点审计 ', url: 'https://mcp.example.test/sse', enabled: true };

  it('设置：过——名字两端空白去掉、地址按解析结果归一；不认识的键拒收', () => {
    expect(mcpSettingsSchema.parse(settings)).toEqual({ name: '站点审计', url: 'https://mcp.example.test/sse', enabled: true });
    expect(mcpSettingsSchema.parse({ ...settings, url: 'https://mcp.example.test' })).toMatchObject({ url: 'https://mcp.example.test/' });
    expect(errors(mcpSettingsSchema, { ...settings, extra: 1 })).toEqual(['存在不支持的 MCP 设置字段']);
    expect(errors(mcpSettingsSchema, 'x')).toEqual(['MCP 设置须为 JSON 对象']);
  });

  it('地址：只收 HTTP(S)，不收内嵌账号密码、查询串、片段、反斜杠与空白；报错文案不带收到的地址（不泄密）', () => {
    for (const url of ['ftp://bad.test/mcp', 'https://user:secret@example.test/mcp', 'https://mcp.example.test/mcp?x=1', 'https://mcp.example.test/mcp#frag', 'https://mcp.example.test\\x', 'https://mcp.example.test/m cp', 'notaurl', '']) {
      expect(errors(mcpSettingsSchema, { ...settings, url }), url).toEqual([`url ${MCP_URL_RULE}`]);
    }
  });

  it('名字与开关：空名、超长、带控制字符、开关不是布尔——各自那一句', () => {
    expect(errors(mcpSettingsSchema, { ...settings, name: '   ' })).toEqual(['name MCP 名称须为 1–100 个字符，不含控制字符']);
    expect(errors(mcpSettingsSchema, { ...settings, name: 'a'.repeat(101) })).toEqual(['name MCP 名称须为 1–100 个字符，不含控制字符']);
    expect(errors(mcpSettingsSchema, { ...settings, name: 'a\u0007b' })).toEqual(['name MCP 名称须为 1–100 个字符，不含控制字符']);
    expect(errors(mcpSettingsSchema, { ...settings, enabled: 'yes' })).toEqual(['enabled MCP enabled 须为布尔值']);
    expect(errors(mcpSettingsSchema, {})).toEqual([`name ${MCP_NAME_RULE}`, `url ${MCP_URL_RULE}`, 'enabled MCP enabled 须为布尔值']);
  });

  it('新建：多一个 id（小写字母或数字开头；Bad Id 不合格）', () => {
    expect(mcpCreateBodySchema.parse({ ...settings, id: 'audit-1' })).toMatchObject({ id: 'audit-1', name: '站点审计' });
    expect(errors(mcpCreateBodySchema, { ...settings, id: 'Bad Id' })).toEqual([`id ${MCP_ID_RULE}`]);
    expect(mcpIdSchema.safeParse('a').success).toBe(true);
    expect(mcpIdSchema.safeParse('1_a-b').success).toBe(true);
  });

  it('核实工具：三项都要有，verifiedReadOnly 只认真', () => {
    expect(mcpApproveBodySchema.safeParse({ name: 'audit', fingerprint: 'f'.repeat(64), verifiedReadOnly: true }).success).toBe(true);
    expect(mcpApproveBodySchema.safeParse({ name: 'audit', fingerprint: 'f'.repeat(64), verifiedReadOnly: false }).success).toBe(false);
    expect(mcpApproveBodySchema.safeParse({ name: 'audit', fingerprint: 'f'.repeat(64) }).success).toBe(false);
  });
});

describe('模型供应商保存体（providerSaveBodySchema）', () => {
  it('过：模型去重保序；apiKey 可省、空串（沿用已存 key）或合规的 key；thinking 可省或 null', () => {
    expect(providerSaveBodySchema.parse({ name: 'relay', baseURL: 'https://api.example.test/v1', models: [' a ', 'b', 'a'] }))
      .toEqual({ name: 'relay', baseURL: 'https://api.example.test/v1', models: ['a', 'b'] });
    expect(providerSaveBodySchema.parse({ name: 'relay', baseURL: 'https://api.example.test', models: ['m'], apiKey: '' })).toMatchObject({ apiKey: '' });
    // 两端空白不算形状错：落库前 savePiProvider 会 trim（原样带回，schema 不替人改值）
    expect(providerSaveBodySchema.parse({ name: 'relay', baseURL: 'https://api.example.test', models: ['m'], apiKey: ' sk-abc ' })).toMatchObject({ apiKey: ' sk-abc ' });
    expect(providerSaveBodySchema.parse({ name: 'relay', baseURL: 'https://api.example.test', models: ['m'], thinking: null })).toMatchObject({ thinking: null });
  });

  it('拒：不是对象、缺 name / baseURL、模型表为空、key 形状不合法——消息自带字段名（服务层用 locate:false 原样出）', () => {
    expect(errors(providerSaveBodySchema, null)).toEqual(['body 须为 JSON 对象 {name, baseURL, models, apiKey}']);
    expect(errors(providerSaveBodySchema, {})).toEqual([
      'name body 缺 name（provider id）',
      'baseURL body 缺 baseURL',
      'models 须为数组（模型 id 列表，如 ["relay-model"]）',
    ]);
    expect(errors(providerSaveBodySchema, { name: 'relay', baseURL: 'https://api.example.test', models: [], apiKey: 'has space' }))
      .toEqual(['models 不能为空——至少一个模型 id', 'apiKey 形状不合法（可见 ASCII、无空白/换行，≤4096 字符）']);
  });
});

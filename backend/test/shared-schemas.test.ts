// shared/ 里的 Zod schema（批 8 入口校验 Zod 化）：每个 schema 至少一条该过、一条该拒，外加统一格式化器的位置规则。
// 各入口经后端函数的行为另有专项用例（intake / thinking / harness-providers / skills / mcp-* / ports / worktree）。
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { formatPath, formatZodError } from '../../shared/schemas/format.js';
import { intakeMaterialsSchema, TASK_SHEET_ARTIFACT } from '../../shared/schemas/intake.js';
import { modelLevelsSchema, providerThinkingSchema, THINKING_LEVELS } from '../../shared/schemas/thinking.js';
import { providerBaseURLSchema, providerModelsSchema, providerNameSchema } from '../../shared/schemas/provider.js';
import { skillBindingSchema, storedSkillBindings } from '../../shared/schemas/skills.js';
import { mcpToolSchema, mcpTextBlockSchema, verifiedToolSchema } from '../../shared/schemas/mcp.js';
import { livePortEntrySchema, portClaimSchema, forbiddenPortSchema } from '../../shared/schemas/ports.js';
import { projectCommandsSchema } from '../../shared/schemas/commands.js';
import { agentPropsSchema, artifactFilesSchema } from '../../shared/schemas/agent.js';

const errors = <T>(schema: z.ZodType<T>, raw: unknown, opts: Parameters<typeof formatZodError>[1] = {}): string[] | null => {
  const parsed = schema.safeParse(raw);
  return parsed.success ? null : formatZodError(parsed.error, opts).errors;
};

describe('格式化器：消息定义在 schema 里，这里只带位置', () => {
  it('位置写法 a.b[2].c；根上为空；root 只补在非根的问题前；locate=false 完全不带', () => {
    expect(formatPath([])).toBe('');
    expect(formatPath(['materials', 2, 'name'])).toBe('materials[2].name');
    expect(formatPath([1, 'mode'], 'skills')).toBe('skills[1].mode');
    expect(formatPath([], 'root')).toBe('');
    const schema = z.object({ list: z.array(z.object({ name: z.string({ error: '缺名称' }) })) });
    const issue = JSON.parse(`{"list":[{"name":"a"},{"name":1}]}`);
    expect(errors(schema, issue)).toEqual(['list[1].name 缺名称']);
    expect(errors(intakeMaterialsSchema, [{ name: ' ' }], { root: 'materials' })).toEqual(['materials[0].name 缺名称', 'materials[0].content 缺正文（content）']);
    expect(errors(intakeMaterialsSchema, [{ name: '甲', content: '1' }, { name: '甲', content: '2' }], { root: 'materials' })).toEqual(['materials[1].name「甲」和另一份材料重名']);
    expect(errors(z.array(z.string(), { error: '整份都不对' }), 5, { root: 'materials' })).toEqual(['整份都不对']);
    expect(errors(schema, issue, { locate: false })).toEqual(['缺名称']);
  });
});

describe('进件材料', () => {
  it('过：去首尾空白；拒：重名、叫任务单、空正文', () => {
    expect(intakeMaterialsSchema.parse([{ name: ' 甲 ', content: '文' }])).toEqual([{ name: '甲', content: '文' }]);
    expect(intakeMaterialsSchema.parse(undefined)).toEqual([]);
    expect(errors(intakeMaterialsSchema, [{ name: '甲', content: '1' }, { name: '甲', content: '2' }])).toEqual(['[1].name「甲」和另一份材料重名']);
    expect(errors(intakeMaterialsSchema, [{ name: TASK_SHEET_ARTIFACT, content: 'x' }])).toEqual(['[0].name 不能叫「任务单」——它是任务自带的那份产物，材料换个名字']);
    expect(errors(intakeMaterialsSchema, [{ name: '甲', content: ' ' }])).toEqual(['[0].content 正文是空的']);
  });
});

describe('思考档位', () => {
  it('档位表逐字锁定；模型声明的档位非空不重复；供应商的 thinking 段键须在模型表里', () => {
    expect(THINKING_LEVELS).toEqual(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
    expect(modelLevelsSchema.parse(['low', 'max'])).toEqual(['low', 'max']);
    expect(errors(modelLevelsSchema, [])).toEqual(['至少声明一个档位']);
    expect(errors(modelLevelsSchema, ['low', 'low'])).toEqual(['[1]「low」重复了']);
    expect(errors(modelLevelsSchema, ['low', 'ultra'])).toEqual(['[1]「ultra」不是思考档位（可选：off、minimal、low、medium、high、xhigh、max）']);
    expect(providerThinkingSchema(['a', 'b']).parse(undefined)).toEqual({});
    expect(providerThinkingSchema(['a', 'b']).parse({ a: ['high'] })).toEqual({ a: ['high'] });
    expect(errors(providerThinkingSchema(['a']), { ghost: ['low'] })).toEqual(['ghost 不在该供应商的模型列表中']);
    expect(errors(providerThinkingSchema(['a']), [])).toEqual(['thinking 须为对象：{ "<模型 id>": ["low","high"] }']);
  });
});

describe('模型供应商入参', () => {
  it('id、地址、模型列表各守各的规则；输出已整理', () => {
    expect(providerNameSchema.parse('  relay.v2  ')).toBe('relay.v2');
    expect(providerNameSchema.parse('9lives')).toBe('9lives'); // 规则本来就允许数字开头
    for (const bad of ['', '-lead', 'has space', 'constructor', 'x'.repeat(65)]) expect(errors(providerNameSchema, bad), String(bad)).not.toBeNull();
    expect(errors(providerNameSchema, 'has space')).toEqual(['provider name 只认字母/数字开头的字母、数字、.、-、_（≤64 字符，收到 "has space"）']); // 报错里是字段值，不是问题对象
    expect(providerBaseURLSchema.parse(' https://api.example.test/v1 ')).toBe('https://api.example.test/v1');
    expect(errors(providerBaseURLSchema, 'not a url')).toEqual(['baseURL 须为完整 http(s) 地址（收到 "not a url"）']);
    expect(errors(providerBaseURLSchema, 'ftp://x.test')).toEqual(['baseURL 只认 http/https（收到 ftp://）']);
    expect(errors(providerBaseURLSchema, 'https://u:p@x.test')).toEqual(['baseURL 不得内嵌账号密码（key 只走 apiKey 进 vault，不进配置文件）']);
    expect(errors(providerBaseURLSchema, 'https://x.test/v1?x=1')).toEqual(['baseURL 不得带查询串或 #（只填 API 根地址）']);
    expect(errors(providerBaseURLSchema, 'https://x.test/anthropic')).toEqual(['baseURL 含 /anthropic（Anthropic 兼容轨）——本入口只收 OpenAI 兼容地址']);
    expect(providerModelsSchema.parse([' m1 ', 'm1', 'm2'])).toEqual(['m1', 'm2']);
    expect(errors(providerModelsSchema, [])).toEqual(['models 不能为空——至少一个模型 id']);
    expect(errors(providerModelsSchema, ['a b'])).toEqual(['[0] 模型 id 不能含空白（收到 "a b"）']);
    expect(errors(providerModelsSchema, 'm1')).toEqual(['models 须为数组（模型 id 列表，如 ["relay-model"]）']);
  });
});

describe('技能绑定、MCP、端口、登记命令、卡的 JSON 列', () => {
  it('技能绑定：裸字符串=pinned；对象缺 mode 也是 pinned；坏条目在库里被丢弃', () => {
    expect(skillBindingSchema.parse('tdd')).toEqual({ identifier: 'tdd', mode: 'pinned' });
    expect(skillBindingSchema.parse({ identifier: 'tdd', mode: 'auto' })).toEqual({ identifier: 'tdd', mode: 'auto' });
    expect(errors(skillBindingSchema, { identifier: 'tdd', mode: 'sometimes' })).toEqual(['mode 只认 pinned/auto/disabled（收到 "sometimes"）']);
    expect(storedSkillBindings(null)).toBeNull();
    expect(storedSkillBindings('["a",{"identifier":"b","mode":"auto"},7,{"identifier":""},"a"]')).toEqual(['a', { identifier: 'b', mode: 'auto' }, 'a']);
    expect(storedSkillBindings('"not-a-list"')).toBeNull();
  });

  it('MCP：工具名与入参 schema；授权条目要指纹与批注；返回块只收文本', () => {
    const tool = { name: 'read_report', description: 'Read', inputSchema: { type: 'object', properties: {} } };
    expect(mcpToolSchema.parse(tool)).toEqual(tool);
    expect(errors(mcpToolSchema, { ...tool, name: 'bad name' })).not.toBeNull();
    expect(errors(mcpToolSchema, { ...tool, inputSchema: { type: 'string' } })).not.toBeNull();
    const verified = { ...tool, fingerprint: 'a'.repeat(64), approvedBy: 'admin', approvedAt: 'now', grantId: 'g1' };
    expect(verifiedToolSchema.parse(verified)).toEqual(verified);
    expect(errors(verifiedToolSchema, { ...verified, fingerprint: 'abc' })).not.toBeNull();
    expect(mcpTextBlockSchema.array().parse([{ type: 'text', text: 'a' }])).toEqual([{ type: 'text', text: 'a' }]);
    expect(errors(mcpTextBlockSchema, { type: 'image', data: '…' })).not.toBeNull();
  });

  it('端口：名册条目、活扫行、领海两张表', () => {
    expect(livePortEntrySchema.parse({ port: 4319, pid: 12, component: 'serve', startedAt: 't' })).toEqual({ port: 4319, pid: 12, component: 'serve', startedAt: 't' });
    expect(livePortEntrySchema.parse({ port: 4319, pid: 12 })).toEqual({ port: 4319, pid: 12, component: '', startedAt: '' });
    expect(errors(livePortEntrySchema, { port: 0, pid: 12 })).not.toBeNull();
    expect(portClaimSchema.parse({ project: '甲', ports: [5432] })).toEqual({ project: '甲', ports: [5432] });
    expect(errors(portClaimSchema, { project: '', ports: [] })).not.toBeNull();
    expect(forbiddenPortSchema.parse({ port: 5432, process: 'postgres.exe', note: '' })).toEqual({ port: 5432, process: 'postgres.exe', note: '' });
    expect(errors(forbiddenPortSchema, { port: 1, process: '---', note: '' })).not.toBeNull(); // 表头分隔行不算数据
  });

  const commandErrors = (raw: unknown) => errors(projectCommandsSchema, raw, { locate: false }); // 生产出口不带位置（消息里自己点明了是哪一条）
  it('登记命令：名称、必填的命令行、仓库内的相对目录、名称唯一；没写 cwd 就没有这个键', () => {
    // 反斜杠统一成正斜杠、尾斜杠去掉——「./」原样保留（与原先的行为一致，path.join 照样能拼）
    expect(projectCommandsSchema.parse([{ name: ' build ', command: ' pnpm build ', cwd: '.\\scripts\\' }]))
      .toEqual([{ name: 'build', command: 'pnpm build', cwd: './scripts' }]);
    expect(projectCommandsSchema.parse([{ name: 'a', command: 'x' }])).toEqual([{ name: 'a', command: 'x' }]);
    // 名字自己没过时，同一条命令的其余检查不再报（Zod 的对象级检查只在字段都过了之后才跑）
    expect(commandErrors([{ name: '', command: 'x' }])).toEqual(['hardesk.json commands[].name 须为 1–60 个字符']);
    expect(commandErrors([{ name: 'a', command: '' }])).toEqual(['hardesk.json commands「a」缺 command']);
    expect(commandErrors([{ name: 'a', command: 'x' }, { name: 'a', command: 'y' }])).toEqual(['hardesk.json commands 名称重复：「a」']);
    expect(commandErrors([{ name: 'a', command: 'x', cwd: 'C:\\tools' }])).toEqual(['hardesk.json commands「a」的 cwd 须为仓库内的相对目录']);
    expect(commandErrors([{ name: 'a', command: 'x', cwd: '../out' }])).toEqual(['hardesk.json commands「a」的 cwd 须为仓库内的相对目录']);
    expect(commandErrors('ls')).toEqual(['hardesk.json commands 须为数组：[{ name, command, cwd? }]']);
  });

  it('卡的 props 与产物的文件清单：已知键定型，未知键保留；形状不对整体不算', () => {
    expect(agentPropsSchema.parse({ thinking: 'low', maxCredits: 3 })).toEqual({ thinking: 'low', maxCredits: 3 });
    expect(errors(agentPropsSchema, { thinking: 3 })).not.toBeNull();
    expect(artifactFilesSchema.parse(['docs/a.md'])).toEqual(['docs/a.md']);
    expect(errors(artifactFilesSchema, ['a.md', 7])).not.toBeNull();
  });
});

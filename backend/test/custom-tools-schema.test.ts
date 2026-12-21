// 自定义工具（丙档）的定义层合同：Zod 入口（agentFields.tools）、不依赖 zod 的 customToolProblems、
// customToolsOf，以及存库面（saveLibraryAgent）对非法自定义工具的拦截——同一批人话。
// 规格见 docs/agent-definition/03-model-harness-mode-tools.md §4：name 1–128 字符、不得以 mcp__ 开头、
// 同一 Agent 内不重名；description 1–4096 字符；input_schema 必须是 object 且含 properties。
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb, type DB } from '../db.js';
import { shutdownPool } from '../db/pg.js';
import { saveLibraryAgent } from '../agents-library.js';
import { ContractError } from '../contract-error.js';
import { writeTestProject } from './project-fixture.js';
import { agentFields } from '../../shared/schemas/agentDefinition.js';
import { customToolProblems, customToolsOf, type ToolEntry } from '../../shared/schemas/agentDef.js';

const toolsSchema = agentFields.tools;
const toolsMessages = (tools: unknown): string[] => {
  const r = toolsSchema.safeParse(tools);
  return r.success ? [] : r.error.issues.map(i => i.message);
};

const validCustom = {
  type: 'custom',
  name: 'query_weather',
  description: '查一个城市当天的天气',
  input_schema: { type: 'object', properties: { city: { type: 'string' } } },
} satisfies ToolEntry;

let repoRoot = '';
let db: DB;

beforeAll(async () => {
  repoRoot = mkdtempSync(path.join(tmpdir(), 'hardesk-custom-tools-'));
  mkdirSync(path.join(repoRoot, '.git'), { recursive: true });
  writeTestProject(repoRoot, { agents: [] });
  db = await openDb(':memory:');
});

afterAll(async () => {
  await shutdownPool();
  rmSync(repoRoot, { recursive: true, force: true });
});

describe('自定义工具：Zod 入口（agentFields.tools）', () => {
  it('合法的自定义工具与内置/MCP 条目混在一起：通过', () => {
    const r = toolsSchema.safeParse([
      { type: 'builtin', configs: [{ name: 'read' }] },
      { type: 'mcp', server: 'audit' },
      validCustom,
    ]);
    expect(r.success, JSON.stringify(r.success ? [] : r.error.issues)).toBe(true);
  });

  it('name：空、超 128、mcp__ 前缀都被拦，人话点名', () => {
    expect(toolsMessages([{ ...validCustom, name: '' }])).toContainEqual('自定义工具的 name 须为 1–128 个字符');
    expect(toolsMessages([{ ...validCustom, name: 'x'.repeat(129) }])).toContainEqual('自定义工具的 name 须为 1–128 个字符');
    expect(toolsMessages([{ ...validCustom, name: 'mcp__ghost' }])).toContainEqual(
      '自定义工具的 name 不能以 mcp__ 开头（那是 MCP 工具的前缀）');
  });

  it('同一 Agent 内重名被拦；不同名可通过', () => {
    const second = { ...validCustom, name: 'send_email', input_schema: { properties: {} } };
    expect(toolsMessages([validCustom, { ...validCustom, name: 'dup' }, { ...validCustom, name: 'dup' }]))
      .toContainEqual('自定义工具「dup」与同一 Agent 里的另一个重名');
    expect(toolsMessages([validCustom, second])).toEqual([]);
  });

  it('description：空、超 4096 都被拦', () => {
    expect(toolsMessages([{ ...validCustom, description: '' }]))
      .toContainEqual('自定义工具的 description 须为 1–4096 个字符');
    expect(toolsMessages([{ ...validCustom, description: 'd'.repeat(4097) }]))
      .toContainEqual('自定义工具的 description 须为 1–4096 个字符');
  });

  it('input_schema：缺 properties、非 object 都被拦', () => {
    expect(toolsMessages([{ ...validCustom, input_schema: { type: 'object' } }]))
      .toContainEqual('自定义工具的 input_schema 须为 object 且带 properties');
    expect(toolsMessages([{ ...validCustom, input_schema: [1, 2] }]).length).toBeGreaterThan(0);
  });

  it('边界：name 128 字、description 4096 字、properties 空对象都合法', () => {
    expect(toolsMessages([{
      ...validCustom,
      name: 'x'.repeat(128),
      description: 'd'.repeat(4096),
      input_schema: { properties: {} },
    }])).toEqual([]);
  });
});

describe('自定义工具：customToolProblems（不依赖 zod 的同一批人话）', () => {
  it('合法与非法同 Zod 一致，位置点名 tools[i]（自定义工具）', () => {
    expect(customToolProblems([
      { type: 'builtin', configs: [] },
      validCustom,
      { type: 'mcp', server: 'audit', configs: [] },
    ], '测试')).toEqual([]);
    expect(customToolProblems([{ ...validCustom, name: '' }], '测试'))
      .toEqual(['测试tools[0]（自定义工具）的 name 须为 1–128 个字符']);
    expect(customToolProblems([{ ...validCustom, name: 'x'.repeat(129) }], '测试'))
      .toEqual(['测试tools[0]（自定义工具）的 name 须为 1–128 个字符']);
    expect(customToolProblems([{ ...validCustom, name: 'mcp__ghost' }], '测试'))
      .toEqual(['测试tools[0]（自定义工具）的 name「mcp__ghost」不能以 mcp__ 开头（那是 MCP 工具的前缀）']);
    expect(customToolProblems([validCustom, validCustom], '测试'))
      .toEqual(['测试tools[1]（自定义工具）的 name「query_weather」与同一 Agent 里的另一个自定义工具重名']);
    expect(customToolProblems([{ ...validCustom, description: '' }], '测试'))
      .toEqual(['测试tools[0]（自定义工具）的 description 须为 1–4096 个字符']);
    expect(customToolProblems([{ ...validCustom, input_schema: { type: 'object' } }], '测试'))
      .toEqual(['测试tools[0]（自定义工具）的 input_schema 须为 object 且带 properties']);
    expect(customToolProblems([{ ...validCustom, input_schema: ['not-an-object'] }], '测试'))
      .toEqual(['测试tools[0]（自定义工具）的 input_schema 须为 object 且带 properties']);
  });

  it('非数组入参不算问题（数组层的形状由 Zod 入口拦）', () => {
    expect(customToolProblems('not-an-array', '测试')).toEqual([]);
  });
});

describe('自定义工具：customToolsOf', () => {
  it('只按序取自定义条目，内置/MCP 不进来', () => {
    const second = { ...validCustom, name: 'send_email', input_schema: { properties: {} } };
    const tools: ToolEntry[] = [
      { type: 'builtin', configs: [] },
      validCustom,
      { type: 'mcp', server: 'audit', configs: [] },
      second,
    ];
    expect(customToolsOf({ tools })).toEqual([validCustom, second]);
    expect(customToolsOf({ tools: [{ type: 'builtin', configs: [] }] })).toEqual([]);
  });
});

describe('自定义工具：存库面（saveLibraryAgent）', () => {
  const patchOf = (tools: unknown) => ({
    id: 'tooler', name: '带自定义工具', harness: 'pi', mode: 'auto',
    model: { id: 'glm-5.4' }, tools,
  });

  it('合法的自定义工具跟着内置条目一起存进去：文件与回包同形', async () => {
    const { agent, created } = await saveLibraryAgent({
      repoRoot, db, patch: patchOf([{ type: 'builtin' }, validCustom]), actor: 't', via: 'test',
    });
    expect(created).toBe(true);
    expect(agent.tools).toEqual([{ type: 'builtin', configs: [] }, validCustom]);
    const onDisk = JSON.parse(readFileSync(path.join(repoRoot, 'agents', 'tooler.json'), 'utf8')) as { tools: unknown[] };
    expect(onDisk.tools).toContainEqual(validCustom);
  });

  const badSave = async (tools: unknown): Promise<ContractError> =>
    (await saveLibraryAgent({ repoRoot, db, patch: patchOf(tools), actor: 't', via: 'test' }).catch(e => e)) as ContractError;

  it('name 是 mcp__ 前缀：400，人话进 message 与 errors 逐条列表', async () => {
    const err = await badSave([validCustom, { ...validCustom, name: 'mcp__ghost' }]);
    expect(err).toBeInstanceOf(ContractError);
    expect(err.status).toBe(400);
    expect(err.message).toContain('自定义工具的 name 不能以 mcp__ 开头（那是 MCP 工具的前缀）');
    expect(err.extra.errors).toContainEqual(expect.stringContaining('自定义工具的 name 不能以 mcp__ 开头'));
  });

  it('重名：400 人话点名重名的工具', async () => {
    const err = await badSave([validCustom, { ...validCustom, name: 'dup' }, { ...validCustom, name: 'dup' }]);
    expect(err.status).toBe(400);
    expect(err.message).toContain('自定义工具「dup」与同一 Agent 里的另一个重名');
  });

  it('description 为空与 schema 缺 properties：400 人话点名', async () => {
    const emptyDesc = await badSave([{ ...validCustom, description: '' }]);
    expect(emptyDesc.status).toBe(400);
    expect(emptyDesc.message).toContain('自定义工具的 description 须为 1–4096 个字符');
    const noProps = await badSave([{ ...validCustom, input_schema: { type: 'object' } }]);
    expect(noProps.status).toBe(400);
    expect(noProps.message).toContain('自定义工具的 input_schema 须为 object 且带 properties');
  });
});

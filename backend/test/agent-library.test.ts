// Agent 库（2026-12-21 甲档）：带版本的 Agent 存项目根 agents/<id>.json，旧版本快照进项目库，归档状态进库。
// 规格见 docs/agent-definition/02-agent.md 第五节。这里测服务层与两个面（tRPC / REST）的同一份人话。
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb, type DB } from '../db.js';
import { shutdownPool } from '../db/pg.js';
import { createTestServer, callerOf, rest } from './serve-fixture.js';
import { writeTestProject } from './project-fixture.js';
import { resolveAgentVersion, type AgentSummary } from '../agents-library.js';
import type { AgentPatchInput } from '../../shared/schemas/agentDefinition.js';

let repoRoot = '';
let db: DB;
let server: Server;
let base = '';
let c: ReturnType<typeof callerOf>;
const dirs: string[] = [];

const writer: AgentPatchInput = {
  id: 'writer', name: '撰稿', description: '内容线的撰稿位',
  model: { id: 'glm-5.4', effort: 'low' }, harness: 'pi', mode: 'implement',
  tools: [{ type: 'builtin' }], system: '你是撰稿。', skills: [{ id: 'demo-skill' }],
};

const fileOf = (id: string) => JSON.parse(readFileSync(path.join(repoRoot, 'agents', `${id}.json`), 'utf8'));
const http = async (method: string, url: string, body?: unknown) => {
  const res = await fetch(`${base}${url}`, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, json: await res.json() as any };
};

beforeAll(async () => {
  repoRoot = mkdtempSync(path.join(tmpdir(), 'hardesk-agent-library-'));
  dirs.push(repoRoot);
  mkdirSync(path.join(repoRoot, '.git'), { recursive: true });
  mkdirSync(path.join(repoRoot, 'SKILLS', 'demo-skill'), { recursive: true });
  writeFileSync(path.join(repoRoot, 'SKILLS', 'demo-skill', 'SKILL.md'), '---\nname: demo-skill\ndescription: 测试技能\n---\n写稿规范。');
  writeTestProject(repoRoot, { agents: [] });
  db = await openDb(':memory:');
  server = await createTestServer({ db, cfg: { repoRoot, baseBranch: 'master', checks: [] } });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  c = callerOf(server);
});

afterAll(async () => {
  await new Promise<void>(r => server.close(() => r()));
  await shutdownPool();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe('Agent 库：起步、新建、项目里的检查', () => {
  it('新项目是空库：清单为空、没有坏文件；读一份不存在的＝404', async () => {
    expect(await c.agentsList()).toEqual({ agents: [], broken: [] });
    const r = await rest(c.agentsGet({ id: 'nobody' }));
    expect(r.status).toBe(404);
    expect((await r.json()).error).toContain('Agent 库里没有「nobody」');
  });

  it('新建＝第 1 版：文件十三个字段齐全，快照进了库，清单里看得到', async () => {
    const { agent, created } = await c.agentsSave({ agent: writer });
    expect(created).toBe(true);
    expect(agent.version).toBe(1);
    expect(agent).toMatchObject({ ...writer, metadata: {}, memory: [], limits: {}, version: 1 });
    expect(Object.keys(agent).sort()).toEqual(['description', 'harness', 'id', 'limits', 'memory', 'metadata', 'mode', 'model', 'name', 'skills', 'system', 'tools', 'version']);
    const onDisk = fileOf('writer');
    expect(onDisk).toEqual(JSON.parse(JSON.stringify(agent)));
    expect((await c.agentsVersions({ id: 'writer' })).versions.map(v => v.version)).toEqual([1]);
    expect((await c.agentsList()).agents).toEqual([{
      id: 'writer', name: '撰稿', description: '内容线的撰稿位', model: { id: 'glm-5.4', effort: 'low' },
      harness: 'pi', mode: 'implement', version: 1, archived: false,
    } satisfies AgentSummary]);
  });

  it('新建要写全 name、model、harness、mode；id 不合规＝400 人话', async () => {
    const r = await rest(c.agentsSave({ agent: { id: 'half', name: '半份' } }));
    expect(r.status).toBe(400);
    expect((await r.json()).error).toContain('新建 Agent 要写全：model、harness、mode');
    const bad = await rest(c.agentsSave({ agent: { ...writer, id: 'Bad_Id' } }));
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toContain('id 只能用小写字母、数字、连字符');
  });

  it('项目里的检查一次列全：模型没绑供应商、推理强度不是声明过的档位、技能不存在、MCP 没登记、记忆库没建', async () => {
    const r = await rest(c.agentsSave({ agent: {
      id: 'broken', name: '坏样', harness: 'pi', mode: 'auto',
      model: { id: 'no-such-model', effort: 'ultra' }, skills: [{ id: 'ghost' }],
      tools: [{ type: 'mcp', server: 'ghost-mcp' }], memory: [{ store: 'ghost-store', access: 'read_write' }],
    } }));
    expect(r.status).toBe(400);
    const { error, errors } = await r.json();
    expect(errors).toHaveLength(5);
    expect(error).toContain('模型「no-such-model」没有绑定供应商');
    expect(error).toContain('推理强度「ultra」不是思考档位');
    expect(error).toContain('不存在的技能「ghost」');
    expect(error).toContain('MCP「ghost-mcp」没有在本项目登记或已停用');
    expect(error).toContain('挂载的记忆库「ghost-store」不在本项目里');
    expect(existsSync(path.join(repoRoot, 'agents', 'broken.json'))).toBe(false); // 不过＝文件零接触
  });

  it('模型按执行器各自的供应商绑：dsh 的模型在 pi 下不认，在 dsh 下认', async () => {
    const wrong = await rest(c.agentsSave({ agent: { id: 'ds', name: '深', harness: 'pi', mode: 'auto', model: { id: 'deepseek-flash' } } }));
    expect(wrong.status).toBe(400);
    const ok = await c.agentsSave({ agent: { id: 'ds', name: '深', harness: 'dsh', mode: 'plan', model: { id: 'deepseek-flash' } } });
    expect(ok.agent.harness).toBe('dsh');
  });
});

describe('Agent 库：版本、补丁、归档', () => {
  it('更新：内容真变了才 +1；内容没变不出新版本', async () => {
    const first = await c.agentsSave({ agent: { id: 'writer', system: '你是内容线的撰稿。' } });
    expect(first).toMatchObject({ created: false, agent: { version: 2, system: '你是内容线的撰稿。' } });
    expect(first.agent.name).toBe('撰稿'); // 省略的字段不动
    const same = await c.agentsSave({ agent: { id: 'writer', system: '你是内容线的撰稿。' } });
    expect(same.agent.version).toBe(2);
    expect((await c.agentsVersions({ id: 'writer' })).versions.map(v => v.version)).toEqual([2, 1]);
  });

  it('补丁规则：数组整体替换、metadata 按键合并、limits 整体替换', async () => {
    await c.agentsSave({ agent: { id: 'writer', metadata: { team: 'content' }, limits: { maxCredits: 100, maxRetries: 2 } } });
    const r = await c.agentsSave({ agent: { id: 'writer', skills: [{ id: 'demo-skill', mode: 'auto' }], metadata: { owner: 'ops' }, limits: { maxCredits: 50 } } });
    expect(r.agent).toMatchObject({ skills: [{ id: 'demo-skill', mode: 'auto' }], metadata: { team: 'content', owner: 'ops' }, limits: { maxCredits: 50 } });
  });

  it('带 expectedVersion 防覆盖：期间被别人改过＝409', async () => {
    const current = (await c.agentsGet({ id: 'writer' })).agent.version;
    const stale = await rest(c.agentsSave({ agent: { id: 'writer', system: '基于旧版的修改' }, expectedVersion: 1 }));
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ reason: 'version_conflict', currentVersion: current });
    const fresh = await c.agentsSave({ agent: { id: 'writer', system: '基于最新版的修改' }, expectedVersion: current });
    expect(fresh.agent.version).toBe(current + 1);
  });

  it('归档：幂等；归档后只读；清单标出已归档', async () => {
    expect(await c.agentsArchive({ id: 'ds' })).toEqual({ id: 'ds', archived: true });
    expect(await c.agentsArchive({ id: 'ds' })).toEqual({ id: 'ds', archived: true });
    const r = await rest(c.agentsSave({ agent: { id: 'ds', system: '还想改' } }));
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ reason: 'agent_archived' });
    expect((await c.agentsGet({ id: 'ds' }))).toMatchObject({ archived: true });
    expect((await c.agentsList()).agents.find(a => a.id === 'ds')?.archived).toBe(true);
  });

  it('钉版本解析：取那一版的快照；没有那一版＝404', async () => {
    const v1 = await resolveAgentVersion(db, repoRoot, 'writer', 1);
    expect(v1).toMatchObject({ version: 1, system: '你是撰稿。' });
    await expect(resolveAgentVersion(db, repoRoot, 'writer', 99)).rejects.toThrow('没有第 99 版');
    expect((await resolveAgentVersion(db, repoRoot, 'writer')).version).toBeGreaterThan(1);
  });
});

describe('Agent 库：文件是真相、坏文件', () => {
  it('文件在保存接口之外被改了：加载时自动记新版本，文件里的版本号跟着改', async () => {
    const before = (await c.agentsGet({ id: 'writer' })).agent.version;
    const edited = { ...fileOf('writer'), system: '手改的提示词' };
    writeFileSync(path.join(repoRoot, 'agents', 'writer.json'), JSON.stringify(edited, null, 2));
    const { agent } = await c.agentsGet({ id: 'writer' });
    expect(agent).toMatchObject({ version: before + 1, system: '手改的提示词' });
    expect(fileOf('writer')).toMatchObject({ version: before + 1, system: '手改的提示词' });
    expect((await c.agentsVersions({ id: 'writer' })).versions[0]).toMatchObject({ version: before + 1 });
  });

  it('坏文件不连累整页：清单把它单列在 broken 里，读它＝400 人话', async () => {
    writeFileSync(path.join(repoRoot, 'agents', 'oops.json'), '{ 不是 JSON');
    const list = await c.agentsList();
    expect(list.broken).toEqual([{ file: 'oops.json', error: expect.stringContaining('不是合法 JSON') }]);
    expect(list.agents.map(a => a.id)).not.toContain('oops');
    const r = await rest(c.agentsGet({ id: 'oops' }));
    expect(r.status).toBe(400);
    writeFileSync(path.join(repoRoot, 'agents', 'oops.json'), JSON.stringify({ ...writer, id: 'someone-else' }));
    expect((await rest(c.agentsGet({ id: 'oops' }))).status).toBe(400);
  });
});

describe('Agent 库：REST 文件合同', () => {
  it('PUT 新建与更新、读、清单、版本历史、归档——与 tRPC 同一份人话', async () => {
    const created = await http('PUT', '/api/agents/patched', { agent: { name: '补丁位', harness: 'pi', mode: 'plan', model: { id: 'glm-5.3-flash' } } });
    expect(created.status, JSON.stringify(created.json)).toBe(200);
    expect(created.json).toMatchObject({ created: true, agent: { id: 'patched', version: 1 } });
    const updated = await http('PUT', '/api/agents/patched', { agent: { system: '新提示词' }, expectedVersion: 1 });
    expect(updated.json).toMatchObject({ created: false, agent: { version: 2, system: '新提示词' } });
    const stale = await http('PUT', '/api/agents/patched', { agent: { system: '旧的' }, expectedVersion: 1 });
    expect(stale.status).toBe(409);
    expect(stale.json.reason).toBe('version_conflict');
    expect((await http('GET', '/api/agents/patched')).json.agent.version).toBe(2);
    expect((await http('GET', '/api/agents')).json.agents.map((a: AgentSummary) => a.id)).toContain('patched');
    expect((await http('GET', '/api/agents/patched/versions')).json.versions.map((v: { version: number }) => v.version)).toEqual([2, 1]);
    expect((await http('POST', '/api/agents/patched/archive')).json).toEqual({ id: 'patched', archived: true });
    const bad = await http('PUT', '/api/agents/Nope', { agent: { name: 'x', harness: 'pi', mode: 'auto', model: { id: 'glm-5.4' } } });
    expect(bad.status).toBe(400);
    expect((await http('GET', '/api/agents/nobody')).status).toBe(404);
  });
});

describe('归档拦截：引用了已归档 Agent 的流程不能提单', () => {
  it('提单被拦下并点名已归档的 Agent', async () => {
    mkdirSync(path.join(repoRoot, 'workflows'), { recursive: true });
    const doc = {
      name: 'arch-line', nodes: [
        { name: '进件', type: 'hardesk.station.intake', typeVersion: 1, position: [0, 0], parameters: {} },
        { name: '写手', type: 'hardesk.station.agent', typeVersion: 1, position: [240, 0], parameters: { agent: { type: 'agent', id: 'ds' }, instruction: '写一句', delivers: [{ name: '稿', kind: 'doc' }] } },
        { name: '完成', type: 'hardesk.station.done', typeVersion: 1, position: [480, 0], parameters: {} },
      ],
      connections: { 进件: { main: [[{ node: '写手', type: 'main', index: 0 }]] }, 写手: { main: [[{ node: '完成', type: 'main', index: 0 }]] } },
    };
    writeFileSync(path.join(repoRoot, 'workflows', 'arch-line.json'), JSON.stringify(doc, null, 2));
    const r = await rest(c.fileTask({ title: '试提单', acceptanceCriteria: '一条', workflow: 'arch-line' }));
    expect(r.status).toBe(400);
    expect((await r.json()).error).toContain('引用的 Agent「ds」已归档');
  });
});

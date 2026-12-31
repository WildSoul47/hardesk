// 用前验证 × 引擎（2026-12-21 丙档，规格 06「凭据库」）：节点引用了 MCP 服务器时，开跑前先过 verifyMcpBeforeRun——
// 不过就不开跑，按「流程或引用出了问题」停下等人（blocked → flow_broken）。mcp.ts 的探测本身在 mcp-oauth.test.ts；
// 这里把 mcp.ts 的两个口换成假的，只验引擎接得对不对。
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb } from '../db.js';
import { createTask, realAdapter } from '../engine.js';
import type { WorkflowNode } from '../workflow.js';
import { verifyMcpBeforeRun, type McpRun } from '../mcp.js';
import { makeRoles, type RoleRunnerSet } from '../harness/roles.js';
import { shutdownPool } from '../db/pg.js';
import { writeTestProject } from './project-fixture.js';
import type { AgentDefinition } from '../../shared/schemas/agentDef.js';

// 登记表那一路换成一个空的 McpRun：并装（self-tools.ts 的 mergeRuns）要的是真的一份运行句柄，不是 undefined
vi.mock('../mcp.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../mcp.js')>();
  return { ...actual, verifyMcpBeforeRun: vi.fn(), openMcpRun: vi.fn(async (): Promise<McpRun> => ({ tools: [], call: async () => { throw new Error('not_granted'); } })) };
});

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

const dirs: string[] = [];
afterEach(() => { vi.mocked(verifyMcpBeforeRun).mockReset(); });
afterAll(async () => { await shutdownPool(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const git = (args: string[], cwd: string) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

async function project() {
  const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-mcp-prerun-'));
  dirs.push(repo);
  git(['init', '-b', 'master'], repo);
  git(['config', 'user.email', 't@t'], repo);
  git(['config', 'user.name', 't'], repo);
  git(['config', 'core.autocrlf', 'false'], repo);
  writeTestProject(repo);
  writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git(['add', '-A'], repo);
  git(['commit', '-m', 'base'], repo);
  const db = await openDb(':memory:');
  return { repo, cfg: { repoRoot: repo, baseBranch: 'master', checks: [] }, db };
}

const agentWithMcp = (server: string) => ({
  id: 'worker', version: 1, name: '干活的', description: '', metadata: {}, harness: 'pi', mode: 'ask', system: '',
  model: { id: 'glm-5.4' }, tools: [{ type: 'mcp', server, configs: [] }], skills: [], memory: [], limits: {},
}) as unknown as AgentDefinition;
const agentNoMcp = { ...agentWithMcp('audit'), tools: [] } as AgentDefinition;
const nodeOf = (): WorkflowNode => ({ name: '甲', type: 'hardesk.station.agent', typeVersion: 1, position: [0, 0],
  parameters: { instruction: '做', delivers: [{ name: '稿', kind: 'doc' }], agent: { type: 'inline', name: '甲', model: { id: 'glm-5.4' }, harness: 'pi', mode: 'ask' } } });

async function run(repo: string, cfg: { repoRoot: string; baseBranch: string; checks: never[] }, db: Awaited<ReturnType<typeof openDb>>, agent: AgentDefinition) {
  const t = await createTask(db, '一件事', '做完', 'p');
  let ran = 0;
  const roles = makeRoles({ pi: async () => { ran += 1; return { text: '```hardesk-deliver\n{"summary":"好了","artifacts":[{"name":"稿","content":"正文"}]}\n```', usage: { input: 1, output: 1 } }; } }, 'pi');
  const result = await realAdapter({ db, cfg, roles }).runAgentNode!({
    taskId: t.id, title: '一件事', acceptanceCriteria: '做完', workflow: 'p', outlets: ['完成'], node: nodeOf(),
    inputs: [], rework: null, humanNotes: [], previous: [], reminder: null, grantedTool: null, toolResults: [],
  }, agent);
  return { result, ran: () => ran };
}

describe('MCP 用前验证：引用了 MCP 的节点开跑前先过一道', () => {
  it('验证没过：执行器一步都不跑、MCP 会话也不开；带回 blocked 与人话原因', async () => {
    const { repo, cfg, db } = await project();
    vi.mocked(verifyMcpBeforeRun).mockResolvedValue({ ok: false, problems: ['MCP「audit」用前验证没过：连接被拒（HTTP 401）——重新授权后再试'] });
    const r = await run(repo, cfg, db, agentWithMcp('audit'));
    expect(verifyMcpBeforeRun).toHaveBeenCalledWith(db, ['audit']);
    expect(r.ran()).toBe(0);
    expect(r.result.outcome).toEqual({ kind: 'blocked', reason: 'MCP「audit」用前验证没过：连接被拒（HTTP 401）——重新授权后再试' });
  });

  it('验证过了才开跑；没引用 MCP 的节点不验', async () => {
    const { repo, cfg, db } = await project();
    vi.mocked(verifyMcpBeforeRun).mockResolvedValue({ ok: true });
    const ok = await run(repo, cfg, db, agentWithMcp('audit'));
    expect(ok.ran()).toBe(1);
    expect(ok.result.outcome.kind).toBe('deliver');
    vi.mocked(verifyMcpBeforeRun).mockClear();
    const plain = await run(repo, cfg, db, agentNoMcp);
    expect(plain.ran()).toBe(1);
    expect(verifyMcpBeforeRun).not.toHaveBeenCalled();
  });
});

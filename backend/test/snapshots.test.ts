// 冻结快照（2026-12-21 乙档，规格 05「冻结快照」）：提单那一刻按节点把 Agent 定义与技能版本定下来；
// 之后库里的 Agent 改版、归档、技能升级，在跑的任务用的仍是提单那一刻的那份。真适配器＋假执行器，不跑真 Pi。
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb, getTask, listEvents } from '../db.js';
import { createTask, engineTick, realAdapter, type TickPolicy } from '../engine.js';
import { snapshotOf, snapshotWorkflowAgents } from '../snapshots.js';
import { archiveLibraryAgent, saveLibraryAgent } from '../agents-library.js';
import { makeRoles } from '../harness/roles.js';
import { shutdownPool } from '../db/pg.js';
import { writeTestProject } from './project-fixture.js';
import type { WorkflowDoc } from '../workflow.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
afterAll(async () => { await shutdownPool(); });

const git = (args: string[], cwd: string) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const writeSkill = (repo: string, version: string, body: string) => {
  mkdirSync(path.join(repo, 'SKILLS', 'demo-skill'), { recursive: true });
  writeFileSync(path.join(repo, 'SKILLS', 'demo-skill', 'SKILL.md'), `---\nname: demo\ndescription: 演示技能\nversion: ${version}\n---\n# demo\n${body}\n`);
};

async function project() {
  const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-snapshots-'));
  dirs.push(repo);
  git(['init', '-b', 'master'], repo);
  git(['config', 'user.email', 't@t'], repo);
  git(['config', 'user.name', 't'], repo);
  git(['config', 'core.autocrlf', 'false'], repo);
  writeTestProject(repo);
  writeSkill(repo, '1', '第一版的做法');
  const wf: WorkflowDoc = {
    name: 'p',
    nodes: [
      { name: '进件', type: 'hardesk.station.intake', typeVersion: 1, position: [0, 0], parameters: {} },
      { name: '甲', type: 'hardesk.station.agent', typeVersion: 1, position: [320, 0], parameters: {
        instruction: '做', delivers: [{ name: '稿', kind: 'doc' }], agent: { type: 'agent', id: 'writer' } } },
      { name: '完成', type: 'hardesk.station.done', typeVersion: 1, position: [640, 0], parameters: {} },
    ],
    connections: { 进件: { main: [[{ node: '甲', type: 'main', index: 0 }]] }, 甲: { main: [[{ node: '完成', type: 'main', index: 0 }]] } },
  };
  mkdirSync(path.join(repo, 'workflows'));
  writeFileSync(path.join(repo, 'workflows', 'p.json'), JSON.stringify(wf));
  git(['add', '-A'], repo);
  git(['commit', '-m', 'base'], repo);
  const db = await openDb(':memory:');
  const cfg = { repoRoot: repo, baseBranch: 'master', checks: [] };
  return { repo, cfg, db, wf };
}

const noAuto: TickPolicy = { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 1 };
const saveWriter = (repoRoot: string, db: Awaited<ReturnType<typeof openDb>>, system: string, expectedVersion?: number) => saveLibraryAgent({
  repoRoot, db, actor: 't', via: 'test', ...(expectedVersion !== undefined ? { expectedVersion } : {}),
  patch: { id: 'writer', name: '写手', harness: 'pi', mode: 'ask', model: { id: 'glm-5.4' }, tools: [], system, skills: [{ id: 'demo-skill' }] },
});

async function runOnce(repo: string, cfg: { repoRoot: string; baseBranch: string; checks: never[] }, db: Awaited<ReturnType<typeof openDb>>) {
  const prompts: string[] = [];
  const roles = makeRoles({ pi: async (prompt) => { prompts.push(prompt); return { text: '```hardesk-deliver\n{"summary":"好了","artifacts":[{"name":"稿","content":"正文"}]}\n```', usage: { input: 1, output: 1 } }; } }, 'pi');
  const r = await engineTick(db, realAdapter({ db, cfg, roles }), noAuto, { repoRoot: repo });
  return { prompts, log: r.log };
}

describe('冻结快照：提单那一刻定下 Agent 定义与技能版本', () => {
  it('提单时解析：库引用按当时的版本、技能挂载钉到当时的版本', async () => {
    const { repo, db, wf } = await project();
    await saveWriter(repo, db, '第一版人设');
    const { snapshots, problems } = await snapshotWorkflowAgents(db, repo, wf);
    expect(problems).toEqual([]);
    expect(snapshots.甲!.agent).toMatchObject({ id: 'writer', version: 1, system: '第一版人设', skills: [{ id: 'demo-skill', version: '1' }] });
    expect(snapshots.甲!.skills).toEqual([{ id: 'demo-skill', version: '1' }]);
  });

  it('之后库里的 Agent 升到第 2 版并被归档、技能也升了版：在跑的任务用的仍是提单那一刻的那份，归档也不拦它', async () => {
    const { repo, cfg, db, wf } = await project();
    await saveWriter(repo, db, '第一版人设');
    const { snapshots } = await snapshotWorkflowAgents(db, repo, wf);
    const t = await createTask(db, '提单后库变了', '做完', 'p', [], snapshots);
    await saveWriter(repo, db, '第二版人设', 1);
    writeSkill(repo, '2', '第二版的做法');
    await archiveLibraryAgent({ repoRoot: repo, db, id: 'writer', actor: 't', via: 'test' });
    const { prompts, log } = await runOnce(repo, cfg, db);
    expect(log.some(l => l.includes('Agent 节点「甲」已交付'))).toBe(true);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('第一版人设');
    expect(prompts[0]).not.toContain('第二版人设');
    expect(prompts[0]).toContain('第一版的做法');
    expect(prompts[0]).not.toContain('第二版的做法');
    expect((await getTask(db, t.id))?.status).toBe('completed');
  });

  it('没有快照的任务（提单早于本次施工）：照旧现解析——引用的 Agent 已归档就停在「流程坏了」', async () => {
    const { repo, cfg, db } = await project();
    await saveWriter(repo, db, '第一版人设');
    await archiveLibraryAgent({ repoRoot: repo, db, id: 'writer', actor: 't', via: 'test' });
    const t = await createTask(db, '没有快照的老任务', '做完', 'p');
    expect(snapshotOf(t, '甲')).toBeNull();
    const { prompts } = await runOnce(repo, cfg, db);
    expect(prompts).toEqual([]); // 执行器一步都没跑
    expect((await getTask(db, t.id))?.status).toBe('awaiting_human');
    expect((await listEvents(db, t.id, 'hold')).at(-1)?.payload).toMatchObject({ kind: 'flow_broken', station: '甲' });
  });

  it('解析不了的节点点名（引用不在库里），提单被拦下', async () => {
    const { repo, db, wf } = await project();
    const { snapshots, problems } = await snapshotWorkflowAgents(db, repo, wf);
    expect(Object.keys(snapshots)).toEqual([]);
    expect(problems).toEqual([expect.stringMatching(/^nodes（甲）的 Agent：.*writer/)]);
  });
});

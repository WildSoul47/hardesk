// tRPC 看板与查询面（批 2 从 router.ts 拆出；21 个 procedure，名字与行为逐字保留）。
// 批 2 的两处语义合并：ports 走 3 秒机器级快照缓存；projects 对管理员返回全量 registry（与 REST GET /api/projects 同语义）。
import { t, bad, type TrpcCore } from '../base.js';
import { projectOnly, byIdInput } from '../schemas/common.js';
import { boardInput, knowledgeInput, gitgraphInput, briefsInput, workflowInput, artifactIdInput } from '../schemas/board.js';
import {
  listAgents, listProposals, proposerStatus, listBriefs, openUrgentBriefs, listEvents, listArtifacts, getArtifact,
} from '../../db.js';
import { listWorkflowFiles, loadWorkflowForCanvas, latestDecomposeDraft } from '../../engine.js';
import { boardJson, statsJson, digestJson, buildGitGraph, fullId, creditsOf, portsSnapshot } from '../../serve.js';
import { loadSkills, normalizeBindings } from '../../skills.js';
import { parseKnowledge, searchKnowledge } from '../../knowledge.js';
import { edgeKindsOf, type WorkflowDoc } from '../../workflow.js';
import { latestHrProposals } from '../../hr.js';
import { classifyPort } from '../../ports.js';
import type { WorkspaceEntry } from '../../workspace.js';

export function boardProcedures(core: TrpcCore) {
  const { open, deps } = core;
  return {
    // —— 查询面（21）————————————————————————————————————
    board: t.procedure
      .input(boardInput)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        return boardJson(proj.db, input.archived ?? false);
      }),
    agents: t.procedure
      .input(projectOnly)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        return listAgents(proj.db);
      }),
    legion: t.procedure
      .input(projectOnly)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        return { cards: await listAgents(proj.db), ...(proj.legion ?? { relations: [], defaultsApplied: true, warnings: ['未解析'] }) };
      }),
    stats: t.procedure
      .input(projectOnly)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        return statsJson(proj.db, proj.policy, proj.cfg);
      }),
    digest: t.procedure
      .input(projectOnly)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        return digestJson(proj.db, proj.policy?.pm);
      }),
    proposals: t.procedure
      .input(projectOnly)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        return { entries: await listProposals(proj.db, 50) };
      }),
    proposer: t.procedure
      .input(projectOnly)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        return proposerStatus(proj.db);
      }),
    knowledge: t.procedure
      .input(knowledgeInput)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        const entries = parseKnowledge(proj.cfg.repoRoot);
        return { entries: input.q ? searchKnowledge(entries, input.q) : entries };
      }),
    gitgraph: t.procedure
      .input(gitgraphInput)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        const limit = Math.min(Math.max(input.limit ?? 200, 10), 2000);
        try {
          return await buildGitGraph(proj.cfg.repoRoot, proj.db, limit);
        } catch (err) {
          bad(`git 拓扑读取失败：${String((err as Error).message)}`);
        }
      }),
    briefs: t.procedure
      .input(briefsInput)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        return { entries: await listBriefs(proj.db, { status: input.status ?? 'open' }), openUrgent: await openUrgentBriefs(proj.db) };
      }),
    workflows: t.procedure
      .input(projectOnly)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        return { workflows: listWorkflowFiles(proj.cfg.repoRoot, { includeBroken: true }), default: 'dev' }; // 画布要看得见坏流程才修得了
      }),
    workflow: t.procedure
      .input(workflowInput)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        const wfName = (input.name ?? 'dev').replace(/\.json$/, '').replace(/[^-\w\u4e00-\u9fa5]/g, ''); // Slice 3a：多管线按名取，缺省 dev 兼容旧路径
        // 与 REST GET /api/workflow 同源（2026-12-04 起共用 loadWorkflowForCanvas）：不合法但画得出来的也返回＋issues
        let loaded: { doc: WorkflowDoc; issues: string[] };
        try { loaded = loadWorkflowForCanvas(proj.cfg.repoRoot, wfName); } catch (err) { bad(String((err as Error).message)); }
        const { doc, issues } = loaded;
        const cards = await listAgents(proj.db);
        const nodes = doc.nodes.map(n => ({
          ...n,
          // 工位挂卡联表：parameters.card（slug）→ 当前卡配置
          ...(n.parameters && typeof (n.parameters as any).card === 'string'
            ? { resolvedCard: cards.find(cl => cl.slug === (n.parameters as any).card) ?? null }
            : {}),
        }));
        return { ...doc, nodes, edgeKinds: edgeKindsOf(doc), ...(issues.length ? { issues } : {}) }; // 出口类型表后端派生，与 REST GET /api/workflow 同款
      }),
    skills: t.procedure
      .input(projectOnly)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        const skills = loadSkills(proj.cfg.repoRoot);
        const cards = await listAgents(proj.db);
        const byId = new Map(skills.map(s => [s.identifier, s]));
        const bindings = cards.flatMap(card => normalizeBindings(card.skills).map(b => ({ card: card.slug, ...b })));
        return {
          skills: skills.map(s => ({ identifier: s.identifier, name: s.name, description: s.description, resources: s.resources })),
          bindings,
          pool: [...new Set(bindings.filter(b => b.mode !== 'disabled').map(b => b.identifier))].filter(id => byId.has(id)),
        };
      }),
    opsInsights: t.procedure
      .input(projectOnly)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        // 成本对比（Slice 3.5）：stage×模型 聚合，credit 口径优先（÷1.5 zcode 加成/÷1.0 pi）
        const mult = (har: string | null) => (har === 'pi' ? 1 : 1.5);
        const rows = (await proj.db.sql`
          SELECT stage, model_ref, harness, COUNT(*)::int n,
                 COALESCE(SUM(input_tokens),0)::float i, COALESCE(SUM(output_tokens),0)::float o,
                 AVG(duration_ms)::float avg_ms, AVG(ok)::float ok_rate, AVG(score)::float avg_score
          FROM operations GROUP BY stage, model_ref, harness ORDER BY (COALESCE(SUM(input_tokens),0) + COALESCE(SUM(output_tokens),0)) DESC`) as unknown as any[];
        const workflowOf = (await proj.db.sql`SELECT workflow, COUNT(*)::int c FROM tasks WHERE workflow IS NOT NULL GROUP BY workflow`) as unknown as any[];
        return {
          rows: rows.map(r => ({
            stage: r.stage,
            model: r.model_ref ?? (r.harness === 'zcode' || r.harness === null ? 'zcode 代理轨' : r.harness),
            harness: r.harness ?? 'zcode',
            n: r.n,
            inTokens: r.i, outTokens: r.o,
            credits: Math.ceil((r.i + r.o) / mult(r.harness)),
            avgMs: r.avg_ms === null ? null : Math.round(r.avg_ms),
            okRate: r.ok_rate === null ? null : Math.round(r.ok_rate * 100) / 100,
            avgScore: r.avg_score === null ? null : Math.round(r.avg_score * 100) / 100,
          })),
          byWorkflow: workflowOf,
          creditsTotal: await creditsOf(proj.db),
        };
      }),
    /** 端口视图=管理权（批 7）：机器级视图（全部监听/占用/禁区），跨项目泄漏面——不随业务读放行。
     *  批 2 语义合并：机器级原始数据（ledger + listeners）走 3 秒快照缓存（与 REST 全局 /api/ports 同思路），
     *  分类按当前项目 repoRoot 现算。 */
    ports: t.procedure
      .input(projectOnly)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        const { ledger, listeners } = portsSnapshot();
        const pctx = { repoRoot: proj.cfg.repoRoot, claims: ledger.claims, forbidden: ledger.forbidden };
        return {
          listeners: listeners.map(l => ({ ...l, ...classifyPort(l, pctx) })),
          claims: ledger.claims,
          forbidden: ledger.forbidden,
          ...(ledger.warning ? { warning: ledger.warning } : {}),
        };
      }),
    hrProposals: t.procedure
      .input(projectOnly)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        return { entries: await latestHrProposals(proj.db) };
      }),
    decompose: t.procedure
      .input(byIdInput)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        const id = await fullId(proj.db, input.id);
        if (!id) bad(`找不到任务 ${input.id}`);
        const task = ((await proj.db.sql`SELECT id, title, status FROM tasks WHERE id = ${id}`) as unknown as { id: string; title: string; status: string }[])[0];
        return { task, draft: await latestDecomposeDraft(proj.db, id) };
      }),
    events: t.procedure
      .input(byIdInput)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        const id = await fullId(proj.db, input.id);
        if (!id) bad('找不到任务');
        return listEvents(proj.db, id);
      }),
    /** 产物清单（手搭管线）：不带正文；正文走 artifact。镜像 REST GET /tasks/:id/artifacts */
    artifacts: t.procedure
      .input(byIdInput)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        const id = await fullId(proj.db, input.id);
        if (!id) bad('找不到任务');
        return { artifacts: await listArtifacts(proj.db, id) };
      }),
    artifact: t.procedure
      .input(artifactIdInput)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        const art = await getArtifact(proj.db, input.id);
        if (!art) bad('找不到产物');
        return art;
      }),
    /** 多项目清单（镜像 GET /api/projects；单仓=空数组——前端据长度切项目切换器显隐）。
     *  批 2 语义合并：管理员=全量 registry（成员管理用）；成员/审批员=只回有角色的项目；匿名=空清单。 */
    projects: t.procedure.query(async ({ ctx }) => {
      const v = ctx.viewer;
      if (!deps.multi || !v) return [];
      if (v.isAdmin) return deps.registry;
      const withRights = await Promise.all(deps.registry.map(async e => {
        const pcx = deps.projects.get(e.name);
        return pcx && await deps.identity.role(v.id, pcx.db.schema) ? e : null;
      }));
      return withRights.filter((e): e is WorkspaceEntry => e !== null);
    }),
  };
}

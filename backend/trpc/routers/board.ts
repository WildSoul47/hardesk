// tRPC 看板与查询面（批 2 从 router.ts 拆出）。
// 批 2 的两处语义合并：ports 走 3 秒机器级快照缓存；projects 对管理员返回全量 registry（原 REST GET /api/projects 同语义）。
// 批 5（2026-12-19）REST 收口后，这里是看板与查询面的唯一实现。
// 2026-12-21：agents(卡表)/proposals/proposer/hrProposals/decompose 随老开发线退役；
// legion 改读 Agent 库（agents/*.json 清单 + relations.json 关系）。
import { t, bad, contract, contractSync, type TrpcCore } from '../base.js';
import { projectOnly, byIdInput } from '../../../shared/schemas/common.js';
import { boardInput, knowledgeInput, gitgraphInput, briefsInput, workflowInput, artifactIdInput } from '../../../shared/schemas/board.js';
import { relationsSaveInput } from '../../../shared/schemas/relations.js';
import { asc, desc, isNotNull, sql } from 'drizzle-orm';
import {
  listBriefs, openUrgentBriefs, listEvents, listArtifacts, getArtifact,
} from '../../db.js';
import { boardJson, statsJson, digestJson, buildGitGraph, fullId, creditsOf, portsSnapshot } from '../../serve.js';
import { listWorkflowView, readWorkflowView } from '../../workflow-files.js';
import { loadSkills, retireSkill, snapshotSkillVersions, uploadSkillVersion } from '../../skills.js';
import { skillRetireInput, skillVersionUploadInput } from '../../../shared/schemas/skills.js';
import { parseKnowledge, searchKnowledge } from '../../knowledge.js';
import { classifyPort } from '../../ports.js';
import { readRelationsFile, writeRelationsFile, legalEndpointsOf, parseRelations } from '../../relations.js';
import { listLibraryAgents } from '../../agents-library.js';
import { resolveCfg } from '../../config.js';
import { refreshConfigTarget } from '../../config-write.js';
import { ContractError } from '../../contract-error.js';
import type { WorkspaceEntry } from '../../workspace.js';

export function boardProcedures(core: TrpcCore) {
  const { open, deps } = core;
  return {
    // —— 查询面 ————————————————————————————————————
    board: t.procedure
      .input(boardInput)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        return boardJson(proj.db, input.archived ?? false);
      }),
    /** 军团阵容（2026-12-21 改读 Agent 库）：agents=库清单（坏文件单列 broken），relations=项目根 relations.json
     *  解析后的关系（缺文件=空），warnings=坏库文件等告警。 */
    legion: t.procedure
      .input(projectOnly)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        return contract(async () => {
          const library = await listLibraryAgents(proj.cfg.repoRoot, proj.db);
          const { ids, warnings } = await legalEndpointsOf(proj.cfg.repoRoot, proj.db);
          const { relations } = parseRelations(readRelationsFile(proj.cfg.repoRoot), ids, warnings);
          return { agents: library.agents, broken: library.broken, relations, warnings };
        });
      }),
    /** 军团关系读写（2026-12-20 项目化）：relations.json 在项目根，读=管理权（与 hardesk.json 的 config 同级卡），
     *  写走 writeRelationsFile 产道（备份 → 写 → 全链校验 → 失败回滚），过了就就地刷新 ctx（画布叠加重拉即生效）。 */
    relations: t.procedure
      .input(projectOnly)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        return contractSync(() => ({ relations: readRelationsFile(proj.cfg.repoRoot) ?? [] }));
      }),
    relationsSave: t.procedure
      .input(relationsSaveInput)
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        return contract(async () => {
          let legion: Awaited<ReturnType<typeof writeRelationsFile>>;
          try {
            legion = await writeRelationsFile({ repoRoot: proj.cfg.repoRoot, db: proj.db, next: input.relations });
          } catch (err) {
            // 与 saveHardeskConfig 同款人话前缀（writeRelationsFile 已回滚）：400 随回包走
            throw new ContractError(400, `关系校验未过，已回滚未落盘：${String((err as Error).message)}`);
          }
          // 写后全链（与 putConfig 同一道 resolveCfg 闸），过了就就地刷新 ctx——legion 叠加图下一次拉取即生效
          refreshConfigTarget(proj, await resolveCfg(proj.cfg.repoRoot));
          return { saved: true as const, relations: legion.relations, warnings: legion.warnings };
        });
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
        return digestJson(proj.db);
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
        return listWorkflowView(proj.cfg.repoRoot); // 画布要看得见坏流程才修得了
      }),
    /** 校验读取（与 REST GET /workflow 同走 readWorkflowView）：不合法但画得出来的也返回＋issues */
    workflow: t.procedure
      .input(workflowInput)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        return contract(() => readWorkflowView(proj.cfg.repoRoot, proj.db, input.name));
      }),
    /** 技能库清单（2026-12-21 甲档加版本）：每个技能带现版本 + 已记录的快照版本；首见录快照（幂等），
     *  快照与文件不一致的告警随 warnings 回（界面如实展示）。读=项目 read；写（上传/摘牌）单独的 mutation=manage。 */
    skills: t.procedure
      .input(projectOnly)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        const warnings: string[] = [];
        const skills = loadSkills(proj.cfg.repoRoot, { warn: m => warnings.push(m) });
        await snapshotSkillVersions(proj.db, skills, { warn: m => warnings.push(m) });
        const sv = proj.db.t.skill_versions;
        const rows = await proj.db.d.select({ skill_id: sv.skill_id, version: sv.version }).from(sv).orderBy(asc(sv.id));
        const recorded = new Map<string, string[]>();
        for (const r of rows) recorded.set(r.skill_id, [...(recorded.get(r.skill_id) ?? []), r.version]);
        return {
          skills: skills.map(s => ({ identifier: s.identifier, name: s.name, description: s.description, resources: s.resources, version: s.version, versions: recorded.get(s.identifier) ?? [] })),
          bindings: [],
          pool: skills.map(s => s.identifier),
          warnings,
        };
      }),
    /** 上传新版本（设置页技能库）：整份 SKILL.md 落盘 + 录快照。版本以文件 frontmatter 为准，缺省 '1'。权限=manage。 */
    skillVersionUpload: t.procedure
      .input(skillVersionUploadInput)
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        return contract(async () => {
          const saved = await uploadSkillVersion(proj.cfg.repoRoot, proj.db, input.identifier, input.content, input.version);
          return { ...saved };
        });
      }),
    /** 摘牌（设置页技能库）：技能目录移出 SKILLS/，快照留存——钉住该技能的 Agent 照常解析。权限=manage。 */
    skillRetire: t.procedure
      .input(skillRetireInput)
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        return contractSync(() => {
          retireSkill(proj.cfg.repoRoot, input.identifier);
          return { retired: input.identifier };
        });
      }),
    opsInsights: t.procedure
      .input(projectOnly)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        // 成本对比（Slice 3.5）：stage×模型 聚合；额度口径 Pi 直连 1 token = 1 credit（旧的 zcode 加成倍率已随 zcode 轨删除）
        const op = proj.db.t.operations;
        const rows = await proj.db.d.select({
          stage: op.stage, model_ref: op.model_ref, harness: op.harness,
          n: sql<number>`count(*)::int`,
          i: sql<number>`coalesce(sum(${op.input_tokens}), 0)::float`, o: sql<number>`coalesce(sum(${op.output_tokens}), 0)::float`,
          avg_ms: sql<number | null>`avg(${op.duration_ms})::float`, ok_rate: sql<number | null>`avg(${op.ok})::float`, avg_score: sql<number | null>`avg(${op.score})::float`,
        }).from(op).groupBy(op.stage, op.model_ref, op.harness)
          .orderBy(desc(sql`(coalesce(sum(${op.input_tokens}), 0) + coalesce(sum(${op.output_tokens}), 0))`)); // 花得多的排前
        const tk = proj.db.t.tasks;
        // WHERE workflow IS NOT NULL 已经滤掉空值；类型上把这个不变量说出来（页面的标签参数只收字符串）
        const workflowOf = (await proj.db.d.select({ workflow: tk.workflow, c: sql<number>`count(*)::int` }).from(tk)
          .where(isNotNull(tk.workflow)).groupBy(tk.workflow)).map(w => ({ workflow: w.workflow as string, c: w.c }));
        return {
          rows: rows.map(r => ({
            stage: r.stage,
            // 没记模型的台账行（很早的存量）拿执行器名占位，别让页面出现空标签
            model: r.model_ref ?? r.harness ?? '—',
            harness: r.harness ?? '—',
            n: r.n,
            inTokens: r.i, outTokens: r.o,
            credits: Math.ceil(r.i + r.o),
            avgMs: r.avg_ms === null ? null : Math.round(r.avg_ms),
            okRate: r.ok_rate === null ? null : Math.round(r.ok_rate * 100) / 100,
            avgScore: r.avg_score === null ? null : Math.round(r.avg_score * 100) / 100,
          })),
          byWorkflow: workflowOf,
          creditsTotal: await creditsOf(proj.db),
        };
      }),
    /** 端口视图=管理权（批 7）：机器级视图（全部监听/占用/禁区），跨项目泄漏面——不随业务读放行。
     *  批 2 语义合并：机器级原始数据（ledger + listeners）走 3 秒快照缓存（原 REST 全局 /api/ports 同思路），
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
    events: t.procedure
      .input(byIdInput)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        const id = await fullId(proj.db, input.id);
        if (!id) bad('找不到任务');
        return listEvents(proj.db, id);
      }),
    /** 产物清单（手搭管线）：不带正文；正文走 artifact。取代已删 REST GET /tasks/:id/artifacts */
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

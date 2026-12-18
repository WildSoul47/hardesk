// hardesk tRPC 数据面（批 4）：React 观察窗换轨的同一真相——每个 procedure 镜像同名 REST 路由体
// （helpers/引擎函数与 serve.ts 同源引用，逻辑零复制防漂移；错误走 TRPCError BAD_REQUEST，消息逐字
// 沿用 REST 人话）。REST 双轨并存（并行期不拆旧轨，表单/文件类请求仍走 REST）。
// 多项目：project 输入选 ProjectCtx——镜像 /api/p/<name> 语义（单仓缺省 default；多仓缺省/未知名报人话）。
// router 由 createHardeskServer 闭包内建（projects Map 活引用——PUT config 就地刷新 ctx 后即时生效）。
//
// 批 7 RBAC（默认拒绝）：ProjectCtx 只能经 open() 取得，每个 procedure 显式声明 AccessAction——
//   read/file/approve=项目域（授权跟 ctx.db.schema 走：请求里的项目名只做 Map 定位，绝不当授权凭据）；
//   manage=实例域（管理面：配置/画布/凭据/探测/端口/回滚/废弃/停机/熔断/HR 裁决/novel 处置）。
//   未登录=401（UNAUTHORIZED）、已登录无权=403（FORBIDDEN）——auth.ts 的 AccessError 直映；
//   权限不足不读业务数据、零副作用（闸在一切业务调用之前）。会话闸先于别名解析：未登录者拿不到
//   「无此项目」之类的别名存在性信息。viewer 由 serve.ts 的 trpcServer createContext 注入
//   （本文件只判动作，不碰 Header/会话解析）；deps.identity=auth.ts 公共契约，REST/tRPC 共用同一判定源。
// 引擎判官坐标签名（批 7）：merge/mergeRetry 引擎函数收尾参 actor {userId, project}（userId=会话稳定
//   用户 ID，project=授权所用 db.schema）；resume/abandon/resolveDecompose/resolveNovel/revert 在本轨
//   调 engine.recordHumanDecision 落 human_decision 审计行——与自动闸区分。
import { initTRPC, TRPCError } from '@trpc/server';
import { z } from 'zod';
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import {
  TaskRow, TERMINAL_STATUSES, listEvents, listAgents, setSetting, insertEvent, insertBrief,
  listBriefs, resolveBrief, openUrgentBriefs, autoResolveBriefs, recordOp,
  listProposals, proposerStatus, proposerPause, proposerResume, listArtifacts, getArtifact,
} from '../db.js';
import { parseIntakeMaterials } from '../db.js';
import {
  mergeAndCloseAsync, retryTaskMerge, transitionTask, resolveSlot, createTask, resolveDecompose, resolveNovel,
  latestDecomposeDraft, syncStation, listWorkflowFiles, loadWorkflowForCanvas, recordHumanDecision, resolveSignoff, resumeTask,
  type DecomposeDraftSubtask, type NovelDisposition,
} from '../engine.js';
import { MergeInProgressError } from '../merge-lock.js';
import { revertMerge } from '../worktree.js';
import { askContextFor } from '../report.js';
import { createHarness, type HarnessAdapter } from '../harness/adapter.js';
import { shouldDowngradeAutoMerge } from '../risk.js';
import { resolveCfg } from '../config.js';
import { writeHardeskConfig } from '../config-write.js';
import { listMcpServers } from '../mcp.js';
import { loadSkills, normalizeBindings, invalidateSkillsCache } from '../skills.js';
import { edgeKindsOf, parseWorkflowDoc, type WorkflowDoc } from '../workflow.js';
import { collectProjectIssues } from '../workflow-project.js';
import { parseKnowledge, searchKnowledge } from '../knowledge.js';
import { stopLoop } from '../loop.js';
import { resolveKey, setKey, deleteKey, maskKey } from '../credentials.js';
import { assembleHrMaterial, hrAnalysisPrompt, recordHrProposal, latestHrProposals, resolveHrProposal, type HrAnalysisResult } from '../hr.js';
import { loadLedger, snapshotListeners, classifyPort } from '../ports.js';
import type { WorkspaceEntry } from '../workspace.js';
import { boardJson, statsJson, digestJson, fullId, creditsOf, buildGitGraph, workflowSaveGuard, type ProjectCtx } from '../serve.js';
import type { ArConfigStore } from '../ar-config.js';
import type { AccessAction, AccessError, Identity, Viewer } from '../auth.js';

/** 人审动作身份（引擎判官留痕）：userId=会话稳定用户 ID；project=授权所用的规范 schema（ctx.db.schema，
 *  与自动闸区分——坐标签名：engine 判官函数收此尾参）。 */
export interface JudgeActor {
  userId: string;
  project: string;
}

/** router 依赖（createHardeskServer 闭包内注入）——projects 是活 Map，PUT config 刷新 ctx 即时可见 */
export interface TrpcDeps {
  projects: Map<string, ProjectCtx>;
  multi: boolean;
  registry: WorkspaceEntry[];
  /** 权限判定唯一源（必填不给缺省——默认拒绝不兜底；REST 轨同款注入） */
  identity: Identity;
  /** AR 三支柱的实例级配置：新建工作流前的就绪闸（与 REST PUT /api/workflow 同源） */
  arConfig: ArConfigStore;
}

/** project 选择输入（所有 procedure 共带）：可选字符串；单仓缺省=default，多仓缺省=人话报错 */
const P = { project: z.string().min(1).optional() } satisfies z.ZodRawShape;

/** 人话 400（镜像 REST badRequest——tRPC 侧 BAD_REQUEST code + 同消息） */
function bad(message: string): never {
  throw new TRPCError({ code: 'BAD_REQUEST', message });
}

/** 错误附加数据（批 1）：随 TRPCError 的 cause 带到客户端，由 errorFormatter 合并进 error.data。
 *  errors=校验类一次回全的逐条人话；reason=机器可读原因（如 ar_not_ready）；problems=结构化问题表。 */
export interface FailData {
  errors?: string[];
  reason?: string;
  problems?: unknown;
}
export class FailCause extends Error {
  constructor(public readonly payload: FailData) { super('hardesk-fail'); }
}
/** 统一抛错辅助：code 决定 HTTP 状态，data 走 errorFormatter 合并（前端 toApiError 按固定键读） */
export function fail(code: TRPCError['code'], message: string, data?: FailData): never {
  throw new TRPCError({ code, message, cause: data ? new FailCause(data) : undefined });
}

export function buildAppRouter(deps: TrpcDeps) {
  const { projects, multi, registry, identity } = deps;
  const t = initTRPC.context<{ viewer: Viewer | null }>().create({
    errorFormatter({ shape, error }) {
      const extra = error.cause instanceof FailCause ? error.cause.payload : undefined;
      return extra ? { ...shape, data: { ...shape.data, ...extra } } : shape;
    },
  });

  async function requireAccess(viewer: Viewer | null, action: AccessAction, schema?: string): Promise<Viewer> {
    try {
      return await identity.require(viewer, action, schema);
    } catch (err) {
      const status = (err as AccessError | null)?.status;
      if (status === 401 || status === 403) {
        throw new TRPCError({
          code: status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN',
          message: String((err as Error)?.message ?? (status === 401 ? '未登录' : '权限不足')),
        });
      }
      throw err;
    }
  }

  /** 权限闸+项目定位（默认拒绝的唯一正道，取代旧 pick）：每个 procedure 显式声明 AccessAction 才拿得到
   *  ProjectCtx——模块内无旁路（不走 open() 就没有 ctx 可用）。
   *  - 次序铁律：①会话闸先行（require 'session'——未登录 401，先于别名解析，不向匿名探测者泄露
   *    「哪些项目别名存在」）；②别名定位（项目名只做 Map 查找：单仓缺省 default/多仓缺省/未知名人话 400，
   *    与 REST 逐字同）；③动作闸。
   *  - 授权判定只认解析后的 ctx.db.schema（规范 schema，不认显示名/路由别名——改名/换聚合形态授权不漂移）：
   *    read/file/approve 走 require(viewer, action, ctx.db.schema)（项目域：成员/审批人）；
   *    manage 走 require(viewer, 'manage')（实例域：实例管理员）。
   *  - 拒绝：AccessError{status} → UNAUTHORIZED(401)/FORBIDDEN(403) 人话直传；闸先于一切业务读写。 */
  async function open(viewer: Viewer | null, action: AccessAction, project?: string): Promise<{ proj: ProjectCtx; viewer: Viewer }> {
    await requireAccess(viewer, 'session'); // ① 会话闸（纯内存判定，无别名信息外泄）
    if (project === undefined) {
      if (multi) bad('多项目模式：procedure 需带 project 输入（projects 查询看清单）');
      project = 'default';
    }
    const proj = projects.get(project);
    if (!proj) bad(`无此项目 ${project}（projects 查询看清单）`); // ② 别名定位（已登录者的人话 400）
    const who = await requireAccess(viewer, action, action === 'manage' ? undefined : proj.db.schema); // ③ 动作闸
    return { proj, viewer: who };
  }

  /** 判官身份组装（坐标签名：engine 判官函数收此尾参，事件与自动闸区分） */
  const judgeOf = (viewer: Viewer, proj: ProjectCtx): JudgeActor => ({ userId: viewer.id, project: proj.db.schema });

  return t.router({
    // —— 查询面（21）————————————————————————————————————
    board: t.procedure
      .input(z.object({ ...P, archived: z.boolean().optional() }).default({}))
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        return boardJson(proj.db, input.archived ?? false);
      }),
    agents: t.procedure
      .input(z.object({ ...P }).default({}))
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        return listAgents(proj.db);
      }),
    legion: t.procedure
      .input(z.object({ ...P }).default({}))
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        return { cards: await listAgents(proj.db), ...(proj.legion ?? { relations: [], defaultsApplied: true, warnings: ['未解析'] }) };
      }),
    stats: t.procedure
      .input(z.object({ ...P }).default({}))
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        return statsJson(proj.db, proj.policy, proj.cfg);
      }),
    digest: t.procedure
      .input(z.object({ ...P }).default({}))
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        return digestJson(proj.db, proj.policy?.pm);
      }),
    proposals: t.procedure
      .input(z.object({ ...P }).default({}))
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        return { entries: await listProposals(proj.db, 50) };
      }),
    proposer: t.procedure
      .input(z.object({ ...P }).default({}))
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        return proposerStatus(proj.db);
      }),
    knowledge: t.procedure
      .input(z.object({ ...P, q: z.string().optional() }).default({}))
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        const entries = parseKnowledge(proj.cfg.repoRoot);
        return { entries: input.q ? searchKnowledge(entries, input.q) : entries };
      }),
    gitgraph: t.procedure
      .input(z.object({ ...P, limit: z.number().int().optional() }).default({}))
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
      .input(z.object({ ...P, status: z.enum(['open', 'resolved', 'all'], { message: 'status 只认 open/resolved/all' }).optional() }).default({}))
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        return { entries: await listBriefs(proj.db, { status: input.status ?? 'open' }), openUrgent: await openUrgentBriefs(proj.db) };
      }),
    workflows: t.procedure
      .input(z.object({ ...P }).default({}))
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        return { workflows: listWorkflowFiles(proj.cfg.repoRoot, { includeBroken: true }), default: 'dev' }; // 画布要看得见坏流程才修得了
      }),
    workflow: t.procedure
      .input(z.object({ ...P, name: z.string().optional() }).default({}))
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
    /** 配置读取=管理权（批 7）：hardesk.json 含 harnesses 端点/凭据位等敏感设置面，与写入口（putConfig）
     *  同级卡——「配置和敏感设置另行判断管理权」，不随业务读放行。 */
    config: t.procedure
      .input(z.object({ ...P }).default({}))
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        const cfgPath = path.join(proj.cfg.repoRoot, 'hardesk.json');
        try {
          const conf = JSON.parse(readFileSync(cfgPath, 'utf8'));
          return { config: conf, warnings: proj.legion?.warnings ?? [] };
        } catch (err) {
          bad(`hardesk.json 读取/解析失败：${String((err as Error).message)}`);
        }
      }),
    skills: t.procedure
      .input(z.object({ ...P }).default({}))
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
    // Instance-wide administrator query. Accept legacy project input but never resolve it.
    mcp: t.procedure
      .input(z.object({ ...P }).default({}))
      .query(async ({ ctx }) => {
        await requireAccess(ctx.viewer, 'manage');
        try {
          return { servers: await listMcpServers() };
        } catch (err) {
          console.error('[mcp] 未处理异常：', (err as Error)?.name);
          throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'MCP 设置内部错误' });
        }
      }),
    opsInsights: t.procedure
      .input(z.object({ ...P }).default({}))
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
    /** 端口视图=管理权（批 7）：机器级视图（全部监听/占用/禁区），跨项目泄漏面——不随业务读放行。 */
    ports: t.procedure
      .input(z.object({ ...P }).default({}))
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        const ledger = loadLedger();
        const listeners = snapshotListeners();
        const pctx = { repoRoot: proj.cfg.repoRoot, claims: ledger.claims, forbidden: ledger.forbidden };
        return {
          listeners: listeners.map(l => ({ ...l, ...classifyPort(l, pctx) })),
          claims: ledger.claims,
          forbidden: ledger.forbidden,
          ...(ledger.warning ? { warning: ledger.warning } : {}),
        };
      }),
    hrProposals: t.procedure
      .input(z.object({ ...P }).default({}))
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        return { entries: await latestHrProposals(proj.db) };
      }),
    decompose: t.procedure
      .input(z.object({ ...P, id: z.string().min(1) }))
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        const id = await fullId(proj.db, input.id);
        if (!id) bad(`找不到任务 ${input.id}`);
        const task = ((await proj.db.sql`SELECT id, title, status FROM tasks WHERE id = ${id}`) as unknown as { id: string; title: string; status: string }[])[0];
        return { task, draft: await latestDecomposeDraft(proj.db, id) };
      }),
    events: t.procedure
      .input(z.object({ ...P, id: z.string().min(1) }))
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        const id = await fullId(proj.db, input.id);
        if (!id) bad('找不到任务');
        return listEvents(proj.db, id);
      }),
    /** 产物清单（手搭管线）：不带正文；正文走 artifact。镜像 REST GET /tasks/:id/artifacts */
    artifacts: t.procedure
      .input(z.object({ ...P, id: z.string().min(1) }))
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        const id = await fullId(proj.db, input.id);
        if (!id) bad('找不到任务');
        return { artifacts: await listArtifacts(proj.db, id) };
      }),
    artifact: t.procedure
      .input(z.object({ ...P, id: z.number().int().positive() }))
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        const art = await getArtifact(proj.db, input.id);
        if (!art) bad('找不到产物');
        return art;
      }),
    /** 多项目清单（镜像 GET /api/projects；单仓=空数组——前端据长度切项目切换器显隐）。
     *  批 7：业务发现清单按项目权过滤——只回 viewer 有角色（member/approver）的项目；
     *  匿名=空清单；管理侧全量 registry（成员管理用）走管理端入口，与 REST 协同。 */
    projects: t.procedure.query(async ({ ctx }) => {
      const v = ctx.viewer;
      if (!multi || !v) return [];
      const withRights = await Promise.all(registry.map(async e => {
        const pcx = projects.get(e.name);
        return pcx && await identity.role(v.id, pcx.db.schema) ? e : null;
      }));
      return withRights.filter((e): e is WorkspaceEntry => e !== null);
    }),

    // —— 变更面（19+3）————————————————————————————————————
    /** 选卡直接问（M12 泛化）：{q, slug?}——slug 缺省=PM 卡；问谁带谁的上下文。
     *  权限=file（与 REST /ask 同级：花模型钱的成员级动作）。 */
    ask: t.procedure
      .input(z.object({ ...P, q: z.string(), slug: z.string().optional() }))
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'file', input.project);
        const question = input.q.trim();
        if (!question) bad('body 缺 q');
        const slug = (input.slug ?? '').trim() || proj.policy?.pm;
        if (!slug) bad('body 缺 slug 且未声明 PM 卡（hardesk.json 加 { "pm": "<slug>" }）');
        let slot;
        try {
          slot = await resolveSlot(proj.db, slug, proj.cfg.repoRoot); // Slice 2.8：pinned 技能正文+模式档随问注入
        } catch (err) {
          bad(String((err as Error)?.message ?? err));
        }
        const profile = { name: slot.name, role: slot.role, domain: 'general', modelRef: slot.modelRef, ...(slot.systemPrompt ? { systemPrompt: slot.systemPrompt } : {}), ...(slot.harness ? { harness: slot.harness } : {}), ...(slot.thinking ? { thinking: slot.thinking } : {}) };
        const ask = proj.overrides?.ask ?? ((q: Parameters<HarnessAdapter['askCard']>[0]) => proj.roles.askCard(q));
        const t0 = Date.now();
        const r = await ask({ question, context: await askContextFor(proj.db, slug, proj.policy?.workflow), profile });
        if (r.usage) await recordOp(proj.db, null, 'ask', r.usage, { modelRef: slot.modelRef, durationMs: Date.now() - t0, ok: true, summary: question.slice(0, 200) }); // Slice 2.8：ask 也进台账（fake 注入无 usage 则跳过）
        return { answer: r.answer };
      }),
    /** 直进件（M12：tell 管线退役后 web 进件唯一通道）：标题+硬验收标准，人写人负责。权限=file（成员提单）。 */
    fileTask: t.procedure
      .input(z.object({ ...P, title: z.string(), acceptanceCriteria: z.string(), workflow: z.string().optional(), materials: z.array(z.object({ name: z.string(), content: z.string() })).optional() }))
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'file', input.project);
        const title = input.title.trim();
        const acceptanceCriteria = input.acceptanceCriteria.trim();
        if (!title || !acceptanceCriteria) bad('body 缺 title 或 acceptanceCriteria（验收标准必须写硬：可验证、带命令、划边界）');
        // 手搭管线：点名走哪条流程（缺省=老开发线）
        const workflow = (input.workflow ?? '').trim();
        if (workflow && !listWorkflowFiles(proj.cfg.repoRoot).some(w => w.file === workflow)) bad(`流程「${workflow}」不存在或不可用——先在画布上建好并保存`);
        const materials = parseIntakeMaterials(input.materials);
        if (!materials.ok) bad(materials.error);
        const tk = await createTask(proj.db, title.slice(0, 300), acceptanceCriteria.slice(0, 8000), undefined, workflow || null, materials.materials);
        return { filed: tk.id, title: tk.title, workflow: tk.workflow ?? null };
      }),
    /** 签字合并=approve（批 7）：项目审批人签本项目的单（签字权不附带成员管理/凭据/配置权）。 */
    merge: t.procedure
      .input(z.object({ ...P, id: z.string().min(1) }))
      .mutation(async ({ ctx, input }) => {
        const { proj, viewer } = await open(ctx.viewer, 'approve', input.project);
        const id = await fullId(proj.db, input.id);
        if (!id) bad(`找不到任务 ${input.id}`);
        try {
          const { task, mergeCommit } = await mergeAndCloseAsync(proj.db, proj.cfg, id, judgeOf(viewer, proj));
          return { merged: task.id, mergeCommit };
        } catch (err) {
          // 2026-11-13 幂等闸：进行中第二发 CONFLICT（原生映射 HTTP 409，与 REST 轨同义）；其余维持 400 旧契约
          if (err instanceof MergeInProgressError) throw new TRPCError({ code: 'CONFLICT', message: String((err as Error).message ?? err) });
          bad(String((err as Error).message ?? err)); // 守卫人话直传（含 非 awaiting_merge/门禁未绿）
        }
      }),
    /** 重试合并=approve（与 merge 同权——批 7 对齐「原同等权限的恢复和重试合并」）。 */
    mergeRetry: t.procedure
      .input(z.object({ ...P, id: z.string().min(1) }))
      .mutation(async ({ ctx, input }) => {
        // 「重试合并」：合并失败升级单环境处置后重跑（≠ resume 定向重做）——镜像 REST /retry-merge/:id
        const { proj, viewer } = await open(ctx.viewer, 'approve', input.project);
        const id = await fullId(proj.db, input.id);
        if (!id) bad(`找不到任务 ${input.id}`);
        try {
          const { task, mergeCommit } = await retryTaskMerge(proj.db, proj.cfg, id, judgeOf(viewer, proj));
          return { merged: task.id, mergeCommit };
        } catch (err) {
          bad(String((err as Error).message ?? err));
        }
      }),
    /** 打回重做=approve（批 7：恢复动作随审批权）。 */
    resume: t.procedure
      .input(z.object({ ...P, id: z.string().min(1), note: z.string().optional() }))
      .mutation(async ({ ctx, input }) => {
        const { proj, viewer } = await open(ctx.viewer, 'approve', input.project);
        const id = await fullId(proj.db, input.id);
        if (!id) bad(`找不到任务 ${input.id}`);
        try {
          // 「继续」：老开发线的单回施工节点；停在通用节点上的留在原节点（见 resumeTask）
          const task = await resumeTask(proj.db, proj.cfg.repoRoot, id, input.note ?? '', judgeOf(viewer, proj));
          return { resumed: task.id, station: task.station ?? null };
        } catch (err) {
          bad(String((err as Error).message ?? err));
        }
      }),
    /** 人工节点签收=approve（手搭管线）：通过沿通过出口走；打回必填意见。镜像 REST POST /signoff/:id */
    signoff: t.procedure
      .input(z.object({ ...P, id: z.string().min(1), action: z.enum(['approve', 'reject']), note: z.string().optional() }))
      .mutation(async ({ ctx, input }) => {
        const { proj, viewer } = await open(ctx.viewer, 'approve', input.project);
        const id = await fullId(proj.db, input.id);
        if (!id) bad(`找不到任务 ${input.id}`);
        try {
          const r = await resolveSignoff(proj.db, id, input.action, input.note ?? '', proj.cfg.repoRoot, judgeOf(viewer, proj));
          return { task: r.task.id, outcome: r.outcome, station: r.task.station ?? null };
        } catch (err) {
          bad(String((err as Error).message ?? err));
        }
      }),
    /** 回滚合并=manage（批 7）：动 git 历史的高危动作，管理权（不随审批权放行）。 */
    revert: t.procedure
      .input(z.object({ ...P, id: z.string().min(1) }))
      .mutation(async ({ ctx, input }) => {
        const { proj, viewer } = await open(ctx.viewer, 'manage', input.project);
        const id = await fullId(proj.db, input.id);
        if (!id) bad(`找不到任务 ${input.id}`);
        const task = ((await proj.db.sql`SELECT * FROM tasks WHERE id = ${id}`) as unknown as TaskRow[])[0];
        if (!task?.merge_commit) bad(`任务 ${input.id} 无合并记录（未合并或老数据）`);
        try {
          const sha = await revertMerge(proj.cfg, task.merge_commit);
          // 留痕双轨：human_decision 审计行（与判官动词同面）+ transition_note（回滚率 LIKE 统计口径，勿改文案）
          await recordHumanDecision(proj.db, task.id, 'revert', judgeOf(viewer, proj), { sha, mergeCommit: task.merge_commit });
          await insertEvent(proj.db, task.id, 'transition_note', { from: 'merged', to: 'merged', note: `已回滚合并 ${task.merge_commit.slice(0, 12)} → revert ${sha.slice(0, 12)}`, actor: judgeOf(viewer, proj) });
          const merged = ((await proj.db.sql`SELECT COUNT(*)::int AS c FROM tasks WHERE status = 'merged'`) as unknown as { c: number }[])[0].c;
          const reverted = ((await proj.db.sql`SELECT COUNT(*)::int AS c FROM events WHERE kind = 'transition_note' AND payload LIKE '%已回滚合并%'`) as unknown as { c: number }[])[0].c;
          if (shouldDowngradeAutoMerge(merged, reverted)) {
            // Slice 2.8：熔断留数字（镜像 proposerPausedReason）+ urgent 战报（human-waiting 卡自动提案）
            const pct = merged > 0 ? Math.round((reverted / merged) * 100) : 0;
            const why = `回滚率 ${pct}%（已合 ${merged} 单、回滚 ${reverted} 单，阈值 ≥5 单且 ≥20%）`;
            await setSetting(proj.db, 'autoMergeDisabled', '1');
            await setSetting(proj.db, 'autoMergeDisabledReason', why);
            await insertBrief(proj.db, {
              task_id: null, type: 'error', priority: 'urgent', title: `自动档熔断：${why}`,
              summary: '回滚率超阈，自动合并已全转人审。复盘近期回滚单后可 hardesk 配置恢复 autoMerge。',
              source: 'serve',
              actions: ['复盘回滚单 → 观察窗配置页改回 autoMerge'],
            });
          }
          return { reverted: task.id, sha };
        } catch (err) {
          bad(String((err as Error).message ?? err));
        }
      }),
    /** 废单出口（首跑事故修刀 2026-11-10）：任何非终态皆可废弃——待签口毙提案的正确动词。
     *  权限=manage（批 7）：废弃留管理权，不随审批权放行。 */
    abandon: t.procedure
      .input(z.object({ ...P, id: z.string().min(1), note: z.string().optional() }))
      .mutation(async ({ ctx, input }) => {
        const { proj, viewer } = await open(ctx.viewer, 'manage', input.project);
        const id = await fullId(proj.db, input.id);
        if (!id) bad(`找不到任务 ${input.id}`);
        try {
          const note = (input.note ?? '').trim() || '人工废弃';
          await transitionTask(proj.db, id, 'abandoned', note, judgeOf(viewer, proj));
          await autoResolveBriefs(proj.db, id, `任务已废弃（${note.slice(0, 80)}）`);
          return { abandoned: id, note };
        } catch (err) {
          bad(String((err as Error).message ?? err));
        }
      }),
    /** 归档（Slice 2.8 hub archivedAt 对位）：仅终态可归档——做完留档≠废弃。权限=file（成员级簿记，
     *  与 REST 'ack' 同级；不动状态机只做隐显）。 */
    archive: t.procedure
      .input(z.object({ ...P, id: z.string().min(1) }))
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'file', input.project);
        const id = await fullId(proj.db, input.id);
        if (!id) bad(`找不到任务 ${input.id}`);
        const tk = ((await proj.db.sql`SELECT * FROM tasks WHERE id = ${id}`) as unknown as TaskRow[])[0];
        if (!tk) bad(`找不到任务 ${input.id}`);
        if (!TERMINAL_STATUSES.includes(tk.status)) bad(`只允许归档终态任务（当前 ${tk.status}；做完留档用归档，废弃走 abandoned）`);
        const now = new Date().toISOString();
        await proj.db.sql`UPDATE tasks SET archived_at = ${now}, updated_at = ${now} WHERE id = ${id}`;
        await insertEvent(proj.db, id, 'transition_note', { from: tk.status, to: tk.status, note: '归档（板面默认隐）' });
        return { archived: id, archivedAt: now };
      }),
    /** 战报复议（Slice 2.8）：resolve 即闭环（urgent 清零=human-waiting 解除）。权限=file（已知悉/已处理=成员级）。 */
    resolveBrief: t.procedure
      .input(z.object({
        ...P,
        id: z.number().int().nonnegative(),
        action: z.enum(['ack', 'done'], { message: 'action 只认 ack（已知悉）/ done（已处理）' }).default('done'),
        note: z.string().optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'file', input.project);
        try {
          const b = await resolveBrief(proj.db, input.id, input.action, input.note ? input.note.slice(0, 500) : undefined);
          return { brief: b, openUrgent: await openUrgentBriefs(proj.db) };
        } catch (err) {
          bad(String((err as Error).message ?? err));
        }
      }),
    /** 循环整树停（首跑事故修刀）：按 start 落库的 PID 杀穿进程树。权限=manage（批 7：全局停机）。 */
    loopStop: t.procedure
      .input(z.object({ ...P }).default({}))
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        return stopLoop(proj.db);
      }),
    /** 提案器熔断/恢复=manage（批 7：全局档位开关，管理权）。 */
    proposerPause: t.procedure
      .input(z.object({ ...P }).default({}))
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        await proposerPause(proj.db);
        return proposerStatus(proj.db);
      }),
    proposerResume: t.procedure
      .input(z.object({ ...P }).default({}))
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        const base = await proposerResume(proj.db);
        return { ...(await proposerStatus(proj.db)), resetToRound: base };
      }),
    /** Agent HR（Slice 6b）：分析军团→提案→人审。hrAnalyze=file（跑 PM 卡分析，与 REST 'file' 同级）；
     *  裁决应用走下面 hrResolve=manage。 */
    hrAnalyze: t.procedure
      .input(z.object({ ...P }).default({}))
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'file', input.project);
        try {
          const material = await assembleHrMaterial(proj.db, proj.cfg.repoRoot);
          const prompt = hrAnalysisPrompt(material);
          // 用 PM 卡跑 HR 分析（hr 卡如果声明了用自己的卡更好，v1 先用 PM）
          const hrSlug = proj.policy?.pm ?? 'pm';
          const slot = await resolveSlot(proj.db, hrSlug, proj.cfg.repoRoot);
          const r = await proj.roles.askCard({ question: prompt, context: '', profile: { name: slot.name, role: 'hr', domain: 'general', modelRef: slot.modelRef, ...(slot.systemPrompt ? { systemPrompt: slot.systemPrompt } : {}) } });
          const jsonMatch = r.answer.match(/\{[\s\S]*\}/);
          if (jsonMatch) {
            try {
              const parsed = JSON.parse(jsonMatch[0]) as HrAnalysisResult;
              const eventId = await recordHrProposal(proj.db, parsed);
              return { eventId, analysis: parsed.analysis, proposalCount: parsed.proposals.length };
            } catch { /* JSON 解析失败走下面 */ }
          }
          return { eventId: null, analysis: r.answer.slice(0, 2000), proposalCount: 0, raw: true };
        } catch (err) {
          bad(`HR 分析失败：${String((err as Error).message)}`);
        }
      }),
    /** HR 裁决=manage（批 7）：approve 会落 hardesk.json（配置副作用），管理权。 */
    hrResolve: t.procedure
      .input(z.object({
        ...P,
        id: z.number().int().nonnegative(),
        action: z.enum(['approve', 'reject'], { message: 'action 只认 approve/reject' }),
      }))
      .mutation(async ({ ctx, input }) => {
        const { proj, viewer } = await open(ctx.viewer, 'manage', input.project);
        const evId = input.id;
        await resolveHrProposal(proj.db, evId, input.action);
        if (input.action === 'approve') {
          // 找提案→把 proposals 应用到 hardesk.json（走 putConfig 同一校验链）
          const ev = ((await proj.db.sql`SELECT payload FROM events WHERE id = ${evId}`) as unknown as any[])[0];
          if (ev) {
            try {
              const parsed = JSON.parse(ev.payload) as HrAnalysisResult;
              const conf = JSON.parse(readFileSync(path.join(proj.cfg.repoRoot, 'hardesk.json'), 'utf8'));
              for (const prop of parsed.proposals) {
                const idx = (conf.agents ?? []).findIndex((a: any) => a.slug === prop.card.slug);
                if (prop.action === 'create' && idx === -1) {
                  conf.agents.push(prop.card);
                } else if (prop.action === 'modify' && idx >= 0) {
                  conf.agents[idx] = { ...conf.agents[idx], ...prop.card };
                }
              }
              // 写后走 writeHardeskConfig 产道（跟 putConfig 同一闸：校验+回滚+留痕+restartRequired）
              // 批 7：actor=会话稳定用户 ID（HTTP 轨不再兜底 'local'）
              const r = await writeHardeskConfig({ repoRoot: proj.cfg.repoRoot, db: proj.db, next: conf, actor: viewer.id, via: 'hr-approve' });
              proj.cfg = r.resolved.cfg; proj.policy = r.resolved.policy; proj.legion = r.resolved.legion; proj.roles = createHarness(r.resolved.harness, { repoRoot: r.resolved.cfg.repoRoot });
              return { resolved: evId, applied: parsed.proposals.length, restartRequired: r.restartRequired };
            } catch (err2) {
              bad(`提案应用失败（hardesk.json 校验未过或写入错误）：${String((err2 as Error).message)}`);
            }
          }
        }
        return { resolved: evId, applied: 0 };
      }),
    /** 编制面写入口（Slice 1）：hardesk.json 原样回传——共享 writeHardeskConfig 产道
     *  （写后校验+军团卡同步+ctx 就地刷新+events 留痕+restartRequired）。
     *  权限=manage（批 7：工作流/编制/实例设置=管理权，不随签字权附带）；
     *  actor=会话稳定用户 ID（HTTP 轨不再兜底 'local'）。 */
    putConfig: t.procedure
      .input(z.object({ ...P, config: z.record(z.string(), z.unknown()) }))
      .mutation(async ({ ctx, input }) => {
        const { proj, viewer } = await open(ctx.viewer, 'manage', input.project);
        try {
          const r = await writeHardeskConfig({ repoRoot: proj.cfg.repoRoot, db: proj.db, next: input.config, actor: viewer.id, via: 'trpc-config' });
          proj.cfg = r.resolved.cfg; proj.policy = r.resolved.policy; proj.legion = r.resolved.legion; proj.roles = createHarness(r.resolved.harness, { repoRoot: r.resolved.cfg.repoRoot });
          return { saved: true, warnings: r.warnings, restartRequired: r.restartRequired };
        } catch (err) {
          bad(`配置校验未过，已回滚未落盘：${String((err as Error).message)}`);
        }
      }),
    /** 工作流画布写入口（Slice 2.7）：校验→原子落盘（tmp+rename，失败回滚旧档）。权限=manage（批 7）。 */
    putWorkflow: t.procedure
      .input(z.object({ ...P, doc: z.record(z.string(), z.unknown()) }))
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        const body = input.doc;
        const dir = path.join(proj.cfg.repoRoot, 'workflows');
        const wfName = (String(body?.name ?? 'dev')).replace(/\.json$/, '').replace(/[^-\w\u4e00-\u9fa5]/g, ''); // 文件名=doc.name（Slice 3a 起多管线）
        // 新建工作流的就绪闸（与 REST PUT /api/workflow 同源）：目标文件还不存在=新建，AR 三支柱没就绪就拒绝；覆盖已有文件不拦。
        if (!existsSync(path.join(dir, `${wfName}.json`))) {
          const readiness = await deps.arConfig.readiness();
          if (!readiness.ready) throw new TRPCError({ code: 'CONFLICT', message: `AR 三支柱未就绪：${readiness.problems.map(p => p.text).join('；')}` });
        }
        let doc: WorkflowDoc;
        try {
          doc = parseWorkflowDoc(body); // 合同校验（结构+引用完整）——不过=人话 400，文件零接触
        } catch (err) {
          bad(String((err as Error).message));
        }
        const projectIssues = await collectProjectIssues(proj.cfg.repoRoot, doc); // 项目级检查：模型/技能/MCP/命令要真的有（与 REST PUT 同源）
        if (projectIssues.length) bad(projectIssues.join('；'));
        // 批 D 保存守卫（与 REST 同源 serve.ts）：在途单停着的工位不许被这次保存删掉/改名
        const breaks = await workflowSaveGuard(proj.db, proj.cfg.repoRoot, wfName, doc);
        if (breaks.length) bad(breaks.join('；'));
        const wp = path.join(dir, `${wfName}.json`);
        let backup: string | null = null;
        try { backup = existsSync(wp) ? readFileSync(wp, 'utf8') : null; } catch { /* 首建无旧档 */ }
        try {
          mkdirSync(dir, { recursive: true });
          const tmp = wp + '.tmp';
          writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
          renameSync(tmp, wp);
          return { saved: true, name: doc.name, nodes: doc.nodes.length };
        } catch (err) {
          if (backup !== null) writeFileSync(wp, backup, 'utf8');
          bad(`落盘失败已回滚：${String((err as Error).message)}`);
        }
      }),
    /** 拆解裁决（两段化第二段）：approve/reject + 可选改稿；放行→本地建子单（Plane 回灌轨已随桥退役）。
     *  权限=approve（批 7：裁决拆解=项目审批人）。 */
    resolveDecompose: t.procedure
      .input(z.object({
        ...P,
        id: z.string().min(1),
        action: z.enum(['approve', 'reject'], { message: "body 缺 action（'approve' | 'reject'）" }),
        subtasks: z.array(z.object({ title: z.string(), acceptanceCriteria: z.string() })).optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        const { proj, viewer } = await open(ctx.viewer, 'approve', input.project);
        const id = await fullId(proj.db, input.id);
        if (!id) bad(`找不到任务 ${input.id}`);
        let subtasks: DecomposeDraftSubtask[] | undefined;
        if (input.subtasks) {
          subtasks = input.subtasks.map(st => ({ title: st.title, acceptanceCriteria: st.acceptanceCriteria }));
        }
        try {
          return await resolveDecompose(proj.db, id, input.action, subtasks, proj.cfg.repoRoot, judgeOf(viewer, proj));
        } catch (err) {
          bad(String((err as Error).message ?? err));
        }
      }),
    /** 阵列分诊 novel 人审处置（2026-11-17）：强行路由（带 workflow）/起草新阵列/废弃。
     *  权限=manage（批 7 保守）：route 换管线/discard 废损/assemble 立编排官单——三处置皆有配置面副作用
     *  或损益不可逆，不随单一「审批」权放行（无同级化正当性时从严）。 */
    resolveNovel: t.procedure
      .input(z.object({
        ...P,
        id: z.string().min(1),
        kind: z.enum(['route', 'assemble', 'discard'], { message: "body 缺 kind（'route'（带 workflow）| 'assemble' | 'discard'）" }),
        workflow: z.string().optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        const { proj, viewer } = await open(ctx.viewer, 'manage', input.project);
        const id = await fullId(proj.db, input.id);
        if (!id) bad(`找不到任务 ${input.id}`);
        const disposition: NovelDisposition = input.kind === 'route'
          ? { kind: 'route', workflow: (input.workflow ?? '').trim() || bad("kind='route' 需带 workflow（清单内管线名）") }
          : { kind: input.kind };
        try {
          return await resolveNovel(proj.db, id, disposition, proj.cfg.repoRoot, judgeOf(viewer, proj));
        } catch (err) {
          bad(String((err as Error).message ?? err));
        }
      }),
    /** harness 探测（Slice 7）：验证 provider 连通性——只读 /models 请求；表单值优先（先测后存）。
     *  权限=manage（批 7：凭据邻接面）。凭据安全铁律：已存 key 只发往配置在案的 baseURL——
     *  请求临时指定的其他地址一律不附带已存 key，测别的地址必须随表单给新 key。 */
    harnessProbe: t.procedure
      .input(z.object({
        ...P,
        harness: z.string(),
        provider: z.string(),
        baseURL: z.string().optional(),
        apiKey: z.string().optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        const harnessName = input.harness;
        const providerName = input.provider;
        if (!harnessName || !providerName) bad('body 缺 harness 或 provider');
        const { probeProvider, HARNESS_SPECS, readProjectHarnessConfig } = await import('../harness/registry.js');
        const spec = HARNESS_SPECS[harnessName];
        if (!spec) bad(`未知 harness「${harnessName}」——可用：${Object.keys(HARNESS_SPECS).join(', ')}`);
        // 项目 hardesk.json 的 harnesses[harness] 节覆盖默认（设置页改的 baseURL/models 立即可测）
        const config = readProjectHarnessConfig(proj.cfg.repoRoot, harnessName);
        const pc = config.providers[providerName];
        if (!pc) bad(`harness「${harnessName}」无 provider「${providerName}」`);
        const formBaseURL = typeof input.baseURL === 'string' && input.baseURL.trim() ? input.baseURL.trim() : '';
        const formKey = typeof input.apiKey === 'string' && input.apiKey.trim() ? input.apiKey.trim() : '';
        // 批 7 凭据闸：临时地址 ≠ 配置在案地址 → 已存 key 绝不外发，只认表单现给的 key
        if (formBaseURL && formBaseURL !== pc.baseURL) {
          if (!formKey) return { status: 'auth_error', detail: `已存 key 不发往临时地址 ${formBaseURL}——测该地址请随表单提供 apiKey（先测后存）` };
          return await probeProvider(formBaseURL, formKey);
        }
        const apiKey = formKey || resolveKey(pc.apiKeyEnv);
        if (!apiKey) return { status: 'auth_error', detail: `key 未设置——用户级 vault 与环境变量 ${pc.apiKeyEnv} 均无值` };
        return await probeProvider(formBaseURL || pc.baseURL, apiKey);
      }),
    /** API key 管理（Slice 7b）：credentials.json 优先于环境变量——用户级 vault，与项目无涉（project 仅统一语义）。
     *  权限=manage（批 7：凭据增删对非管理员关闭）。 */
    harnessKeyPut: t.procedure
      .input(z.object({ ...P, env: z.string(), value: z.string() }))
      .mutation(async ({ ctx, input }) => {
        await open(ctx.viewer, 'manage', input.project);
        if (!input.env || !input.value) bad('body 缺 env 或 value');
        setKey(input.env, input.value);
        return { saved: input.env, masked: maskKey(input.value) };
      }),
    harnessKeyDelete: t.procedure
      .input(z.object({ ...P, env: z.string() }))
      .mutation(async ({ ctx, input }) => {
        await open(ctx.viewer, 'manage', input.project);
        if (!input.env) bad('body 缺 env');
        deleteKey(input.env);
        return { deleted: input.env };
      }),
  });
}

export type AppRouter = ReturnType<typeof buildAppRouter>;

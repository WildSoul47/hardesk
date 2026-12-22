// tRPC 任务动作面（批 2 从 router.ts 拆出）。
// 2026-12-21：拆解/novel 裁决随 PM 工位退役；ask 改问 Agent 库里的某份 Agent（agentId 必填）。
import { eq } from 'drizzle-orm';
import { t, bad, contract, fail, type TrpcCore } from '../base.js';
import { byIdInput } from '../../../shared/schemas/common.js';
import {
  askInput, fileTaskInput, idNoteInput, signoffInput, resolveBriefInput, addMaterialsInput, toolApproveInput, customToolResultInput,
} from '../../../shared/schemas/tasks.js';
import {
  TERMINAL_STATUSES, parseIntakeMaterials, getTask, insertArtifact, latestArtifact, INTAKE_PRODUCER, writeIntakeMaterials,
  insertEvent, setSetting, insertBrief, openUrgentBriefs, resolveBrief, autoResolveBriefs, recordOp, taskCounts,
} from '../../db.js';
import {
  createTask, agentProfileOf, resumeTask, mergeAndCloseAsync, retryTaskMerge, resolveSignoff,
  transitionTask, recordHumanDecision, listWorkflowFiles, loadWorkflowForCanvas, resolveToolApproval, resolveCustomToolResult,
} from '../../engine.js';
import { collectProjectIssues } from '../../workflow-project.js';
import { snapshotWorkflowAgents } from '../../snapshots.js';
import { assertAgentNotArchived, isAgentArchived, resolveAgentVersion } from '../../agents-library.js';
import { OUTCOME_NODE } from '../../../shared/schemas/workflow.js';
import { freezeOutcome } from '../../../shared/schemas/outcome.js';
import { projectSummary } from '../../report.js';
import { MergeInProgressError } from '../../merge-lock.js';
import { revertMerge } from '../../worktree.js';
import { shouldDowngradeAutoMerge } from '../../risk.js';
import { fullId } from '../../serve.js';
import { latestHold } from '../../pipeline.js';
import { notify } from '../../webhooks.js';

export function tasksProcedures(core: TrpcCore) {
  const { open, judgeOf } = core;
  return {
    // —— 变更面（任务动作）————————————————————————————————————
    /** 问一份库里的 Agent（2026-12-21）：{q, agentId}——agentId 必填（Agent 库的 id）；
     *  按那份 Agent 的定义（模型/人设/执行器）跑，上下文=通用的项目/任务摘要。权限=file（花模型钱的成员级动作）。 */
    ask: t.procedure
      .input(askInput)
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'file', input.project);
        const question = input.q.trim();
        if (!question) bad('body 缺 q');
        const agentId = (input.agentId ?? '').trim();
        if (!agentId) bad('body 缺 agentId（问哪份 Agent 必须点名）');
        return contract(async () => {
          // 库里没有那份 Agent=ContractError 404 人话（与 REST /agents 同一折算）
          const agent = await resolveAgentVersion(proj.db, proj.cfg.repoRoot, agentId);
          const profile = agentProfileOf(agent.name || agentId, agent);
          const ask = proj.overrides?.ask ?? ((q: Parameters<typeof proj.roles.askCard>[0]) => proj.roles.askCard(q));
          const t0 = Date.now();
          const r = await ask({ question, context: await projectSummary(proj.db), profile });
          if (r.usage) await recordOp(proj.db, null, 'ask', r.usage, { modelRef: agent.model.id, agentId: agent.id, durationMs: Date.now() - t0, ok: true, summary: question.slice(0, 200) }); // ask 也进台账（fake 注入无 usage 则跳过）
          return { answer: r.answer };
        });
      }),
    /** 直进件（M12：tell 管线退役后 web 进件唯一通道）：标题+硬验收标准，人写人负责。权限=file（成员提单）。 */
    fileTask: t.procedure
      .input(fileTaskInput)
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'file', input.project);
        const title = input.title.trim();
        const acceptanceCriteria = input.acceptanceCriteria.trim();
        if (!title || !acceptanceCriteria) bad('body 缺 title 或 acceptanceCriteria（验收标准必须写硬：可验证、带命令、划边界）');
        // 手搭管线：点名走哪条流程（必填）
        const workflow = (input.workflow ?? '').trim();
        if (!workflow) bad('body 缺 workflow（提单要选一条流程）');
        if (!listWorkflowFiles(proj.cfg.repoRoot).some(w => w.file === workflow)) bad(`流程「${workflow}」不存在或不可用——先在画布上建好并保存`);
        // 提单前按项目检查一遍（引用的 Agent 已归档、模型没绑供应商……）：过不了就拦下，别等跑到那一步才停下
        const { doc: wfDoc } = loadWorkflowForCanvas(proj.cfg.repoRoot, workflow);
        const wfIssues = await collectProjectIssues(proj.cfg.repoRoot, proj.db, wfDoc);
        if (wfIssues.length) bad(`流程「${workflow}」现在不能提单：${wfIssues.join('；')}`);
        const materials = parseIntakeMaterials(input.materials);
        if (!materials.ok) bad(materials.error);
        // 冻结快照（规格 05）：提单那一刻按节点把 Agent 定义与技能版本定下来，之后改库不影响这个任务
        const frozen = await snapshotWorkflowAgents(proj.db, proj.cfg.repoRoot, wfDoc);
        if (frozen.problems.length) bad(`流程「${workflow}」现在不能提单：${frozen.problems.join('；')}`);
        // 材料里的真文件要挂到任务上：未知／已挂别处／超每任务上限由服务层拒（ContractError），折成同 status 的人话而不是 500
        // 验收目标（2026-12-22 丁档，可选）：带了就先校验再冻结——流程里必须有验收目标闸（无处检查就提不了）；
        // 评估者必须是库里未归档的 Agent（钉了版本须有那一版），定义整份快照随目标冻结（之后改库、归档都不影响）
        let outcome: ReturnType<typeof freezeOutcome> | undefined;
        if (input.outcome) {
          const wanted = input.outcome;
          if (!wfDoc.nodes.some(n => n.type === OUTCOME_NODE)) {
            bad('这条流程里没有验收目标闸，验收目标无处检查——在画布上加一个，或去掉验收目标');
          }
          const evaluator = await contract(async () => {
            const agent = await resolveAgentVersion(proj.db, proj.cfg.repoRoot, wanted.evaluator.id, wanted.evaluator.version);
            assertAgentNotArchived(agent.id, await isAgentArchived(proj.db, agent.id));
            return agent;
          });
          outcome = freezeOutcome(wanted, { id: evaluator.id, version: evaluator.version, agent: evaluator });
        }
        const tk = await contract(() => createTask(proj.db, title.slice(0, 300), acceptanceCriteria.slice(0, 8000), workflow, materials.materials, frozen.snapshots, outcome ?? null));
        // Webhook 通知（丁档）：提单只推 id 与摘要；排通知出错不影响提单
        void notify(proj.db, 'task.filed', { id: tk.id, title: tk.title, status: tk.status, workflow }).catch(() => {});
        return { filed: tk.id, title: tk.title, workflow: tk.workflow ?? null };
      }),
    /** 工具审批：Agent 申请用一个没放行的工具（always_ask），人批准（放行那一个工具重跑）或拒绝（意见可选） */
    toolApprove: t.procedure
      .input(toolApproveInput)
      .mutation(async ({ ctx, input }) => {
        const { proj, viewer } = await open(ctx.viewer, 'approve', input.project);
        const id = await fullId(proj.db, input.id);
        if (!id) bad('找不到任务');
        const r = await resolveToolApproval(proj.db, id, input.action, input.note ?? '', proj.cfg.repoRoot, judgeOf(viewer, proj));
        return { id: r.task.id, status: r.task.status, outcome: r.outcome };
      }),
    /** 回传自定义工具的执行结果：Agent 请求执行一个自定义工具后任务停下等人，人执行完把结果交回，节点带着结果重跑 */
    customToolResult: t.procedure
      .input(customToolResultInput)
      .mutation(async ({ ctx, input }) => {
        const { proj, viewer } = await open(ctx.viewer, 'approve', input.project);
        const id = await fullId(proj.db, input.id);
        if (!id) bad('找不到任务');
        const r = await resolveCustomToolResult(proj.db, id, input.tool, input.result, judgeOf(viewer, proj));
        return { id: r.task.id, status: r.task.status, artifactId: r.artifactId };
      }),
    /** 补交材料（批 2 新 procedure，取代已删 REST POST /tasks/:id/materials）：任务因缺进件材料停下时补上；
     *  这次停下列出的缺项都齐了，就从停下的节点继续。权限=file（成员级）。 */
    addMaterials: t.procedure
      .input(addMaterialsInput)
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'file', input.project);
        const id = await fullId(proj.db, input.id);
        if (!id) bad('找不到任务');
        const parsed = parseIntakeMaterials(input.materials);
        if (!parsed.ok) bad(parsed.error);
        if (parsed.materials.length === 0) bad('没有要补交的材料');
        const task = await getTask(proj.db, id);
        // 与提单同一条路：文本材料落 doc 产物，真文件先挂到任务上再落 file 产物（引擎开跑时按 id 挂进工作区）
        await contract(() => writeIntakeMaterials(proj.db, id, parsed.materials));
        let resumed = false;
        const hold = task?.status === 'awaiting_human' ? await latestHold(proj.db, id) : null;
        const need: string[] = hold?.kind === 'input_missing' && Array.isArray(hold?.missing) ? hold.missing : [];
        if (need.length) {
          let complete = true;
          for (const n of need) if (!parsed.materials.some(m => m.name === n) && !(await latestArtifact(proj.db, id, n))) { complete = false; break; }
          if (complete) {
            await resumeTask(proj.db, proj.cfg.repoRoot, id, '');
            await insertEvent(proj.db, id, 'transition_note', { note: `补交材料：${parsed.materials.map(m => `《${m.name}》`).join('、')}` });
            resumed = true;
          }
        }
        return { added: parsed.materials.map(m => m.name), resumed };
      }),
    /** 签字合并=approve（批 7）：项目审批人签本项目的单（签字权不附带成员管理/凭据/配置权）。 */
    merge: t.procedure
      .input(byIdInput)
      .mutation(async ({ ctx, input }) => {
        const { proj, viewer } = await open(ctx.viewer, 'approve', input.project);
        const id = await fullId(proj.db, input.id);
        if (!id) bad(`找不到任务 ${input.id}`);
        try {
          const { task, mergeCommit } = await mergeAndCloseAsync(proj.db, proj.cfg, id, judgeOf(viewer, proj));
          return { merged: task.id, mergeCommit };
        } catch (err) {
          // 2026-11-13 幂等闸：进行中第二发 CONFLICT（原生映射 HTTP 409）；其余维持 400 旧契约
          if (err instanceof MergeInProgressError) fail('CONFLICT', String((err as Error).message ?? err));
          bad(String((err as Error).message ?? err)); // 守卫人话直传（含 非 awaiting_merge/门禁未绿）
        }
      }),
    /** 重试合并=approve（与 merge 同权——批 7 对齐「原同等权限的恢复和重试合并」）。 */
    mergeRetry: t.procedure
      .input(byIdInput)
      .mutation(async ({ ctx, input }) => {
        // 「重试合并」：合并失败停下的单环境处置后重跑（≠ resume 定向重做）——取代已删 REST /retry-merge/:id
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
      .input(idNoteInput)
      .mutation(async ({ ctx, input }) => {
        const { proj, viewer } = await open(ctx.viewer, 'approve', input.project);
        const id = await fullId(proj.db, input.id);
        if (!id) bad(`找不到任务 ${input.id}`);
        try {
          // 「继续」：停在通用节点上的留在原节点（见 resumeTask）；升级位沿传递出口继续走
          const task = await resumeTask(proj.db, proj.cfg.repoRoot, id, input.note ?? '', judgeOf(viewer, proj));
          return { resumed: task.id, station: task.station ?? null };
        } catch (err) {
          bad(String((err as Error).message ?? err));
        }
      }),
    /** 人工节点签收=approve（手搭管线）：通过沿通过出口走；打回必填意见。取代已删 REST POST /signoff/:id */
    signoff: t.procedure
      .input(signoffInput)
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
      .input(byIdInput)
      .mutation(async ({ ctx, input }) => {
        const { proj, viewer } = await open(ctx.viewer, 'manage', input.project);
        const id = await fullId(proj.db, input.id);
        if (!id) bad(`找不到任务 ${input.id}`);
        const task = await getTask(proj.db, id);
        if (!task?.merge_commit) bad(`任务 ${input.id} 无合并记录（未合并或老数据）`);
        try {
          const sha = await revertMerge(proj.cfg, task.merge_commit);
          // 留痕双轨：human_decision 审计行（与判官动词同面）+ transition_note（回滚率 LIKE 统计口径，勿改文案）
          await recordHumanDecision(proj.db, task.id, 'revert', judgeOf(viewer, proj), { sha, mergeCommit: task.merge_commit });
          await insertEvent(proj.db, task.id, 'transition_note', { from: 'merged', to: 'merged', note: `已回滚合并 ${task.merge_commit.slice(0, 12)} → revert ${sha.slice(0, 12)}`, actor: judgeOf(viewer, proj) });
          const { merged, reverted } = await taskCounts(proj.db);
          if (shouldDowngradeAutoMerge(merged, reverted)) {
            // Slice 2.8：熔断留数字 + urgent 战报（human-waiting 卡自动提案）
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
    /** 废单出口（首跑事故修刀 2026-11-10）：任何非终态皆可废弃——待签口毙单的正确动词。
     *  权限=manage（批 7）：废弃留管理权，不随审批权放行。 */
    abandon: t.procedure
      .input(idNoteInput)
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
     *  不动状态机只做隐显）。 */
    archive: t.procedure
      .input(byIdInput)
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'file', input.project);
        const id = await fullId(proj.db, input.id);
        if (!id) bad(`找不到任务 ${input.id}`);
        const tk = await getTask(proj.db, id);
        if (!tk) bad(`找不到任务 ${input.id}`);
        if (!TERMINAL_STATUSES.includes(tk.status)) bad(`只允许归档终态任务（当前 ${tk.status}；做完留档用归档，废弃走 abandoned）`);
        const now = new Date().toISOString();
        const tasks = proj.db.t.tasks;
        await proj.db.d.update(tasks).set({ archived_at: now, updated_at: now }).where(eq(tasks.id, id));
        await insertEvent(proj.db, id, 'transition_note', { from: tk.status, to: tk.status, note: '归档（板面默认隐）' });
        return { archived: id, archivedAt: now };
      }),
    /** 战报复议（Slice 2.8）：resolve 即闭环（urgent 清零=human-waiting 解除）。权限=file（已知悉/已处理=成员级）。 */
    resolveBrief: t.procedure
      .input(resolveBriefInput)
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'file', input.project);
        try {
          const b = await resolveBrief(proj.db, input.id, input.action, input.note ? input.note.slice(0, 500) : undefined);
          return { brief: b, openUrgent: await openUrgentBriefs(proj.db) };
        } catch (err) {
          bad(String((err as Error).message ?? err));
        }
      }),
  };
}

// tRPC 任务动作面（批 2 从 router.ts 拆出；12 个既有 procedure 逐字保留 + 1 个新增 addMaterials）。
import { t, bad, fail, type TrpcCore } from '../base.js';
import { byIdInput } from '../schemas/common.js';
import {
  askInput, fileTaskInput, idNoteInput, signoffInput, resolveBriefInput, resolveDecomposeInput, resolveNovelInput, addMaterialsInput,
} from '../schemas/tasks.js';
import {
  TaskRow, TERMINAL_STATUSES, parseIntakeMaterials, getTask, insertArtifact, latestArtifact, INTAKE_PRODUCER,
  insertEvent, setSetting, insertBrief, openUrgentBriefs, resolveBrief, autoResolveBriefs, recordOp,
} from '../../db.js';
import {
  createTask, resolveSlot, resumeTask, mergeAndCloseAsync, retryTaskMerge, resolveSignoff, resolveDecompose, resolveNovel,
  transitionTask, recordHumanDecision, listWorkflowFiles,
  type DecomposeDraftSubtask, type NovelDisposition,
} from '../../engine.js';
import { askContextFor } from '../../report.js';
import type { HarnessAdapter } from '../../harness/adapter.js';
import { MergeInProgressError } from '../../merge-lock.js';
import { revertMerge } from '../../worktree.js';
import { shouldDowngradeAutoMerge } from '../../risk.js';
import { fullId } from '../../serve.js';
import { latestHold } from '../../pipeline.js';

export function tasksProcedures(core: TrpcCore) {
  const { open, judgeOf } = core;
  return {
    // —— 变更面（任务动作）————————————————————————————————————
    /** 选卡直接问（M12 泛化）：{q, slug?}——slug 缺省=PM 卡；问谁带谁的上下文。
     *  权限=file（与 REST /ask 同级：花模型钱的成员级动作）。 */
    ask: t.procedure
      .input(askInput)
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
      .input(fileTaskInput)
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
    /** 补交材料（批 2 新 procedure，镜像 REST POST /tasks/:id/materials）：任务因缺进件材料停下时补上；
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
        for (const m of parsed.materials) await insertArtifact(proj.db, { taskId: id, name: m.name, kind: 'doc', producer: INTAKE_PRODUCER, content: m.content });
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
          // 2026-11-13 幂等闸：进行中第二发 CONFLICT（原生映射 HTTP 409，与 REST 轨同义）；其余维持 400 旧契约
          if (err instanceof MergeInProgressError) fail('CONFLICT', String((err as Error).message ?? err));
          bad(String((err as Error).message ?? err)); // 守卫人话直传（含 非 awaiting_merge/门禁未绿）
        }
      }),
    /** 重试合并=approve（与 merge 同权——批 7 对齐「原同等权限的恢复和重试合并」）。 */
    mergeRetry: t.procedure
      .input(byIdInput)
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
      .input(idNoteInput)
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
     *  与 REST 'ack' 同级；不动状态机只做隐显）。 */
    archive: t.procedure
      .input(byIdInput)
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
    /** 拆解裁决（两段化第二段）：approve/reject + 可选改稿；放行→本地建子单（Plane 回灌轨已随桥退役）。
     *  权限=approve（批 7：裁决拆解=项目审批人）。 */
    resolveDecompose: t.procedure
      .input(resolveDecomposeInput)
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
      .input(resolveNovelInput)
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
  };
}

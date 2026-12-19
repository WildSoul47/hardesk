// tRPC AR 面（批 2 新；原镜像 serve.ts 的 AR 会话 3 条与三支柱配置 7 条 REST——REST 轨已于批 5（2026-12-19）删除，这里是唯一实现）：
// - 会话（arList/arCreate/arAct）：项目域 manage；请求体 1 MiB 上限在 procedure 入口守（Hono 适配器默认不限请求体）；
//   未就绪=CONFLICT + reason='ar_not_ready' + problems（前端据此打开三支柱配置）。
// - 三支柱配置（arConfig*）：实例级 manage（整个实例一套）。
import { t, fail, failStatus, type TrpcCore } from '../base.js';
import { AR_RESPONSIBILITIES, ArError, checkArPillar, createArSession, listArSessions, updateArSession } from '../../ar.js';
import { ArConfigError, ArNotReadyError } from '../../ar-config.js';
import { AR_MAX_BODY_BYTES } from '../../serve.js';
import type { ProjectCtx } from '../../serve.js';
import type { Viewer } from '../../auth.js';
import { projectOnly } from '../../../shared/schemas/common.js';
import {
  arCreateInput, arActInput, arConfigDraftInput, arConfigCheckInput, arConfigEnableInput,
  arProviderUpsertInput, arProviderDeleteInput, arProviderProbeInput,
} from '../../../shared/schemas/ar.js';

export function arProcedures(core: TrpcCore) {
  const { deps, open, requireAccess } = core;
  const store = deps.arConfig;

  const arContext = (proj: ProjectCtx, viewer: Viewer) => ({ db: proj.db, repoRoot: proj.cfg.repoRoot, actor: viewer.id, config: store });
  const readinessView = (r: Awaited<ReturnType<typeof store.readiness>>) => (r.ready ? { ready: true as const, version: r.config.version } : r);

  /** AR 会话请求体上限（1 MiB；原 REST 轨按流式字节守，现按入参序列化后的字节数守，额度不变）：在 procedure 入口守 */
  function assertArBody(input: unknown): void {
    if (Buffer.byteLength(JSON.stringify(input ?? null)) > AR_MAX_BODY_BYTES) fail('PAYLOAD_TOO_LARGE', 'AR 请求体过大（上限 1 MiB）');
  }

  /** 会话类错误映射：未就绪=CONFLICT+reason/problems；ArError 按 status；其余 500 人话 */
  async function arCall<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof ArNotReadyError) fail('CONFLICT', err.message, { reason: err.code, problems: err.problems });
      if (err instanceof ArError) failStatus(err.status, err.message);
      console.error('[ar] 未处理异常：', (err as Error)?.name);
      fail('INTERNAL_SERVER_ERROR', 'AR 服务内部错误');
    }
  }

  /** 三支柱配置类错误映射：ArConfigError 带 problems；ArError 按 status；其余 500 人话 */
  async function arConfigCall<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof ArConfigError) failStatus(err.status, err.message, err.problems.length ? { problems: err.problems } : undefined);
      if (err instanceof ArError) failStatus(err.status, err.message);
      console.error('[ar-config] 未处理异常：', (err as Error)?.name);
      fail('INTERNAL_SERVER_ERROR', 'AR 三支柱配置内部错误');
    }
  }

  return {
    // —— 会话（项目域 manage；归属只认登录者 viewer.id）——
    arList: t.procedure
      .input(projectOnly)
      .query(async ({ ctx, input }) => {
        const { proj, viewer } = await open(ctx.viewer, 'manage', input.project);
        return arCall(async () => ({ sessions: await listArSessions(proj.db, viewer.id) }));
      }),
    arCreate: t.procedure
      .input(arCreateInput)
      .mutation(async ({ ctx, input }) => {
        const { proj, viewer } = await open(ctx.viewer, 'manage', input.project);
        assertArBody(input.input);
        return arCall(async () => ({ session: await createArSession(arContext(proj, viewer), input.input) }));
      }),
    arAct: t.procedure
      .input(arActInput)
      .mutation(async ({ ctx, input }) => {
        const { proj, viewer } = await open(ctx.viewer, 'manage', input.project);
        assertArBody(input.input);
        return arCall(async () => ({ session: await updateArSession(arContext(proj, viewer), input.id, input.input) }));
      }),
    // —— 三支柱配置（实例级 manage）——
    arConfig: t.procedure
      .input(projectOnly)
      .query(async ({ ctx }) => {
        await requireAccess(ctx.viewer, 'manage');
        return arConfigCall(async () => {
          const [state, providers, readiness] = await Promise.all([store.state(), store.listProviders(), store.readiness()]);
          // 内置职责文案随配置下发：界面据此预填「高级」里的职责说明，并提供恢复默认。
          return { state, providers, responsibilities: AR_RESPONSIBILITIES, readiness: readinessView(readiness) };
        });
      }),
    arConfigDraft: t.procedure
      .input(arConfigDraftInput)
      .mutation(async ({ ctx, input }) => {
        await requireAccess(ctx.viewer, 'manage');
        return arConfigCall(async () => ({ state: await store.saveDraft(input.config, input.revision) }));
      }),
    arConfigCheck: t.procedure
      .input(arConfigCheckInput)
      .mutation(async ({ ctx, input }) => {
        const viewer = await requireAccess(ctx.viewer, 'manage');
        return arConfigCall(async () => checkArPillar(store, { repoRoot: deps.rootRepo, role: input.role, actor: viewer.id, run: deps.arCheckRun }));
      }),
    arConfigEnable: t.procedure
      .input(arConfigEnableInput)
      .mutation(async ({ ctx, input }) => {
        const viewer = await requireAccess(ctx.viewer, 'manage');
        return arConfigCall(async () => {
          const state = await store.enable(viewer.id, input.revision);
          return { state, readiness: readinessView(await store.readiness()) };
        });
      }),
    arProviderUpsert: t.procedure
      .input(arProviderUpsertInput)
      .mutation(async ({ ctx, input }) => {
        const viewer = await requireAccess(ctx.viewer, 'manage');
        return arConfigCall(async () => ({ provider: await store.upsertProvider(input.body, viewer.id) }));
      }),
    arProviderDelete: t.procedure
      .input(arProviderDeleteInput)
      .mutation(async ({ ctx, input }) => {
        await requireAccess(ctx.viewer, 'manage');
        await arConfigCall(async () => { await store.deleteProvider(input.name); return { ok: true }; });
        return { ok: true };
      }),
    arProviderProbe: t.procedure
      .input(arProviderProbeInput)
      .mutation(async ({ ctx, input }) => {
        await requireAccess(ctx.viewer, 'manage');
        return arConfigCall(async () => store.probe(input.body));
      }),
  };
}

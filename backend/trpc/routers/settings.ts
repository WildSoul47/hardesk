// tRPC 设置面（批 2 从 router.ts 拆出）：配置 / 工作流写入口 / harness 与模型供应商 / MCP 设置。
// 2026-12-21：HR 分析/裁决与提案器熔断开关随老开发线退役。
import { t, bad, fail, failStatus, contract, contractSync, type TrpcCore } from '../base.js';
import { projectOnly, byIdInput } from '../../../shared/schemas/common.js';
import {
  putConfigInput, workflowDocInput, harnessProbeInput, harnessKeyPutInput, harnessKeyDeleteInput,
  harnessProvidersSaveInput, mcpCreateInput, mcpUpdateInput, mcpApproveInput,
} from '../../../shared/schemas/settings.js';
import {
  listMcpServers, createMcpServer, updateMcpServer, discoverMcpServer, approveMcpTool, emergencyDisableMcp, McpRegistryError,
} from '../../mcp.js';
import { savePiProvider, validateProviderInput, ProviderInputError } from '../../harness/provider-config.js';
import { readHardeskConfig, saveHardeskConfig, refreshConfigTarget } from '../../config-write.js';
import { resolveKey, setKey, deleteKey, maskKey, keySource } from '../../credentials.js';
import { stopLoop } from '../../loop.js';
import { assertWorkflowDoc, saveWorkflowFile } from '../../workflow-files.js';
import { resolveProbeKey } from '../../serve.js';

export function settingsProcedures(core: TrpcCore) {
  const { open } = core;

  /** MCP 设置错误映射（取代已删 REST manageMcp）：McpRegistryError 按 status；其余 500 人话 */
  async function mcpCall<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof McpRegistryError) failStatus(err.status, err.message);
      console.error('[mcp] 未处理异常：', (err as Error)?.name);
      fail('INTERNAL_SERVER_ERROR', 'MCP 设置内部错误');
    }
  }

  return {
    /** 配置读取=管理权（批 7）：hardesk.json 含 harnesses 端点/凭据位等敏感设置面，与写入口（putConfig）
     *  同级卡——「配置和敏感设置另行判断管理权」，不随业务读放行。 */
    config: t.procedure
      .input(projectOnly)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        return contract(async () => ({ config: readHardeskConfig(proj.cfg.repoRoot), warnings: proj.legion?.warnings ?? [] }));
      }),
    // 本项目的 MCP 登记（2026-12-20 项目化）：清单按项目走（proj.db），闸与会话 procedures 同一条 open 链。
    mcp: t.procedure
      .input(projectOnly)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        return mcpCall(async () => ({ servers: await listMcpServers(proj.db) }));
      }),
    /** 编制面写入口（Slice 1）：hardesk.json 原样回传——共享 writeHardeskConfig 产道
     *  （写后校验+军团卡同步+ctx 就地刷新+events 留痕+restartRequired）。
     *  权限=manage（批 7：工作流/编制/实例设置=管理权，不随签字权附带）；
     *  actor=会话稳定用户 ID（HTTP 轨不再兜底 'local'）。 */
    putConfig: t.procedure
      .input(putConfigInput)
      .mutation(async ({ ctx, input }) => {
        const { proj, viewer } = await open(ctx.viewer, 'manage', input.project);
        // 与 REST PUT /config 同走 saveHardeskConfig（人话前缀 + 写后就地刷新）
        return contract(() => saveHardeskConfig({ target: proj, db: proj.db, next: input.config, actor: viewer.id, via: 'trpc-config' }));
      }),
    /** 工作流画布写入口（Slice 2.7）：校验→原子落盘。权限=manage（批 7）。
     *  批 5 起与 REST PUT /workflow 同走 saveWorkflowFile：合同校验一次回全 issues（BAD_REQUEST + errors[]）；
     *  新建就绪闸 CONFLICT 带 reason='ar_not_ready' + problems（前端据此打开三支柱配置）。 */
    putWorkflow: t.procedure
      .input(workflowDocInput)
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        return contract(() => saveWorkflowFile({ repoRoot: proj.cfg.repoRoot, db: proj.db, arConfig: proj.arConfig, body: input.doc }));
      }),
    /** 画布即时校验（与保留的 REST POST /workflow/validate 同走 assertWorkflowDoc）：只校验不落盘——好文档 { ok: true }，
     *  坏文档 BAD_REQUEST + errors（与 putWorkflow 同一套校验、同款回包）。权限=read（纯读）。 */
    validateWorkflow: t.procedure
      .input(workflowDocInput)
      .mutation(async ({ ctx, input }) => {
        await open(ctx.viewer, 'read', input.project);
        contractSync(() => assertWorkflowDoc(input.doc));
        return { ok: true as const };
      }),
    /** 循环整树停（首跑事故修刀）：按 start 落库的 PID 杀穿进程树。权限=manage（批 7：全局停机）。 */
    loopStop: t.procedure
      .input(projectOnly)
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        return stopLoop(proj.db);
      }),
    /** harness 探测（Slice 7）：验证 provider 连通性——只读 /models 请求；表单值优先（先测后存）。
     *  「未保存 provider 先测后存」分支与已保存 provider 的密钥守卫（resolveProbeKey）都在这一处。权限=manage。 */
    harnessProbe: t.procedure
      .input(harnessProbeInput)
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        const harnessName = input.harness;
        const providerName = input.provider;
        if (!harnessName || !providerName) bad('body 缺 harness 或 provider');
        const { probeProvider, HARNESS_SPECS, readProjectHarnessConfig } = await import('../../harness/registry.js');
        const spec = HARNESS_SPECS[harnessName];
        if (!spec) bad(`未知 harness「${harnessName}」——可用：${Object.keys(HARNESS_SPECS).join(', ')}`);
        // 项目 hardesk.json 的 harnesses[harness] 节覆盖默认（设置页改的 baseURL/models 立即可测）
        const config = readProjectHarnessConfig(proj.cfg.repoRoot, harnessName);
        const pc = config.providers[providerName];
        if (!pc) {
          // 未保存 provider 的先测后存（harnessProvidersSave 的前置探测）：仅 pi，且必须随单同时给明文
          // key + baseURL——key 只发往本次请求显式给出的地址，绝不回落任何已存配置/已存 key；provider id 与
          // URL 过与保存同一道校验（测什么=存什么）。其余情形维持 400 旧契约。
          if (harnessName !== 'pi') bad(`harness「${harnessName}」无 provider「${providerName}」`);
          const inlineKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
          const inlineURL = typeof input.baseURL === 'string' ? input.baseURL.trim() : '';
          if (!inlineKey || !inlineURL) bad(`harness「${harnessName}」无 provider「${providerName}」——未保存的 provider 探测须同时提供 baseURL 与 apiKey（先测后存）`);
          const v = validateProviderInput({ name: providerName, baseURL: inlineURL });
          if (!v.ok) bad(v.error);
          return await probeProvider(v.baseURL, inlineKey);
        }
        // 表单值优先（先测后存）：body 带 baseURL/apiKey=用未保存的表单值探测，否则用已存配置——
        // 但已保存的 key 绝不发往未保存的 baseURL（resolveProbeKey 守卫）
        const decision = resolveProbeKey(pc.baseURL, pc.apiKeyEnv, resolveKey(pc.apiKeyEnv), input.baseURL, input.apiKey);
        if ('detail' in decision) return decision;
        return await probeProvider(decision.target, decision.apiKey);
      }),
    /** API key 管理（Slice 7b）：credentials.json 优先于环境变量——用户级 vault，与项目无涉（project 仅统一语义）。
     *  权限=manage（批 7：凭据增删对非管理员关闭）。 */
    harnessKeyPut: t.procedure
      .input(harnessKeyPutInput)
      .mutation(async ({ ctx, input }) => {
        await open(ctx.viewer, 'manage', input.project);
        if (!input.env || !input.value) bad('body 缺 env 或 value');
        setKey(input.env, input.value);
        return { saved: input.env, masked: maskKey(input.value) };
      }),
    harnessKeyDelete: t.procedure
      .input(harnessKeyDeleteInput)
      .mutation(async ({ ctx, input }) => {
        await open(ctx.viewer, 'manage', input.project);
        if (!input.env) bad('body 缺 env');
        deleteKey(input.env);
        return { deleted: input.env };
      }),
    /** 模型供应商一步落库（批 2 新 procedure，取代已删 REST POST /harness/providers）：共享 writeHardeskConfig 产道
     *  （全链校验+回滚+留痕）+ key 进用户级 vault；ProviderInputError 按 status 映射（400 入参 / 409 键引用占用或 vault 坏档）。
     *  权限=manage。 */
    harnessProvidersSave: t.procedure
      .input(harnessProvidersSaveInput)
      .mutation(async ({ ctx, input }) => {
        const { proj, viewer } = await open(ctx.viewer, 'manage', input.project);
        try {
          const r = await savePiProvider({ repoRoot: proj.cfg.repoRoot, db: proj.db, project: proj.db.schema, body: input.body, actor: viewer.id });
          refreshConfigTarget(proj, r.resolved);
          return { saved: true, provider: r.provider, created: r.created, keyChanged: r.keyChanged, warnings: r.warnings, restartRequired: r.restartRequired };
        } catch (err) {
          if (err instanceof ProviderInputError) failStatus(err.status, err.message);
          throw err;
        }
      }),
    /** harness 列表（批 2 新 procedure，取代已删 REST GET /harness/list）：项目 hardesk.json 的 harnesses[harness]
     *  节覆盖默认（改过的 baseURL/models 可见）。权限=manage。 */
    harnessList: t.procedure
      .input(projectOnly)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        const { HARNESS_SPECS, readProjectHarnessConfig, harnessBinary } = await import('../../harness/registry.js');
        return {
          harnesses: Object.entries(HARNESS_SPECS).map(([name, spec]) => ({
            name,
            displayName: spec.displayName,
            installCmd: spec.installCmd,
            installed: Boolean(harnessBinary(spec)),
            providers: Object.entries(readProjectHarnessConfig(proj.cfg.repoRoot, name).providers).map(([pn, pc]) => {
              const src = keySource(pc.apiKeyEnv);
              const key = resolveKey(pc.apiKeyEnv);
              return {
                name: pn,
                baseURL: pc.baseURL,
                apiKeyEnv: pc.apiKeyEnv,
                keyConfigured: src !== 'none',
                keySource: src,
                keyMasked: key ? maskKey(key) : null,
                models: pc.models,
                ...(pc.thinking ? { thinking: pc.thinking } : {}),
              };
            }),
          })),
        };
      }),
    // —— MCP 写操作（批 2 新 procedure，取代已删 REST /api/mcp*；2026-12-20 起按项目走：登记表在该项目 schema）——
    mcpCreate: t.procedure
      .input(mcpCreateInput)
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        return { server: await mcpCall(() => createMcpServer(proj.db, input.body)) };
      }),
    mcpUpdate: t.procedure
      .input(mcpUpdateInput)
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        return { server: await mcpCall(() => updateMcpServer(proj.db, input.id, input.body)) };
      }),
    mcpDiscover: t.procedure
      .input(byIdInput)
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        return { tools: await mcpCall(() => discoverMcpServer(proj.db, input.id)) };
      }),
    mcpApprove: t.procedure
      .input(mcpApproveInput)
      .mutation(async ({ ctx, input }) => {
        const { proj, viewer } = await open(ctx.viewer, 'manage', input.project);
        await mcpCall(() => approveMcpTool(proj.db, input.id, input.body, viewer.id));
        return { ok: true };
      }),
    mcpEmergencyDisable: t.procedure
      .input(byIdInput)
      .mutation(async ({ ctx, input }) => {
        const { proj, viewer } = await open(ctx.viewer, 'manage', input.project);
        await mcpCall(() => emergencyDisableMcp(proj.db, input.id, viewer.id));
        return { ok: true };
      }),
  };
}

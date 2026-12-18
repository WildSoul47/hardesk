// tRPC 设置面（批 2 从 router.ts 拆出）：配置 / 工作流写入口 / harness 与模型供应商 / MCP 设置。
// 12 个既有 procedure 逐字保留（putWorkflow 补上「一次回全 errors[] + ar_not_ready reason/problems」），
// 新增 8 个：validateWorkflow、harnessProvidersSave、harnessList、mcpCreate、mcpUpdate、mcpDiscover、mcpApprove、mcpEmergencyDisable。
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { t, bad, fail, failStatus, type TrpcCore } from '../base.js';
import { projectOnly, byIdInput } from '../schemas/common.js';
import {
  putConfigInput, workflowDocInput, harnessProbeInput, harnessKeyPutInput, harnessKeyDeleteInput,
  harnessProvidersSaveInput, hrResolveInput, mcpCreateInput, mcpUpdateInput, mcpApproveInput,
} from '../schemas/settings.js';
import {
  listMcpServers, createMcpServer, updateMcpServer, discoverMcpServer, approveMcpTool, emergencyDisableMcp, McpRegistryError,
} from '../../mcp.js';
import { savePiProvider, validateProviderInput, ProviderInputError } from '../../harness/provider-config.js';
import { createHarness } from '../../harness/adapter.js';
import { writeHardeskConfig } from '../../config-write.js';
import { resolveKey, setKey, deleteKey, maskKey, keySource } from '../../credentials.js';
import { assembleHrMaterial, hrAnalysisPrompt, recordHrProposal, resolveHrProposal, type HrAnalysisResult } from '../../hr.js';
import { resolveSlot } from '../../engine.js';
import { stopLoop } from '../../loop.js';
import { proposerPause, proposerResume, proposerStatus } from '../../db.js';
import { collectWorkflowIssues, parseWorkflowDoc, type WorkflowDoc } from '../../workflow.js';
import { collectProjectIssues } from '../../workflow-project.js';
import { workflowSaveGuard, resolveProbeKey } from '../../serve.js';

export function settingsProcedures(core: TrpcCore) {
  const { open, requireAccess, deps } = core;

  /** MCP 设置错误映射（镜像 REST manageMcp）：McpRegistryError 按 status；其余 500 人话 */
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
        const cfgPath = path.join(proj.cfg.repoRoot, 'hardesk.json');
        try {
          const conf = JSON.parse(readFileSync(cfgPath, 'utf8'));
          return { config: conf, warnings: proj.legion?.warnings ?? [] };
        } catch (err) {
          bad(`hardesk.json 读取/解析失败：${String((err as Error).message)}`);
        }
      }),
    // Instance-wide administrator query. Accept legacy project input but never resolve it.
    mcp: t.procedure
      .input(projectOnly)
      .query(async ({ ctx }) => {
        await requireAccess(ctx.viewer, 'manage');
        return mcpCall(async () => ({ servers: await listMcpServers() }));
      }),
    /** 编制面写入口（Slice 1）：hardesk.json 原样回传——共享 writeHardeskConfig 产道
     *  （写后校验+军团卡同步+ctx 就地刷新+events 留痕+restartRequired）。
     *  权限=manage（批 7：工作流/编制/实例设置=管理权，不随签字权附带）；
     *  actor=会话稳定用户 ID（HTTP 轨不再兜底 'local'）。 */
    putConfig: t.procedure
      .input(putConfigInput)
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
    /** 工作流画布写入口（Slice 2.7）：校验→原子落盘（tmp+rename，失败回滚旧档）。权限=manage（批 7）。
     *  批 2：合同校验与 REST PUT /api/workflow 同款——collectWorkflowIssues 一次回全 issues（BAD_REQUEST + errors[]）；
     *  新建就绪闸 CONFLICT 带 reason='ar_not_ready' + problems（前端据此打开三支柱配置）。 */
    putWorkflow: t.procedure
      .input(workflowDocInput)
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        const body = input.doc;
        const dir = path.join(proj.cfg.repoRoot, 'workflows');
        const wfName = (String(body?.name ?? 'dev')).replace(/\.json$/, '').replace(/[^-\w\u4e00-\u9fa5]/g, ''); // 文件名=doc.name（Slice 3a 起多管线）
        // 新建工作流的就绪闸（与 REST PUT /api/workflow 同源）：目标文件还不存在=新建，AR 三支柱没就绪就拒绝；覆盖已有文件不拦。
        if (!existsSync(path.join(dir, `${wfName}.json`))) {
          const readiness = await deps.arConfig.readiness();
          if (!readiness.ready) fail('CONFLICT', `AR 三支柱未就绪：${readiness.problems.map(p => p.text).join('；')}`, { reason: 'ar_not_ready', problems: readiness.problems });
        }
        const issues = collectWorkflowIssues(body); // 合同校验（结构+引用完整）——不过=人话 400（一次回全），文件零接触
        if (issues.length) fail('BAD_REQUEST', issues.join('；'), { errors: issues });
        const doc: WorkflowDoc = parseWorkflowDoc(body);
        const projectIssues = await collectProjectIssues(proj.cfg.repoRoot, doc); // 项目级检查：模型/技能/MCP/命令要真的有（与 REST PUT 同源）
        if (projectIssues.length) fail('BAD_REQUEST', projectIssues.join('；'), { errors: projectIssues });
        // 批 D 保存守卫（与 REST 同源 serve.ts）：在途单停着的工位不许被这次保存删掉/改名
        const breaks = await workflowSaveGuard(proj.db, proj.cfg.repoRoot, wfName, doc);
        if (breaks.length) fail('BAD_REQUEST', breaks.join('；'), { errors: breaks });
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
    /** 画布即时校验（批 2 新 procedure，镜像 REST POST /workflow/validate）：只校验不落盘——好文档 { ok: true }，
     *  坏文档 BAD_REQUEST + errors（与 putWorkflow 同一套校验、同款回包）。权限=read（纯读）。 */
    validateWorkflow: t.procedure
      .input(workflowDocInput)
      .mutation(async ({ ctx, input }) => {
        await open(ctx.viewer, 'read', input.project);
        const issues = collectWorkflowIssues(input.doc);
        if (issues.length) fail('BAD_REQUEST', issues.join('；'), { errors: issues });
        return { ok: true };
      }),
    /** 循环整树停（首跑事故修刀）：按 start 落库的 PID 杀穿进程树。权限=manage（批 7：全局停机）。 */
    loopStop: t.procedure
      .input(projectOnly)
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        return stopLoop(proj.db);
      }),
    /** 提案器熔断/恢复=manage（批 7：全局档位开关，管理权）。 */
    proposerPause: t.procedure
      .input(projectOnly)
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        await proposerPause(proj.db);
        return proposerStatus(proj.db);
      }),
    proposerResume: t.procedure
      .input(projectOnly)
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        const base = await proposerResume(proj.db);
        return { ...(await proposerStatus(proj.db)), resetToRound: base };
      }),
    /** Agent HR（Slice 6b）：分析军团→提案→人审。hrAnalyze=file（跑 PM 卡分析，与 REST 'file' 同级）；
     *  裁决应用走下面 hrResolve=manage。 */
    hrAnalyze: t.procedure
      .input(projectOnly)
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
      .input(hrResolveInput)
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
    /** harness 探测（Slice 7）：验证 provider 连通性——只读 /models 请求；表单值优先（先测后存）。
     *  批 2 语义合并：补上 REST 的「未保存 provider 先测后存」分支，已保存 provider 的守卫改用共用
     *  resolveProbeKey（与 REST /harness/probe 同一份，消掉两份措辞不同的守卫）。权限=manage。 */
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
          // 未保存 provider 的先测后存（POST /api/harness/providers 的前置探测）：仅 pi，且必须随单同时给明文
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
        // 但已保存的 key 绝不发往未保存的 baseURL（resolveProbeKey 守卫，与 REST 共用同一份）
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
    /** 模型供应商一步落库（批 2 新 procedure，镜像 REST POST /harness/providers）：共享 writeHardeskConfig 产道
     *  （全链校验+回滚+留痕）+ key 进用户级 vault；ProviderInputError 按 status 映射（400 入参 / 409 键引用占用或 vault 坏档）。
     *  权限=manage。 */
    harnessProvidersSave: t.procedure
      .input(harnessProvidersSaveInput)
      .mutation(async ({ ctx, input }) => {
        const { proj, viewer } = await open(ctx.viewer, 'manage', input.project);
        try {
          const r = await savePiProvider({ repoRoot: proj.cfg.repoRoot, db: proj.db, project: proj.db.schema, body: input.body, actor: viewer.id });
          proj.cfg = r.resolved.cfg; proj.policy = r.resolved.policy; proj.legion = r.resolved.legion; proj.roles = createHarness(r.resolved.harness, { repoRoot: r.resolved.cfg.repoRoot });
          return { saved: true, provider: r.provider, created: r.created, keyChanged: r.keyChanged, warnings: r.warnings, restartRequired: r.restartRequired };
        } catch (err) {
          if (err instanceof ProviderInputError) failStatus(err.status, err.message);
          throw err;
        }
      }),
    /** harness 列表（批 2 新 procedure，镜像 REST GET /harness/list）：项目 hardesk.json 的 harnesses[harness]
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
    // —— MCP 写操作（批 2 新 procedure，镜像 REST /api/mcp*；实例级 manage）——
    mcpCreate: t.procedure
      .input(mcpCreateInput)
      .mutation(async ({ ctx, input }) => {
        await requireAccess(ctx.viewer, 'manage');
        return { server: await mcpCall(() => createMcpServer(input.body)) };
      }),
    mcpUpdate: t.procedure
      .input(mcpUpdateInput)
      .mutation(async ({ ctx, input }) => {
        await requireAccess(ctx.viewer, 'manage');
        return { server: await mcpCall(() => updateMcpServer(input.id, input.body)) };
      }),
    mcpDiscover: t.procedure
      .input(byIdInput)
      .mutation(async ({ ctx, input }) => {
        await requireAccess(ctx.viewer, 'manage');
        return { tools: await mcpCall(() => discoverMcpServer(input.id)) };
      }),
    mcpApprove: t.procedure
      .input(mcpApproveInput)
      .mutation(async ({ ctx, input }) => {
        const viewer = await requireAccess(ctx.viewer, 'manage');
        await mcpCall(() => approveMcpTool(input.id, input.body, viewer.id));
        return { ok: true };
      }),
    mcpEmergencyDisable: t.procedure
      .input(byIdInput)
      .mutation(async ({ ctx, input }) => {
        const viewer = await requireAccess(ctx.viewer, 'manage');
        await mcpCall(() => emergencyDisableMcp(input.id, viewer.id));
        return { ok: true };
      }),
  };
}

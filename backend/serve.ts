// hardesk 观察窗 serve（M5 起建，M7a 多项目化，2026-11-12 Hono 化）：路由归 Hono，承载用
// @hono/node-server 的 createAdaptorServer——只建 server 不 listen（测试自管 listen(0)），对外仍是
// 原生 node:http Server，close/address/listen 语义与迁移前完全一致。
// 端口 HARDESK_PORT ?? 4319（并行会话纪律），bind 127.0.0.1 本机观察窗不对外。
// M7a 双模式：无工作区注册表=单仓；有注册表=每项目一个子应用挂 /api/p/<项目名>（每项目独立 db/cfg/秘书会话，分布式原则不动）。
// 批 5 REST 收口（2026-12-18）：页面取数全部走 tRPC（/trpc，trpc/router.ts）。REST 只留认证代理 + 文件合同——
//   认证代理 /api/auth/*（Better Auth）+ 文件合同 9 条（工作流 读/存/校验/清单、hardesk.json 读/存、Agent 库 5 条、
//   文件 3 条：上传/元数据/下载，2026-12-21 丙档起）。
//   这些是人与 Agent 直接读写文件的对外合同（workflows/SCHEMA.md），与 tRPC 同名 procedure 共用服务层
//   （workflow-files.ts / config-write.ts / agents-library.ts / files.ts），入参 schema 共用仓库根 shared/schemas。
// 身份（批 7）：makeIdentity（auth.ts，Better Auth 会话+public 成员表）接管认证——保留路由显式 action 闸
//   （read/manage，schema 以 ctx.db.schema 为事实源）。未认证不给任何项目数据；非 GET 一律 same-site 校验。
import '../shared/schemas/locale.js'; // Zod 内置报错用中文（全局设置，入口引一次）
import { Server, type IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';
import { readFileSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeIdentity, isSameSiteMutation, AccessError, type AccessAction, type Identity, type Viewer } from './auth.js';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { createAdaptorServer } from '@hono/node-server';
import { trpcServer } from '@hono/trpc-server';
import { TRPCError } from '@trpc/server';
import { buildAppRouter } from './trpc/router.js';
import { desc, gte, like, sql } from 'drizzle-orm';
import { putConfigInput, workflowDocInput } from '../shared/schemas/settings.js';
import { githubIssueOf } from '../shared/schemas/tasks.js';
import { workflowShape } from '../shared/schemas/board.js';
import { DB, listTasks, listEvents, getSetting, openUrgentBriefs, taskCounts, TaskRow } from './db.js';
import { foldGateStatus, TickPolicy } from './engine.js';
import { mergeLeases } from './merge-lock.js';
import { RepoConfig } from './worktree.js';
import { pmReport, type PmReport } from './report.js';
import { createHarness, type HarnessAdapter } from './harness/adapter.js';
import { resolveCfg } from './config.js';
import { readHardeskConfig, saveHardeskConfig } from './config-write.js';
import { assertWorkflowDoc, listWorkflowView, readWorkflowView, saveWorkflowFile } from './workflow-files.js';
import { getFileMeta, openFileForDownload, saveUploadedMultipartFile } from './files.js';
import { mcpOauthRoutes } from './mcp-oauth-routes.js';
import { sessionRoutes } from './sessions-routes.js';
import { installSessionEventHandlers, sessionScope } from './session-runs.js';
import { channelRoutes } from './channel-routes.js';
import { startWebhookDispatcher } from './webhooks.js';
import { archiveLibraryAgent, getLibraryAgent, listAgentVersions, listLibraryAgents, saveLibraryAgent } from './agents-library.js';
import { agentIdSchema, agentSaveBody } from '../shared/schemas/agentDefinition.js';
import { dbError, type DbHandle } from './db/pg.js';
import { ContractError } from './contract-error.js';
import { createArConfigStore, pgArConfigPort, type ArConfigStore } from './ar-config.js';
import type { ArRun } from './ar.js';
import type { LegionMeta } from './relations.js';
import { listWorkspaces, type WorkspaceEntry } from './workspace.js';
import { readLoopStatus } from './loop.js';
import { decidePort, snapshotListeners, registerLivePort, unregisterLivePort, DEFAULT_SERVE_PORT, loadLedger } from './ports.js';

/** tRPC ports 用的机器级快照缓存（3s TTL）：PowerShell 活扫 3~4s，页面刷新不该每次都付。缓存只存与项目
 *  无关的原始数据（ledger + listeners），分类按调用方 repoRoot 现算。 */
let portsSnapshotCache: { at: number; ledger: ReturnType<typeof loadLedger>; listeners: ReturnType<typeof snapshotListeners> } | null = null;
export function portsSnapshot(): { ledger: ReturnType<typeof loadLedger>; listeners: ReturnType<typeof snapshotListeners> } {
  if (!portsSnapshotCache || Date.now() - portsSnapshotCache.at > 3000) {
    portsSnapshotCache = { at: Date.now(), ledger: loadLedger(), listeners: snapshotListeners() };
  }
  return portsSnapshotCache;
}

// 常驻口常量已上移 src/ports.ts（M9 四层防线 owning）

// —— 任务合线图（M6）：git 拓扑 + 任务映射 ——————————————

export interface GraphCommit {
  sha: string;
  short: string;
  parents: string[];
  author: string;
  ts: number;
  subject: string;
  taskId?: string; // hardesk 任务归属（merge 提交抠 [task:uuid]，分支提交抠 id8 前缀）
  isMerge: boolean;
}

/** 解析 git log 原始输出（%H,%h,%P,%an,%at,%s 以 \x1f 分隔，一行一提交） */
export function parseGitLogRaw(raw: string): GraphCommit[] {
  const out: GraphCommit[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    const [sha, short, parents, author, ts, subject] = line.split('\x1f');
    if (!sha) continue;
    out.push({
      sha, short,
      parents: parents ? parents.trim().split(/\s+/).filter(Boolean) : [],
      author, ts: Number(ts) * 1000,
      subject: subject ?? '',
      isMerge: parents ? parents.trim().split(/\s+/).length > 1 : false,
    });
  }
  return out;
}

const MERGE_TASK_RE = /\[task:([0-9a-f-]{8,36})\]/;
const BRANCH_PREFIX_RE = /^hardesk\(([0-9a-f]{8})\): /;

/** 拓扑+任务映射：merge 提交抠 [task:uuid]；分支提交抠 id8 前缀联表补全 uuid */
export async function buildGitGraph(repoRoot: string, db: DB, limit: number): Promise<{ commits: GraphCommit[]; tasks: Record<string, { title: string; status: string }> }> {
  const raw = execFileSync(
    'git',
    ['log', '--all', '--date-order', `--max-count=${limit}`, '--format=%H%x1f%h%x1f%P%x1f%an%x1f%at%x1f%s'],
    { cwd: repoRoot, maxBuffer: 20 * 1024 * 1024, encoding: 'utf8', windowsHide: true },
  );
  const commits = parseGitLogRaw(raw);
  const id8ToFull = new Map<string, string>();
  for (const t of await listTasks(db, false)) id8ToFull.set(t.id.slice(0, 8), t.id);
  for (const c of commits) {
    const m = c.subject.match(MERGE_TASK_RE);
    if (m) {
      c.taskId = id8ToFull.get(m[1].slice(0, 8)) ?? m[1];
      continue;
    }
    const b = c.subject.match(BRANCH_PREFIX_RE);
    if (b && id8ToFull.has(b[1])) c.taskId = id8ToFull.get(b[1]);
  }
  const tasks: Record<string, { title: string; status: string }> = {};
  for (const t of await listTasks(db, false)) {
    tasks[t.id] = { title: t.title, status: t.status };
  }
  return { commits, tasks };
}

// —— 项目上下文（M7a）：一个注册仓 = 一个 ctx（独立 db/cfg）———

export interface ProjectOverrides {
  ask?: HarnessAdapter['askCard'];
}

export interface ProjectCtx {
  name: string;
  db: DB;
  cfg: RepoConfig;
  policy?: TickPolicy;
  overrides?: ProjectOverrides;
  legion?: LegionMeta;
  /** 本项目的 AR 三支柱配置存储（proj_<name>.ar_config 一行；供应商按项目 hardesk.json 选路） */
  arConfig: ArConfigStore;
  roles: HarnessAdapter; // 执行器中立角色集：所有执行器共用一个入口，runner 按卡上的 harness 字段分派
}

export interface ServeOpts {
  db: DB;
  cfg: RepoConfig;
  policy?: TickPolicy;
  port?: number;
  overrides?: ProjectOverrides;
  /** 多项目注册表（M7a）：非空=聚合模式（每项目一个子应用挂 /api/p/<name>；项目清单走 tRPC projects） */
  registry?: WorkspaceEntry[];
  legion?: LegionMeta;
  /** 测试专用身份注入（批 7）：仅 process.env.NODE_ENV === 'test' 时生效，非 test 环境传入即抛错。
   *  生产身份恒由 makeIdentity() 构造（读 HARDESK_AUTH_URL/HARDESK_AUTH_SECRET）——不存在任何
   *  env 关认证的口子；同一实例流经 REST 闸 / 认证代理 / tRPC createContext。 */
  identity?: Identity;
  /** AR 三支柱的项目级配置存储工厂：每个项目一个（缺省=PG 端口绑该项目句柄）。
   *  测试注入内存实现，不碰真实项目的那一行。 */
  arConfig?: (project: string, db: DB, repoRoot: string) => ArConfigStore;
  /** 测试专用：「验证并启用」的模型调用替身——与 identity 同一条纪律，非 test 环境传入即抛错。 */
  arCheckRun?: ArRun;
}

/** JSON 应答（与旧 json() 逐字对齐：2 空格缩进 + application/json; charset=utf-8） */
function jres(c: Context, code: number, body: unknown): Response {
  return c.body(JSON.stringify(body, null, 2), code as never, { 'content-type': 'application/json; charset=utf-8' });
}

/** 文件合同服务层的错误回包体（批 5）：{ error, ...附加数据 }。新建门槛的机器可读原因同时给 code 与 reason
 *  两个键（code 是 REST 合同书的旧名，reason 与 tRPC 的 error.data 同名）。状态码由 ContractError.status 给。 */
function contractBody(err: ContractError): Record<string, unknown> {
  return { error: err.message, ...(err.extra.reason ? { code: err.extra.reason } : {}), ...err.extra };
}

// AR 请求体上限（tRPC arCreate/arAct 在 procedure 入口守；REST 轨已退役，常量留给 router 用）
export const AR_MAX_BODY_BYTES = 1024 * 1024;

export async function fullId(db: DbHandle, short: string): Promise<string | null> {
  const tk = db.t.tasks;
  const [row] = await db.d.select({ id: tk.id }).from(tk).where(like(tk.id, `${short}%`));
  return row?.id ?? null;
}

/** 板面行（批 4 tRPC 起给类型；批 5 REST 收口后只有 tRPC 一个面；字段与 boardJson 字面量编译期对齐）。
 *  2026-12-21：parent/escalation/skills/integration（拆解父单、升级单、工位技能、整合判定书）随老开发线退役。 */
export interface BoardTask {
  id: string;
  title: string;
  status: string;
  branch: string | null;
  retries: number;
  gates: ReturnType<typeof foldGateStatus>; // 门禁聚合（self_check / rerun）
  workflow: string | null;
  station: string | null;
  archivedAt: string | null;
  updatedAt: string;
  /** 来源指针（2027-01-01，Issue 当门）：github:<owner>/<repo>#<n>——板面行与任务台上据此显示 Issue 链接；
   *  不是 GitHub 来源（手工提的单、旧桥的行）＝null */
  externalRef: string | null;
  /** 合并瞬态（2026-11-13 案）：任务级合并租约活着→ { since }（存活秒数锚点）；不在合并→ null。
   *  不新增 TASK_STATUS——TRANSITIONS/白名单零涟漪；服务端租约为单一稳定源，30s+ 全程不闪。 */
  merging: { since: string } | null;
}

export async function boardJson(db: DbHandle, includeArchived = false): Promise<BoardTask[]> {
  const tasks = (await listTasks(db, false)).filter(t => includeArchived || !t.archived_at); // Slice 2.8：归档正交——默认不显，?archived=1 全见
  const merging = await mergeLeases(db); // 活租约（含 CLI 独立进程持有的）：瞬态信号同源
  const out = [];
  for (const t of tasks) {
    out.push({
      id: t.id,
      title: t.title,
      status: t.status,
      branch: t.branch,
      retries: t.retries,
      gates: foldGateStatus(await listEvents(db, t.id)),
      workflow: t.workflow ?? null, // Slice 3a：任务点名的管线（板面可见）
      station: t.station ?? null, // Slice 3a：图上节点（执行位置）
      archivedAt: t.archived_at ?? null,
      updatedAt: t.updated_at,
      // 来源指针只把 GitHub Issue 的那一种上面板（板面行与任务台据此显示链接）；旧 Plane 桥的 `plane:<id>` 行是库内溯源位，照旧不外露
      externalRef: githubIssueOf(t.external_ref) ? t.external_ref! : null,
      merging: merging.get(t.id) ? { since: merging.get(t.id)!.since } : null, // 合并瞬态：服务端租约锚点
    });
  }
  return out;
}

/** 战况卡（批 4 tRPC 起给类型；字段与 statsJson 字面量编译期对齐） */
export interface StatsJson {
  merged: number;
  autoMerged: number;
  signed: number;
  reverted: number;
  awaiting: number;
  escalated: number;
  rejects: number;
  autoOff: boolean;
  autoMerge: boolean;
  heartbeat: string | null;
  loopRunning: boolean;
  openUrgent: number;
  ops24h: number;
  tokens24h: { input: number; output: number };
  lastOpAt: string | null;
  credits24h: number;
  projectName: string;
}

export async function statsJson(db: DbHandle, policy?: TickPolicy, cfg?: RepoConfig): Promise<StatsJson> {
  // 战况六格收成 db.taskCounts（CLI stats、回滚熔断、tRPC revert 同一口径）。等人拍板的单含手搭流程里停下等人的
  // （awaiting_human）——以前只数 awaiting_merge，手搭流程停在人工节点时看板「待签」仍是 0（2026-12-04 验收踩到）
  const { merged, autoMerged, reverted, awaiting, escalated, rejects } = await taskCounts(db);
  // Slice 2.8：战报与台账（human-waiting 判据 + 24h 执行/成本）
  const openUrgent = await openUrgentBriefs(db);
  const since = new Date(Date.now() - 24 * 3600_000).toISOString();
  const op = db.t.operations;
  const [ops] = await db.d.select({
    c: sql<number>`count(*)::int`,
    i: sql<number>`coalesce(sum(${op.input_tokens}), 0)::float`,
    o: sql<number>`coalesce(sum(${op.output_tokens}), 0)::float`,
  }).from(op).where(gte(op.created_at, since));
  const lastOp = (await db.d.select({ created_at: op.created_at }).from(op).orderBy(desc(op.id)).limit(1))[0]?.created_at ?? null;
  const autoOff = (await getSetting(db, 'autoMergeDisabled')) === '1';
  return {
    merged, autoMerged, signed: merged - autoMerged, reverted, awaiting, escalated, rejects,
    autoOff, autoMerge: Boolean(policy?.autoMerge) && !autoOff,
    ...await readLoopStatus(db),
    openUrgent,
    ops24h: ops!.c, tokens24h: { input: ops!.i, output: ops!.o }, lastOpAt: lastOp,
    credits24h: await creditsOf(db, since), // 额度口径：Pi 直连 1 token = 1 credit
    projectName: cfg ? path.basename(cfg.repoRoot) : 'hardesk', // 桥退役：项目名=仓目录名（Plane 拉取轨已删）
  };
}

/** 额度合计：用量 token 数直接相加（Pi 直连 1:1）。旧的 zcode 加成倍率随 zcode 轨一起删除，存量台账也按 1:1 计。 */
export async function creditsOf(db: DbHandle, since?: string): Promise<number> {
  const op = db.t.operations;
  const query = db.d.select({ i: op.input_tokens, o: op.output_tokens }).from(op);
  const rows = since ? await query.where(gte(op.created_at, since)) : await query;
  return rows.reduce((sum, r) => sum + (r.i ?? 0) + (r.o ?? 0), 0);
}

/** 日报（批 4 tRPC 起给类型；字段与 digestJson 字面量编译期对齐） */
export interface DigestJson {
  merged24h: { auto: number; signed: number };
  autoTitles: { id: string; title: string }[];
  awaiting: { id: string; title: string }[];
  report: PmReport;
}

export async function digestJson(db: DbHandle): Promise<DigestJson> {
  const day = new Date(Date.now() - 24 * 3600_000).toISOString().slice(0, 10);
  const recent = (await listTasks(db, false)).filter(t => t.updated_at >= day);
  const auto: TaskRow[] = [];
  for (const t of recent) {
    if (t.status !== 'merged') continue;
    if ((await listEvents(db, t.id)).some(e => e.kind === 'state_change' && String((e.payload as any).auto) === 'true')) auto.push(t);
  }
  return {
    merged24h: { auto: auto.length, signed: recent.filter(t => t.status === 'merged').length - auto.length },
    autoTitles: auto.map(t => ({ id: t.id, title: t.title })),
    awaiting: (await listTasks(db, false)).filter(t => t.status === 'awaiting_merge' || t.status === 'awaiting_human').map(t => ({ id: t.id, title: t.title })),
    report: await pmReport(db),
  };
}

/** harness 探测密钥守卫（批 7；批 5 起 tRPC harnessProbe 一处用）：
 *  已保存的 key（用户级 vault/环境变量）只发往已保存的 baseURL；表单换了 baseURL 而未随单带明文 key=拒发
 *  （key 绝不发往任意 URL）。拒绝走 status='auth_error'（前端现有分支直接显示 detail，形状零新增）。 */
export function resolveProbeKey(
  configuredBaseURL: string,
  apiKeyEnv: string,
  storedKey: string | null | undefined,
  formBaseURL?: unknown,
  formApiKey?: unknown,
): { target: string; apiKey: string } | { status: 'auth_error'; detail: string } {
  const norm = (u: string) => u.trim().replace(/\/+$/, '').toLowerCase();
  const inline = typeof formApiKey === 'string' ? formApiKey.trim() : '';
  const target = typeof formBaseURL === 'string' && formBaseURL.trim() ? formBaseURL.trim() : configuredBaseURL;
  if (inline) return { target, apiKey: inline }; // 明文 key 仅来自本次请求 body（先测后存）
  if (!storedKey) return { status: 'auth_error', detail: `key 未设置——用户级 vault 与环境变量 ${apiKeyEnv} 均无值` };
  if (norm(target) !== norm(configuredBaseURL)) {
    return { status: 'auth_error', detail: '已保存的 key 不发往未保存的 baseURL——换地址测试请在表单一并填入该地址的 key（先测后存）' };
  }
  return { target, apiKey: storedKey };
}

/** 项目子应用的 Context：viewer 由权限闸中间件放进来（c.var.viewer） */
type ProjectEnv = { Variables: { viewer: Viewer } };

/** 单项目路由器（Hono 子应用，链式定义：权限闸 → 入参校验 → 处理）：挂在 /api（单仓）或 /api/p/<项目名>
 *  （聚合）下。批 5 REST 收口后只有文件合同 6 条；逻辑全在服务层（workflow-files.ts / config-write.ts），
 *  与 tRPC 同名 procedure 同一份——服务层抛的 ContractError 由全局 onError 折成回包（见 contractBody）。
 *  ctx 可变（PUT /config 等就地刷新）。
 *  铁律：每条路由必须先过 authed(<action>) 才装得上 handler——不选 action 就编不过（不 default allow）。 */
function projectApp(ctx: ProjectCtx, identity: Identity): Hono<ProjectEnv> {
  const h = new Hono<ProjectEnv>();
  /** 权限闸中间件（项目路由唯一注册通道）。
   *  - schema 取 ctx.db.schema（DB 事实源，非路径名/别名）；
   *  - 未登录一律 401（REST 语义：未认证不给任何项目数据）；
   *  - 非 GET 先过 same-site 校验（跨站写拒收；无 Origin 的 curl/CLI 不受影响）；
   *  - AccessError → 对应状态码人话回包，其余异常上抛走全局 onError；
   *  - 通过的 viewer 放进 c.var.viewer。回包的 no-store 由全局响应头中间件统一加（/api 与 /trpc 同一处）。 */
  const authed = (action: AccessAction): MiddlewareHandler<ProjectEnv> => async (c, next) => {
    if (c.req.method !== 'GET' && !isSameSiteMutation(c.req.raw)) {
      return jres(c, 403, { error: '跨站写入已拒绝（Origin 与站点不符）' });
    }
    let viewer: Viewer;
    try {
      viewer = await identity.require(await identity.viewer(c.req.raw.headers), action, ctx.db.schema);
    } catch (err) {
      if (err instanceof AccessError) return jres(c, err.status, { error: err.message });
      throw err;
    }
    c.set('viewer', viewer);
    await next();
  };
  /** 入参校验不过的回包：与合同校验同款 400 { error, errors }（坏 JSON 不走这里——由全局 onError 折成 400） */
  const badBody = (result: { success: true } | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } }, c: Context) => {
    if (result.success) return;
    return jres(c, 400, { error: '请求体不符合要求', errors: result.error.issues.map(i => `${i.path.map(String).join('.')}: ${i.message}`) });
  };

  // —— 入参 schema 与 tRPC 同名 procedure 共用：请求体=文档本体/配置本体，query=流程名 ——
  const workflowBody = zValidator('json', workflowDocInput.shape.doc, badBody);
  const configBody = zValidator('json', putConfigInput.shape.config, badBody);
  const workflowQuery = zValidator('query', z.object({ name: workflowShape.shape.name }));

  // —— 工作流画布（Slice 2.7：n8n 同构单一真相）：Agent 与人的文件合同，合同书 workflows/SCHEMA.md ——
  //    GET=校验读取+挂卡联表（不合法但画得出来的也原样返回＋issues）；PUT=写入口（校验→原子落盘）；
  //    POST /validate=只校验不落盘（画布即时校验、Agent 起草管线先验后写）；GET /workflows=清单（含 broken）。
  h.get('/workflows', authed('read'), c => jres(c, 200, listWorkflowView(ctx.cfg.repoRoot)));
  h.get('/workflow', authed('read'), workflowQuery, async c => jres(c, 200, await readWorkflowView(ctx.cfg.repoRoot, ctx.db, c.req.valid('query').name)));
  h.put('/workflow', authed('manage'), workflowBody, async c => jres(c, 200, await saveWorkflowFile({ repoRoot: ctx.cfg.repoRoot, db: ctx.db, arConfig: ctx.arConfig, body: c.req.valid('json') })));
  h.post('/workflow/validate', authed('read'), workflowBody, c => { assertWorkflowDoc(c.req.valid('json')); return jres(c, 200, { ok: true }); });

  // —— 编制面（2026-11-05 Slice 1）：hardesk.json 读/写（写后校验+军团卡同步+ctx 刷新）——读取与写入都是管理权 ——
  h.get('/config', authed('manage'), c => jres(c, 200, { config: readHardeskConfig(ctx.cfg.repoRoot), warnings: ctx.legion?.warnings ?? [] }));
  h.put('/config', authed('manage'), configBody, async c => jres(c, 200, await saveHardeskConfig({ target: ctx, db: ctx.db, next: c.req.valid('json'), actor: c.get('viewer').id, via: 'api-config' })));

  // —— Agent 库（2026-12-21 甲档）：带版本的 Agent——人与 Agent 直接读写文件的对外合同，与 tRPC 同名 procedure
  //    （agentsList / agentsGet / agentsSave / agentsArchive / agentsVersions）共用 backend/agents-library.ts ——
  //    GET /agents=清单（坏文件单列在 broken 里）；GET /agents/:id=读一份；GET /agents/:id/versions=版本历史（每版完整快照）；
  //    PUT /agents/:id=保存（body=补丁＋可选 expectedVersion；新建=第 1 版，更新=内容真变了才 +1）；
  //    POST /agents/:id/archive=归档（幂等；归档后只读）。定义落项目根 agents/<id>.json。
  const agentIdParam = zValidator('param', z.object({ id: agentIdSchema }));
  const agentBody = zValidator('json', agentSaveBody, badBody);
  const library = () => ({ repoRoot: ctx.cfg.repoRoot, db: ctx.db });
  h.get('/agents', authed('read'), async c => jres(c, 200, await listLibraryAgents(library().repoRoot, library().db)));
  h.get('/agents/:id/versions', authed('read'), agentIdParam, async c => jres(c, 200, await listAgentVersions(ctx.db, c.req.valid('param').id)));
  h.get('/agents/:id', authed('read'), agentIdParam, async c => jres(c, 200, await getLibraryAgent(library().repoRoot, ctx.db, c.req.valid('param').id)));
  h.put('/agents/:id', authed('manage'), agentIdParam, agentBody, async c => {
    const body = c.req.valid('json');
    return jres(c, 200, await saveLibraryAgent({ ...library(), patch: { ...body.agent, id: c.req.valid('param').id }, expectedVersion: body.expectedVersion, actor: c.get('viewer').id, via: 'api-agents' }));
  });
  h.post('/agents/:id/archive', authed('manage'), agentIdParam, async c => jres(c, 200, await archiveLibraryAgent({ ...library(), id: c.req.valid('param').id, actor: c.get('viewer').id, via: 'api-agents' })));

  // —— 文件（2026-12-21 丙档）：真文件的上传与下载——与 tRPC filesList 共用 backend/files.ts ——
  //    POST /files=上传（multipart，字段名 file；流式落盘 .hardesk/files/<id>，500 MB 不进内存）→ 暂存输入；
  //    GET /files/:id=元数据；GET /files/:id/content=下载（只有编目后的产物 downloadable，输入一律 403 人话）。
  //    上传/下载不经 zValidator 的 json 体——multipart 与流式响应走原生。写权限与文件合同其余写口同级卡 manage。
  const fileIdParam = zValidator('param', z.object({ id: z.string().min(1) }));
  h.post('/files', authed('manage'), async c => {
    const incoming = (c.env as { incoming: IncomingMessage }).incoming; // @hono/node-server 绑定的原生请求流
    if (!incoming) return jres(c, 500, { error: '上传需要原生请求流（@hono/node-server）' });
    return jres(c, 200, await saveUploadedMultipartFile(ctx.db, ctx.cfg.repoRoot, incoming));
  });
  h.get('/files/:id', authed('read'), fileIdParam, async c => jres(c, 200, await getFileMeta(ctx.db, c.req.valid('param').id)));
  h.get('/files/:id/content', authed('read'), fileIdParam, async c => {
    const file = await openFileForDownload(ctx.cfg.repoRoot, await getFileMeta(ctx.db, c.req.valid('param').id));
    // 文件名进 content-disposition：RFC 5987 的 filename* 承非 ASCII；ASCII 兜底给不认 RFC 5987 的老客户端
    const asciiSafe = file.filename.replace(/[^\x20-\x7e]/g, '_').replaceAll('"', '_');
    return c.body(Readable.toWeb(file.stream) as ReadableStream, 200, {
      'content-type': file.mimeType,
      'content-length': String(file.sizeBytes),
      'content-disposition': `attachment; filename="${asciiSafe}"; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
    });
  });
  return h;
}

export async function createHardeskServer(opts: ServeOpts): Promise<Server> {
  const registry = opts.registry ?? [];
  const multi = registry.length > 0;
  // AR 三支柱（2026-12-20 项目化）：每个项目自己的存储（proj_<name>.ar_config 一行）；
  // 建线会话（tRPC arCreate/arConfig*）与该项目新建工作流的保存闸共用同一个存储。
  const arConfigOf = opts.arConfig ?? ((project, db, repoRoot) => createArConfigStore(pgArConfigPort(db), repoRoot));
  const projects = new Map<string, ProjectCtx>();
  if (multi) {
    for (const e of registry) {
      const r = await resolveCfg(e.repoRoot); // 各项目独立 db/军团/hardesk.json（分布式原则）
      projects.set(e.name, { name: e.name, db: r.db, cfg: r.cfg, policy: r.policy, overrides: opts.overrides, legion: r.legion,
        arConfig: arConfigOf(e.name, r.db, r.cfg.repoRoot), roles: createHarness(undefined, { repoRoot: r.cfg.repoRoot }) });
    }
  } else {
    projects.set('default', { name: 'default', db: opts.db, cfg: opts.cfg, policy: opts.policy, overrides: opts.overrides, legion: opts.legion,
      arConfig: arConfigOf('default', opts.db, opts.cfg.repoRoot), roles: createHarness(undefined, { repoRoot: opts.cfg.repoRoot }) });
  }
  // 静态托管指向引擎自带 frontend/dist（引擎相对路径）——2026-11-05 布局重构后引擎与目标仓分离，
  // 目标仓（repoRoot）下不再有前端，观察窗属于引擎本体（2026-11-06：src→server、web→frontend）。
  // HARDESK_DIST_DIR 可覆盖（测试用来模拟「前端未构建」分支）。
  const distDir = process.env.HARDESK_DIST_DIR
    ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'frontend', 'dist');

  // 逻辑沿旧 serveStatic 原样（dist 缺失提示语/穿越防护/SPA 回退/扩展名 MIME），仅换 Response 载体
  function serveStaticFile(c: Context, urlPath: string): Response {
    if (!existsSync(distDir)) {
      return c.body(`hardesk 观察窗 API 已就绪。前端未构建：cd web && pnpm install && pnpm build（或 HARDESK_PORT 换口）`, 200, { 'content-type': 'text/plain; charset=utf-8' });
    }
    let rel = urlPath === '/' ? 'index.html' : urlPath.slice(1);
    rel = rel.split('?')[0];
    const file = path.join(distDir, rel);
    if (!file.startsWith(distDir) || !existsSync(file)) {
      // SPA 回退：非 /api 路径一律回 index.html
      return c.body(new Uint8Array(readFileSync(path.join(distDir, 'index.html'))), 200, { 'content-type': 'text/html; charset=utf-8' });
    }
    const types: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };
    return c.body(new Uint8Array(readFileSync(file)), 200, { 'content-type': types[path.extname(file)] ?? 'application/octet-stream' });
  }

  const app = new Hono();
  // 全站响应头，必须在下游跑完之后加（2026-12-19 修）：handler 直接返回的 Response（tRPC 适配器、保留路由的 jres、
  // 兜底 404）不会带上事前 c.header() 设的值——事前设等于没设。页面迁到 tRPC 后认证数据因此一度丢了 no-store
  // （REST 时代是每条路由拿到 Response 后补的头）。Referrer-Policy 全站；/api 与 /trpc 一律 no-store
  // （认证后的数据不落共享缓存），拒绝回包（401/403）同样带上。
  app.use('*', async (c, next) => {
    await next();
    c.res.headers.set('Referrer-Policy', 'no-referrer');
    if (c.req.path.startsWith('/api/') || c.req.path.startsWith('/trpc/')) c.res.headers.set('Cache-Control', 'no-store');
  });
  // 身份路径的错误不输出原始异常（数据库错误可能附带参数）。
  app.onError((thrown, c) => {
    // 驱动错误还原成原始错误（Drizzle 的包装消息带 SQL 全文与参数值；见 pg.ts dbError）
    const err = (dbError(thrown) ?? thrown) as Error;
    const p = c.req.path;
    if (p === '/api/auth' || p.startsWith('/api/auth/')) {
      console.error('[identity] 未处理异常：', err.name);
      return jres(c, 500, { error: '身份服务内部错误（详情见服务端日志）' });
    }
    // 文件合同服务层的人话错误：状态码与附加数据照服务层给的（与 tRPC 同名 procedure 同一份人话）
    if (err instanceof ContractError) return jres(c, err.status, contractBody(err));
    // 保留路由的请求体不是合法 JSON：400 人话。入参校验中间件读体失败时 Hono 抛 HTTPException(400)，消息为
    // 「Malformed JSON in request body」、不带 cause——不折算就是 500（旧 readBody 把坏 JSON 当空文档、再由合同
    // 校验报 400；这里把 400 说清原因）。Hono 文案变了也只是退回通用的「请求不合法」，仍是 400。
    if (err instanceof HTTPException && err.status === 400 && p.startsWith('/api/')) {
      return jres(c, 400, { error: /malformed json/i.test(err.message) ? '请求体必须是有效的 JSON' : '请求不合法' });
    }
    if (err instanceof SyntaxError && p.startsWith('/api/')) return jres(c, 400, { error: '请求体必须是有效的 JSON' });
    return jres(c, 500, { error: String((err as Error).message ?? err) });
  });

  // —— 身份与访问（批 7）：makeIdentity 本地身份源（Better Auth 会话 + public 成员表）。
  // 生产恒建实例：读 HARDESK_AUTH_URL/HARDESK_AUTH_SECRET，无任何 env 关认证的口子；
  // ServeOpts.identity 仅测试可注入（NODE_ENV=test 外传入即抛）。
  if (opts.identity && process.env.NODE_ENV !== 'test') {
    throw new Error('ServeOpts.identity 仅测试可注入（生产身份恒由 makeIdentity() 构造——无 env 免认证口子）');
  }
  const identity = opts.identity ?? makeIdentity();
  if (opts.arCheckRun && process.env.NODE_ENV !== 'test') {
    throw new Error('ServeOpts.arCheckRun 仅测试可注入（生产的「验证并启用」恒走真实执行器）');
  }
  const arCheckRun = opts.arCheckRun;

  // REST 保留第 1 条——登录/登出（identity.authHandler 只认 sign-in/sign-out 两端点，其余 /api/auth/* 一律 404）。
  // 注册铁律：先于一切 catch-all。非 GET 同过 same-site 校验（跨站伪造的 sign-out 拒收）。
  app.all('/api/auth/*', async c => {
    if (c.req.method !== 'GET' && !isSameSiteMutation(c.req.raw)) return jres(c, 403, { error: '跨站请求已拒绝（Origin 与站点不符）' });
    return identity.authHandler(c.req.raw);
  });

  // REST 保留——MCP 的 OAuth 回调（2026-12-21 丙档）：授权服务器把浏览器带回 /api/mcp-oauth/callback?state&code。
  // 保险箱是用户级的、不分项目，所以单仓与聚合模式都只挂这一处；必须挂在文件合同之前——合同子应用对不认识的
  // /api/ 路径回 404，挂在它后面就到不了这里。回调不读 Hardesk 会话（授权服务器重定向时带不上），只认 state。
  app.route('/api/mcp-oauth', mcpOauthRoutes());

  // REST 保留——会话的三个接口（2026-12-21 乙档，规格 05）：列历史、发事件、实时流（SSE 走不了 tRPC）。
  // 会话是项目数据：单仓挂 /api/sessions，聚合模式每项目 /api/p/<项目名>/sessions；外面包一层项目作用域——
  // 人发的事件在这里落表后交给会话处理器（自定义工具结果回传、工具批准、聊天会话起一轮），处理器据此知道在哪个项目里干活。
  const scopedSessionRoutes = (pcx: ProjectCtx) => {
    const scoped = new Hono();
    scoped.use('*', async (c, next) => sessionScope({ db: pcx.db, repoRoot: pcx.cfg.repoRoot }, next));
    scoped.route('/', sessionRoutes(pcx, identity));
    return scoped;
  };
  installSessionEventHandlers();
  // 必须挂在文件合同之前：合同子应用对不认识的 /api/ 路径回 404，挂在它后面就到不了这里
  if (multi) {
    for (const [name, pcx] of projects) app.route(`/api/p/${name}/sessions`, scopedSessionRoutes(pcx));
  } else {
    app.route('/api/sessions', scopedSessionRoutes(projects.get('default')!));
  }

  // REST 保留——渠道的入站回调（2026-12-22 丁档，规格 08「渠道连接」）：聊天渠道的平台回调打到这里（不走登录，
  // 靠各渠道自己的签名／令牌校验）。同样是项目数据、同样包一层项目作用域；同样必须挂在文件合同之前。
  const scopedChannelRoutes = (pcx: ProjectCtx) => {
    const scoped = new Hono();
    scoped.use('*', async (c, next) => sessionScope({ db: pcx.db, repoRoot: pcx.cfg.repoRoot }, next));
    scoped.route('/', channelRoutes(pcx));
    return scoped;
  };
  if (multi) {
    for (const [name, pcx] of projects) app.route(`/api/p/${name}/channels`, scopedChannelRoutes(pcx));
  } else {
    app.route('/api/channels', scopedChannelRoutes(projects.get('default')!));
  }
  // Webhook 投递器（2026-12-22 丁档，规格 08「Webhook 通知」）：重试间隔是秒级，不能搭引擎拍的节拍——每个项目一个
  // 独立的轮询器；服务器关掉时一并停掉。
  const stopWebhooks = [...projects.values()].map(pcx => startWebhookDispatcher(pcx.db));

  // REST 保留第 2–7 条——文件合同（工作流 4 条 + hardesk.json 2 条）。命名空间：单仓挂 /api，聚合模式每项目
  // 一个子应用挂 /api/p/<项目名>（每项目独立 db/cfg/军团）。项目清单与其余一切读写都走 tRPC。
  if (multi) {
    for (const [name, pcx] of projects) app.route(`/api/p/${name}`, projectApp(pcx, identity));
  } else {
    app.route('/api', projectApp(projects.get('default')!, identity));
  }

  // —— tRPC 数据面（批 4 起）：页面取数的唯一通道，顶层 /trpc。router 闭包内建拿 projects 活引用
  //    （配置保存就地刷新 ctx 即时生效）；project 输入语义：单仓缺省 default，多仓必须带别名（镜像 /api/p/<name>）。
  //    createContext 验同一 identity 的会话；GET 查询不卡 same-site，非 GET（httpBatchLink 查询+变更混装轨）
  //    按 same-site 校验拒跨站——无 Origin 的 curl/CLI 不受影响。
  //    注册铁律：先于下方 catch-all（否则会被静态托管吞掉）、后于 auth 路由。
  const appRouter = buildAppRouter({ projects, multi, registry, identity, arCheckRun });
  app.use('/trpc/*', trpcServer({
    router: appRouter,
    endpoint: '/trpc',
    createContext: async ({ req }) => {
      if (req.method !== 'GET' && !isSameSiteMutation(req)) {
        throw new TRPCError({ code: 'FORBIDDEN', message: '跨站写入已拒绝（Origin 与站点不符）' });
      }
      return { viewer: await identity.viewer(req.headers) };
    },
  }));
  // 终局兜底（注册在全部具体路由之后，首中即胜）：/api/* 未命中=旧 404 人话（多项目模式带
  // 命名空间提示/无此项目；错误消息里的路径与旧分发器一致用归一后的 /api/<route> 形态）；
  // 非 /api 任意方法=静态托管（含 SPA 回退）——与旧分发器同构。
  app.all('*', c => {
    const p = c.req.path;
    if (p.startsWith('/api/')) {
      const m = c.req.method;
      if (multi) {
        const ns = p.match(/^\/api\/p\/([^/]+)(\/.*)?$/);
        if (ns) {
          if (!projects.has(ns[1])) return jres(c, 404, { error: `无此项目 ${ns[1]}（tRPC projects 查询看清单）` });
          return jres(c, 404, { error: `无此路由 ${m} ${'/api' + (ns[2] ?? '/')}（REST 只留认证与文件合同，其余走 /trpc）` });
        }
        return jres(c, 404, { error: '多项目模式：REST 路由形如 /api/p/<项目名>/workflow 或 /config（其余走 /trpc，入参带 project）' });
      }
      return jres(c, 404, { error: `无此路由 ${m} ${p}（REST 只留认证与文件合同，其余走 /trpc）` });
    }
    return serveStaticFile(c, p); // 页面本体全局唯一（含 SPA 回退）
  });

  // 只建不 listen（测试自管 listen(0)）；默认走 node:http createServer，返回的就是原生 Server
  const server = createAdaptorServer({ fetch: app.fetch }) as unknown as Server;
  // close 时连带关掉各项目 db 句柄（Windows 下 WAL 文件锁，不关则临时目录清不掉；PG 池共享——fire-and-forget 摘缓存即可）
  const rawClose = server.close.bind(server);
  server.close = ((callback?: (err?: Error) => void) => {
    for (const stop of stopWebhooks) { try { stop(); } catch { /* 已停 */ } }
    for (const pcx of projects.values()) { try { pcx.db.close().catch(() => { /* 已关 */ }); } catch { /* 已关 */ } }
    return rawClose(callback);
  }) as typeof server.close;
  // 测试入口（批 1）：把 router 挂到返回的 server 上，供测试用 createCaller 直接调 procedure（仅测试环境）
  if (process.env.NODE_ENV === 'test') {
    (server as TestServer).appRouter = appRouter;
  }
  return server;
}

/** 测试专用：挂在 server 上的 appRouter（非测试环境恒 undefined） */
export type TestServer = Server & { appRouter?: ReturnType<typeof buildAppRouter> };
export function testAppRouterOf(server: Server): ReturnType<typeof buildAppRouter> | undefined {
  return (server as TestServer).appRouter;
}

/** cli serve 入口：起服并保持进程；有工作区注册表自动进多项目聚合模式 */
export async function startServe(opts: ServeOpts, manageSignals = true): Promise<Server> {
  // M9 L2：口决策移到下方 decidePort（显式钉死/被占 OS 分配）
  const registry = opts.registry ?? listWorkspaces(); // CLI 未显式传时读全局注册表
  const server = await createHardeskServer({ ...opts, registry });
  // M9 L2 OS 仲裁：显式口被占直接报占用者；首选被占→端口 0 由 OS 原子分配（发现文件+打印）
  const explicit = opts.port ?? (process.env.HARDESK_PORT ? Number(process.env.HARDESK_PORT) : undefined);
  let decision;
  try {
    decision = decidePort(explicit, snapshotListeners());
  } catch (err) {
    throw err; // 显式口被占：人话已含占用者身份
  }
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    // 本机默认 127.0.0.1（安全缺省）；容器/服务器用 HARDESK_BIND=0.0.0.0 放行（Dockerfile 已设）
    server.listen(decision.port, process.env.HARDESK_BIND ?? '127.0.0.1', () => resolve());
  });
  const actualPort = (server.address() as { port: number }).port;
  // M9 L1 自登记：名册留痕（退出摘除——serve 进程退出钩子）
  registerLivePort(opts.cfg.repoRoot, { port: actualPort, pid: process.pid, component: 'serve', startedAt: new Date().toISOString() });
  const onExit = () => unregisterLivePort(opts.cfg.repoRoot, actualPort, process.pid);
  process.once('exit', onExit);
  server.once('close', () => { process.off('exit', onExit); onExit(); });
  if (manageSignals) {
    process.once('SIGINT', () => { onExit(); process.exit(0); });
    process.once('SIGTERM', () => { onExit(); process.exit(0); });
  }
  // 发现文件：固定入口读它跳真实口（书签不失效）
  const discovery = path.join(opts.cfg.repoRoot, '.hardesk', 'serve.port');
  mkdirSync(path.dirname(discovery), { recursive: true });
  writeFileSync(discovery, String(actualPort));
  console.log(`hardesk 观察窗：http://127.0.0.1:${actualPort}（bind 127.0.0.1 本机；发现文件 .hardesk/serve.port）`);
  if (decision.mode === 'os-assigned' && decision.blockedBy) {
    console.log(`（首选 ${DEFAULT_SERVE_PORT} 被 PID ${decision.blockedBy.pid}（${decision.blockedBy.process}）占用，已由 OS 分配 ${actualPort}——HARDESK_PORT 可显式钉口）`);
  }
  if (registry.length > 0) {
    console.log(`多项目聚合模式（${registry.length} 仓）：`);
    for (const e of registry) console.log(`  [${e.name}] ${e.repoRoot}`);
    console.log(`  数据面：/trpc（入参带 project）｜文件合同：/api/p/${registry[0].name}/workflow`);
  } else {
    console.log('单仓模式（workspace add 登记多仓后自动切聚合模式）｜数据面：/trpc｜文件合同：/api/workflow、/api/config');
  }
  return server;
}

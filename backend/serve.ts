// hardesk 观察窗 serve（M5 起建，M7a 多项目化，2026-11-12 Hono 化）：路由归 Hono，承载用
// @hono/node-server 的 createAdaptorServer——只建 server 不 listen（测试自管 listen(0)），对外仍是
// 原生 node:http Server，close/address/listen 语义与迁移前完全一致。
// 端口 HARDESK_PORT ?? 4319（并行会话纪律），bind 127.0.0.1 本机观察窗不对外。
// M7a 双模式：无工作区注册表=单仓路由原样（向后兼容）；有注册表=GET /api/projects +
//   全路由 /api/p/<项目名>/<route> 命名空间隔离（每项目独立 db/cfg/秘书会话，分布式原则不动）。
// 批 7 身份化：makeIdentity（auth.ts，Better Auth 会话+public 成员表）接管认证——REST 每路由显式
//   action 闸（read/file/approve/manage，schema 以 ctx.db.schema 为事实源）、/api/auth 登录登出、
//   identity-http.ts 挂 /api/identity/*。未认证不给任何项目数据；非 GET 一律 same-site 校验。
import { Server } from 'node:http';
import { readFileSync, existsSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeIdentity, AccessError, type AccessAction, type Identity, type Viewer } from './auth.js';
import { mountIdentity, isSameSiteMutation } from './identity-http.js';
import { Hono, type Context } from 'hono';
import { createAdaptorServer } from '@hono/node-server';
import { trpcServer } from '@hono/trpc-server';
import { TRPCError } from '@trpc/server';
import { buildAppRouter } from './trpc/router.js';
import { DB, listTasks, listEvents, listAgents, getSetting, setSetting, insertEvent, insertBrief, TaskRow, listBriefs, resolveBrief, openUrgentBriefs, autoResolveBriefs, recordOp, TERMINAL_STATUSES, listArtifacts, getArtifact } from './db.js';
import { foldGateStatus, mergeAndCloseAsync, retryTaskMerge, transitionTask, resolveSlot, createTask, TickPolicy, resolveDecompose, resolveNovel, latestDecomposeDraft, syncStation, listWorkflowFiles, loadWorkflowForCanvas, type DecomposeDraftSubtask, type NovelDisposition, type HumanActor, resolveSignoff, resumeTask } from './engine.js';
import { MergeInProgressError, mergeLeases } from './merge-lock.js';
import { RepoConfig } from './worktree.js';
import { pmReport, askContextFor, type PmReport } from './report.js';
import { createHarness, type HarnessAdapter, type HarnessKind } from './harness/adapter.js';
import { savePiProvider, validateProviderInput, ProviderInputError } from './harness/provider-config.js';
import { revertMerge } from './worktree.js';
import { shouldDowngradeAutoMerge } from './risk.js';
import { resolveCfg } from './config.js';
import { writeHardeskConfig } from './config-write.js';
import { listMcpServers, createMcpServer, updateMcpServer, discoverMcpServer, approveMcpTool, emergencyDisableMcp, McpRegistryError } from './mcp.js';
import { loadSkills, normalizeBindings, invalidateSkillsCache } from './skills.js';
import { collectStationBreakIssues, collectWorkflowIssues, edgeKindsOf, parseWorkflowDoc, type WorkflowDoc } from './workflow.js';
import { collectProjectIssues } from './workflow-project.js';
import { AR_RESPONSIBILITIES, ArError, checkArPillar, createArSession, listArSessions, updateArSession, type ArRun } from './ar.js';
import { ArConfigError, ArNotReadyError, createArConfigStore, pgArConfigPort, requireArReady, type ArConfigStore } from './ar-config.js';
import { readHarnessMode } from './doctor.js';
import { listProposals, proposerStatus, proposerPause, proposerResume } from './db.js';
import { parseIntakeMaterials, INTAKE_PRODUCER, getTask, insertArtifact, latestArtifact } from './db.js';
import { latestHold } from './pipeline.js';
import { parseKnowledge, searchKnowledge } from './knowledge.js';
import type { LegionMeta } from './relations.js';
import { listWorkspaces, type WorkspaceEntry } from './workspace.js';
import { readLoopStatus, stopLoop } from './loop.js';
import { resolveKey, setKey, deleteKey, maskKey, keySource } from './credentials.js';
import { assembleHrMaterial, hrAnalysisPrompt, recordHrProposal, latestHrProposals, resolveHrProposal, type HrAnalysisResult } from './hr.js';

// 端口活扫 3s TTL 缓存：PowerShell 采集 3~4s，页面刷新不该每次都付
let portsCache: { at: number; body: unknown } | null = null;
import { decidePort, snapshotListeners, registerLivePort, unregisterLivePort, DEFAULT_SERVE_PORT, loadLedger, classifyPort } from './ports.js';

/** tRPC ports 用的机器级快照缓存（3s TTL，与 REST 全局 /api/ports 的 portsCache 同思路）：缓存只存与项目
 *  无关的原始数据（ledger + listeners），分类按调用方 repoRoot 现算。批 2 语义合并后 REST 与 tRPC 共用此源。 */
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
    { cwd: repoRoot, maxBuffer: 20 * 1024 * 1024, encoding: 'utf8' },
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
  roles: HarnessAdapter; // M11：执行器中立角色集（pi/zcode 按项目 hardesk.json harness）
  harnessBase: HarnessKind; // M11b：hardesk.json 基线值（settings 覆盖后的有效值切换时重算 roles 用）
}

export interface ServeOpts {
  db: DB;
  cfg: RepoConfig;
  policy?: TickPolicy;
  port?: number;
  overrides?: ProjectOverrides;
  /** 多项目注册表（M7a）：非空=聚合模式（/api/projects + /api/p/<name>/*） */
  registry?: WorkspaceEntry[];
  legion?: LegionMeta;
  /** M11：单项目模式执行器选择（多项目模式按各仓 hardesk.json 自决） */
  harness?: HarnessKind;
  /** 测试专用身份注入（批 7）：仅 process.env.NODE_ENV === 'test' 时生效，非 test 环境传入即抛错。
   *  生产身份恒由 makeIdentity() 构造（读 HARDESK_AUTH_URL/HARDESK_AUTH_SECRET）——不存在任何
   *  env 关认证的口子；同一实例流经 REST 闸 / mountIdentity / tRPC createContext。 */
  identity?: Identity;
  /** AR 三支柱的实例级配置存储：缺省=PG（public 表）。测试注入内存实现，不碰真实实例的那一行。 */
  arConfig?: ArConfigStore;
  /** 测试专用：「验证并启用」的模型调用替身——与 identity 同一条纪律，非 test 环境传入即抛错。 */
  arCheckRun?: ArRun;
}

/** JSON 应答（与旧 json() 逐字对齐：2 空格缩进 + application/json; charset=utf-8） */
function jres(c: Context, code: number, body: unknown): Response {
  return c.body(JSON.stringify(body, null, 2), code as never, { 'content-type': 'application/json; charset=utf-8' });
}

function badRequest(c: Context, msg: string): Response {
  return jres(c, 400, { error: msg });
}

/** 工作流文档校验不过的统一回包（批 B）：error=全部人话连成一串（老调用方照旧读它），errors=逐条（画布逐条定位） */
function badDoc(c: Context, issues: string[]): Response {
  return jres(c, 400, { error: issues.join('；'), errors: issues });
}

/** 批 D 保存守卫（REST/tRPC 写产道同源）：在途单（非终态；tasks.workflow 缺省=dev）停着的工位，
 *  这次保存不许删/改名（只认在途单还引用着的节点名；引擎读当前文档，边节点一并改好的重命名安全）。
 *  旧档读不了=无从比对，让路（既有孤儿不当新阻塞）。返回人话列表（空=放行）。 */
export async function workflowSaveGuard(db: DB, repoRoot: string, wfName: string, next: WorkflowDoc): Promise<string[]> {
  let oldRaw: unknown = null;
  try { oldRaw = JSON.parse(readFileSync(path.join(repoRoot, 'workflows', `${wfName}.json`), 'utf8')); } catch { /* 无旧档/坏档：没有可比参照 */ }
  const refs = (await listTasks(db)) // 默认排除终态（merged/abandoned）——只有在途单才被工位改名弄断
    .filter(t => (t.workflow ?? 'dev') === wfName && !!t.station)
    .map(t => ({ taskId: t.id, station: t.station! }));
  return collectStationBreakIssues(refs, oldRaw, next);
}

/** 读请求体（与旧 readBody 同语义：空体/坏 JSON 一律 {}，永不 reject） */
async function readBody(c: Context): Promise<any> {
  try {
    const raw = await c.req.text();
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

// AR drafts include a canvas document; bound both declared and streamed bytes before JSON parsing.
export const AR_MAX_BODY_BYTES = 1024 * 1024;
async function readArBody(c: Context): Promise<{ input: unknown } | { denial: Response }> {
  const tooLarge = () => jres(c, 413, { error: 'AR 请求体过大（上限 1 MiB）' });
  if (Number(c.req.header('content-length')) > AR_MAX_BODY_BYTES) return { denial: tooLarge() };
  const reader = c.req.raw.body?.getReader();
  if (!reader) return { denial: badRequest(c, 'AR 请求体必须是有效的 JSON') };
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let bytes = 0;
    let text = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > AR_MAX_BODY_BYTES) return { denial: tooLarge() };
      text += decoder.decode(value, { stream: true });
    }
    return { input: JSON.parse(text + decoder.decode()) as unknown };
  } catch {
    return { denial: badRequest(c, 'AR 请求体必须是有效的 JSON') };
  } finally {
    reader.releaseLock();
  }
}

export async function fullId(db: DB, short: string): Promise<string | null> {
  const rows = await db.sql`SELECT id FROM tasks WHERE id LIKE ${short + '%'}`;
  const row = (rows as unknown as { id: string }[])[0];
  return row?.id ?? null;
}

/** 板面行（批 4 tRPC 起给类型——REST/tRPC 双轨同一形状；字段与 boardJson 字面量编译期对齐） */
export interface BoardTask {
  skills: string[];
  id: string;
  title: string;
  status: string;
  parent: string | null;
  branch: string | null;
  retries: number;
  gates: ReturnType<typeof foldGateStatus>; // 门禁聚合（含动态 design_review 第四闸）
  escalation: string[];
  workflow: string | null;
  station: string | null;
  integration?: { strategy: string; intents: { base: string; branch: string }; safety: string; verification: string; resolution?: string } | null; // 最近一份整合判定书（integration_verdict）
  archivedAt: string | null;
  updatedAt: string;
  /** 合并瞬态（2026-11-13 案）：任务级合并租约活着→ { since }（存活秒数锚点）；不在合并→ null。
   *  不新增 TASK_STATUS——TRANSITIONS/bridge/白名单零涟漪；服务端租约为单一稳定源，30s+ 全程不闪。 */
  merging: { since: string } | null;
}

export async function boardJson(db: DB, includeArchived = false): Promise<BoardTask[]> {
  const tasks = (await listTasks(db, false)).filter(t => includeArchived || !t.archived_at); // Slice 2.8：归档正交——默认不显，?archived=1 全见
  const esc = (await db.sql`SELECT task_id, severity FROM escalations WHERE status='open'`) as unknown as any[];
  const merging = await mergeLeases(db); // 活租约（含 CLI 独立进程持有的）：瞬态信号同源
  const skillsOf = async (taskId: string): Promise<string[]> => { // Slice 3.5：任务最近一次带技能的工位（显形徽章）
    const evs = (await db.sql`SELECT payload FROM events WHERE task_id=${taskId} AND kind='cost' ORDER BY id DESC LIMIT 20`) as unknown as any[];
    for (const e of evs) { try { const p = JSON.parse(e.payload); if (Array.isArray(p.skills) && p.skills.length > 0) return p.skills; } catch { /* 跳过 */ } }
    return [];
  };
  const integrationOf = async (taskId: string) => { // 整合判定书取最近一份（无则 null；板面一行一签不堆历史）
    const rs = (await db.sql`SELECT payload FROM events WHERE task_id=${taskId} AND kind='integration_verdict' ORDER BY id DESC LIMIT 1`) as unknown as any[];
    if (!rs.length) return null;
    try {
      const p = JSON.parse(rs[0].payload);
      return { strategy: String(p.strategy ?? ''), intents: { base: String(p.intents?.base ?? ''), branch: String(p.intents?.branch ?? '') }, safety: String(p.safety ?? ''), verification: String(p.verification ?? ''), ...(p.resolution ? { resolution: String(p.resolution) } : {}) };
    } catch { return null; }
  };
  const out = [];
  for (const t of tasks) {
    out.push({
      skills: await skillsOf(t.id),
      id: t.id,
      title: t.title,
      status: t.status,
      parent: t.parent_task_id ?? null,
      branch: t.branch,
      retries: t.retries,
      gates: foldGateStatus(await listEvents(db, t.id)),
      escalation: esc.filter(x => x.task_id === t.id).map(x => x.severity),
      workflow: t.workflow ?? null, // Slice 3a：PM 选定的管线（板面可见路由结果）
      station: t.station ?? null, // Slice 3a：图上工位（执行位置）
      integration: await integrationOf(t.id), // 最近一份整合判定书（有冲突恢复史的板面可见）
      archivedAt: t.archived_at ?? null,
      updatedAt: t.updated_at,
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
  agentCards: number;
  workflow: string;
  heartbeat: string | null;
  loopRunning: boolean;
  openUrgent: number;
  ops24h: number;
  tokens24h: { input: number; output: number };
  lastOpAt: string | null;
  credits24h: number;
  projectName: string;
}

export async function statsJson(db: DB, policy?: TickPolicy, cfg?: RepoConfig): Promise<StatsJson> {
  const merged = ((await db.sql`SELECT COUNT(*)::int AS c FROM tasks WHERE status = 'merged'`) as unknown as { c: number }[])[0].c;
  const autoMerged = ((await db.sql`SELECT COUNT(*)::int AS c FROM events WHERE kind='state_change' AND payload LIKE '%"auto":true%'`) as unknown as { c: number }[])[0].c;
  const reverted = ((await db.sql`SELECT COUNT(*)::int AS c FROM events WHERE kind = 'transition_note' AND payload LIKE '%已回滚合并%'`) as unknown as { c: number }[])[0].c;
  // 等人拍板的单：老线的待签（awaiting_merge）＋手搭流程里停下等人的（awaiting_human——人工签收、交付不齐、
  // 连续退回……都要人拍板）。以前只数 awaiting_merge，手搭流程停在人工节点时看板「待签」仍是 0（2026-12-04 验收踩到）
  const awaiting = ((await db.sql`SELECT COUNT(*)::int AS c FROM tasks WHERE status IN ('awaiting_merge', 'awaiting_human')`) as unknown as { c: number }[])[0].c;
  const escalated = ((await db.sql`SELECT COUNT(*)::int AS c FROM escalations WHERE status = 'open'`) as unknown as { c: number }[])[0].c;
  const rejects = ((await db.sql`SELECT COUNT(*)::int AS c FROM events WHERE kind='gate_result' AND payload LIKE '%"gate":"review"%' AND payload LIKE '%"passed":false%'`) as unknown as { c: number }[])[0].c;
  // Slice 2.8：战报与台账（human-waiting 判据 + 24h 执行/成本）
  const openUrgent = await openUrgentBriefs(db);
  const since = new Date(Date.now() - 24 * 3600_000).toISOString();
  const ops = ((await db.sql`SELECT COUNT(*)::int AS c, COALESCE(SUM(input_tokens),0)::float i, COALESCE(SUM(output_tokens),0)::float o FROM operations WHERE created_at >= ${since}`) as unknown as any[])[0];
  const lastOp = ((await db.sql`SELECT created_at FROM operations ORDER BY id DESC LIMIT 1`) as unknown as any[])[0]?.created_at ?? null;
  const autoOff = (await getSetting(db, 'autoMergeDisabled')) === '1';
  return {
    merged, autoMerged, signed: merged - autoMerged, reverted, awaiting, escalated, rejects,
    autoOff, autoMerge: Boolean(policy?.autoMerge) && !autoOff,
    agentCards: (await listAgents(db)).length,
    workflow: policy?.workflow ? '自定义' : '默认链',
    ...await readLoopStatus(db),
    openUrgent,
    ops24h: ops.c, tokens24h: { input: ops.i, output: ops.o }, lastOpAt: lastOp,
    credits24h: await creditsOf(db, since), // Slice 3.5：额度口径（÷1.5 zcode 加成/÷1.0 pi）
    projectName: cfg ? path.basename(cfg.repoRoot) : 'hardesk', // 桥退役：项目名=仓目录名（Plane 拉取轨已删）
  };
}

/** Slice 3.5 额度换算：GLM 自家 plan 走 zcode=加成通道（1 credit 花 1.5 用量→÷1.5）；pi 直连 1:1。
 *  轨道判据=ops.harness（存量 NULL 视同 zcode——M11 后全程 zcode 实况）。 */
export async function creditsOf(db: DB, since?: string): Promise<number> {
  const mult = (h: string | null) => (h === 'pi' ? 1 : 1.5);
  const rows = since
    ? await db.sql`SELECT harness, input_tokens i, output_tokens o FROM operations WHERE created_at >= ${since}`
    : await db.sql`SELECT harness, input_tokens i, output_tokens o FROM operations`;
  return (rows as unknown as any[]).reduce((sum, r) => sum + (r.i + r.o) / mult(r.harness), 0);
}

/** 日报（批 4 tRPC 起给类型；字段与 digestJson 字面量编译期对齐） */
export interface DigestJson {
  merged24h: { auto: number; signed: number };
  autoTitles: { id: string; title: string }[];
  awaiting: { id: string; title: string }[];
  report: PmReport;
}

export async function digestJson(db: DB, pmSlug?: string): Promise<DigestJson> {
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
    report: await pmReport(db, pmSlug),
  };
}

/** harness 探测密钥守卫（批 7，REST /api/harness/probe 与 tRPC harnessProbe 共用——tRPC 侧 import 复用）：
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

/** 三支柱就绪闸（新建工作流的写入口共用）：未就绪=409 { code: 'ar_not_ready', problems }，就绪=undefined。
 *  覆盖已有工作流文件的保存不走这里——门槛只管新建，已有管线的查看、编辑、运行不受影响。 */
async function arNotReadyDenial(c: Context, store: ArConfigStore): Promise<Response | undefined> {
  try { await requireArReady(store); } catch (err) {
    if (err instanceof ArNotReadyError) return jres(c, 409, { error: err.message, code: err.code, problems: err.problems });
    throw err;
  }
  return undefined;
}

/** 项目路由 handler 的 Context：按 '/:id' 形状类型化（本项目全部带参路由只有 :id）——泛型裸 Context
 *  会让 c.req.param('id') 退化成 string|undefined，这里保住 string。 */
type RouteContext = Context<import('hono').Env, '/:id'>;

/** 已认证 handler 形状（批 7 REST 适配）：第二参=通过权限闸的 viewer。直接把这种 handler 喂给
 *  h.get/h.post 会类型报错（viewer 不满足 Hono 的 next 形参）——路由因此绕不开闸，新路由不选
 *  action 就编不过（不 default allow）。 */
type AuthedHandler = (c: RouteContext, viewer: Viewer) => Response | Promise<Response>;

/** 权限闸产道：项目路由唯一注册通道（无正则变更白名单——每路由显式 action，先决权限后干活）。
 *  - schema 取 ctx.db.schema（DB 事实源，非路径名/别名）；
 *  - 未登录一律 401（REST 语义：未认证不给任何项目数据）；
 *  - 非 GET 先过 same-site 校验（跨站写拒收；无 Origin 的 curl/CLI 不受影响）；
 *  - AccessError→对应状态码人话回包，其余异常上抛走全局 onError；
 *  - 回包一律 no-store（认证后的数据不落共享缓存）。 */
function permissionGate(ctx: ProjectCtx, identity: Identity) {
  return (action: AccessAction, fn: AuthedHandler) => async (c: Context): Promise<Response> => {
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
    const res = await fn(c as RouteContext, viewer);
    res.headers.set('cache-control', 'no-store');
    return res;
  };
}

/** 全局层（机器级/无项目 schema）门禁：成功={viewer}，AccessError={denial 回包}；其余异常上抛 */
async function globalGate(c: Context, identity: Identity, action: AccessAction): Promise<{ viewer: Viewer } | { denial: Response }> {
  try {
    return { viewer: await identity.require(await identity.viewer(c.req.raw.headers), action) };
  } catch (err) {
    if (err instanceof AccessError) return { denial: jres(c, err.status, { error: err.message }) };
    throw err;
  }
}

/** 单项目路由器（Hono 子应用）：挂在 /api（单仓）或 /api/p/<项目名>（聚合）下，
 *  路径/方法/状态码/JSON 体与旧字符串分发逐字对齐。ctx 可变（PUT /config 等就地刷新）。
 *  批 7：全部路由经 permissionGate 显式挂 action（read=成员可读；file=成员可写（进件/问卡/
 *  战报已知悉/归档）；approve=审批员（合并/重试/打回/拆解裁决）；manage=实例管理员（ports/config/
 *  workflow 写/废弃/novel/revert/HR 裁决/harness 密钥与探测/清单/proposer 熔断/loop 停）。 */
function projectApp(ctx: ProjectCtx, identity: Identity, arConfig: ArConfigStore): Hono {
  const h = new Hono();
  const authed = permissionGate(ctx, identity);
  /** 人工决策审计身份（批 7）：userId=稳定会话身份，project=ctx.db.schema（授权与审计同源，
   *  别名/改名不作数）——REST 全部引擎人工动词统一走它（与 tRPC 轨同款）。 */
  const humanActor = (viewer: Viewer): HumanActor => ({ userId: viewer.id, project: ctx.db.schema });

  h.get('/board', authed('read', async c => jres(c, 200, await boardJson(ctx.db, c.req.query('archived') === '1'))));
  h.get('/agents', authed('read', async c => jres(c, 200, await listAgents(ctx.db))));
  h.get('/legion', authed('read', async c => jres(c, 200, { cards: await listAgents(ctx.db), ...(ctx.legion ?? { relations: [], defaultsApplied: true, warnings: ['未解析'] }) })));
  h.get('/ports', authed('manage', c => { // 单仓模式入口（多项目模式在全局层另有无缓存版）——机器级敏感面，管理员
    const ledger = loadLedger();
    const listeners = snapshotListeners();
    const pctx = { repoRoot: ctx.cfg.repoRoot, claims: ledger.claims, forbidden: ledger.forbidden };
    return jres(c, 200, {
      listeners: listeners.map(l => ({ ...l, ...classifyPort(l, pctx) })),
      claims: ledger.claims,
      forbidden: ledger.forbidden,
      ...(ledger.warning ? { warning: ledger.warning } : {}),
    });
  }));
  h.get('/proposals', authed('read', async c => jres(c, 200, { entries: await listProposals(ctx.db, 50) })));
  h.get('/proposer', authed('read', async c => jres(c, 200, await proposerStatus(ctx.db))));
  h.post('/proposer/pause', authed('manage', async c => { await proposerPause(ctx.db); return jres(c, 200, await proposerStatus(ctx.db)); }));
  h.post('/proposer/resume', authed('manage', async c => { const base = await proposerResume(ctx.db); return jres(c, 200, { ...(await proposerStatus(ctx.db)), resetToRound: base }); }));
  // 循环整树停（首跑事故修刀）：按 start 落库的 PID 杀穿进程树（含 zcode 施工孙进程）——引擎级熔断=管理员
  h.post('/loop/stop', authed('manage', async c => jres(c, 200, await stopLoop(ctx.db))));
  // 成本对比（Slice 3.5）：stage×模型 聚合，credit 口径优先（÷1.5 zcode 加成/÷1.0 pi）——看表拍板 harness/模型分档的地基
  h.get('/ops/insights', authed('read', async c => {
    const mult = (har: string | null) => (har === 'pi' ? 1 : 1.5);
    const rows = (await ctx.db.sql`
      SELECT stage, model_ref, harness, COUNT(*)::int n,
             COALESCE(SUM(input_tokens),0)::float i, COALESCE(SUM(output_tokens),0)::float o,
             AVG(duration_ms)::float avg_ms, AVG(ok)::float ok_rate, AVG(score)::float avg_score
      FROM operations GROUP BY stage, model_ref, harness ORDER BY (COALESCE(SUM(input_tokens),0) + COALESCE(SUM(output_tokens),0)) DESC`) as unknown as any[];
    const workflowOf = (await ctx.db.sql`SELECT workflow, COUNT(*)::int c FROM tasks WHERE workflow IS NOT NULL GROUP BY workflow`) as unknown as any[];
    return jres(c, 200, {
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
      creditsTotal: await creditsOf(ctx.db),
    });
  }));
  // Agent HR（Slice 6b）：分析军团→提案→人审
  h.post('/hr/analyze', authed('file', async c => {
    try {
      const material = await assembleHrMaterial(ctx.db, ctx.cfg.repoRoot);
      const prompt = hrAnalysisPrompt(material);
      // 用 PM 卡跑 HR 分析（hr 卡如果声明了用自己的卡更好，v1 先用 PM）
      const hrSlug = ctx.policy?.pm ?? 'pm';
      const slot = await resolveSlot(ctx.db, hrSlug, ctx.cfg.repoRoot);
      const r = await ctx.roles.askCard({ question: prompt, context: '', profile: { name: slot.name, role: 'hr', domain: 'general', modelRef: slot.modelRef, ...(slot.systemPrompt ? { systemPrompt: slot.systemPrompt } : {}) } });
      const jsonMatch = r.answer.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        try {
          const parsed = JSON.parse(jsonMatch[0]) as HrAnalysisResult;
          const eventId = await recordHrProposal(ctx.db, parsed);
          return jres(c, 200, { eventId, analysis: parsed.analysis, proposalCount: parsed.proposals.length });
        } catch { /* JSON 解析失败走下面 */ }
      }
      return jres(c, 200, { eventId: null, analysis: r.answer.slice(0, 2000), proposalCount: 0, raw: true });
    } catch (err) {
      return badRequest(c, `HR 分析失败：${String((err as Error).message)}`);
    }
  }));
  h.get('/hr/proposals', authed('read', async c => jres(c, 200, { entries: await latestHrProposals(ctx.db) })));
  h.post('/hr/proposal/:id{[0-9]+}/resolve', authed('manage', async (c, viewer) => {
    const evId = Number(c.req.param('id'));
    const body = await readBody(c);
    const action = String(body?.action ?? '');
    if (action !== 'approve' && action !== 'reject') { return badRequest(c, 'action 只认 approve/reject'); }
    await resolveHrProposal(ctx.db, evId, action);
    if (action === 'approve') {
      // 找提案→把 proposals 应用到 hardesk.json（通过 PUT /api/config 同一校验链）
      // 简化：直接取该 eventId 的提案应用
      const ev = ((await ctx.db.sql`SELECT payload FROM events WHERE id = ${evId}`) as unknown as any[])[0];
      if (ev) {
        try {
          const parsed = JSON.parse(ev.payload) as HrAnalysisResult;
          const conf = JSON.parse(readFileSync(path.join(ctx.cfg.repoRoot, 'hardesk.json'), 'utf8'));
          for (const prop of parsed.proposals) {
            const idx = (conf.agents ?? []).findIndex((a: any) => a.slug === prop.card.slug);
            if (prop.action === 'create' && idx === -1) {
              conf.agents.push(prop.card);
            } else if (prop.action === 'modify' && idx >= 0) {
              conf.agents[idx] = { ...conf.agents[idx], ...prop.card };
            }
          }
          // 写后走 writeHardeskConfig 产道（跟 PUT /api/config 同一闸：校验+回滚+留痕+restartRequired）；
          // actor=稳定 viewer.userId（身份库主键——审计不随项目别名/改名漂移）
          const r = await writeHardeskConfig({ repoRoot: ctx.cfg.repoRoot, db: ctx.db, next: conf, actor: viewer.id, via: 'hr-approve' });
          ctx.cfg = r.resolved.cfg; ctx.policy = r.resolved.policy; ctx.legion = r.resolved.legion; ctx.roles = createHarness(r.resolved.harness, { repoRoot: r.resolved.cfg.repoRoot });
          return jres(c, 200, { resolved: evId, applied: parsed.proposals.length, restartRequired: r.restartRequired });
        } catch (err2) {
          return badRequest(c, `提案应用失败（hardesk.json 校验未过或写入错误）：${String((err2 as Error).message)}`);
        }
      }
    }
    return jres(c, 200, { resolved: evId, applied: 0 });
  }));

  // 战报收件箱（Slice 2.8 抄 hub briefs）：open 未决优先，resolve 即闭环（urgent 清零=human-waiting 解除）
  h.get('/briefs', authed('read', async c => {
    const status = c.req.query('status');
    const ok = status === 'open' || status === 'resolved' || status === 'all';
    if (!ok && status !== undefined) { return badRequest(c, 'status 只认 open/resolved/all'); }
    return jres(c, 200, { entries: await listBriefs(ctx.db, { status: status === undefined ? 'open' : (status as 'open' | 'resolved' | 'all') }), openUrgent: await openUrgentBriefs(ctx.db) });
  }));
  h.post('/briefs/:id{[0-9]+}/resolve', authed('file', async c => {
    const body = await readBody(c);
    const action = String(body?.action ?? 'done');
    if (action !== 'ack' && action !== 'done') { return badRequest(c, 'action 只认 ack（已知悉）/ done（已处理）'); }
    try {
      const b = await resolveBrief(ctx.db, Number(c.req.param('id')), action, body?.note ? String(body.note).slice(0, 500) : undefined);
      return jres(c, 200, { brief: b, openUrgent: await openUrgentBriefs(ctx.db) });
    } catch (err) {
      return badRequest(c, String((err as Error).message ?? err));
    }
  }));
  // 废单出口（首跑事故修刀 2026-11-10）：任何非终态皆可废弃——待签口毙提案的正确动词（打回=重做≠否决）。
  // 终态在 transitionTask 状态机处自然 400 人话；escalated 出口自动关升级单，其余态的 open 战报随废弃闭环。
  h.post('/abandon/:id', authed('manage', async (c, viewer) => {
    const short = c.req.param('id');
    const id = await fullId(ctx.db, short);
    if (!id) { return badRequest(c, `找不到任务 ${short}`); }
    const body = await readBody(c);
    try {
      const note = String(body?.note ?? '').trim() || '人工废弃';
      await transitionTask(ctx.db, id, 'abandoned', note, humanActor(viewer));
      await autoResolveBriefs(ctx.db, id, `任务已废弃（${note.slice(0, 80)}）`);
      return jres(c, 200, { abandoned: id, note });
    } catch (err) {
      return badRequest(c, String((err as Error).message ?? err));
    }
  }));
  // 归档（Slice 2.8 hub archivedAt 对位）：仅终态可归档——做完留档≠废弃，板面默认隐、?archived=1 全见
  h.post('/archive/:id', authed('file', async c => {
    const short = c.req.param('id');
    const id = await fullId(ctx.db, short);
    if (!id) { return badRequest(c, `找不到任务 ${short}`); }
    const t = ((await ctx.db.sql`SELECT * FROM tasks WHERE id = ${id}`) as unknown as TaskRow[])[0];
    if (!t) { return badRequest(c, `找不到任务 ${short}`); }
    if (!TERMINAL_STATUSES.includes(t.status)) { return badRequest(c, `只允许归档终态任务（当前 ${t.status}；做完留档用归档，废弃走 abandoned）`); }
    const now = new Date().toISOString();
    await ctx.db.sql`UPDATE tasks SET archived_at = ${now}, updated_at = ${now} WHERE id = ${id}`;
    await insertEvent(ctx.db, id, 'transition_note', { from: t.status, to: t.status, note: '归档（板面默认隐）' });
    return jres(c, 200, { archived: id, archivedAt: now });
  }));
  // 旧 harness 全局切换三端点已退役（Slice 7：harness 是卡级属性，不存在全局切换）
  // harness 探测（Slice 7）：验证 provider 连通性——只读 /models 请求，返回结构化状态
  h.post('/harness/probe', authed('manage', async c => {
    const body = await readBody(c);
    const harnessName = String(body?.harness ?? '');
    const providerName = String(body?.provider ?? '');
    if (!harnessName || !providerName) { return badRequest(c, 'body 缺 harness 或 provider'); }
    const { probeProvider, HARNESS_SPECS, readProjectHarnessConfig } = await import('./harness/registry.js');
    const spec = HARNESS_SPECS[harnessName];
    if (!spec) { return badRequest(c, `未知 harness「${harnessName}」——可用：${Object.keys(HARNESS_SPECS).join(', ')}`); }
    // 项目 hardesk.json 的 harnesses[harness] 节覆盖默认（设置页改的 baseURL/models 立即可测）
    const config = readProjectHarnessConfig(ctx.cfg.repoRoot, harnessName);
    const pc = config.providers[providerName];
    if (!pc) {
      // 未保存 provider 的先测后存（POST /api/harness/providers 的前置探测）：仅 pi，且必须随单同时给明文
      // key + baseURL——key 只发往本次请求显式给出的地址，绝不回落任何已存配置/已存 key；provider id 与
      // URL 过与保存同一道校验（测什么=存什么）。其余情形维持 400 旧契约。
      if (harnessName !== 'pi') return badRequest(c, `harness「${harnessName}」无 provider「${providerName}」`);
      const inlineKey = typeof body?.apiKey === 'string' ? body.apiKey.trim() : '';
      const inlineURL = typeof body?.baseURL === 'string' ? body.baseURL.trim() : '';
      if (!inlineKey || !inlineURL) return badRequest(c, `harness「${harnessName}」无 provider「${providerName}」——未保存的 provider 探测须同时提供 baseURL 与 apiKey（先测后存）`);
      const v = validateProviderInput({ name: providerName, baseURL: inlineURL });
      if (!v.ok) return badRequest(c, v.error);
      return jres(c, 200, await probeProvider(v.baseURL, inlineKey));
    }
    // 表单值优先（先测后存）：body 带 baseURL/apiKey=用未保存的表单值探测，否则用已存配置——
    // 但已保存的 key 绝不发往未保存的 baseURL（resolveProbeKey 守卫，tRPC harnessProbe 同款）
    const decision = resolveProbeKey(pc.baseURL, pc.apiKeyEnv, resolveKey(pc.apiKeyEnv), body?.baseURL, body?.apiKey);
    if ('detail' in decision) return jres(c, 200, decision);
    const result = await probeProvider(decision.target, decision.apiKey);
    return jres(c, 200, result);
  }));
  // Pi OpenAI 兼容 provider 一步落库（实例管理员——manage 闸只放 isAdmin）：body {name, baseURL, models, apiKey}
  // → hardesk.json 的 harnesses.pi.providers[name]（走 writeHardeskConfig 共享产道：全链校验+回滚+留痕）
  // + key 进用户级 vault，键引用按项目+provider 生成（不覆盖任何已有 vault/env 键）；真钥永不进配置/
  // 回包/留痕（只出掩码）。逻辑核在 harness/provider-config.ts；失败 400 入参 / 409 键引用占用或 vault 坏档。
  h.post('/harness/providers', authed('manage', async (c, viewer) => {
    const body = await readBody(c);
    try {
      const r = await savePiProvider({ repoRoot: ctx.cfg.repoRoot, db: ctx.db, project: ctx.db.schema, body, actor: viewer.id });
      ctx.cfg = r.resolved.cfg; ctx.policy = r.resolved.policy; ctx.legion = r.resolved.legion; ctx.roles = createHarness(r.resolved.harness, { repoRoot: r.resolved.cfg.repoRoot });
      return jres(c, 200, { saved: true, provider: r.provider, created: r.created, keyChanged: r.keyChanged, warnings: r.warnings, restartRequired: r.restartRequired });
    } catch (err) {
      if (err instanceof ProviderInputError) return jres(c, err.status, { error: err.message });
      throw err;
    }
  }));
  // API key 管理（Slice 7b）：存/删/查——credentials.json 优先于环境变量。机器级凭据库（跨项目共享）
  // → 实例管理员（manage）；列表（含掩码 key）成员可读供设置页显示
  h.put('/harness/key', authed('manage', async c => {
    const body = await readBody(c);
    const env = String(body?.env ?? '');
    const value = String(body?.value ?? '');
    if (!env || !value) { return badRequest(c, 'body 缺 env 或 value'); }
    setKey(env, value);
    return jres(c, 200, { saved: env, masked: maskKey(value) });
  }));
  h.delete('/harness/key', authed('manage', async c => {
    const body = await readBody(c);
    const env = String(body?.env ?? '');
    if (!env) { return badRequest(c, 'body 缺 env'); }
    deleteKey(env);
    return jres(c, 200, { deleted: env });
  }));
  // harness 列表（Slice 7 设置页用）——项目 hardesk.json 的 harnesses[harness] 节覆盖默认（改过的 baseURL/models 可见）
  h.get('/harness/list', authed('manage', async c => {
    const { HARNESS_SPECS, readProjectHarnessConfig, harnessBinary } = await import('./harness/registry.js');
    return jres(c, 200, {
      harnesses: Object.entries(HARNESS_SPECS).map(([name, spec]) => ({
        name,
        displayName: spec.displayName,
        installCmd: spec.installCmd,
        installed: Boolean(harnessBinary(spec)),
        providers: Object.entries(readProjectHarnessConfig(ctx.cfg.repoRoot, name).providers).map(([pn, pc]) => {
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
    });
  }));
  h.get('/knowledge', authed('read', c => {
    const q = c.req.query('q');
    const entries = parseKnowledge(ctx.cfg.repoRoot);
    return jres(c, 200, { entries: q ? searchKnowledge(entries, q) : entries });
  }));
  h.get('/stats', authed('read', async c => jres(c, 200, await statsJson(ctx.db, ctx.policy, ctx.cfg))));
  h.get('/digest', authed('read', async c => jres(c, 200, await digestJson(ctx.db, ctx.policy?.pm))));
  h.get('/gitgraph', authed('read', async c => {
    const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 200) || 200, 10), 2000);
    try {
      return jres(c, 200, await buildGitGraph(ctx.cfg.repoRoot, ctx.db, limit));
    } catch (err) {
      return badRequest(c, `git 拓扑读取失败：${String((err as Error).message)}`);
    }
  }));
  h.get('/events/:id{.+}', authed('read', async c => {
    const id = await fullId(ctx.db, String(c.req.param('id')));
    if (!id) { return badRequest(c, '找不到任务'); }
    return jres(c, 200, await listEvents(ctx.db, id));
  }));
  // 产物（手搭管线）：清单不带正文，正文按 id 单取——任务台展开才拉
  h.get('/tasks/:id{.+}/artifacts', authed('read', async c => {
    const id = await fullId(ctx.db, String(c.req.param('id')));
    if (!id) { return badRequest(c, '找不到任务'); }
    return jres(c, 200, { artifacts: await listArtifacts(ctx.db, id) });
  }));
  h.get('/artifacts/:id{\\d+}', authed('read', async c => {
    const art = await getArtifact(ctx.db, Number(c.req.param('id')));
    if (!art) { return badRequest(c, '找不到产物'); }
    return jres(c, 200, art);
  }));
  // 选卡直接问（M12 泛化）：body {q, slug?}——slug 缺省=PM 卡（兼容旧前端）；问谁带谁的上下文
  h.post('/ask', authed('file', async c => {
    const body = await readBody(c);
    const question = String(body?.q ?? '').trim();
    if (!question) { return badRequest(c, 'body 缺 q'); }
    const slug = String(body?.slug ?? '').trim() || ctx.policy?.pm;
    if (!slug) { return badRequest(c, 'body 缺 slug 且未声明 PM 卡（hardesk.json 加 { "pm": "<slug>" }）'); }
    let slot;
    try {
      slot = await resolveSlot(ctx.db, slug, ctx.cfg.repoRoot); // Slice 2.8：pinned 技能正文+模式档随问注入
    } catch (err) {
      return badRequest(c, String((err as Error)?.message ?? err));
    }
    const profile = { name: slot.name, role: slot.role, domain: 'general', modelRef: slot.modelRef, ...(slot.systemPrompt ? { systemPrompt: slot.systemPrompt } : {}), ...(slot.harness ? { harness: slot.harness } : {}), ...(slot.thinking ? { thinking: slot.thinking } : {}) };
    const ask = ctx.overrides?.ask ?? ((q: Parameters<HarnessAdapter['askCard']>[0]) => ctx.roles.askCard(q));
    const t0 = Date.now();
    const r = await ask({ question, context: await askContextFor(ctx.db, slug, ctx.policy?.workflow), profile });
    if (r.usage) await recordOp(ctx.db, null, 'ask', r.usage, { modelRef: slot.modelRef, durationMs: Date.now() - t0, ok: true, summary: question.slice(0, 200) }); // Slice 2.8：ask 也进台账（fake 注入无 usage 则跳过）
    return jres(c, 200, { answer: r.answer });
  }));
  // 直进件（M12：tell 管线退役后 web 进件唯一通道）：标题+硬验收标准，人写人负责
  h.post('/tasks', authed('file', async c => {
    const body = await readBody(c);
    const title = String(body?.title ?? '').trim();
    const acceptanceCriteria = String(body?.acceptanceCriteria ?? '').trim();
    if (!title || !acceptanceCriteria) { return badRequest(c, 'body 缺 title 或 acceptanceCriteria（验收标准必须写硬：可验证、带命令、划边界）'); }
    // 手搭管线（2026-12-04）：提单时点名走哪条流程；缺省=老开发线（PM 分流或走 dev）
    const workflow = typeof body?.workflow === 'string' ? body.workflow.trim() : '';
    if (workflow && !listWorkflowFiles(ctx.cfg.repoRoot).some(w => w.file === workflow)) {
      return badRequest(c, `流程「${workflow}」不存在或不可用——先在画布上建好并保存`);
    }
    const materials = parseIntakeMaterials(body?.materials);
    if (!materials.ok) { return badRequest(c, materials.error); }
    const t = await createTask(ctx.db, title.slice(0, 300), acceptanceCriteria.slice(0, 8000), undefined, workflow || null, materials.materials);
    return jres(c, 200, { filed: t.id, title: t.title, workflow: t.workflow ?? null });
  }));
  // 补交材料：任务因缺进件材料停下时在任务页补上；这次停下列出的缺项都齐了，就从停下的节点继续
  h.post('/tasks/:id{.+}/materials', authed('file', async c => {
    const id = await fullId(ctx.db, String(c.req.param('id')));
    if (!id) { return badRequest(c, '找不到任务'); }
    const parsed = parseIntakeMaterials((await readBody(c))?.materials);
    if (!parsed.ok) { return badRequest(c, parsed.error); }
    if (parsed.materials.length === 0) { return badRequest(c, '没有要补交的材料'); }
    const task = await getTask(ctx.db, id);
    for (const m of parsed.materials) await insertArtifact(ctx.db, { taskId: id, name: m.name, kind: 'doc', producer: INTAKE_PRODUCER, content: m.content });
    let resumed = false;
    const hold = task?.status === 'awaiting_human' ? await latestHold(ctx.db, id) : null;
    const need: string[] = hold?.kind === 'input_missing' && Array.isArray(hold?.missing) ? hold.missing : [];
    if (need.length) {
      let complete = true;
      for (const n of need) if (!parsed.materials.some(m => m.name === n) && !(await latestArtifact(ctx.db, id, n))) { complete = false; break; }
      if (complete) {
        await resumeTask(ctx.db, ctx.cfg.repoRoot, id, '');
        await insertEvent(ctx.db, id, 'transition_note', { note: `补交材料：${parsed.materials.map(m => `《${m.name}》`).join('、')}` });
        resumed = true;
      }
    }
    return jres(c, 200, { added: parsed.materials.map(m => m.name), resumed });
  }));

  // AR uses the same project manage gate throughout; ownership comes only from the authenticated viewer.
  // 三支柱配置是实例级的（arConfig）：会话里每根支柱用它自己启用的模型，不再由会话选模型。
  const arContext = (viewer: Viewer) => ({ db: ctx.db, repoRoot: ctx.cfg.repoRoot, actor: viewer.id, config: arConfig });
  const arRoute = (run: AuthedHandler) => {
    const guarded = authed('manage', run);
    return async (c: Context) => {
      try {
        return await guarded(c);
      } catch (err) {
        // 新建会话、发起轮次前先判三支柱就绪：未就绪指出哪根缺什么（界面据此引导去配置）。
        if (err instanceof ArNotReadyError) return jres(c, 409, { error: err.message, code: err.code, problems: err.problems });
        if (err instanceof ArError) return jres(c, err.status, { error: err.message });
        return jres(c, 500, { error: 'AR 服务内部错误' });
      }
    };
  };
  h.get('/ar', arRoute(async (c, viewer) => jres(c, 200, { sessions: await listArSessions(ctx.db, viewer.id) })));
  h.post('/ar', arRoute(async (c, viewer) => {
    const body = await readArBody(c);
    if ('denial' in body) return body.denial;
    return jres(c, 201, { session: await createArSession(arContext(viewer), body.input) });
  }));
  h.post('/ar/:id', arRoute(async (c, viewer) => {
    const body = await readArBody(c);
    if ('denial' in body) return body.denial;
    return jres(c, 200, { session: await updateArSession(arContext(viewer), c.req.param('id'), body.input) });
  }));

  // —— 工作流画布（Slice 2.7：n8n 同构单一真相）——GET=校验读取+挂卡联表；PUT=Agent 写入口（校验→原子落盘）。
  //    合同书 workflows/SCHEMA.md；校验器 backend/workflow.ts（零依赖）。layout.json 已退役（坐标长节点上）。
  //    2026-12-04：不合法但画得出来的流程，GET 也原样返回＋全部问题（issues）——画布标红、改完再 PUT；
  //    不然坏流程从页签里消失，人既看不见也修不了。
  h.get('/workflow', authed('read', async c => {
    const wfName = (c.req.query('name') ?? 'dev').replace(/\.json$/, '').replace(/[^-\w\u4e00-\u9fa5]/g, ''); // Slice 3a：多管线按名取，缺省 dev 兼容旧路径
    let loaded: { doc: WorkflowDoc; issues: string[] };
    try { loaded = loadWorkflowForCanvas(ctx.cfg.repoRoot, wfName); } catch (err) { return badRequest(c, String((err as Error).message)); }
    const { doc, issues } = loaded;
    const cards = await listAgents(ctx.db);
    const nodes = doc.nodes.map(n => ({
      ...n,
      // 工位挂卡联表：parameters.card（slug）→ 当前卡配置
      ...(n.parameters && typeof (n.parameters as any).card === 'string'
        ? { resolvedCard: cards.find(cl => cl.slug === (n.parameters as any).card) ?? null }
        : {}),
    }));
    // edgeKinds（批 B）：每个节点的出口类型表，后端派生、前端只读（边的类型 ≡ 源出口的类型）
    return jres(c, 200, { ...doc, nodes, edgeKinds: edgeKindsOf(doc), ...(issues.length ? { issues } : {}) });
  }));
  // Slice 3a：管线清单（PM 选管线的同一数据面——观察窗/编排官用）；画布要看得见坏流程才修得了，所以带上标了 broken 的
  h.get('/workflows', authed('read', c => jres(c, 200, { workflows: listWorkflowFiles(ctx.cfg.repoRoot, { includeBroken: true }), default: 'dev' })));
  h.put('/workflow', authed('manage', async c => {
    const body = await readBody(c);
    const dir = path.join(ctx.cfg.repoRoot, 'workflows');
    const wfName = (String(body?.name ?? 'dev')).replace(/\.json$/, '').replace(/[^-\w\u4e00-\u9fa5]/g, ''); // 文件名=doc.name（Slice 3a 起多管线）
    // 新建工作流的就绪闸（2026-12-09）：目标文件还不存在=新建，AR 三支柱没就绪就拒绝；覆盖已有文件不拦。
    if (!existsSync(path.join(dir, `${wfName}.json`))) {
      const denial = await arNotReadyDenial(c, arConfig);
      if (denial) return denial;
    }
    // 合同校验（结构+引用完整+类型化出口），一次报全部问题——不过=人话 400，文件零接触
    const issues = collectWorkflowIssues(body);
    if (issues.length) return badDoc(c, issues);
    const doc = parseWorkflowDoc(body);
    // 项目级检查（2026-12-04）：Agent/脚本节点引用的模型、技能、MCP、命令要在这个项目里真的有——落盘前最后一道
    const projectIssues = await collectProjectIssues(ctx.cfg.repoRoot, doc);
    if (projectIssues.length) return badDoc(c, projectIssues);
    // 批 D 保存守卫：在途单停着的工位不许被这次保存删掉/改名（校验已先行通过，守卫独立回包，同样 errors 逐条）
    const breaks = await workflowSaveGuard(ctx.db, ctx.cfg.repoRoot, wfName, doc);
    if (breaks.length) return badDoc(c, breaks);
    const wp = path.join(dir, `${wfName}.json`);
    let backup: string | null = null;
    try { backup = existsSync(wp) ? readFileSync(wp, 'utf8') : null; } catch { /* 首建无旧档 */ }
    try {
      mkdirSync(dir, { recursive: true });
      const tmp = wp + '.tmp';
      writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
      renameSync(tmp, wp);
      return jres(c, 200, { saved: true, name: doc.name, nodes: doc.nodes.length });
    } catch (err) {
      if (backup !== null) writeFileSync(wp, backup, 'utf8');
      return badRequest(c, `落盘失败已回滚：${String((err as Error).message)}`);
    }
  }));
  // 画布即时校验（批 A）：PUT 的校验分支原样、零写盘——文档脏时防抖预检，Agent 起草管线也可先验后写。
  // 纯函数无副作用，不进 RBAC 变更表（与 GET 同属只读）。批 B 起一次回全部问题（errors 数组）。
  h.post('/workflow/validate', authed('read', async c => {
    const body = await readBody(c);
    const issues = collectWorkflowIssues(body);
    return issues.length ? badDoc(c, issues) : jres(c, 200, { ok: true });
  }));
  // —— 编制面（2026-11-05 Slice 1）：hardesk.json 读/写（写后校验+军团卡同步+ctx 刷新）——
  h.get('/config', authed('manage', c => {
    const cfgPath = path.join(ctx.cfg.repoRoot, 'hardesk.json');
    try {
      const conf = JSON.parse(readFileSync(cfgPath, 'utf8'));
      return jres(c, 200, { config: conf, warnings: ctx.legion?.warnings ?? [] });
    } catch (err) {
      return badRequest(c, `hardesk.json 读取/解析失败：${String((err as Error).message)}`);
    }
  }));
  h.put('/config', authed('manage', async (c, viewer) => {
    const body = await readBody(c);
    // 军团卡编辑产道（2026-11-13 案）：共享 writeHardeskConfig——写后全链校验+回滚+events 留痕+restartRequired；
    // actor=稳定 viewer.userId（身份库主键——审计不随项目别名/改名漂移）
    try {
      const r = await writeHardeskConfig({ repoRoot: ctx.cfg.repoRoot, db: ctx.db, next: body, actor: viewer.id, via: 'api-config' });
      ctx.cfg = r.resolved.cfg; ctx.policy = r.resolved.policy; ctx.legion = r.resolved.legion; ctx.roles = createHarness(r.resolved.harness, { repoRoot: r.resolved.cfg.repoRoot });
      return jres(c, 200, { saved: true, warnings: r.warnings, restartRequired: r.restartRequired });
    } catch (err) {
      return badRequest(c, `配置校验未过，已回滚未落盘：${String((err as Error).message)}`);
    }
  }));
  // 技能库（Slice 2.8）：SKILLS/ 解析列表 + 军团绑定统计（编制面/画布抽屉用）
  h.get('/skills', authed('read', async c => {
    const skills = loadSkills(ctx.cfg.repoRoot);
    const cards = await listAgents(ctx.db);
    const byId = new Map(skills.map(s => [s.identifier, s]));
    const bindings = cards.flatMap(card => normalizeBindings(card.skills).map(b => ({ card: card.slug, ...b })));
    return jres(c, 200, {
      skills: skills.map(s => ({ identifier: s.identifier, name: s.name, description: s.description, resources: s.resources })),
      bindings,
      pool: [...new Set(bindings.filter(b => b.mode !== 'disabled').map(b => b.identifier))].filter(id => byId.has(id)),
    });
  }));
  // —— 拆解草案（2026-11-05 两段化）：读草案 / 人审裁决 ——
  h.get('/decompose/:id', authed('read', async c => {
    const short = c.req.param('id');
    const id = await fullId(ctx.db, short);
    if (!id) { return badRequest(c, `找不到任务 ${short}`); }
    const task = ((await ctx.db.sql`SELECT id, title, status FROM tasks WHERE id = ${id}`) as unknown as { id: string; title: string; status: string }[])[0];
    return jres(c, 200, { task, draft: await latestDecomposeDraft(ctx.db, id) });
  }));
  h.post('/decompose/:id', authed('approve', async (c, viewer) => {
    const short = c.req.param('id');
    const id = await fullId(ctx.db, short);
    if (!id) { return badRequest(c, `找不到任务 ${short}`); }
    const body = await readBody(c);
    const action = String(body?.action ?? '');
    if (action !== 'approve' && action !== 'reject') { return badRequest(c, "body 缺 action（'approve' | 'reject'）"); }
    let subtasks: DecomposeDraftSubtask[] | undefined;
    if (Array.isArray(body?.subtasks)) {
      subtasks = (body.subtasks as Record<string, unknown>[]).map(st => ({
        title: String(st?.title ?? ''),
        acceptanceCriteria: String(st?.acceptanceCriteria ?? ''),
      }));
    }
    try {
      const r = await resolveDecompose(ctx.db, id, action, subtasks, ctx.cfg.repoRoot, humanActor(viewer));
      return jres(c, 200, r);
    } catch (err) {
      return badRequest(c, String((err as Error).message ?? err));
    }
  }));
  // 阵列分诊 novel 人审处置（2026-11-17）：强行路由/起草新阵列/废弃——镜像拆解裁决面
  h.post('/novel/:id', authed('manage', async (c, viewer) => {
    const short = c.req.param('id');
    const id = await fullId(ctx.db, short);
    if (!id) { return badRequest(c, `找不到任务 ${short}`); }
    const body = await readBody(c);
    const kind = String(body?.kind ?? '');
    let disposition: NovelDisposition;
    if (kind === 'route') {
      const workflow = String(body?.workflow ?? '').trim();
      if (!workflow) { return badRequest(c, "kind='route' 需带 workflow（清单内管线名）"); }
      disposition = { kind: 'route', workflow };
    } else if (kind === 'assemble' || kind === 'discard') {
      disposition = { kind };
    } else {
      return badRequest(c, "body 缺 kind（'route'（带 workflow）| 'assemble' | 'discard'）");
    }
    try {
      return jres(c, 200, await resolveNovel(ctx.db, id, disposition, ctx.cfg.repoRoot, humanActor(viewer)));
    } catch (err) {
      return badRequest(c, String((err as Error).message ?? err));
    }
  }));
  h.post('/merge/:id', authed('approve', async (c, viewer) => {
    const short = c.req.param('id');
    const id = await fullId(ctx.db, short);
    if (!id) { return badRequest(c, `找不到任务 ${short}`); }
    try {
      const { task, mergeCommit } = await mergeAndCloseAsync(ctx.db, ctx.cfg, id, humanActor(viewer));
      return jres(c, 200, { merged: task.id, mergeCommit });
    } catch (err) {
      // 2026-11-13 幂等闸：进行中第二发 409（≠合并失败：不 P2、base 不动）；其余守卫人话维持 400 旧契约
      if (err instanceof MergeInProgressError) return jres(c, 409, { error: String((err as Error).message ?? err) });
      return badRequest(c, String((err as Error).message ?? err)); // 守卫人话直传（含 非 awaiting_merge/门禁未绿）
    }
  }));
  h.post('/retry-merge/:id', authed('approve', async (c, viewer) => {
    // 「重试合并」轨（观察窗按钮同源）：合并失败升级单环境处置后重跑——≠ resume（定向重做）
    const short = c.req.param('id');
    const id = await fullId(ctx.db, short);
    if (!id) { return badRequest(c, `找不到任务 ${short}`); }
    try {
      const { task, mergeCommit } = await retryTaskMerge(ctx.db, ctx.cfg, id, humanActor(viewer));
      return jres(c, 200, { merged: task.id, mergeCommit });
    } catch (err) {
      return badRequest(c, String((err as Error).message ?? err));
    }
  }));
  h.post('/resume/:id', authed('approve', async (c, viewer) => {
    const short = c.req.param('id');
    const id = await fullId(ctx.db, short);
    if (!id) { return badRequest(c, `找不到任务 ${short}`); }
    try {
      const body = await readBody(c);
      // 「继续」：老开发线的单回施工节点；停在 Agent/脚本等通用节点上的留在原节点，说明交给它（见 resumeTask）
      const task = await resumeTask(ctx.db, ctx.cfg.repoRoot, id, String(body?.note ?? ''), humanActor(viewer));
      return jres(c, 200, { resumed: task.id, station: task.station ?? null });
    } catch (err) {
      return badRequest(c, String((err as Error).message ?? err));
    }
  }));
  // 人工节点签收（手搭管线）：通过沿通过出口走；打回必填意见，沿打回出口回到指定节点
  h.post('/signoff/:id', authed('approve', async (c, viewer) => {
    const short = c.req.param('id');
    const id = await fullId(ctx.db, short);
    if (!id) { return badRequest(c, `找不到任务 ${short}`); }
    const body = await readBody(c);
    const action = body?.action === 'approve' ? 'approve' : body?.action === 'reject' ? 'reject' : null;
    if (!action) return badRequest(c, "body 缺 action（'approve' 或 'reject'）");
    try {
      const r = await resolveSignoff(ctx.db, id, action, String(body?.note ?? ''), ctx.cfg.repoRoot, humanActor(viewer));
      return jres(c, 200, { task: r.task.id, outcome: r.outcome, station: r.task.station ?? null });
    } catch (err) {
      return badRequest(c, String((err as Error).message ?? err));
    }
  }));
  h.post('/revert/:id', authed('manage', async c => {
    const short = c.req.param('id');
    const id = await fullId(ctx.db, short);
    if (!id) { return badRequest(c, `找不到任务 ${short}`); }
    const task = ((await ctx.db.sql`SELECT * FROM tasks WHERE id = ${id}`) as unknown as TaskRow[])[0];
    if (!task?.merge_commit) { return badRequest(c, `任务 ${short} 无合并记录（未合并或老数据）`); }
    try {
      const sha = await revertMerge(ctx.cfg, task.merge_commit);
      await insertEvent(ctx.db, task.id, 'transition_note', { from: 'merged', to: 'merged', note: `已回滚合并 ${task.merge_commit.slice(0, 12)} → revert ${sha.slice(0, 12)}` });
      const merged = ((await ctx.db.sql`SELECT COUNT(*)::int AS c FROM tasks WHERE status = 'merged'`) as unknown as { c: number }[])[0].c;
      const reverted = ((await ctx.db.sql`SELECT COUNT(*)::int AS c FROM events WHERE kind = 'transition_note' AND payload LIKE '%已回滚合并%'`) as unknown as { c: number }[])[0].c;
      if (shouldDowngradeAutoMerge(merged, reverted)) {
        // Slice 2.8：熔断留数字（镜像 proposerPausedReason）+ urgent 战报（human-waiting 卡自动提案）
        const pct = merged > 0 ? Math.round((reverted / merged) * 100) : 0;
        const why = `回滚率 ${pct}%（已合 ${merged} 单、回滚 ${reverted} 单，阈值 ≥5 单且 ≥20%）`;
        await setSetting(ctx.db, 'autoMergeDisabled', '1');
        await setSetting(ctx.db, 'autoMergeDisabledReason', why);
        await insertBrief(ctx.db, {
          task_id: null, type: 'error', priority: 'urgent', title: `自动档熔断：${why}`,
          summary: '回滚率超阈，自动合并已全转人审。复盘近期回滚单后可 hardesk 配置恢复 autoMerge。', source: 'serve',
          actions: ['复盘回滚单 → 观察 /api/config 改回 autoMerge'],
        });
      }
      return jres(c, 200, { reverted: task.id, sha });
    } catch (err) {
      return badRequest(c, String((err as Error).message ?? err));
    }
  }));
  return h;
}

export async function createHardeskServer(opts: ServeOpts): Promise<Server> {
  const registry = opts.registry ?? [];
  const multi = registry.length > 0;
  const projects = new Map<string, ProjectCtx>();
  if (multi) {
    for (const e of registry) {
      const r = await resolveCfg(e.repoRoot); // 各项目独立 db/军团/hardesk.json（分布式原则）
      projects.set(e.name, { name: e.name, db: r.db, cfg: r.cfg, policy: r.policy, overrides: opts.overrides, legion: r.legion, roles: createHarness(r.harness, { repoRoot: r.cfg.repoRoot }), harnessBase: readHarnessMode(e.repoRoot) });
    }
  } else {
    const base = opts.harness ?? 'pi';
    projects.set('default', { name: 'default', db: opts.db, cfg: opts.cfg, policy: opts.policy, overrides: opts.overrides, legion: opts.legion, roles: createHarness(base, { repoRoot: opts.cfg.repoRoot }), harnessBase: base });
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
  // 身份路径的错误不输出原始异常（数据库错误可能附带参数）。
  app.use('*', async (c, next) => {
    c.header('Referrer-Policy', 'no-referrer');
    if (c.req.path.startsWith('/api/') || c.req.path.startsWith('/trpc/')) c.header('Cache-Control', 'no-store');
    await next();
  });
  app.onError((err, c) => {
    const p = c.req.path;
    if (p === '/api/auth' || p.startsWith('/api/auth/') || p === '/api/identity' || p.startsWith('/api/identity/')) {
      console.error('[identity] 未处理异常：', err.name);
      return jres(c, 500, { error: '身份服务内部错误（详情见服务端日志）' });
    }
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
  // AR 三支柱：整个实例一套（public 表）；所有项目的建线路由、新建工作流的写入口与 tRPC 共用同一个存储。
  const arConfig = opts.arConfig ?? createArConfigStore(pgArConfigPort());

  // 登录/登出（identity.authHandler 只认 sign-in/sign-out 两端点，其余 /api/auth/* 一律 404）。
  // 注册铁律：先于一切 catch-all。非 GET 同过 same-site 校验（跨站伪造的 sign-out 拒收）。
  app.all('/api/auth/*', async c => {
    if (c.req.method !== 'GET' && !isSameSiteMutation(c.req.raw)) return jres(c, 403, { error: '跨站请求已拒绝（Origin 与站点不符）' });
    return identity.authHandler(c.req.raw);
  });
  // 身份管理面（批 7）：/api/identity/{me,members,invite,accept}——auth.ts 契约的 HTTP 挂载（identity-http.ts；
  // 项目别名→DB schema 经 projects 事实源解析；multi 带上=注册表模式语义（/me 按别名布线既有 UI API 路径）；回包自带 no-store）
  mountIdentity(app, identity, projects, multi);

  // MCP settings are instance-wide in both modes; registering an endpoint does not connect to it.
  const manageMcp = (fn: (c: Context, viewer: Viewer) => Promise<Response>) => async (c: Context): Promise<Response> => {
    if (c.req.method !== 'GET' && !isSameSiteMutation(c.req.raw)) {
      return jres(c, 403, { error: '跨站写入已拒绝（Origin 与站点不符）' });
    }
    try {
      const access = await globalGate(c, identity, 'manage');
      return 'denial' in access ? access.denial : await fn(c, access.viewer);
    } catch (err) {
      if (err instanceof McpRegistryError) return jres(c, err.status, { error: err.message });
      console.error('[mcp] 未处理异常：', (err as Error)?.name);
      return jres(c, 500, { error: 'MCP 设置内部错误' });
    }
  };
  app.get('/api/mcp', manageMcp(async c => jres(c, 200, { servers: await listMcpServers() })));
  app.post('/api/mcp', manageMcp(async c => jres(c, 201, { server: await createMcpServer(await readBody(c)) })));
  app.put('/api/mcp/:id', manageMcp(async c => jres(c, 200, { server: await updateMcpServer(c.req.param('id')!, await readBody(c)) })));
  app.post('/api/mcp/:id/discover', manageMcp(async c => jres(c, 200, { tools: await discoverMcpServer(c.req.param('id')!) })));
  app.post('/api/mcp/:id/approve', manageMcp(async (c, viewer) => {
    await approveMcpTool(c.req.param('id')!, await readBody(c), viewer.id);
    return jres(c, 200, { ok: true });
  }));
  app.post('/api/mcp/:id/emergency-disable', manageMcp(async (c, viewer) => {
    await emergencyDisableMcp(c.req.param('id')!, viewer.id);
    return jres(c, 200, { ok: true });
  }));

  // AR 三支柱配置同样是实例级的（两种模式一致）：整个实例一套，仅实例管理员可改。
  // 草稿→逐根验证→启用是三步：改草稿不动已启用的那套；三根对同一份草稿通过才替换（ar-config.ts）。
  const manageAr = (fn: (c: Context, viewer: Viewer) => Promise<Response>) => async (c: Context): Promise<Response> => {
    if (c.req.method !== 'GET' && !isSameSiteMutation(c.req.raw)) {
      return jres(c, 403, { error: '跨站写入已拒绝（Origin 与站点不符）' });
    }
    try {
      const access = await globalGate(c, identity, 'manage');
      if ('denial' in access) return access.denial;
      const res = await fn(c, access.viewer);
      res.headers.set('cache-control', 'no-store');
      return res;
    } catch (err) {
      if (err instanceof ArConfigError) return jres(c, err.status, { error: err.message, ...(err.problems.length ? { problems: err.problems } : {}) });
      if (err instanceof ArError) return jres(c, err.status, { error: err.message });
      console.error('[ar-config] 未处理异常：', (err as Error)?.name);
      return jres(c, 500, { error: 'AR 三支柱配置内部错误' });
    }
  };
  app.get('/api/ar-config', manageAr(async c => {
    const [state, providers, readiness] = await Promise.all([arConfig.state(), arConfig.listProviders(), arConfig.readiness()]);
    // 内置职责文案随配置下发：界面据此预填「高级」里的职责说明，并提供恢复默认。
    return jres(c, 200, { state, providers, responsibilities: AR_RESPONSIBILITIES,
      readiness: readiness.ready ? { ready: true, version: readiness.config.version } : readiness });
  }));
  app.put('/api/ar-config/draft', manageAr(async c => {
    const body = await readBody(c);
    return jres(c, 200, { state: await arConfig.saveDraft(body?.config, Number(body?.revision)) });
  }));
  app.post('/api/ar-config/check', manageAr(async (c, viewer) => {
    const body = await readBody(c);
    return jres(c, 200, await checkArPillar(arConfig, { repoRoot: opts.cfg.repoRoot, role: body?.role, actor: viewer.id, run: arCheckRun }));
  }));
  app.post('/api/ar-config/enable', manageAr(async (c, viewer) => {
    const state = await arConfig.enable(viewer.id, Number((await readBody(c))?.revision));
    const readiness = await arConfig.readiness();
    return jres(c, 200, { state, readiness: readiness.ready ? { ready: true, version: readiness.config.version } : readiness });
  }));
  app.post('/api/ar-providers', manageAr(async (c, viewer) => jres(c, 200, { provider: await arConfig.upsertProvider(await readBody(c), viewer.id) })));
  app.delete('/api/ar-providers/:name', manageAr(async c => {
    await arConfig.deleteProvider(c.req.param('name')!);
    return jres(c, 200, { ok: true });
  }));
  app.post('/api/ar-providers/probe', manageAr(async c => jres(c, 200, await arConfig.probe(await readBody(c)))));

  if (multi) {
    // 项目清单（批 7 起按成员过滤——与 tRPC projects 查询同一语义）：管理员=全量；成员/审批员=只看
    // 有角色的仓；未登录 401（未认证不给任何项目数据）。
    app.get('/api/projects', async c => {
      const viewer = await identity.viewer(c.req.raw.headers);
      if (!viewer) return jres(c, 401, { error: '请先登录' });
      if (viewer.isAdmin) return jres(c, 200, registry);
      const mine: WorkspaceEntry[] = [];
      for (const e of registry) {
        const pcx = projects.get(e.name);
        if (pcx && (await identity.role(viewer.id, pcx.db.schema)) !== null) mine.push(e);
      }
      return jres(c, 200, mine);
    });
    app.get('/api/ports', async c => {
      // 端口是机器级敏感视图（批 7 起管理员）：全局路由（L1 名册以 serve 启动仓为准）；3s TTL 缓存
      const g = await globalGate(c, identity, 'manage');
      if ('denial' in g) return g.denial;
      if (!portsCache || Date.now() - portsCache.at > 3000) {
        const ledger = loadLedger();
        const listeners = snapshotListeners();
        const gctx = { repoRoot: opts.cfg.repoRoot, claims: ledger.claims, forbidden: ledger.forbidden };
        portsCache = { at: Date.now(), body: { listeners: listeners.map(l => ({ ...l, ...classifyPort(l, gctx) })), claims: ledger.claims, forbidden: ledger.forbidden, ...(ledger.warning ? { warning: ledger.warning } : {}) } };
      }
      return jres(c, 200, portsCache.body);
    });
    // 命名空间隔离：每项目一个子应用挂在 /api/p/<项目名>（等价旧的「剥前缀归一成 /api/<route>」）
    for (const [name, pcx] of projects) app.route(`/api/p/${name}`, projectApp(pcx, identity, arConfig));
  } else {
    app.route('/api', projectApp(projects.get('default')!, identity, arConfig));
  }

  // —— tRPC 数据面（批 4 起，批 7 接身份）：React 换轨的类型化通道，顶层 /trpc。router 闭包内建拿
  //    projects 活引用（PUT /config 就地刷新 ctx 即时生效）；project 输入语义镜像 /api/p/<name>。
  //    批 7：createContext 验同一 identity 的会话（REST/tRPC 同源权限）；GET 查询不卡 same-site，
  //    非 GET（httpBatchLink 查询+变更混装轨）按 same-site 校验拒跨站——无 Origin 的 curl/CLI 不受影响。
  //    注册铁律：先于下方 catch-all（否则会被静态托管吞掉）、后于 auth 路由。
  const appRouter = buildAppRouter({ projects, multi, registry, identity, arConfig, rootRepo: opts.cfg.repoRoot, arCheckRun });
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
          if (!projects.has(ns[1])) return jres(c, 404, { error: `无此项目 ${ns[1]}（GET /api/projects 看清单）` });
          return jres(c, 404, { error: `无此路由 ${m} ${'/api' + (ns[2] ?? '/')}` });
        }
        return jres(c, 404, { error: '多项目模式：路由形如 /api/p/<项目名>/board（GET /api/projects 看清单）' });
      }
      return jres(c, 404, { error: `无此路由 ${m} ${p}` });
    }
    return serveStaticFile(c, p); // 页面本体全局唯一（含 SPA 回退）
  });

  // 只建不 listen（测试自管 listen(0)）；默认走 node:http createServer，返回的就是原生 Server
  const server = createAdaptorServer({ fetch: app.fetch }) as unknown as Server;
  // close 时连带关掉各项目 db 句柄（Windows 下 WAL 文件锁，不关则临时目录清不掉；PG 池共享——fire-and-forget 摘缓存即可）
  const rawClose = server.close.bind(server);
  server.close = ((callback?: (err?: Error) => void) => {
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
    console.log(`  API 样例：/api/projects｜/api/p/${registry[0].name}/board`);
  } else {
    console.log('单仓模式（workspace add 登记多仓后自动切聚合模式）');
  }
  return server;
}

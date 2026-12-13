// hardesk 状态层（Slice 8 批 1 重写）：PostgreSQL（一项目一 schema，连接层 backend/db/pg.ts）。
// 全函数 async；导出名与旧 SQLite 版一一对应（调用点只加 await）。
// 语义零漂移三原则：时间戳保持 TEXT（ISO 串，SQL 字符串序比较）；ok 保持 INTEGER 0/1；identity 主键 RETURNING。
import { resolveZcodeEntrySafe, resolveZcodeBuiltinProviderConfig, resolveZcodePersonalProviderConfig } from './harness/zcode.js';
import { openPg, schemaKeyOfPath, withReserve, type PgDb } from './db/pg.js';
import { TASK_SHEET_ARTIFACT, INTAKE_PRODUCER, ARTIFACT_MAX_CHARS, taskSheetContent, type IntakeMaterial } from './intake.js';

export const TASK_STATUSES = [
  'intake', 'planning', 'awaiting_decompose', 'implementing', 'reviewing', 'awaiting_merge',
  'merged', 'blocked', 'escalated', 'abandoned',
  // 手搭管线（2026-12-04）：等人=任务停住等人决定（人工节点签收、连续退回达上限、交付不齐、Agent 提问、流程坏了）；
  // 已完成=不经合并的终点（流程里没有合并节点、也没有未合并改动）
  'awaiting_human', 'completed',
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TERMINAL_STATUSES: TaskStatus[] = ['merged', 'abandoned', 'completed'];

// 状态机唯一真相。
// awaiting_decompose（2026-11-05 拆解两段化）：PM 拆单草案待人审——不复用 blocked，
// 因空子单的 blocked 父单会被 closeFinishedParents 空集误判「全子单终态」自动关单。
export const TRANSITIONS: Record<TaskStatus, TaskStatus[]> = {
  intake: ['planning', 'awaiting_human', 'abandoned'],
  planning: ['awaiting_decompose', 'implementing', 'blocked', 'escalated', 'awaiting_human', 'completed', 'abandoned'],
  awaiting_decompose: ['blocked', 'planning', 'escalated', 'abandoned'],
  implementing: ['reviewing', 'blocked', 'escalated', 'awaiting_human', 'completed', 'abandoned'],
  reviewing: ['awaiting_merge', 'implementing', 'blocked', 'escalated', 'awaiting_human', 'abandoned'],
  awaiting_merge: ['merged', 'implementing', 'blocked', 'escalated', 'abandoned'],
  merged: [],
  blocked: ['planning', 'implementing', 'reviewing', 'escalated', 'awaiting_human', 'abandoned'],
  escalated: ['planning', 'implementing', 'reviewing', 'awaiting_merge', 'awaiting_human', 'abandoned'],
  abandoned: [],
  awaiting_human: ['implementing', 'escalated', 'abandoned'],
  completed: [],
};

export interface TaskRow {
  id: string;
  title: string;
  acceptance_criteria: string;
  status: TaskStatus;
  plan: string | null;
  planner_profile_id: string | null;
  implementer_profile_id: string | null;
  reviewer_profile_id: string | null;
  branch: string | null;
  retries: number;
  merge_retries: number; // 瞬态合并重试预算（环境性失败占用，成功归零；与自检 retries 互不相干）
  merge_commit?: string | null;
  parent_task_id?: string | null; // 军团化 M2：PM 拆单的父单引用（子单指向父单）
  external_ref?: string | null; // 历史来源指针（旧 Plane 桥 `plane:<issueId>` 行）——桥运行时已退役：仅供存量行溯源，不再读写驱动任何行为
  archived_at?: string | null; // Slice 2.8：归档正交（hub archivedAt 对位）——终态之上另挂一层，≠终态
  station?: string | null; // Slice 3a：当前工位节点名（DAG 驱动执行位置；null=走 legacy 状态机路径）
  workflow?: string | null; // Slice 3a：PM 选定的管线文件名（如 dev；null=未选/legacy）
  created_at: string;
  updated_at: string;
}

export interface EventRow {
  id: number;
  task_id: string;
  kind: 'state_change' | 'gate_result' | 'tool_call' | 'cost' | 'escalation' | 'transition_note' | 'watchdog_restart' | 'pi_spawn' | 'decompose_draft' | 'hr_proposal' | 'hr_proposal_resolve' | 'agent_config_updated' | 'merge_started' | 'merge_finished' | 'merge_conflict' | 'integration_verdict' | 'review_execution_failed' | 'pg_lease_overheld' | 'engine_tick_timeout' | 'harness_provider_updated' | 'mcp_call' | 'artifact' | 'hold' | 'node_result' | 'node_input' | 'loop_reset';
  payload: Record<string, unknown>;
  created_at: string;
}

export interface ProfileRow {
  id: string;
  name: string;
  role: 'planner' | 'implementer' | 'reviewer';
  domain: string;
  harness: string;
  model_ref: string;
  status: 'draft' | 'active' | 'archived';
  notes: string | null;
  created_at: string;
}

/** Agent 卡 props（拍板 2026-10-22：props=prompts 为主） */
export interface ProposalRow {
  id: string;
  round: number;
  title: string;
  acceptance: string;
  verdict: 'pending' | 'pass' | 'reject';
  reason: string | null;
  task_id: string | null;
  created_at: string;
}

export interface AgentProps {
  systemPrompt?: string;
  thinking?: string; // 思考档位（2026-12-13）：这张卡自己选的，如 'low'；没有＝执行器缺省
  params?: Record<string, unknown>;
}

/** 技能绑定（Slice 2.8 照 hub 懒升级式）：裸字符串=pinned；对象可指三态 */
export type SkillBinding = string | { identifier: string; mode?: 'pinned' | 'auto' | 'disabled' };

/** 卡片执行模式档（hub agencyConfig 对位；硬闸随 Slice 3 工位接线落） */
export type AgentMode = 'auto' | 'plan' | 'ask' | 'implement';

/** hardesk.json 声明式 Agent 卡（camelCase；DB 落 snake_case 列） */
export interface AgentCardDecl {
  slug: string;
  name: string;
  role: string; // planner/implementer/reviewer/pm/secretary/scout... 自由扩展
  modelRef: string;
  description?: string;
  harness?: string; // 默认 pi；MCP 接线随 Slice 3（--offline 铁律）
  props?: AgentProps;
  mcps?: string[];
  skills?: SkillBinding[];
  mode?: AgentMode;
  status?: 'active' | 'retired';
}

export interface AgentRow {
  slug: string;
  name: string;
  role: string;
  description: string | null;
  model_ref: string;
  harness: string;
  props: AgentProps | null;
  mcps: string[] | null;
  skills: SkillBinding[] | null;
  mode: AgentMode | null;
  source: 'declared' | 'local';
  status: 'active' | 'retired';
  created_at: string;
  updated_at: string;
}

export interface EscalationRow {
  id: number;
  task_id: string;
  severity: 'P0' | 'P1' | 'P2';
  status: 'open' | 'acked' | 'resolved';
  reason: string;
  created_at: string;
  resolved_at?: string | null; // Slice 2.8：闭环时间戳（resume/恢复即关）
}

/** 战报（Slice 2.8 抄 hub briefs）：军团→人的结构化汇报，urgent 未决卡自动提案（human-waiting） */
export interface BriefRow {
  id: number;
  task_id: string | null; // 可空：军团级战报（熔断/循环）无任务归属
  type: 'decision' | 'result' | 'insight' | 'error';
  priority: 'urgent' | 'normal' | 'info';
  title: string;
  summary: string;
  artifacts: string | null; // JSON：产出物指针（commit/分支/文件）
  actions: string | null; // JSON：可执行动作建议
  source: string; // 触发源（engine/bridge/serve/proposer）
  status: 'open' | 'resolved';
  resolved_at: string | null;
  resolved_action: string | null; // ack=已知悉 / done=已处理（附 note 并入）
  created_at: string;
}

/** 执行台账（Slice 2.8 抄 hub agent_operations）：每次 harness 调用一行，成本闸的数据底座 */
export interface OperationRow {
  id: number;
  task_id: string | null; // 可空：军团级调用（ask/proposer）
  stage: string; // plan/scout/pm/implement/review/rerun/proposer/gatekeeper/ask
  model_ref: string | null;
  input_tokens: number;
  output_tokens: number;
  duration_ms: number | null;
  ok: number | null; // 1/0/null=未知
  score: number | null; // Slice 3.5：评审分 1-5（只 review/design_review 打，施工不自评）
  harness: string | null; // Slice 3.5：执行轨（zcode/pi）——credit 倍率判据；存量 NULL 视同 zcode（M11 后全程 zcode 实况）
  summary: string | null;
  created_at: string;
}

/** 旧 SQLite 句柄位——现在是一个项目的 PG 绑定（schema 限定 + 共享池） */
export type DB = PgDb;

/** 打开（或复用）项目的库：dbPath 沿用旧语义（<repoRoot>/.hardesk/state.db 或 ':memory:'→随机测试 schema） */
export async function openDb(dbPath: string): Promise<DB> {
  return openPg(schemaKeyOfPath(dbPath));
}

export async function getSetting(db: DB, key: string): Promise<string | undefined> {
  const rows = await db.sql`SELECT value FROM settings WHERE key = ${key}`;
  return (rows as unknown as { value: string }[])[0]?.value;
}

export async function setSetting(db: DB, key: string, value: string): Promise<void> {
  // 关键面写入（loop 心跳/租约相关的配置覆写等）走可观测 checkout（withReserve→lease/release
  // 配对进泄漏仪表）——2026-11-17 挂死案：写入语句进观测面；读路径（getSetting）不独占连接，保持裸查。
  await withReserve(db.sql, (r) => r`INSERT INTO settings (key, value) VALUES (${key}, ${value})
    ON CONFLICT(key) DO UPDATE SET value = excluded.value` as unknown as Promise<unknown[]>);
}

// —— 行映射（snake_case 库列 → 代码行直用 snake_case，个人工具不折腾双层命名）———

export async function insertEvent(db: DB, taskId: string, kind: EventRow['kind'], payload: Record<string, unknown>): Promise<void> {
  await db.sql`INSERT INTO events (task_id, kind, payload, created_at) VALUES (${taskId}, ${kind}, ${JSON.stringify(payload)}, ${new Date().toISOString()})`;
}

export async function listEvents(db: DB, taskId: string, kind?: EventRow['kind']): Promise<EventRow[]> {
  const rows = kind
    ? await db.sql`SELECT * FROM events WHERE task_id = ${taskId} AND kind = ${kind} ORDER BY id`
    : await db.sql`SELECT * FROM events WHERE task_id = ${taskId} ORDER BY id`;
  return (rows as unknown as any[]).map(r => ({ ...r, payload: JSON.parse(r.payload) }));
}

export async function getTask(db: DB, id: string): Promise<TaskRow | undefined> {
  const rows = await db.sql`SELECT * FROM tasks WHERE id = ${id}`;
  return (rows as unknown as TaskRow[])[0];
}

export async function listTasks(db: DB, excludeTerminal = true): Promise<TaskRow[]> {
  const rows = excludeTerminal
    ? await db.sql`SELECT * FROM tasks WHERE status NOT IN ('merged','abandoned','completed') ORDER BY created_at`
    : await db.sql`SELECT * FROM tasks ORDER BY created_at`;
  return rows as unknown as TaskRow[];
}

// —— 产物（手搭管线，2026-12-04）：Agent 节点、脚本节点和人工的交付物按「任务 × 名称 × 版本」留存 ——
// 正文存 artifacts 表；事件流里只留一条不带正文的记录（任务台按需取正文，不把事件接口撑大）。
export type ArtifactKind = 'doc' | 'file' | 'log' | 'diff';
export interface ArtifactRow {
  id: number;
  task_id: string;
  name: string;
  kind: ArtifactKind;
  producer: string | null; // 交付它的节点名；人工说明为 null
  version: number;
  content: string | null; // doc/log/diff 的正文；file 类为 null
  files: string[] | null; // file 类的仓库内相对路径
  size: number;
  created_at: string;
}
/** 单份正文上限（超限拒收：提示拆分或改成文件引用）——定义在 intake.ts，这里转出给原有引用方 */
export { ARTIFACT_MAX_CHARS, TASK_SHEET_ARTIFACT, INTAKE_PRODUCER, INTAKE_MATERIALS_MAX, parseIntakeMaterials, taskSheetContent, type IntakeMaterial } from './intake.js';

function rowToArtifact(r: Record<string, unknown>): ArtifactRow {
  return { ...(r as unknown as ArtifactRow), files: r.files ? (JSON.parse(String(r.files)) as string[]) : null };
}

export async function insertArtifact(db: DB, a: { taskId: string; name: string; kind: ArtifactKind; producer?: string | null; content?: string | null; files?: string[] | null }): Promise<ArtifactRow> {
  if (a.content !== undefined && a.content !== null && Buffer.byteLength(a.content) > ARTIFACT_MAX_CHARS) {
    throw new Error(`产物「${a.name}」超过 ${ARTIFACT_MAX_CHARS / 1024}KB 上限——请拆小，或改成仓库文件引用`);
  }
  const rows = await db.sql`INSERT INTO artifacts (task_id, name, kind, producer, version, content, files, created_at)
    VALUES (${a.taskId}, ${a.name}, ${a.kind}, ${a.producer ?? null},
      (SELECT COALESCE(MAX(version), 0) + 1 FROM artifacts WHERE task_id = ${a.taskId} AND name = ${a.name}),
      ${a.content ?? null}, ${a.files ? JSON.stringify(a.files) : null}, ${new Date().toISOString()})
    RETURNING *, COALESCE(length(content), 0) AS size`;
  const row = rowToArtifact(rows[0] as Record<string, unknown>);
  await insertEvent(db, a.taskId, 'artifact', { id: row.id, name: row.name, kind: row.kind, producer: row.producer, version: row.version, size: row.size, ...(row.files ? { files: row.files } : {}) });
  return row;
}

export async function latestArtifact(db: DB, taskId: string, name: string): Promise<ArtifactRow | null> {
  const rows = await db.sql`SELECT *, COALESCE(length(content), 0) AS size FROM artifacts WHERE task_id = ${taskId} AND name = ${name} ORDER BY version DESC LIMIT 1`;
  return rows.length ? rowToArtifact(rows[0] as Record<string, unknown>) : null;
}

/** 任务的全部产物（按产生顺序；不带正文，正文走 getArtifact） */
export async function listArtifacts(db: DB, taskId: string): Promise<ArtifactRow[]> {
  const rows = await db.sql`SELECT id, task_id, name, kind, producer, version, COALESCE(length(content), 0) AS size, files, created_at FROM artifacts WHERE task_id = ${taskId} ORDER BY id`;
  return (rows as unknown as Record<string, unknown>[]).map(rowToArtifact);
}

/** 写进件产物：任务单必写，材料可选。调用方已过 parseIntakeMaterials。 */
export async function writeIntakeArtifacts(db: DB, taskId: string, title: string, acceptanceCriteria: string, materials: IntakeMaterial[] = []): Promise<void> {
  await insertArtifact(db, { taskId, name: TASK_SHEET_ARTIFACT, kind: 'doc', producer: INTAKE_PRODUCER, content: taskSheetContent(title, acceptanceCriteria) });
  for (const m of materials) await insertArtifact(db, { taskId, name: m.name, kind: 'doc', producer: INTAKE_PRODUCER, content: m.content });
}

export async function getArtifact(db: DB, id: number): Promise<ArtifactRow | null> {
  const rows = await db.sql`SELECT *, COALESCE(length(content), 0) AS size FROM artifacts WHERE id = ${id}`;
  return rows.length ? rowToArtifact(rows[0] as Record<string, unknown>) : null;
}

/** patch 的列名走白名单（代码内调用，防御式防注入）——动态 SET 用 unsafe 参数化拼接 */
const TASK_PATCH_COLS = new Set([
  'title', 'acceptance_criteria', 'status', 'plan', 'planner_profile_id', 'implementer_profile_id',
  'reviewer_profile_id', 'branch', 'retries', 'merge_retries', 'merge_commit', 'parent_task_id', 'external_ref',
  'archived_at', 'station', 'workflow', 'created_at', 'updated_at',
]);

export async function updateTask(db: DB, id: string, patch: Partial<TaskRow>): Promise<void> {
  const cols = Object.keys(patch).filter(k => k !== 'id' && TASK_PATCH_COLS.has(k));
  if (cols.length === 0) return;
  const params: unknown[] = [];
  const sets = cols.map((c, i) => { params.push((patch as Record<string, unknown>)[c]); return `${c} = $${i + 1}`; });
  params.push(new Date().toISOString());
  const updatedAtIdx = params.length;
  params.push(id);
  await db.sql.unsafe(
    `UPDATE tasks SET ${sets.join(', ')}, updated_at = $${updatedAtIdx} WHERE id = $${updatedAtIdx + 1}`,
    params as never[],
  );
}

export async function listProfiles(db: DB): Promise<ProfileRow[]> {
  const rows = await db.sql`SELECT * FROM profiles`;
  return rows as unknown as ProfileRow[];
}

export async function insertProfile(db: DB, p: Omit<ProfileRow, 'created_at'>): Promise<void> {
  await db.sql`INSERT INTO profiles (id, name, role, domain, harness, model_ref, status, notes, created_at)
    VALUES (${p.id}, ${p.name}, ${p.role}, ${p.domain}, ${p.harness}, ${p.model_ref}, ${p.status}, ${p.notes}, ${new Date().toISOString()})`;
}

export async function insertEscalation(db: DB, taskId: string, severity: 'P0' | 'P1' | 'P2', reason: string): Promise<void> {
  await db.sql`INSERT INTO escalations (task_id, severity, status, reason, created_at)
    VALUES (${taskId}, ${severity}, 'open', ${reason}, ${new Date().toISOString()})`;
}

/** Slice 2.8（hub resolvedAt 对位）：任务离开 escalated 即人已处理——关其全部 open 升级单。
 *  再升级会 insertEscalation 开新行，语义不冲突。 */
export async function closeEscalations(db: DB, taskId: string): Promise<void> {
  await db.sql`UPDATE escalations SET status='resolved', resolved_at=${new Date().toISOString()} WHERE task_id=${taskId} AND status='open'`;
}

// —— 战报 briefs（Slice 2.8 抄 hub：军团→人结构化汇报，urgent 未决卡自动提案）———

export async function insertBrief(
  db: DB,
  b: {
    task_id?: string | null;
    type: BriefRow['type'];
    priority: BriefRow['priority'];
    title: string;
    summary?: string;
    artifacts?: unknown[];
    actions?: unknown[];
    source?: string;
  },
): Promise<number> {
  const rows = await db.sql`INSERT INTO briefs (task_id, type, priority, title, summary, artifacts, actions, source, status, created_at)
    VALUES (${b.task_id ?? null}, ${b.type}, ${b.priority}, ${b.title}, ${b.summary ?? ''},
      ${b.artifacts?.length ? JSON.stringify(b.artifacts) : null},
      ${b.actions?.length ? JSON.stringify(b.actions) : null},
      ${b.source ?? 'engine'}, 'open', ${new Date().toISOString()})
    RETURNING id`;
  return (rows as unknown as { id: number }[])[0]!.id;
}

export async function listBriefs(db: DB, opts: { status?: 'open' | 'resolved' | 'all' } = {}): Promise<BriefRow[]> {
  const status = opts.status ?? 'open';
  const rows = status === 'all'
    ? await db.sql`SELECT * FROM briefs ORDER BY id DESC LIMIT 200`
    : await db.sql`SELECT * FROM briefs WHERE status = ${status} ORDER BY id DESC LIMIT 200`;
  return rows as unknown as BriefRow[];
}

/** 人审闭环：ack=已知悉 / done=已处理（note 并入 resolved_action） */
export async function resolveBrief(db: DB, id: number, action: 'ack' | 'done', note?: string): Promise<BriefRow> {
  const found = await db.sql`SELECT * FROM briefs WHERE id = ${id}`;
  const row = (found as unknown as BriefRow[])[0];
  if (!row) throw new Error(`找不到战报 #${id}`);
  if (row.status === 'resolved') throw new Error(`战报 #${id} 已决（${row.resolved_action ?? ''}）`);
  await db.sql`UPDATE briefs SET status='resolved', resolved_at=${new Date().toISOString()}, resolved_action=${note ? `${action}：${note}` : action} WHERE id=${id}`;
  const after = await db.sql`SELECT * FROM briefs WHERE id = ${id}`;
  return (after as unknown as BriefRow[])[0]!;
}

/** human-waiting 判据：未决紧急战报数（>0 时自动提案不跑——人在环未清不空转） */
export async function openUrgentBriefs(db: DB): Promise<number> {
  const rows = await db.sql`SELECT COUNT(*)::int AS c FROM briefs WHERE status='open' AND priority='urgent'`;
  return (rows as unknown as { c: number }[])[0]!.c;
}

/** 去重闸：同任务同标题的 open 战报已存在则不再写（打回-重审循环不刷屏）。
 *  IS NOT DISTINCT FROM = 旧 SQLite「IS ?」的 null 安全等价。 */
export async function openBriefExists(db: DB, taskId: string | null, title: string): Promise<boolean> {
  const rows = await db.sql`SELECT 1 FROM briefs WHERE status='open' AND task_id IS NOT DISTINCT FROM ${taskId} AND title = ${title} LIMIT 1`;
  return (rows as unknown as unknown[]).length > 0;
}

/** 人已处置（任务 resume 等）→ 该任务 open 战报自动闭环（防 human-waiting 假性卡死）。
 *  军团级战报（task_id 空：熔断类）不在此列——只收件箱手动闭环。 */
export async function autoResolveBriefs(db: DB, taskId: string, note: string): Promise<void> {
  await db.sql`UPDATE briefs SET status='resolved', resolved_at=${new Date().toISOString()}, resolved_action=${`auto：${note}`} WHERE task_id=${taskId} AND status='open'`;
}

// —— 执行台账 operations（Slice 2.8 抄 hub agent_operations：每 harness 调用一行）———

/** 记一次执行：operations 行 + 兼容存量 cost 事件（gitgraph/看板事件流不动）。
 *  Slice 3.5：score=评审分 1-5（只 review/design_review 打）；skills=本工位注入的技能 id（显形）。 */
export async function recordOp(
  db: DB,
  taskId: string | null,
  stage: string,
  usage: { input: number; output: number },
  opts: { modelRef?: string; durationMs?: number; ok?: boolean; summary?: string; score?: number; skills?: string[]; harness?: string; extra?: Record<string, unknown> } = {},
): Promise<void> {
  await db.sql`INSERT INTO operations (task_id, stage, model_ref, input_tokens, output_tokens, duration_ms, ok, score, harness, summary, created_at)
    VALUES (${taskId}, ${stage}, ${opts.modelRef ?? null}, ${usage.input}, ${usage.output},
      ${opts.durationMs ?? null}, ${opts.ok === undefined ? null : opts.ok ? 1 : 0},
      ${opts.score === undefined ? null : Math.max(1, Math.min(5, opts.score))},
      ${opts.harness ?? null}, ${opts.summary?.slice(0, 2000) ?? null}, ${new Date().toISOString()})`;
  await insertEvent(db, taskId ?? 'legion', 'cost', {
    stage, usage,
    ...(opts.summary ? { summary: opts.summary.slice(0, 500) } : {}),
    ...(opts.skills?.length ? { skills: opts.skills } : {}),
    ...(opts.extra ?? {}),
  });
}

// —— Agent 卡注册表（军团化地基）———

/** 默认三卡：镜像 seedProfiles 的静态分档（planner/reviewer=轻档，implementer=旗舰）。
 *  调用期取 env（模块加载期取会让测试的 env 顺序耦合）。 */
export function defaultAgentCards(): AgentCardDecl[] {
  const light = process.env.PI_GLM_LIGHT_MODEL ?? 'glm-5.3-flash';
  const flagship = process.env.PI_GLM_MODEL ?? 'glm-5.4';
  // 思考档位缺省取模型的第一个声明档（GLM 即 low）：三卡都自己选，不等人在卡上改
  const low = { thinking: 'low' };
  return [
    { slug: 'planner', name: '通用规划者', role: 'planner', modelRef: light, props: low, description: '轻档规划：拆验收标准出实现路线' },
    { slug: 'implementer', name: '通用实现者', role: 'implementer', modelRef: flagship, props: low, description: '旗舰实现：坞位内 TDD 施工' },
    { slug: 'reviewer', name: '通用评审者', role: 'reviewer', modelRef: light, props: low, description: '轻档评审：独立上下文对 diff 逐条核验收标准' },
  ];
}

async function upsertAgent(db: DB, c: AgentCardDecl): Promise<void> {
  const now = new Date().toISOString();
  await db.sql`INSERT INTO agents (slug, name, role, description, model_ref, harness, props, mcps, skills, mode, source, status, created_at, updated_at)
    VALUES (${c.slug}, ${c.name}, ${c.role}, ${c.description ?? null}, ${c.modelRef}, ${c.harness ?? 'pi'},
      ${JSON.stringify(c.props ?? {})}, ${JSON.stringify(c.mcps ?? [])}, ${JSON.stringify(c.skills ?? [])},
      ${c.mode ?? null}, 'declared', ${c.status ?? 'active'}, ${now}, ${now})
    ON CONFLICT(slug) DO UPDATE SET
      name=excluded.name, role=excluded.role, description=excluded.description,
      model_ref=excluded.model_ref, harness=excluded.harness, props=excluded.props,
      mcps=excluded.mcps, skills=excluded.skills, mode=excluded.mode, source='declared',
      status=excluded.status, updated_at=excluded.updated_at`;
}

/** 声明式同步：hardesk.json 的 agents 段按 slug upsert（声明覆盖同 slug 旧卡）。
 *  卡生命周期跟配置走（M12）：declared 源的卡不再声明→删除（local 手插试验卡永不动）；
 *  未声明 agents 段（declared=[]）不触发删除——那是「回默认」不是「清仓」（无配置仓的默认三卡因此存活）。
 *  表空且无声明 → 种默认三卡一次（幂等：第二拍起表非空即跳过）。 */
export async function syncAgentCards(db: DB, declared: AgentCardDecl[]): Promise<void> {
  if (declared.length === 0 && (await listAgents(db)).length === 0) {
    for (const c of defaultAgentCards()) await upsertAgent(db, c);
    return;
  }
  for (const c of declared) await upsertAgent(db, c);
  if (declared.length > 0) {
    const keep = new Set(declared.map(c => c.slug));
    const stale = (await listAgents(db)).filter(a => a.source === 'declared' && !keep.has(a.slug));
    for (const a of stale) await db.sql`DELETE FROM agents WHERE slug = ${a.slug}`;
  }
}

function rowToAgent(r: any): AgentRow {
  return {
    ...r,
    props: r.props ? (JSON.parse(r.props) as AgentProps) : null,
    mcps: r.mcps ? (JSON.parse(r.mcps) as string[]) : null,
    skills: r.skills ? (JSON.parse(r.skills) as SkillBinding[]) : null,
    mode: (r.mode as AgentMode | null) ?? null,
  };
}

export async function listAgents(db: DB): Promise<AgentRow[]> {
  const rows = await db.sql`SELECT * FROM agents ORDER BY slug`;
  return (rows as unknown as any[]).map(rowToAgent);
}

export async function getAgent(db: DB, slug: string): Promise<AgentRow | undefined> {
  const rows = await db.sql`SELECT * FROM agents WHERE slug = ${slug}`;
  const r = (rows as unknown as any[])[0];
  return r ? rowToAgent(r) : undefined;
}

// —— 提案案底（M10 自主循环）———

export async function insertProposal(db: DB, p: Omit<ProposalRow, 'created_at' | 'task_id'> & { task_id?: string | null }): Promise<void> {
  await db.sql`INSERT INTO proposals (id, round, title, acceptance, verdict, reason, task_id, created_at)
    VALUES (${p.id}, ${p.round}, ${p.title}, ${p.acceptance}, ${p.verdict}, ${p.reason}, ${p.task_id ?? null}, ${new Date().toISOString()})`;
}

export async function listProposals(db: DB, limit = 50): Promise<ProposalRow[]> {
  const rows = await db.sql`SELECT * FROM proposals ORDER BY id DESC LIMIT ${limit}`;
  return rows as unknown as ProposalRow[];
}

export async function recentRejectedProposals(db: DB, n = 5): Promise<ProposalRow[]> {
  const rows = await db.sql`SELECT * FROM proposals WHERE verdict = 'reject' ORDER BY id DESC LIMIT ${n}`;
  return rows as unknown as ProposalRow[];
}

export async function todayProposalCount(db: DB): Promise<number> {
  const day = new Date().toISOString().slice(0, 10);
  const rows = await db.sql`SELECT COUNT(*)::int AS c FROM proposals WHERE created_at >= ${day + 'T00:00:00'}`;
  return (rows as unknown as { c: number }[])[0]!.c;
}

export async function nextProposalRound(db: DB): Promise<number> {
  const rows = await db.sql`SELECT MAX(round) AS m FROM proposals`;
  return ((rows as unknown as { m: number | null }[])[0]?.m ?? 0) + 1;
}

// —— 自主循环熔断计数（M10d）———

/** 连续「零过闸」轮数：按轮分组从最新往前，轮内含 pass 即断；resetAt 之后的轮才计入 */
export async function consecutiveDryRounds(db: DB): Promise<number> {
  const resetAt = await getSetting(db, 'proposerFuseResetAt');
  const rows = await db.sql`SELECT round, verdict FROM proposals ORDER BY id`;
  const byRound = new Map<number, boolean>(); // round → 是否全毙
  for (const r of rows as unknown as { round: number; verdict: string }[]) byRound.set(r.round, (byRound.get(r.round) ?? true) && r.verdict === 'reject');
  const rounds = [...byRound.keys()];
  // resetAt 之后才重置——案底无时间戳按轮近似：resetAt 存轮号（resume 时写当前最大轮）
  const resetRound = resetAt ? Number(resetAt) : 0;
  const eligible = rounds.filter(r => r > resetRound);
  let n = 0;
  for (let i = eligible.length - 1; i >= 0; i--) {
    if (byRound.get(eligible[i])) n += 1;
    else break;
  }
  return n;
}

/** 自主来源任务连续终态败（escalated/abandoned）数：merged 即断，非终态跳过 */
export async function consecutiveFailedAutoTasks(db: DB): Promise<number> {
  const rows = await db.sql`
    SELECT t.status AS status FROM tasks t
    WHERE t.id IN (SELECT task_id FROM proposals WHERE task_id IS NOT NULL)
    ORDER BY t.updated_at DESC`;
  // 任务侧基线：resetAt 之后的任务才计入（按 created_at 无——用 updated_at 近似即可，语义：恢复前的旧败单不再累计）
  let n = 0;
  for (const r of rows as unknown as { status: string }[]) {
    if (r.status === 'escalated' || r.status === 'abandoned') n += 1;
    else if (r.status === 'merged') break;
    // 非终态（intake/implementing 等）跳过不计不断
  }
  return n;
}

// —— 自主循环操作面（M10e：CLI 与 serve 共用）———

export async function proposerStatus(db: DB): Promise<{ paused: boolean; reason: string | null; dryRounds: number; failedTasks: number; todayCount: number }> {
  return {
    paused: (await getSetting(db, 'proposerPaused')) === '1',
    reason: (await getSetting(db, 'proposerPausedReason')) ?? null,
    dryRounds: await consecutiveDryRounds(db),
    failedTasks: await consecutiveFailedAutoTasks(db),
    todayCount: await todayProposalCount(db),
  };
}

export async function proposerPause(db: DB, reason = '手动暂停'): Promise<void> {
  await setSetting(db, 'proposerPaused', '1');
  await setSetting(db, 'proposerPausedReason', reason);
}

export async function proposerResume(db: DB): Promise<number> {
  const rows = await db.sql`SELECT MAX(round) AS m FROM proposals`;
  const maxRound = (rows as unknown as { m: number | null }[])[0]?.m ?? 0;
  await setSetting(db, 'proposerFuseResetAt', String(maxRound));
  await db.sql`DELETE FROM settings WHERE key = 'proposerPaused'`;
  await db.sql`DELETE FROM settings WHERE key = 'proposerPausedReason'`; // 恢复即清因（告警不再挂旧理由）
  await closeEscalations(db, 'proposals'); // Slice 2.8：恢复=人已处理，关熔断升级单（与 proposerPause 对称）
  return maxRound;
}

// —— 执行器操作面（M11b：CLI 与 serve 共用；hardesk.json=基线，settings.harnessOverride=运行时覆盖）———

export type HarnessKindDB = 'pi' | 'zcode';

/** zcode 就绪速查（入口+两 provider env 发现；只读文件系统，不 spawn） */
export function zcodeReadiness(): { entry: boolean; provider: boolean; detail: string } {
  const problems: string[] = [];
  const entryOk = Boolean(process.env.ZCODE_ENTRY?.trim() || resolveZcodeEntrySafe());
  const builtin = process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE?.trim() || resolveZcodeBuiltinProviderConfig();
  const personal = process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE?.trim() || resolveZcodePersonalProviderConfig();
  const providerOk = Boolean(builtin && personal);
  if (!entryOk) problems.push('zcode 入口未解析（Desktop 未安装或 ZCODE_ENTRY 未配）');
  if (!providerOk) problems.push('provider 环境不全（打开 ZCode Desktop 登录一次即生成）');
  return { entry: entryOk, provider: providerOk, detail: problems.join('；') };
}

export async function harnessStatus(db: DB, fileBase: HarnessKindDB): Promise<{
  file: HarnessKindDB;
  override: HarnessKindDB | null;
  effective: HarnessKindDB;
  source: '配置文件' | '运行时覆盖';
  zcodeReady: { entry: boolean; provider: boolean; detail: string };
}> {
  const raw = await getSetting(db, 'harnessOverride');
  const override = raw === 'pi' || raw === 'zcode' ? raw : null;
  const effective = override ?? fileBase;
  return { file: fileBase, override, effective, source: override ? '运行时覆盖' : '配置文件', zcodeReady: zcodeReadiness() };
}

/** 切换执行器：写运行时覆盖（不动 hardesk.json 基线）。切 zcode 前预检就绪，不可用抛人话。 */
export async function harnessUse(db: DB, kind: 'pi' | 'zcode'): Promise<void> {
  if (kind !== 'pi' && kind !== 'zcode') throw new Error(`kind 只认 pi 或 zcode（收到 ${JSON.stringify(kind)}）`);
  if (kind === 'zcode') {
    const r = zcodeReadiness();
    if (!r.entry || !r.provider) throw new Error(`zcode 未就绪，拒绝切换：${r.detail}`);
  }
  await setSetting(db, 'harnessOverride', kind);
}

/** 清运行时覆盖：回到 hardesk.json 基线 */
export async function harnessClear(db: DB): Promise<void> {
  await db.sql`DELETE FROM settings WHERE key = 'harnessOverride'`;
}

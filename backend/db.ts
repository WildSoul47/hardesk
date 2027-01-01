// hardesk 状态层（Slice 8 批 1 重写；批 6 数据层重写）：PostgreSQL（一项目一 schema，连接层 backend/db/pg.ts）。
// 全函数 async；导出名与旧 SQLite 版一一对应（调用点只加 await）。
// 语义零漂移三原则：时间戳保持 TEXT（ISO 串，SQL 字符串序比较）；ok 保持 INTEGER 0/1；identity 主键 RETURNING。
// 批 6：全部读写走 Drizzle 查询构造器（本文件不再有手写 SQL）。行类型由表定义推导（backend/db/project-schema.ts，
// 属性名=列名），读出的行与原先 SELECT * 逐一同形；JSON 文本列（事件载荷、卡片的 props/mcps/skills、产物 files）
// 仍在访问函数里解析。各函数只依赖句柄的 d（构造器）与 t（表对象）——根句柄与事务句柄都能传（见 pg.ts 的 DbHandle）。
import { and, asc, desc, eq, gte, inArray, like, notInArray, sql, type SQL } from 'drizzle-orm';
import { z, type ZodType } from 'zod';
import { openPg, schemaKeyOfPath, type DbHandle, type PgDb } from './db/pg.js';
import { attachFilesToTask } from './files.js';
import { eventPayloadSchema } from '../shared/schemas/event.js';
import type { BriefPriority, BriefStatus, BriefType, ProjectSchema, TaskStatus } from './db/project-schema.js';
import { TASK_SHEET_ARTIFACT, INTAKE_PRODUCER, ARTIFACT_MAX_CHARS, taskSheetContent, type IntakeMaterial } from './intake.js';

// —— 状态机（值域以表定义为准：TASK_STATUSES 定义在 project-schema.ts，这里转出给原有引用方）——
export { TASK_STATUSES } from './db/project-schema.js';
export type { TaskStatus, ArtifactKind } from './db/project-schema.js';

export const TERMINAL_STATUSES: TaskStatus[] = ['merged', 'abandoned', 'completed'];

// 状态机唯一真相。
// awaiting_merge 也是 implementing 的合法去向（2026-12-19 真跑抓到）：手搭流程从 Agent 节点直接走到合并节点，任务此刻
// 是 implementing（不经老开发线的 reviewing）；自动合并关着就要在这里转待签等人。原先只许 reviewing → awaiting_merge，
// 这种流程每一拍都报「不允许的迁移」原地打转，永远到不了待人签字。
export const TRANSITIONS: Record<TaskStatus, TaskStatus[]> = {
  intake: ['planning', 'awaiting_human', 'abandoned'],
  planning: ['implementing', 'escalated', 'awaiting_human', 'completed', 'abandoned'],
  // awaiting_merge 也是 implementing 的合法去向（见上）：手搭流程不经评审直落合并闸。
  implementing: ['reviewing', 'awaiting_merge', 'escalated', 'awaiting_human', 'completed', 'abandoned'],
  reviewing: ['awaiting_merge', 'implementing', 'escalated', 'awaiting_human', 'abandoned'],
  // awaiting_human 也是 awaiting_merge 的合法去向：人签时合并失败（hold merge_failed）停下等人——处置动词（重试合并/继续/废弃）从等待位出发。
  awaiting_merge: ['merged', 'implementing', 'escalated', 'awaiting_human', 'abandoned'],
  merged: [],
  escalated: ['planning', 'implementing', 'awaiting_merge', 'awaiting_human', 'abandoned'],
  abandoned: [],
  // implementing 也是 awaiting_human 的合法去向：停在通用节点/闸上的单，人点「继续」回执行重跑（resumeTask）。
  awaiting_human: ['implementing', 'planning', 'awaiting_merge', 'escalated', 'abandoned'],
  completed: [],
};

// —— 行类型：全部由 Drizzle 表定义推导（列名 → 属性名）。枚举型文本列的类型在表定义里标好；
//    这里只做两件事：把访问函数会解析的 JSON 文本列换成解析后的类型；保留老代码按可选使用的几列。——
type TasksRow = ProjectSchema['tasks']['$inferSelect'];
type EventsRow = ProjectSchema['events']['$inferSelect'];
type BriefsRow = ProjectSchema['briefs']['$inferSelect'];
type OperationsRow = ProjectSchema['operations']['$inferSelect'];
type ArtifactsRow = ProjectSchema['artifacts']['$inferSelect'];
/** 把若干列改回「可选」（夹具与调用方历来按可选用这几列；库里的值仍是 列值 | null） */
type Optional<T, K extends keyof T> = Omit<T, K> & { [P in K]?: T[P] | undefined };

export type TaskRow = Optional<TasksRow, 'merge_commit' | 'external_ref' | 'external_url' | 'merge_note' | 'archived_at' | 'station' | 'workflow' | 'snapshots' | 'outcome'>;
// snapshots：冻结快照（2026-12-21 乙档）——提单那一刻按节点解析好的 Agent 定义；形状见 backend/snapshots.ts
// external_ref / external_url / merge_note：任务的来源（2027-01-01，Issue 当门）——指针、链接、合并附言，由提单的人或 Agent 填，
// Hardesk 不解释；旧 Plane 桥的 `plane:<issueId>` 行是只带指针的存量，照旧读得到
// archived_at：Slice 2.8：归档正交（hub archivedAt 对位）——终态之上另挂一层，≠终态
// station：Slice 3a：当前工位节点名（DAG 驱动执行位置）
// workflow：Slice 3a：任务点名的管线文件名
// outcome：验收目标（2026-12-22 丁档）——提单那一刻冻结的目标与评估者；形状见 shared/schemas/outcome.ts

export type EventRow = Omit<EventsRow, 'payload'> & { payload: Record<string, unknown> }; // payload 库里是 JSON 文本，读出即解析

/** JSON 文本列 → 值：语法坏了照旧抛（数据损坏不该悄悄吞掉）；形状不对=null（那一列当没写） */
function parseJsonColumn<T>(raw: string, schema: ZodType<T>): T | null {
  const parsed = schema.safeParse(JSON.parse(raw));
  return parsed.success ? parsed.data : null;
}

/** 技能绑定（Slice 2.8 照 hub 懒升级式）：裸字符串=pinned；对象可指三态。形状与读法在仓库根 shared/schemas/skills.ts */
export type { SkillBinding } from '../shared/schemas/skills.js';

/** 文件类产物附带的仓库内相对路径（库里 artifacts.files；JSON 文本列） */
const artifactFilesSchema = z.array(z.string());


/** 战报（Slice 2.8 抄 hub briefs）：军团→人的结构化汇报，urgent 未决卡自动提案（human-waiting）。
 *  type/priority/status/title/summary/source 建表语句允许空，但唯一的写入口 insertBrief（及 resolveBrief）恒写非空
 *  ——按这个不变量收窄，读取处不做运行时补值。 */
export type BriefRow = Omit<BriefsRow, 'type' | 'priority' | 'status' | 'title' | 'summary' | 'source'> & {
  type: BriefType;
  priority: BriefPriority;
  status: BriefStatus;
  title: string;
  summary: string;
  source: string;
};

/** 执行台账（Slice 2.8 抄 hub agent_operations）：每次 harness 调用一行，成本闸的数据底座 */
export type OperationRow = OperationsRow;

/** 产物（手搭管线，2026-12-04）：Agent 节点、脚本节点和人工的交付物按「任务 × 名称 × 版本」留存。
 *  正文存 artifacts 表；事件流里只留一条不带正文的记录（任务台按需取正文，不把事件接口撑大）。 */
export type ArtifactRow = Omit<ArtifactsRow, 'files'> & {
  files: string[] | null; // file 类的仓库内相对路径（库里是 JSON 文本，读出即解析）
  size: number; // 正文字符数（listArtifacts/getArtifact/insertArtifact 现算，不是列）
};

/** 单份正文上限（超限拒收：提示拆分或改成文件引用）——定义在 intake.ts，这里转出给原有引用方 */
export { ARTIFACT_MAX_CHARS, TASK_SHEET_ARTIFACT, INTAKE_PRODUCER, INTAKE_MATERIALS_MAX, parseIntakeMaterials, taskSheetContent, type IntakeMaterial } from './intake.js';

/** 旧 SQLite 句柄位——现在是一个项目的 PG 绑定（schema 限定 + 共享池） */
export type DB = PgDb;

/** 打开（或复用）项目的库：dbPath 沿用旧语义（<repoRoot>/.hardesk/state.db 或 ':memory:'→随机测试 schema） */
export async function openDb(dbPath: string): Promise<DB> {
  return openPg(schemaKeyOfPath(dbPath));
}

export async function getSetting(db: DbHandle, key: string): Promise<string | undefined> {
  const s = db.t.settings;
  const rows = await db.d.select({ value: s.value }).from(s).where(eq(s.key, key));
  return rows[0]?.value;
}

export async function setSetting(db: DbHandle, key: string, value: string): Promise<void> {
  // 关键面写入（loop 心跳/租约相关的配置覆写等）走可观测 checkout（d.transaction→begin→lease/release
  // 配对进泄漏仪表）——2026-11-17 挂死案：写入语句进观测面；读路径（getSetting）不独占连接，保持普通查询。
  const s = db.t.settings;
  await db.d.transaction((tx) => tx.insert(s).values({ key, value }).onConflictDoUpdate({ target: s.key, set: { value } }));
}

// —— 行映射（库列 → 代码行直用列名，个人工具不折腾双层命名）———

export async function insertEvent(db: DbHandle, taskId: string, kind: EventRow['kind'], payload: Record<string, unknown>): Promise<void> {
  await db.d.insert(db.t.events).values({ task_id: taskId, kind, payload: JSON.stringify(payload), created_at: new Date().toISOString() });
}

export async function listEvents(db: DbHandle, taskId: string, kind?: EventRow['kind']): Promise<EventRow[]> {
  const e = db.t.events;
  const rows = await db.d.select().from(e)
    .where(kind ? and(eq(e.task_id, taskId), eq(e.kind, kind)) : eq(e.task_id, taskId))
    .orderBy(asc(e.id));
  return rows.map(r => ({ ...r, payload: parseJsonColumn(r.payload, eventPayloadSchema) ?? {} }));
}

export async function getTask(db: DbHandle, id: string): Promise<TaskRow | undefined> {
  return (await db.d.select().from(db.t.tasks).where(eq(db.t.tasks.id, id)))[0];
}

export async function listTasks(db: DbHandle, excludeTerminal = true): Promise<TaskRow[]> {
  const tk = db.t.tasks;
  return excludeTerminal
    ? await db.d.select().from(tk).where(notInArray(tk.status, TERMINAL_STATUSES)).orderBy(asc(tk.created_at))
    : await db.d.select().from(tk).orderBy(asc(tk.created_at));
}

/** 产物的读取列：size=正文字符数（与正文同一条查询里现算） */
function artifactCols(a: ProjectSchema['artifacts']) {
  return {
    id: a.id, task_id: a.task_id, name: a.name, kind: a.kind, producer: a.producer, version: a.version,
    content: a.content, files: a.files, created_at: a.created_at,
    size: sql<number>`coalesce(length(${a.content}), 0)`,
  };
}
/** 清单用的读取列（不带正文） */
function artifactListCols(a: ProjectSchema['artifacts']) {
  return {
    id: a.id, task_id: a.task_id, name: a.name, kind: a.kind, producer: a.producer, version: a.version,
    files: a.files, created_at: a.created_at,
    size: sql<number>`coalesce(length(${a.content}), 0)`,
  };
}
/** 带正文的产物行（insertArtifact/latestArtifact/getArtifact 的返回形状） */
type ArtifactWithContent = Omit<ArtifactsRow, 'files'> & { files: string | null; size: number };
/** 清单行不带正文（listArtifacts 不取 content 列） */
type ArtifactListRow = Omit<ArtifactsRow, 'files' | 'content'> & { files: string | null; size: number };
function rowToArtifact(r: ArtifactWithContent | ArtifactListRow): ArtifactRow {
  // 清单行不带 content（listArtifacts 不取那一列）：返回类型仍按整行算——沿用原有的这一处断言
  return { ...r, files: r.files ? parseJsonColumn(r.files, artifactFilesSchema) : null } as ArtifactRow;
}

export async function insertArtifact(db: DbHandle, a: { taskId: string; name: string; kind: ArtifactRow['kind']; producer?: string | null; content?: string | null; files?: string[] | null }): Promise<ArtifactRow> {
  if (a.content !== undefined && a.content !== null && Buffer.byteLength(a.content) > ARTIFACT_MAX_CHARS) {
    throw new Error(`产物「${a.name}」超过 ${ARTIFACT_MAX_CHARS / 1024}KB 上限——请拆小，或改成仓库文件引用`);
  }
  const ar = db.t.artifacts;
  const rows = await db.d.insert(ar).values({
    task_id: a.taskId,
    name: a.name,
    kind: a.kind,
    producer: a.producer ?? null,
    // 版本=同任务同名称的下一号（查询内子查询：与原手写 SQL 同一句）
    version: sql<number>`(select coalesce(max(${ar.version}), 0) + 1 from ${ar} where ${ar.task_id} = ${a.taskId} and ${ar.name} = ${a.name})`,
    content: a.content ?? null,
    files: a.files ? JSON.stringify(a.files) : null,
    created_at: new Date().toISOString(),
  }).returning(artifactCols(ar));
  const row = rowToArtifact(rows[0]!);
  await insertEvent(db, a.taskId, 'artifact', { id: row.id, name: row.name, kind: row.kind, producer: row.producer, version: row.version, size: row.size, ...(row.files ? { files: row.files } : {}) });
  return row;
}

export async function latestArtifact(db: DbHandle, taskId: string, name: string): Promise<ArtifactRow | null> {
  const ar = db.t.artifacts;
  const rows = await db.d.select(artifactCols(ar)).from(ar)
    .where(and(eq(ar.task_id, taskId), eq(ar.name, name))).orderBy(desc(ar.version)).limit(1);
  return rows.length ? rowToArtifact(rows[0]!) : null;
}

/** 任务的全部产物（按产生顺序；不带正文，正文走 getArtifact） */
export async function listArtifacts(db: DbHandle, taskId: string): Promise<ArtifactRow[]> {
  const ar = db.t.artifacts;
  const rows = await db.d.select(artifactListCols(ar)).from(ar).where(eq(ar.task_id, taskId)).orderBy(asc(ar.id));
  return rows.map(rowToArtifact);
}

/** 写进件产物：任务单必写，材料可选（提单时）。调用方已过 parseIntakeMaterials。 */
export async function writeIntakeArtifacts(db: DbHandle, taskId: string, title: string, acceptanceCriteria: string, materials: IntakeMaterial[] = []): Promise<void> {
  await insertArtifact(db, { taskId, name: TASK_SHEET_ARTIFACT, kind: 'doc', producer: INTAKE_PRODUCER, content: taskSheetContent(title, acceptanceCriteria) });
  await writeIntakeMaterials(db, taskId, materials);
}

/** 落一份份材料（提单与「补交材料」共用）。调用方已过 parseIntakeMaterials。
 *  材料二形（2026-12-21 丙档）：文本材料照旧落 doc 产物；文件材料（fileId）先把文件挂到任务上
 *  （attachFilesToTask——未知 id/已挂别处/超每任务上限都会拒），再落一份 kind=file 的产物，
 *  正文空、files 列存 [fileId]（文件资源 id，非仓库路径）——下游 receives/materials 按名字接线照旧；
 *  节点开跑时引擎按这里的 id 把原件挂进工作区 inputs/。 */
export async function writeIntakeMaterials(db: DbHandle, taskId: string, materials: IntakeMaterial[]): Promise<void> {
  const fileIds = materials.map(m => m.fileId?.trim()).filter((id): id is string => !!id);
  if (fileIds.length) await attachFilesToTask(db, taskId, fileIds);
  for (const m of materials) {
    if (m.fileId) await insertArtifact(db, { taskId, name: m.name, kind: 'file', producer: INTAKE_PRODUCER, content: null, files: [m.fileId] });
    else await insertArtifact(db, { taskId, name: m.name, kind: 'doc', producer: INTAKE_PRODUCER, content: m.content });
  }
}

export async function getArtifact(db: DbHandle, id: number): Promise<ArtifactRow | null> {
  const ar = db.t.artifacts;
  const rows = await db.d.select(artifactCols(ar)).from(ar).where(eq(ar.id, id));
  return rows.length ? rowToArtifact(rows[0]!) : null;
}

/** 可由 updateTask 改写的列（防把主键等之外的列也写进去；updated_at 由函数自己盖时间戳） */
const TASK_PATCH_COLS = [
  'title', 'acceptance_criteria', 'status', 'plan', 'branch', 'retries', 'merge_retries', 'merge_commit',
  'external_ref', 'external_url', 'merge_note', 'archived_at', 'station', 'workflow', 'created_at', 'snapshots', 'outcome',
] as const satisfies readonly (keyof TasksRow)[];

export async function updateTask(db: DbHandle, id: string, patch: Partial<TaskRow>): Promise<void> {
  // 列名就是属性名：patch 的键原样落到 SET（白名单之外的键——如 id——直接忽略；值为 undefined 的也不写）
  const set: Record<string, unknown> = {};
  for (const col of TASK_PATCH_COLS) {
    const v = patch[col];
    if (v !== undefined) set[col] = v;
  }
  if (Object.keys(set).length === 0) return;
  set.updated_at = new Date().toISOString();
  const tk = db.t.tasks;
  await db.d.update(tk).set(set as Partial<TasksRow>).where(eq(tk.id, id));
}

// —— 战报 briefs（Slice 2.8 抄 hub：军团→人结构化汇报，urgent 未决卡自动提案）———


export async function insertBrief(
  db: DbHandle,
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
  const br = db.t.briefs;
  const rows = await db.d.insert(br).values({
    task_id: b.task_id ?? null, type: b.type, priority: b.priority, title: b.title, summary: b.summary ?? '',
    artifacts: b.artifacts?.length ? JSON.stringify(b.artifacts) : null,
    actions: b.actions?.length ? JSON.stringify(b.actions) : null,
    source: b.source ?? 'engine', status: 'open', created_at: new Date().toISOString(),
  }).returning({ id: br.id });
  return rows[0]!.id;
}

export async function listBriefs(db: DbHandle, opts: { status?: 'open' | 'resolved' | 'all' } = {}): Promise<BriefRow[]> {
  const br = db.t.briefs;
  const status = opts.status ?? 'open';
  // 非空不变量见 BriefRow
  return (status === 'all'
    ? await db.d.select().from(br).orderBy(desc(br.id)).limit(200)
    : await db.d.select().from(br).where(eq(br.status, status)).orderBy(desc(br.id)).limit(200)) as BriefRow[];
}

/** 人审闭环：ack=已知悉 / done=已处理（note 并入 resolved_action） */
export async function resolveBrief(db: DbHandle, id: number, action: 'ack' | 'done', note?: string): Promise<BriefRow> {
  const br = db.t.briefs;
  const row = (await db.d.select().from(br).where(eq(br.id, id)))[0] as BriefRow | undefined;
  if (!row) throw new Error(`找不到战报 #${id}`);
  if (row.status === 'resolved') throw new Error(`战报 #${id} 已决（${row.resolved_action ?? ''}）`);
  await db.d.update(br).set({
    status: 'resolved', resolved_at: new Date().toISOString(), resolved_action: note ? `${action}：${note}` : action,
  }).where(eq(br.id, id));
  return (await db.d.select().from(br).where(eq(br.id, id)))[0] as BriefRow;
}

/** human-waiting 判据：未决紧急战报数（>0 时自动提案不跑——人在环未清不空转） */
export async function openUrgentBriefs(db: DbHandle): Promise<number> {
  const br = db.t.briefs;
  const rows = await db.d.select({ c: sql<number>`count(*)::int` }).from(br)
    .where(and(eq(br.status, 'open'), eq(br.priority, 'urgent')));
  return rows[0]!.c;
}

/** 去重闸：同任务同标题的 open 战报已存在则不再写（打回-重审循环不刷屏）。
 *  IS NOT DISTINCT FROM = null 安全等价（task_id 可空：军团级战报）。 */
export async function openBriefExists(db: DbHandle, taskId: string | null, title: string): Promise<boolean> {
  const br = db.t.briefs;
  const rows = await db.d.select({ id: br.id }).from(br)
    .where(and(eq(br.status, 'open'), sql`${br.task_id} IS NOT DISTINCT FROM ${taskId}`, eq(br.title, title))).limit(1);
  return rows.length > 0;
}

/** 人已处置（任务 resume 等）→ 该任务 open 战报自动闭环（防 human-waiting 假性卡死）。
 *  军团级战报（task_id 空：熔断类）不在此列——只收件箱手动闭环。 */
export async function autoResolveBriefs(db: DbHandle, taskId: string, note: string): Promise<void> {
  const br = db.t.briefs;
  await db.d.update(br).set({ status: 'resolved', resolved_at: new Date().toISOString(), resolved_action: `auto：${note}` })
    .where(and(eq(br.task_id, taskId), eq(br.status, 'open')));
}

// —— 执行台账 operations（Slice 2.8 抄 hub agent_operations：每 harness 调用一行）———

/** 记一次执行：operations 行 + 兼容存量 cost 事件（gitgraph/看板事件流不动）。
 *  Slice 3.5：score=评审分 1-5（只 review/design_review 打）；skills=本工位注入的技能 id（显形）。 */
export async function recordOp(
  db: DbHandle,
  taskId: string | null,
  stage: string,
  usage: { input: number; output: number },
  opts: { modelRef?: string; durationMs?: number; ok?: boolean; summary?: string; score?: number; skills?: string[]; harness?: string; agentId?: string; sessionId?: string; extra?: Record<string, unknown> } = {},
): Promise<void> {
  const op = db.t.operations;
  await db.d.insert(op).values({
    task_id: taskId, stage, model_ref: opts.modelRef ?? null, input_tokens: usage.input, output_tokens: usage.output,
    duration_ms: opts.durationMs ?? null, ok: opts.ok === undefined ? null : opts.ok ? 1 : 0,
    score: opts.score === undefined ? null : Math.max(1, Math.min(5, opts.score)),
    harness: opts.harness ?? null, agent_id: opts.agentId ?? null, session_id: opts.sessionId ?? null, summary: opts.summary?.slice(0, 2000) ?? null, created_at: new Date().toISOString(),
  });
  await insertEvent(db, taskId ?? 'legion', 'cost', {
    stage, usage,
    ...(opts.summary ? { summary: opts.summary.slice(0, 500) } : {}),
    ...(opts.skills?.length ? { skills: opts.skills } : {}),
    ...(opts.extra ?? {}),
  });
}

// —— 战况计数（Slice 3.5 起多处各抄一份；批 6 收成一处：serve 的战况卡、CLI stats、回滚熔断、tRPC revert 共用）———

/** 口径（与 serve.statsJson / CLI stats 逐条相同）：
 *  merged=已合入任务数；autoMerged=自动合入（state_change 事件带 auto:true）；reverted=回滚合并次数
 *  （transition_note 文案「已回滚合并」——回滚率熔断的 LIKE 统计口径，勿改文案）；
 *  awaiting=等人拍板（待签 + 手搭流程停下等人）；escalated=升级位上的单；rejects=闸（自检/复跑）未过次数 */
export async function taskCounts(db: DbHandle): Promise<{ merged: number; autoMerged: number; reverted: number; awaiting: number; escalated: number; rejects: number }> {
  const { tasks: tk, events: ev } = db.t;
  const count = async (table: typeof tk | typeof ev, where: SQL | undefined) =>
    (await db.d.select({ c: sql<number>`count(*)::int` }).from(table).where(where))[0]!.c;
  return {
    merged: await count(tk, eq(tk.status, 'merged')),
    autoMerged: await count(ev, and(eq(ev.kind, 'state_change'), like(ev.payload, '%"auto":true%'))),
    reverted: await count(ev, and(eq(ev.kind, 'transition_note'), like(ev.payload, '%已回滚合并%'))),
    awaiting: await count(tk, inArray(tk.status, ['awaiting_merge', 'awaiting_human'])),
    escalated: await count(tk, eq(tk.status, 'escalated')),
    rejects: await count(ev, and(eq(ev.kind, 'gate_result'), like(ev.payload, '%"passed":false%'))),
  };
}

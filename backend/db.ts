// hardesk 状态层（Slice 8 批 1 重写；批 6 数据层重写）：PostgreSQL（一项目一 schema，连接层 backend/db/pg.ts）。
// 全函数 async；导出名与旧 SQLite 版一一对应（调用点只加 await）。
// 语义零漂移三原则：时间戳保持 TEXT（ISO 串，SQL 字符串序比较）；ok 保持 INTEGER 0/1；identity 主键 RETURNING。
// 批 6：全部读写走 Drizzle 查询构造器（本文件不再有手写 SQL）。行类型由表定义推导（backend/db/project-schema.ts，
// 属性名=列名），读出的行与原先 SELECT * 逐一同形；JSON 文本列（事件载荷、卡片的 props/mcps/skills、产物 files）
// 仍在访问函数里解析。各函数只依赖句柄的 d（构造器）与 t（表对象）——根句柄与事务句柄都能传（见 pg.ts 的 DbHandle）。
import { and, asc, desc, eq, gte, inArray, isNotNull, like, notInArray, sql, type SQL } from 'drizzle-orm';
import { resolveZcodeEntrySafe, resolveZcodeBuiltinProviderConfig, resolveZcodePersonalProviderConfig } from './harness/zcode.js';
import { openPg, schemaKeyOfPath, type DbHandle, type PgDb } from './db/pg.js';
import type { ZodType } from 'zod';
import { agentPropsSchema, artifactFilesSchema, stringListSchema, type AgentProps } from '../shared/schemas/agent.js';
import { eventPayloadSchema } from '../shared/schemas/event.js';
import { storedSkillBindings, type SkillBinding } from '../shared/schemas/skills.js';
import type { AgentMode, AgentSource, AgentStatus, BriefPriority, BriefStatus, BriefType, ProfileRole, ProfileStatus, ProjectSchema, TaskStatus } from './db/project-schema.js';
import { TASK_SHEET_ARTIFACT, INTAKE_PRODUCER, ARTIFACT_MAX_CHARS, taskSheetContent, type IntakeMaterial } from './intake.js';

// —— 状态机（值域以表定义为准：TASK_STATUSES 定义在 project-schema.ts，这里转出给原有引用方）——
export { TASK_STATUSES } from './db/project-schema.js';
export type { TaskStatus, AgentMode, ArtifactKind } from './db/project-schema.js';

export const TERMINAL_STATUSES: TaskStatus[] = ['merged', 'abandoned', 'completed'];

// 状态机唯一真相。
// awaiting_decompose（2026-11-05 拆解两段化）：PM 拆单草案待人审——不复用 blocked，
// 因空子单的 blocked 父单会被 closeFinishedParents 空集误判「全子单终态」自动关单。
export const TRANSITIONS: Record<TaskStatus, TaskStatus[]> = {
  intake: ['planning', 'awaiting_human', 'abandoned'],
  planning: ['awaiting_decompose', 'implementing', 'blocked', 'escalated', 'awaiting_human', 'completed', 'abandoned'],
  awaiting_decompose: ['blocked', 'planning', 'escalated', 'abandoned'],
  // awaiting_merge 也是 implementing 的合法去向（2026-12-19 真跑抓到）：手搭流程从 Agent 节点直接走到合并节点，任务此刻
  // 是 implementing（不经老开发线的 reviewing）；自动合并关着就要在这里转待签等人。原先只许 reviewing → awaiting_merge，
  // 这种流程每一拍都报「不允许的迁移」原地打转，永远到不了待人签字。
  implementing: ['reviewing', 'awaiting_merge', 'blocked', 'escalated', 'awaiting_human', 'completed', 'abandoned'],
  reviewing: ['awaiting_merge', 'implementing', 'blocked', 'escalated', 'awaiting_human', 'abandoned'],
  awaiting_merge: ['merged', 'implementing', 'blocked', 'escalated', 'abandoned'],
  merged: [],
  blocked: ['planning', 'implementing', 'reviewing', 'escalated', 'awaiting_human', 'abandoned'],
  escalated: ['planning', 'implementing', 'reviewing', 'awaiting_merge', 'awaiting_human', 'abandoned'],
  abandoned: [],
  // planning 也是 awaiting_human 的合法去向（2026-12-19 夜）：没有流程文件的老轨上，执行器没跑完停在 PM／侦察／规划，
  // 人点「继续」要回到规划中整段重排（resumeTask），不能直进施工。
  awaiting_human: ['implementing', 'planning', 'escalated', 'abandoned'],
  completed: [],
};

// —— 行类型：全部由 Drizzle 表定义推导（列名 → 属性名）。枚举型文本列的类型在表定义里标好；
//    这里只做两件事：把访问函数会解析的 JSON 文本列换成解析后的类型；保留老代码按可选使用的几列。——
type TasksRow = ProjectSchema['tasks']['$inferSelect'];
type EventsRow = ProjectSchema['events']['$inferSelect'];
type ProfilesRow = ProjectSchema['profiles']['$inferSelect'];
type EscalationsRow = ProjectSchema['escalations']['$inferSelect'];
type BriefsRow = ProjectSchema['briefs']['$inferSelect'];
type OperationsRow = ProjectSchema['operations']['$inferSelect'];
type AgentsRow = ProjectSchema['agents']['$inferSelect'];
type ArtifactsRow = ProjectSchema['artifacts']['$inferSelect'];
/** 把若干列改回「可选」（夹具与调用方历来按可选用这几列；库里的值仍是 列值 | null） */
type Optional<T, K extends keyof T> = Omit<T, K> & { [P in K]?: T[P] | undefined };

export type TaskRow = Optional<TasksRow, 'merge_commit' | 'parent_task_id' | 'external_ref' | 'archived_at' | 'station' | 'workflow'>;
// parent_task_id：军团化 M2：PM 拆单的父单引用（子单指向父单）
// external_ref：历史来源指针（旧 Plane 桥 `plane:<issueId>` 行）——桥运行时已退役：仅供存量行溯源，不再读写驱动任何行为
// archived_at：Slice 2.8：归档正交（hub archivedAt 对位）——终态之上另挂一层，≠终态
// station：Slice 3a：当前工位节点名（DAG 驱动执行位置；null=走 legacy 状态机路径）
// workflow：Slice 3a：PM 选定的管线文件名（如 dev；null=未选/legacy）

export type EventRow = Omit<EventsRow, 'payload'> & { payload: Record<string, unknown> }; // payload 库里是 JSON 文本，读出即解析

/** 档案行：name/role/domain/harness/model_ref/status 建表语句允许空，但唯一的写入口 insertProfile 恒写非空
 *  （domain/harness/status 带列缺省）——按这个不变量收窄。 */
export type ProfileRow = Omit<ProfilesRow, 'name' | 'role' | 'domain' | 'harness' | 'model_ref' | 'status'> & {
  name: string;
  role: ProfileRole;
  domain: string;
  harness: string;
  model_ref: string;
  status: ProfileStatus;
};

/** Agent 卡 props（拍板 2026-10-22：props=prompts 为主） */
/** 提案行：title/acceptance 建表语句允许空，但唯一的写入口 insertProposal 恒写文本——按这个不变量收窄 */
export type ProposalRow = Omit<ProjectSchema['proposals']['$inferSelect'], 'title' | 'acceptance'> & { title: string; acceptance: string };

/** 卡的 props：形状在仓库根 shared/schemas/agent.ts（前端用同一份） */
export type { AgentProps };

/** JSON 文本列 → 值：语法坏了照旧抛（数据损坏不该悄悄吞掉）；形状不对=null（那一列当没写） */
function parseJsonColumn<T>(raw: string, schema: ZodType<T>): T | null {
  const parsed = schema.safeParse(JSON.parse(raw));
  return parsed.success ? parsed.data : null;
}

/** 技能绑定（Slice 2.8 照 hub 懒升级式）：裸字符串=pinned；对象可指三态。形状与读法在仓库根 shared/schemas/skills.ts */
export type { SkillBinding };

/** hardesk.json 声明式 Agent 卡（camelCase；DB 落 snake_case 列）。形状在仓库根 shared/schemas/agent.ts
 *  （agentCardDeclSchema：配置保存、配置页读写与这里是同一份），这里原样转出，各处导入路径不变。 */
import type { AgentCardDecl } from '../shared/schemas/agent.js';
export type { AgentCardDecl };

/** 卡片行：props/mcps/skills 三列库里是 JSON 文本，读出即解析。name/role/model_ref/harness/source/status 六列
 *  建表语句允许空，但唯一的写入口 upsertAgent 恒写非空（缺省补 'pi'/'declared'/'active'）——按这个不变量收窄。 */
export type AgentRow = Omit<AgentsRow, 'props' | 'mcps' | 'skills' | 'name' | 'role' | 'model_ref' | 'harness' | 'source' | 'status'> & {
  name: string;
  role: string;
  model_ref: string;
  harness: string;
  source: AgentSource;
  status: AgentStatus;
  props: AgentProps | null;
  mcps: string[] | null;
  skills: SkillBinding[] | null;
};

export type EscalationRow = Optional<EscalationsRow, 'resolved_at'>; // resolved_at：Slice 2.8 闭环时间戳（resume/恢复即关）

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

/** 写进件产物：任务单必写，材料可选。调用方已过 parseIntakeMaterials。 */
export async function writeIntakeArtifacts(db: DbHandle, taskId: string, title: string, acceptanceCriteria: string, materials: IntakeMaterial[] = []): Promise<void> {
  await insertArtifact(db, { taskId, name: TASK_SHEET_ARTIFACT, kind: 'doc', producer: INTAKE_PRODUCER, content: taskSheetContent(title, acceptanceCriteria) });
  for (const m of materials) await insertArtifact(db, { taskId, name: m.name, kind: 'doc', producer: INTAKE_PRODUCER, content: m.content });
}

export async function getArtifact(db: DbHandle, id: number): Promise<ArtifactRow | null> {
  const ar = db.t.artifacts;
  const rows = await db.d.select(artifactCols(ar)).from(ar).where(eq(ar.id, id));
  return rows.length ? rowToArtifact(rows[0]!) : null;
}

/** 可由 updateTask 改写的列（防把主键等之外的列也写进去；updated_at 由函数自己盖时间戳） */
const TASK_PATCH_COLS = [
  'title', 'acceptance_criteria', 'status', 'plan', 'planner_profile_id', 'implementer_profile_id',
  'reviewer_profile_id', 'branch', 'retries', 'merge_retries', 'merge_commit', 'parent_task_id', 'external_ref',
  'archived_at', 'station', 'workflow', 'created_at',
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

export async function listProfiles(db: DbHandle): Promise<ProfileRow[]> {
  // 行形状不变量见 ProfileRow（insertProfile 恒写非空）；读取处按它收窄
  return await db.d.select().from(db.t.profiles) as ProfileRow[];
}

export async function insertProfile(db: DbHandle, p: Omit<ProfileRow, 'created_at'>): Promise<void> {
  await db.d.insert(db.t.profiles).values({
    id: p.id, name: p.name, role: p.role, domain: p.domain, harness: p.harness, model_ref: p.model_ref,
    status: p.status, notes: p.notes, created_at: new Date().toISOString(),
  });
}

export async function insertEscalation(db: DbHandle, taskId: string, severity: EscalationRow['severity'], reason: string): Promise<void> {
  await db.d.insert(db.t.escalations).values({ task_id: taskId, severity, status: 'open', reason, created_at: new Date().toISOString() });
}

/** Slice 2.8（hub resolvedAt 对位）：任务离开 escalated 即人已处理——关其全部 open 升级单。
 *  再升级会 insertEscalation 开新行，语义不冲突。 */
export async function closeEscalations(db: DbHandle, taskId: string): Promise<void> {
  const es = db.t.escalations;
  await db.d.update(es).set({ status: 'resolved', resolved_at: new Date().toISOString() })
    .where(and(eq(es.task_id, taskId), eq(es.status, 'open')));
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
  opts: { modelRef?: string; durationMs?: number; ok?: boolean; summary?: string; score?: number; skills?: string[]; harness?: string; extra?: Record<string, unknown> } = {},
): Promise<void> {
  const op = db.t.operations;
  await db.d.insert(op).values({
    task_id: taskId, stage, model_ref: opts.modelRef ?? null, input_tokens: usage.input, output_tokens: usage.output,
    duration_ms: opts.durationMs ?? null, ok: opts.ok === undefined ? null : opts.ok ? 1 : 0,
    score: opts.score === undefined ? null : Math.max(1, Math.min(5, opts.score)),
    harness: opts.harness ?? null, summary: opts.summary?.slice(0, 2000) ?? null, created_at: new Date().toISOString(),
  });
  await insertEvent(db, taskId ?? 'legion', 'cost', {
    stage, usage,
    ...(opts.summary ? { summary: opts.summary.slice(0, 500) } : {}),
    ...(opts.skills?.length ? { skills: opts.skills } : {}),
    ...(opts.extra ?? {}),
  });
}

// —— 战况计数（Slice 3.5 起多处各抄一份；批 6 收成一处：serve 的战况卡、CLI stats、回滚熔断、tRPC revert 共用）———

/** 口径（与原 serve.statsJson / CLI stats 逐条相同）：
 *  merged=已合入任务数；autoMerged=自动合入（state_change 事件带 auto:true）；reverted=回滚合并次数
 *  （transition_note 文案「已回滚合并」——回滚率熔断的 LIKE 统计口径，勿改文案）；
 *  awaiting=等人拍板（老线待签 + 手搭流程停下等人）；escalated=未决升级单；rejects=评审闸未过次数 */
export async function taskCounts(db: DbHandle): Promise<{ merged: number; autoMerged: number; reverted: number; awaiting: number; escalated: number; rejects: number }> {
  const { tasks: tk, events: ev, escalations: es } = db.t;
  const count = async (table: typeof tk | typeof ev | typeof es, where: SQL | undefined) =>
    (await db.d.select({ c: sql<number>`count(*)::int` }).from(table).where(where))[0]!.c;
  return {
    merged: await count(tk, eq(tk.status, 'merged')),
    autoMerged: await count(ev, and(eq(ev.kind, 'state_change'), like(ev.payload, '%"auto":true%'))),
    reverted: await count(ev, and(eq(ev.kind, 'transition_note'), like(ev.payload, '%已回滚合并%'))),
    awaiting: await count(tk, inArray(tk.status, ['awaiting_merge', 'awaiting_human'])),
    escalated: await count(es, eq(es.status, 'open')),
    rejects: await count(ev, and(eq(ev.kind, 'gate_result'), like(ev.payload, '%"gate":"review"%'), like(ev.payload, '%"passed":false%'))),
  };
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

async function upsertAgent(db: DbHandle, c: AgentCardDecl): Promise<void> {
  const now = new Date().toISOString();
  const ag = db.t.agents;
  const values = {
    name: c.name, role: c.role, description: c.description ?? null, model_ref: c.modelRef, harness: c.harness ?? 'pi',
    props: JSON.stringify(c.props ?? {}), mcps: JSON.stringify(c.mcps ?? []), skills: JSON.stringify(c.skills ?? []),
    mode: c.mode ?? null, status: c.status ?? 'active',
  };
  await db.d.insert(ag).values({ slug: c.slug, ...values, source: 'declared', created_at: now, updated_at: now })
    .onConflictDoUpdate({ target: ag.slug, set: { ...values, source: 'declared', updated_at: now } });
}

/** 声明式同步：hardesk.json 的 agents 段按 slug upsert（声明覆盖同 slug 旧卡）。
 *  卡生命周期跟配置走（M12）：declared 源的卡不再声明→删除（local 手插试验卡永不动）；
 *  未声明 agents 段（declared=[]）不触发删除——那是「回默认」不是「清仓」（无配置仓的默认三卡因此存活）。
 *  表空且无声明 → 种默认三卡一次（幂等：第二拍起表非空即跳过）。 */
export async function syncAgentCards(db: DbHandle, declared: AgentCardDecl[]): Promise<void> {
  const ag = db.t.agents;
  if (declared.length === 0 && (await listAgents(db)).length === 0) {
    for (const c of defaultAgentCards()) await upsertAgent(db, c);
    return;
  }
  for (const c of declared) await upsertAgent(db, c);
  if (declared.length > 0) {
    const keep = new Set(declared.map(c => c.slug));
    const stale = (await listAgents(db)).filter(a => a.source === 'declared' && !keep.has(a.slug));
    if (stale.length) await db.d.delete(ag).where(inArray(ag.slug, stale.map(a => a.slug)));
  }
}

function rowToAgent(r: AgentsRow): AgentRow {
  return {
    ...r,
    name: r.name ?? '',
    role: r.role ?? '',
    model_ref: r.model_ref ?? '',
    harness: r.harness ?? 'pi',
    source: r.source ?? 'declared',
    status: r.status ?? 'active',
    // 三个 JSON 列读出时过 shared 的 schema：形状不对的当没写（null），不带着假类型往下走
    props: r.props ? parseJsonColumn(r.props, agentPropsSchema) : null,
    mcps: r.mcps ? parseJsonColumn(r.mcps, stringListSchema) : null,
    skills: storedSkillBindings(r.skills),
  };
}

export async function listAgents(db: DbHandle): Promise<AgentRow[]> {
  return (await db.d.select().from(db.t.agents).orderBy(asc(db.t.agents.slug))).map(rowToAgent);
}

export async function getAgent(db: DbHandle, slug: string): Promise<AgentRow | undefined> {
  const ag = db.t.agents;
  const r = (await db.d.select().from(ag).where(eq(ag.slug, slug)))[0];
  return r ? rowToAgent(r) : undefined;
}

// —— 提案案底（M10 自主循环）———

export async function insertProposal(db: DbHandle, p: Omit<ProposalRow, 'created_at' | 'task_id'> & { task_id?: string | null }): Promise<void> {
  await db.d.insert(db.t.proposals).values({
    id: p.id, round: p.round, title: p.title, acceptance: p.acceptance, verdict: p.verdict, reason: p.reason,
    task_id: p.task_id ?? null, created_at: new Date().toISOString(),
  });
}

export async function listProposals(db: DbHandle, limit = 50): Promise<ProposalRow[]> {
  const pr = db.t.proposals;
  // title/acceptance 的非空不变量见 ProposalRow（insertProposal 恒写文本）
  return await db.d.select().from(pr).orderBy(desc(pr.id)).limit(limit) as ProposalRow[];
}

export async function recentRejectedProposals(db: DbHandle, n = 5): Promise<ProposalRow[]> {
  const pr = db.t.proposals;
  return await db.d.select().from(pr).where(eq(pr.verdict, 'reject')).orderBy(desc(pr.id)).limit(n) as ProposalRow[];
}

export async function todayProposalCount(db: DbHandle): Promise<number> {
  const day = new Date().toISOString().slice(0, 10);
  const pr = db.t.proposals;
  const rows = await db.d.select({ c: sql<number>`count(*)::int` }).from(pr).where(gte(pr.created_at, `${day}T00:00:00`));
  return rows[0]!.c;
}

export async function nextProposalRound(db: DbHandle): Promise<number> {
  const pr = db.t.proposals;
  const rows = await db.d.select({ m: sql<number | null>`max(${pr.round})` }).from(pr);
  return (rows[0]?.m ?? 0) + 1;
}

// —— 自主循环熔断计数（M10d）———

/** 连续「零过闸」轮数：按轮分组从最新往前，轮内含 pass 即断；resetAt 之后的轮才计入 */
export async function consecutiveDryRounds(db: DbHandle): Promise<number> {
  const resetAt = await getSetting(db, 'proposerFuseResetAt');
  const pr = db.t.proposals;
  const rows = await db.d.select({ round: pr.round, verdict: pr.verdict }).from(pr).orderBy(asc(pr.id));
  const byRound = new Map<number, boolean>(); // round → 是否全毙
  for (const r of rows) byRound.set(r.round, (byRound.get(r.round) ?? true) && r.verdict === 'reject');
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
export async function consecutiveFailedAutoTasks(db: DbHandle): Promise<number> {
  const { tasks: tk, proposals: pr } = db.t;
  const rows = await db.d.select({ status: tk.status }).from(tk)
    .where(inArray(tk.id, db.d.select({ task_id: pr.task_id }).from(pr).where(isNotNull(pr.task_id))))
    .orderBy(desc(tk.updated_at));
  // 任务侧基线：resetAt 之后的任务才计入（按 created_at 无——用 updated_at 近似即可，语义：恢复前的旧败单不再累计）
  let n = 0;
  for (const r of rows) {
    if (r.status === 'escalated' || r.status === 'abandoned') n += 1;
    else if (r.status === 'merged') break;
    // 非终态（intake/implementing 等）跳过不计不断
  }
  return n;
}

// —— 自主循环操作面（M10e：CLI 与 serve 共用）———

export async function proposerStatus(db: DbHandle): Promise<{ paused: boolean; reason: string | null; dryRounds: number; failedTasks: number; todayCount: number }> {
  return {
    paused: (await getSetting(db, 'proposerPaused')) === '1',
    reason: (await getSetting(db, 'proposerPausedReason')) ?? null,
    dryRounds: await consecutiveDryRounds(db),
    failedTasks: await consecutiveFailedAutoTasks(db),
    todayCount: await todayProposalCount(db),
  };
}

export async function proposerPause(db: DbHandle, reason = '手动暂停'): Promise<void> {
  await setSetting(db, 'proposerPaused', '1');
  await setSetting(db, 'proposerPausedReason', reason);
}

export async function proposerResume(db: DbHandle): Promise<number> {
  const pr = db.t.proposals;
  const rows = await db.d.select({ m: sql<number | null>`max(${pr.round})` }).from(pr);
  const maxRound = rows[0]?.m ?? 0;
  await setSetting(db, 'proposerFuseResetAt', String(maxRound));
  const st = db.t.settings;
  await db.d.delete(st).where(inArray(st.key, ['proposerPaused', 'proposerPausedReason'])); // 恢复即清因（告警不再挂旧理由）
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

export async function harnessStatus(db: DbHandle, fileBase: HarnessKindDB): Promise<{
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
export async function harnessUse(db: DbHandle, kind: 'pi' | 'zcode'): Promise<void> {
  if (kind !== 'pi' && kind !== 'zcode') throw new Error(`kind 只认 pi 或 zcode（收到 ${JSON.stringify(kind)}）`);
  if (kind === 'zcode') {
    const r = zcodeReadiness();
    if (!r.entry || !r.provider) throw new Error(`zcode 未就绪，拒绝切换：${r.detail}`);
  }
  await setSetting(db, 'harnessOverride', kind);
}

/** 清运行时覆盖：回到 hardesk.json 基线 */
export async function harnessClear(db: DbHandle): Promise<void> {
  const st = db.t.settings;
  await db.d.delete(st).where(eq(st.key, 'harnessOverride'));
}

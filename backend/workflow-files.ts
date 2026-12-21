// 工作流文件合同的服务层（批 5 REST 收口）：REST 保留的 4 条（GET /workflow、GET /workflows、PUT /workflow、
// POST /workflow/validate）与 tRPC 同名 procedure（workflow / workflows / putWorkflow / validateWorkflow）共用这一份。
// 合同书 workflows/SCHEMA.md；校验器 workflow.ts（零依赖）。此前两个面各抄一份逻辑，改一处漏一处——现在只认这里。
// 错误只抛 ContractError（status + 附加数据），由两个面各自折算成回包。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { listAgents, listTasks, type DB } from './db.js';
import { listWorkflowFiles, loadWorkflowForCanvas } from './engine.js';
import { collectStationBreakIssues, collectWorkflowIssues, edgeKindsOf, parseWorkflowDoc, type WorkflowDoc } from './workflow.js';
import { collectProjectIssues } from './workflow-project.js';
import type { ArConfigStore } from './ar-config.js';
import { ContractError } from './contract-error.js';

/** 流程文件名=doc.name（Slice 3a 起多管线按名落盘）：去 .json 后缀、滤掉路径字符；缺省 dev（兼容旧路径） */
export function workflowFileName(raw: unknown): string {
  return String(raw ?? 'dev').replace(/\.json$/, '').replace(/[^-\w\u4e00-\u9fa5]/g, '');
}

/** 管线清单（PM 选管线与画布页签的同一数据面）：画布要看得见坏流程才修得了，所以带上标了 broken 的 */
export function listWorkflowView(repoRoot: string): { workflows: ReturnType<typeof listWorkflowFiles>; default: 'dev' } {
  return { workflows: listWorkflowFiles(repoRoot, { includeBroken: true }), default: 'dev' };
}

/** 校验读取（2026-12-04）：不合法但画得出来的流程也原样返回＋全部问题（issues）——画布标红、改完再存；
 *  不然坏流程从页签里消失，人既看不见也修不了。画不出来的照旧 400。
 *  resolvedCard（工位挂卡联表）与 edgeKinds（出口类型表，后端派生）是派生数据，不随文档保存。 */
export async function readWorkflowView(repoRoot: string, db: DB, rawName: unknown) {
  const wfName = workflowFileName(rawName);
  let loaded: { doc: WorkflowDoc; issues: string[] };
  try { loaded = loadWorkflowForCanvas(repoRoot, wfName); } catch (err) { throw new ContractError(400, String((err as Error).message)); }
  const { doc, issues } = loaded;
  const cards = await listAgents(db);
  const nodes = doc.nodes.map(n => ({
    ...n,
    // 工位挂卡联表：parameters.card（slug）→ 当前卡配置
    ...(n.parameters && typeof (n.parameters as any).card === 'string'
      ? { resolvedCard: cards.find(cl => cl.slug === (n.parameters as any).card) ?? null }
      : {}),
  }));
  return { ...doc, nodes, edgeKinds: edgeKindsOf(doc), ...(issues.length ? { issues } : {}) };
}

/** 合同校验（PUT 的第一道，也是 POST /workflow/validate 的全部）：结构+引用完整+类型化出口，一次回全部问题——
 *  不过=400 人话（errors 逐条），文件零接触 */
export function assertWorkflowDoc(body: unknown): void {
  const issues = collectWorkflowIssues(body);
  if (issues.length) throw new ContractError(400, issues.join('；'), { errors: issues });
}

/** 批 D 保存守卫（画布保存与 tRPC putWorkflow 同源）：在途单（非终态；tasks.workflow 缺省=dev）停着的工位，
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

/** 保存（PUT /workflow）：新建就绪闸 → 合同校验 → 项目级检查 → 保存守卫 → 原子落盘（tmp+rename，失败回滚旧档）。
 *  每一步不过都抛 ContractError，文件零接触。 */
export async function saveWorkflowFile(args: {
  repoRoot: string;
  db: DB;
  /** 本项目的 AR 三支柱配置：新建工作流的就绪闸（已有文件的覆盖不经过它） */
  arConfig: ArConfigStore;
  body: Record<string, unknown>;
}): Promise<{ saved: true; name: string; nodes: number }> {
  const { repoRoot, db, arConfig, body } = args;
  const dir = path.join(repoRoot, 'workflows');
  const wfName = workflowFileName(body?.name);
  // 新建工作流的就绪闸（2026-12-09）：目标文件还不存在=新建，AR 三支柱没就绪就拒绝；覆盖已有文件不拦。
  if (!existsSync(path.join(dir, `${wfName}.json`))) {
    const readiness = await arConfig.readiness();
    if (!readiness.ready) {
      throw new ContractError(409, `AR 三支柱未就绪：${readiness.problems.map(p => p.text).join('；')}`, { reason: 'ar_not_ready', problems: readiness.problems });
    }
  }
  assertWorkflowDoc(body);
  const doc: WorkflowDoc = parseWorkflowDoc(body);
  // 项目级检查（2026-12-04）：Agent/脚本节点引用的模型、技能、MCP、命令要在这个项目里真的有——落盘前最后一道
  const projectIssues = await collectProjectIssues(repoRoot, db, doc);
  if (projectIssues.length) throw new ContractError(400, projectIssues.join('；'), { errors: projectIssues });
  const breaks = await workflowSaveGuard(db, repoRoot, wfName, doc);
  if (breaks.length) throw new ContractError(400, breaks.join('；'), { errors: breaks });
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
    throw new ContractError(400, `落盘失败已回滚：${String((err as Error).message)}`);
  }
}

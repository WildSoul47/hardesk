// 汇报线（军团化 M4，2026-10-22 拍板：三层拉式——异常即报/日报/随问随答，不推送）。
// PM 署名：声明了 pm 卡=PM 汇报（大脑对上负责）；未声明=hardesk 汇报（裸状态）。
import { desc, eq } from 'drizzle-orm';
import { TaskRow, listTasks, listEvents, getSetting, getAgent, listAgents, type EventRow } from './db.js';
import type { DbHandle } from './db/pg.js';
import { foldGateStatus, type WorkflowSlots } from './engine.js';
import { readHeartbeat, DEFAULT_GRACE_MS } from './loop.js';

export interface PmReport {
  header: string; // 署名行（PM 卡名 或 hardesk）
  alerts: string[]; // 异常即报：升级开口/待签/熔断
  hasAlerts: boolean;
  render(): string;
}

function mark(g: 'pass' | 'fail' | 'pending'): string {
  return g === 'pass' ? '✓' : g === 'fail' ? '✗' : '·';
}

async function taskLine(db: DbHandle, t: TaskRow, esc: Map<string, string>): Promise<string> {
  const g = foldGateStatus(await listEvents(db, t.id));
  const gates = `闸[自${mark(g.self_check)} 评${mark(g.review)} 复${mark(g.rerun)}${g.design_review ? ` 设${mark(g.design_review)}` : ''}]`;
  const e = esc.has(t.id) ? ` ⚠${esc.get(t.id)}` : '';
  return `${t.id.slice(0, 8)} ${t.status.padEnd(14)} ${gates}${e} ${t.title.slice(0, 44)}`;
}

/** 异常即报摘要：open 升级 + 待人签 + 自动档熔断 + 循环心跳自检——start 每拍尾巴打、digest 复用。
 *  心跳行占 alerts 首位（读 loop_heartbeat 计龄，与 watchdog 同源 readHeartbeat/6 分钟宽限）：
 *  无心跳=[循环] 未在跑；超 6 分钟（严格大于）=[循环] 心跳 X 分钟前（可疑冻结）；新鲜=不加行。 */
export async function pmReport(db: DbHandle, pmSlug?: string, now: number = Date.now()): Promise<PmReport> {
  const pmCard = pmSlug ? await getAgent(db, pmSlug) : undefined;
  const header = pmCard ? `PM「${pmCard.name}」汇报` : 'hardesk 汇报';
  const alerts: string[] = [];
  const hb = await readHeartbeat(db, now);
  if (!hb) alerts.push('[循环] 未在跑');
  else if (hb.ageMs > DEFAULT_GRACE_MS) alerts.push(`[循环] 心跳 ${Math.floor(hb.ageMs / 60_000)} 分钟前（可疑冻结）`);
  const { escalations: open } = db.t;
  for (const e of await db.d.select({ task_id: open.task_id, severity: open.severity, reason: open.reason }).from(open)
    .where(eq(open.status, 'open')).orderBy(desc(open.id))) {
    alerts.push(`[升级${e.severity}] ${String(e.task_id).slice(0, 8)} ${String(e.reason).split('\n')[0].slice(0, 90)}`);
  }
  for (const t of (await listTasks(db)).filter(x => x.status === 'awaiting_merge')) {
    alerts.push(`[待签] ${t.id.slice(0, 8)} ${t.title.slice(0, 50)}——T1 等坞长：hardesk merge ${t.id.slice(0, 8)}`);
  }
  if ((await getSetting(db, 'autoMergeDisabled')) === '1') {
    const why = await getSetting(db, 'autoMergeDisabledReason'); // Slice 2.8：熔断带数字（连击/占比）
    alerts.push(`[熔断] 自动档已压下${why ? `：${why}` : '（回滚率触发）'}，全部转人审`);
  }
  if ((await getSetting(db, 'proposerPaused')) === '1') alerts.push(`[熔断] 自主提案已暂停：${(await getSetting(db, 'proposerPausedReason')) ?? '手动'}——hardesk proposer resume 恢复`);
  return {
    header,
    alerts,
    hasAlerts: alerts.length > 0,
    render() {
      return alerts.length === 0 ? `${header}：无异常` : [header, ...alerts].join('\n');
    },
  };
}

/** stats 总览行（军团化补强，2026-10-22）：既有指标段原样 + 末段吸收军团卡注册数与工作流绑定链。
 *  纯函数：卡数事实源=agents 注册表（listAgents）；wf 未声明=默认链回退（与 pmBoard 工作流绑定行同口径）。 */
export async function statsOverviewLine(
  db: DbHandle,
  n: { merged: number; autoMerged: number; reverted: number; awaiting: number; escalated: number; rejects: number },
  opts: { autoOff?: boolean; wf?: WorkflowSlots } = {},
): Promise<string> {
  const cards = (await listAgents(db)).length;
  const wfName = opts.wf ? `${opts.wf.planner}→${opts.wf.implementer}→${opts.wf.reviewer}` : '默认链';
  return `合入 ${n.merged}（自动 ${n.autoMerged}/签字 ${n.merged - n.autoMerged}）｜回滚 ${n.reverted}｜待签 ${n.awaiting}｜升级开口 ${n.escalated}｜评审打回累计 ${n.rejects}｜军团卡: ${cards}｜工作流: ${wfName}${opts.autoOff ? '｜⚠自动档已熔断' : ''}`;
}

/** 军团阵容段（digest 日报用，与 pmBoard 同口径）：每卡一行 名字[slug](role/model_ref/status)
 *  （listAgents 按 slug 稳定序），空仓显（无卡），末行工作流绑定链（未声明=默认链）。
 *  纯函数：wf 经可选参数传入（调用方从 hardesk.json 解析）；段标题字符串稳定=grep 锚点。 */
export async function legionRoster(db: DbHandle, wf?: WorkflowSlots): Promise<string> {
  const lines: string[] = ['军团阵容：'];
  const cards = await listAgents(db);
  for (const a of cards) lines.push(`  ${a.name}[${a.slug}](${a.role}/${a.model_ref}/${a.status})`);
  if (cards.length === 0) lines.push('  （无卡）');
  lines.push(`  工作流绑定：${wf ? `${wf.planner}→${wf.implementer}→${wf.reviewer}` : '(默认链)'}`);
  return lines.join('\n');
}

/** tasks 命令看板行（父子单缩进版，与 pmBoard 同层纯函数，cli.printTasks 只打印）：
 *  根单保持 created_at 原序，子单紧随其父下方、按层级加 `└ ` 缩进前缀（与 pmBoard └ 同方言）；
 *  缩进前缀吃掉的宽度从标题截断预算里扣（总行宽不涨）。孤儿（父单悬空）与环脏数据兜底平铺根位——
 *  不丢行、不无限递归。仅读 tasks/events/escalations，不写任何表（只改渲染不改数据结构）。 */
export async function tasksBoardLines(db: DbHandle): Promise<string[]> {
  const all = await listTasks(db, false); // 与旧 printTasks 同口径：含终态（merged/abandoned）
  const escByTask = new Map<string, string>();
  const open = db.t.escalations;
  for (const x of await db.d.select({ task_id: open.task_id, severity: open.severity }).from(open).where(eq(open.status, 'open'))) {
    escByTask.set(x.task_id, escByTask.has(x.task_id) ? `${escByTask.get(x.task_id)},${x.severity}` : x.severity);
  }
  const kidsByParent = new Map<string, TaskRow[]>();
  for (const t of all) {
    if (!t.parent_task_id) continue;
    const arr = kidsByParent.get(t.parent_task_id) ?? [];
    arr.push(t); // all 已按 created_at 序，子单天然按创建序
    kidsByParent.set(t.parent_task_id, arr);
  }
  const rendered = new Set<string>();
  const lines: string[] = [];
  const line = async (t: TaskRow, depth: number): Promise<string> => {
    const gates = foldGateStatus(await listEvents(db, t.id));
    const g = (k: 'self_check' | 'review' | 'rerun') => (gates[k] === 'pass' ? '✓' : gates[k] === 'fail' ? '✗' : '·');
    const e = escByTask.get(t.id);
    const design = gates.design_review ? ` 设${mark(gates.design_review)}` : ''; // M13 动态第四闸
    const head = `${t.id.slice(0, 8)}  ${t.status.padEnd(14)} 闸[自${g('self_check')} 评${g('review')} 复${g('rerun')}${design}]${e ? ` ⚠${e}` : ''}`;
    const prefix = depth > 0 ? `${'  '.repeat(depth)}└ ` : '';
    return `${prefix}${head}  ${t.title.slice(0, 44 - prefix.length)}`;
  };
  const walk = async (t: TaskRow, depth: number): Promise<void> => {
    if (rendered.has(t.id)) return; // 环脏数据兜底：已渲染过不再追（不无限递归）
    rendered.add(t.id);
    lines.push(await line(t, depth));
    for (const kid of kidsByParent.get(t.id) ?? []) await walk(kid, depth + 1);
  };
  for (const t of all) if (!t.parent_task_id) await walk(t, 0); // 根单优先，子单归堆
  for (const t of all) if (!rendered.has(t.id)) await walk(t, 0); // 孤儿/环残局：平铺根位不丢行
  return lines;
}

/** 任务看板文本（ask 的上下文底座）：状态+三闸+父子单缩进，末尾军团阵容段（卡表+工作流绑定行）。
 *  纯函数：wf 经可选参数传入（调用方从 hardesk.json 解析），未传=默认链不读全局。 */
export async function pmBoard(db: DbHandle, wf?: WorkflowSlots): Promise<string> {
  const all = await listTasks(db, false);
  const open = db.t.escalations;
  const esc = new Map((await db.d.select({ task_id: open.task_id, severity: open.severity }).from(open).where(eq(open.status, 'open')))
    .map(x => [x.task_id, x.severity]));
  const lines: string[] = [];
  for (const t of all.filter(x => !x.parent_task_id)) {
    lines.push(await taskLine(db, t, esc));
    for (const kid of all.filter(x => x.parent_task_id === t.id)) lines.push(`  └ ${await taskLine(db, kid, esc)}`);
  }
  if (lines.length === 0) lines.push('（空）无任务');
  // 军团阵容段：每卡一行 slug(role/model_ref/status)（listAgents 按 slug 稳定序），空仓显（无卡）
  lines.push('', '军团阵容：');
  const cards = await listAgents(db);
  for (const a of cards) lines.push(`  ${a.slug}(${a.role}/${a.model_ref}/${a.status})`);
  if (cards.length === 0) lines.push('  （无卡）');
  // 工作流绑定行：有声明显三工位绑定链，未声明=引擎默认三卡链
  lines.push(`  工作流绑定：${wf ? `${wf.planner}→${wf.implementer}→${wf.reviewer}` : '(默认链)'}`);
  return lines.join('\n');
}

/** 选卡直接问的 role-aware 上下文（M12）：问谁带谁的账本——
 *  reviewer→它自己任务的评审记录 / implementer→反馈线 / planner→规划摘要；
 *  其余卡（pm/proposer/gatekeeper…）拿全量看板（pmBoard）。
 *  「它自己任务」= tasks 三列 profile_id 命中该 slug 的任务（军团化 M1 的绑定账）。 */
export async function askContextFor(db: DbHandle, slug: string, wf?: WorkflowSlots): Promise<string> {
  const role = (await getAgent(db, slug))?.role ?? '';
  const myTasks = (await listTasks(db, false)).filter(t =>
    t.planner_profile_id === slug || t.implementer_profile_id === slug || t.reviewer_profile_id === slug,
  );
  const events: EventRow[] = [];
  for (const t of myTasks) events.push(...(await listEvents(db, t.id)));
  const trim = (s: unknown, n: number) => String(s ?? '').replace(/\s+/g, ' ').slice(0, n);
  const sections: string[] = [];
  if (role === 'reviewer') {
    const reviews = events.filter(e => e.kind === 'gate_result' && (e.payload as any)?.gate === 'review').slice(-8);
    sections.push('你最近的评审记录（打回意见是你的话账）：');
    for (const e of reviews) sections.push(`  [${(e.payload as any).passed ? '过' : '毙'}] ${trim((e.payload as any).detail, 300)}`);
    if (reviews.length === 0) sections.push('  （无评审记录）');
  } else if (role === 'implementer') {
    const notes = events.filter(e => e.kind === 'transition_note').slice(-8);
    sections.push('你名下任务的反馈线（评审打回/人工定向意见）：');
    for (const e of notes) sections.push(`  ${trim((e.payload as any).note, 300)}`);
    if (notes.length === 0) sections.push('  （无反馈记录）');
  } else if (role === 'planner') {
    const plans = events.filter(e => e.kind === 'cost' && (e.payload as any)?.stage === 'plan').slice(-5);
    sections.push('你最近的规划摘要：');
    for (const e of plans) sections.push(`  ${trim((e.payload as any).summary, 300)}`);
    if (plans.length === 0) sections.push('  （无规划记录）');
  }
  if (sections.length > 0) {
    sections.push('', '全量看板（背景参考）：', await pmBoard(db, wf));
    return sections.join('\n');
  }
  return await pmBoard(db, wf);
}

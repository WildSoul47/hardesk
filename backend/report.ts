// 汇报线（军团化 M4，2026-10-22 拍板：三层拉式——异常即报/日报/随问随答，不推送）。
// 2026-12-21：升级单（escalations 表）与自主提案熔断随老开发线退役——异常即报只剩循环心跳自检、
// 待签/等人口径与自动档熔断；署名恒为 hardesk（裸状态）。
import { listTasks, listEvents, getSetting, type TaskRow } from './db.js';
import type { DbHandle } from './db/pg.js';
import { foldGateStatus } from './engine.js';
import { readHeartbeat, DEFAULT_GRACE_MS } from './loop.js';

export interface PmReport {
  header: string; // 署名行（hardesk 裸状态）
  alerts: string[]; // 异常即报：待签/等人/熔断/心跳
  hasAlerts: boolean;
  render(): string;
}

function mark(g: 'pass' | 'fail' | 'pending'): string {
  return g === 'pass' ? '✓' : g === 'fail' ? '✗' : '·';
}

async function taskLine(db: DbHandle, t: TaskRow): Promise<string> {
  const g = foldGateStatus(await listEvents(db, t.id));
  const gates = `闸[自${mark(g.self_check)} 复${mark(g.rerun)}]`;
  return `${t.id.slice(0, 8)} ${t.status.padEnd(14)} ${gates} ${t.title.slice(0, 44)}`;
}

/** 异常即报摘要：待签/等人 + 自动档熔断 + 循环心跳自检——start 每拍尾巴打、digest 复用。
 *  心跳行占 alerts 首位（读 loop_heartbeat 计龄，与 watchdog 同源 readHeartbeat/6 分钟宽限）：
 *  无心跳=[循环] 未在跑；超 6 分钟（严格大于）=[循环] 心跳 X 分钟前（可疑冻结）；新鲜=不加行。 */
export async function pmReport(db: DbHandle, now: number = Date.now()): Promise<PmReport> {
  const header = 'hardesk 汇报';
  const alerts: string[] = [];
  const hb = await readHeartbeat(db, now);
  if (!hb) alerts.push('[循环] 未在跑');
  else if (hb.ageMs > DEFAULT_GRACE_MS) alerts.push(`[循环] 心跳 ${Math.floor(hb.ageMs / 60_000)} 分钟前（可疑冻结）`);
  for (const t of (await listTasks(db)).filter(x => x.status === 'awaiting_merge')) {
    alerts.push(`[待签] ${t.id.slice(0, 8)} ${t.title.slice(0, 50)}——T1 等坞长：hardesk merge ${t.id.slice(0, 8)}`);
  }
  for (const t of (await listTasks(db)).filter(x => x.status === 'escalated' || x.status === 'awaiting_human')) {
    alerts.push(`[等人] ${t.id.slice(0, 8)} ${t.title.slice(0, 50)}——任务台处置（继续/废弃）`);
  }
  if ((await getSetting(db, 'autoMergeDisabled')) === '1') {
    const why = await getSetting(db, 'autoMergeDisabledReason'); // 熔断带数字（连击/占比）
    alerts.push(`[熔断] 自动档已压下${why ? `：${why}` : '（回滚率触发）'}，全部转人审`);
  }
  return {
    header,
    alerts,
    hasAlerts: alerts.length > 0,
    render() {
      return alerts.length === 0 ? `${header}：无异常` : [header, ...alerts].join('\n');
    },
  };
}

/** stats 总览行：既有指标段，末段自动档状态。
 *  纯函数：不读卡表/工作流绑定（随老开发线退役）。 */
export async function statsOverviewLine(
  db: DbHandle,
  n: { merged: number; autoMerged: number; reverted: number; awaiting: number; escalated: number; rejects: number },
  opts: { autoOff?: boolean } = {},
): Promise<string> {
  return `合入 ${n.merged}（自动 ${n.autoMerged}/签字 ${n.merged - n.autoMerged}）｜回滚 ${n.reverted}｜待签 ${n.awaiting}｜升级位 ${n.escalated}｜闸打回累计 ${n.rejects}${opts.autoOff ? '｜⚠自动档已熔断' : ''}`;
}

/** tasks 命令看板行（cli.printTasks 只打印的纯函数）：
 *  平铺一行一单（父子单缩进随 PM 拆单退役），状态+闸+标题。仅读 tasks/events，不写任何表。 */
export async function tasksBoardLines(db: DbHandle): Promise<string[]> {
  const all = await listTasks(db, false); // 含终态（merged/abandoned）
  const lines: string[] = [];
  for (const t of all) {
    const gates = foldGateStatus(await listEvents(db, t.id));
    const g = (k: 'self_check' | 'rerun') => (gates[k] === 'pass' ? '✓' : gates[k] === 'fail' ? '✗' : '·');
    const head = `${t.id.slice(0, 8)}  ${t.status.padEnd(14)} 闸[自${g('self_check')} 复${g('rerun')}]`;
    lines.push(`${head}  ${t.title.slice(0, 44)}`);
  }
  return lines;
}

/** 项目/任务摘要（ask 的上下文底座）：非终态任务一行一条（状态+闸+标题），终态只报计数。
 *  通用材料，不带任何角色视角——问谁都是同一份事实。 */
export async function projectSummary(db: DbHandle): Promise<string> {
  const all = await listTasks(db, false);
  const active = all.filter(t => t.status !== 'merged' && t.status !== 'abandoned' && t.status !== 'completed');
  const lines: string[] = [`进行中任务 ${active.length}：`];
  for (const t of active) lines.push(`  ${await taskLine(db, t)}`);
  if (active.length === 0) lines.push('  （无）');
  lines.push(`已收官 ${all.length - active.length}（merged/abandoned/completed 合计）`);
  return lines.join('\n');
}

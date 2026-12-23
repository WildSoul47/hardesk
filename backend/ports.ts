// 端口结构性不冲突四层防线（M9，2026-10-23 拍板「稳态版」）：
// L1 自登记（hardesk 系监听写 .hardesk/live-ports.json，精确 PID 名册）
// L2 OS 仲裁（首选口被占→绑端口 0 由 OS 原子分配；显式指定不滑只报占用者）
// L3 活扫展示（netstat 快照 + docker-ports.md 领海标注——只影响显示，不承重）
// L4 安全杀闸（safeKillPort：名册外拒杀报身份，--force 放行）
// 铁律：登记簿（人肉维护）会烂，OS 不会——安全不押在任何登记簿上。
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import {
  DEFAULT_SERVE_PORT, HARDESK_PORT_RANGE, forbiddenPortSchema, listenerSchema, livePortEntrySchema, livePortsFileSchema, portClaimSchema,
  type ForbiddenPort, type Listener, type LivePortEntry, type PortClaim,
} from '../shared/schemas/ports.js';

// 数据形状与常量在仓库根 shared/schemas/ports.ts（Zod schema）；这里原样转出，调用方的导入路径不变。
export { DEFAULT_SERVE_PORT, HARDESK_PORT_RANGE };
export type { ForbiddenPort, Listener, LivePortEntry, PortClaim };

// —— L1 自登记 ————————————————————————————

function livePortsPath(repoRoot: string): string {
  return path.join(repoRoot, '.hardesk', 'live-ports.json');
}

export function readLivePorts(repoRoot: string): LivePortEntry[] {
  const p = livePortsPath(repoRoot);
  if (!existsSync(p)) return [];
  try {
    const file = livePortsFileSchema.safeParse(JSON.parse(readFileSync(p, 'utf8')));
    if (!file.success) return [];
    // 条目逐条校验：烂条目丢弃，不连累整份名册——安全靠拒杀兜底而非名册完整性
    return file.data.ports.flatMap((entry) => {
      const parsed = livePortEntrySchema.safeParse(entry);
      return parsed.success ? [parsed.data] : [];
    });
  } catch {
    return []; // 名册烂了当没有
  }
}

/** 登记（幂等：同 pid+port 去重；顺手清掉本进程已不存在的陈旧条目由 unregister 负责，这里只加） */
export function registerLivePort(repoRoot: string, entry: LivePortEntry): void {
  const p = livePortsPath(repoRoot);
  mkdirSync(path.dirname(p), { recursive: true });
  const ports = readLivePorts(repoRoot).filter(e => !(e.pid === entry.pid && e.port === entry.port));
  ports.push(entry);
  writeFileSync(p, JSON.stringify({ ports }, null, 2));
}

export function unregisterLivePort(repoRoot: string, port: number, pid: number): void {
  const p = livePortsPath(repoRoot);
  const ports = readLivePorts(repoRoot).filter(e => !(e.port === port && e.pid === pid));
  writeFileSync(p, JSON.stringify({ ports }, null, 2));
}

/** 名册里这个口是不是本仓 hardesk 系进程（精确 PID 比对） */
export function isHardeskOwned(repoRoot: string, port: number, pid: number): boolean {
  return readLivePorts(repoRoot).some(e => e.port === port && e.pid === pid);
}

// —— L2 OS 仲裁 ————————————————————————————

export interface BindDecision {
  port: number;
  mode: 'preferred' | 'os-assigned'; // preferred=钉到首选口；os-assigned=首选被占由 OS 分配
  blockedBy?: { pid: number; process: string; cmdline: string }; // 首选口占用者（诊断用）
}

/**
 * 端口决策：显式 port（HARDESK_PORT/--port）=钉死，被占直接报占用者身份；
 * 缺省=首选 4319，空闲用之，被占返回 0（绑端口 0 让 OS 原子分配，无检查-绑定竞态）。
 */
export function decidePort(explicit: number | undefined, listeners: Listener[]): BindDecision {
  const preferred = explicit ?? DEFAULT_SERVE_PORT;
  const blocker = listeners.find(l => l.port === preferred);
  if (!blocker) return { port: preferred, mode: 'preferred' };
  if (explicit !== undefined) {
    throw new Error(`端口 ${explicit} 被占用：PID ${blocker.pid}（${blocker.process}）${blocker.cmdline.slice(0, 80)}——显式指定不自动避让，换口或先处理占用者（hardesk ports check ${explicit}）`);
  }
  return { port: 0, mode: 'os-assigned', blockedBy: blocker };
}

// —— L3 活扫 + 领海声明 ——————————————————————

export function portLedgerPath(): string {
  return process.env.HARDESK_PORT_LEDGER ?? path.join(os.homedir(), 'Desktop', 'Projects', 'docker-ports.md');
}

/** 解析 docker-ports.md 目录表（| # | 项目 | 简介 | 路径 | 占用端口 |）与「已知被非 docker 进程占用」表。
 *  逐行解析后每一行过 shared 里的 schema：格式漂移的行跳过；整体失败=空+告警（领海标注只是显示增强，不承重）。 */
export function parsePortClaims(mdText: string): { claims: PortClaim[]; forbidden: ForbiddenPort[] } {
  const claims: PortClaim[] = [];
  const forbidden: ForbiddenPort[] = [];
  const keep = <T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, value: unknown, into: T[]): void => {
    const row = schema.safeParse(value);
    if (row.success) into.push(row.data);
  };
  let inForbiddenSection = false;
  for (const line of mdText.split('\n')) {
    if (line.includes('已知被非 docker 进程占用')) inForbiddenSection = true;
    if (!line.trim().startsWith('|')) continue;
    const cells = line.split('|').map(c => c.trim());
    if (inForbiddenSection) {
      // | 端口 | 进程 | PID | 说明 |
      keep(forbiddenPortSchema, { port: Number(cells[1]), process: cells[2], note: cells[4] ?? '' }, forbidden);
      continue;
    }
    // 目录表：| # | **项目** | 简介 | `路径` | 5432, 6379 |
    if (cells.length >= 6 && /^\d+$/.test(cells[1] ?? '')) {
      keep(portClaimSchema, {
        project: (cells[2] ?? '').replace(/\*\*/g, '').trim(),
        repoPath: (cells[4] ?? '').replace(/[`*]/g, '').trim() || undefined,
        ports: (cells[5] ?? '').split(/[,，、]/).map(x => Number(x.trim())).filter(n => Number.isInteger(n) && n > 0),
      }, claims);
    }
  }
  return { claims, forbidden };
}

export function loadLedger(): { claims: PortClaim[]; forbidden: ForbiddenPort[]; warning?: string } {
  const p = portLedgerPath();
  if (!existsSync(p)) return { claims: [], forbidden: [], warning: `领海登记簿不存在：${p}（标注降级，安全不受影响）` };
  try {
    return parsePortClaims(readFileSync(p, 'utf8'));
  } catch (err) {
    return { claims: [], forbidden: [], warning: `领海登记簿解析失败：${String((err as Error).message)}（标注降级）` };
  }
}

export function findClaim(claims: PortClaim[], port: number): PortClaim | undefined {
  return claims.find(c => c.ports.includes(port));
}

/** 监听口快照：Windows=PowerShell 一次取口+进程身份；Linux（容器）=/proc/net/tcp 解析（仅端口面，
 *  pid/cmdline 降级为 0/''——容器内 netns 本就只有引擎自己，够用）；其余平台抛人话。 */
export function snapshotListeners(): Listener[] {
  if (process.platform === 'linux') return snapshotListenersLinux();
  if (process.platform !== 'win32') throw new Error(`端口扫描不支持平台 ${process.platform}（Windows=PowerShell / Linux=/proc）`);
  return snapshotListenersWindows();
}

/** Linux：/proc/net/tcp + tcp6 的 LISTEN（st=0A）行——hex 端口直读，零依赖 */
function snapshotListenersLinux(): Listener[] {
  const listeners: Listener[] = [];
  const seen = new Set<number>();
  for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let raw: string;
    try { raw = readFileSync(f, 'utf8'); } catch { continue; }
    for (const line of raw.split('\n').slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 4 || cols[3] !== '0A') continue; // 0A=LISTEN
      const parsed = listenerSchema.safeParse({ port: parseInt(cols[1].split(':')[1] ?? '', 16), pid: 0, process: '(proc)', cmdline: '' });
      if (!parsed.success || seen.has(parsed.data.port)) continue;
      seen.add(parsed.data.port);
      listeners.push(parsed.data);
    }
  }
  return listeners.sort((a, b) => a.port - b.port);
}

/** PowerShell 一次取监听口+进程身份（Get-NetTCPConnection Listen + Win32_Process 命令行；Windows PowerShell 5.1 兼容——无 ?? 无链式） */
function snapshotListenersWindows(): Listener[] {
  const script = [
    '$conns = Get-NetTCPConnection -State Listen | Select-Object LocalPort,OwningProcess',
    '$procs = Get-CimInstance Win32_Process | Select-Object ProcessId,Name,CommandLine',
    '$map = @{}',
    'foreach ($p in $procs) { $map[[int]$p.ProcessId] = $p }',
    '$out = @()',
    'foreach ($c in $conns) {',
    '  $pr = $map[[int]$c.OwningProcess]',
    '  $name = "?" ; if ($pr -and $pr.Name) { $name = $pr.Name }',
    '  $cl = "" ; if ($pr -and $pr.CommandLine) { $cl = $pr.CommandLine -replace "`t", " " }',
    '  $out += "{0}`t{1}`t{2}`t{3}" -f $c.LocalPort, $c.OwningProcess, $name, $cl',
    '}',
    '$out',
  ].join('\n');
  const raw = execFileSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 30_000, windowsHide: true });
  const seen = new Map<number, Listener>();
  for (const line of raw.split('\n')) {
    const [portS, pidS, process, cmdline] = line.trim().split('\t');
    const parsed = listenerSchema.safeParse({ port: Number(portS), pid: Number(pidS), process: process ?? '?', cmdline: (cmdline ?? '').slice(0, 300) });
    if (parsed.success && !seen.has(parsed.data.port)) seen.set(parsed.data.port, parsed.data);
  }
  return [...seen.values()].sort((a, b) => a.port - b.port);
}

export type PortClass = 'hardesk' | 'claimed' | 'forbidden' | 'system' | 'other';

export function classifyPort(l: Listener, ctx: { repoRoot: string; claims: PortClaim[]; forbidden: ForbiddenPort[] }): { cls: PortClass; owner?: string; note?: string } {
  if (isHardeskOwned(ctx.repoRoot, l.port, l.pid)) return { cls: 'hardesk', owner: 'hardesk' };
  const fb = ctx.forbidden.find(f => f.port === l.port);
  if (fb) return { cls: 'forbidden', owner: fb.process, note: fb.note };
  const claim = findClaim(ctx.claims, l.port);
  if (claim) return { cls: 'claimed', owner: claim.project, note: '领海，勿动' };
  const sysProcs = ['System', 'svchost.exe', 'lsass.exe', 'services.exe', 'MsMpEng.exe', 'qaxdefender.exe', 'trantorAgent.exe'];
  if (sysProcs.some(s => l.process.toLowerCase().includes(s.toLowerCase()))) return { cls: 'system', owner: l.process };
  return { cls: 'other', owner: l.process };
}

// —— L4 安全杀闸 ————————————————————————————

export interface KillDecision {
  ok: boolean;
  reason: string;
  target?: Listener;
}

/** 杀端口唯一安全入口：L1 名册内（本仓 hardesk 系）放行；名册外必须 force（拒杀报身份）。 */
export function safeKillPort(port: number, opts: { repoRoot: string; force?: boolean; listeners?: Listener[] }): KillDecision {
  const listeners = opts.listeners ?? snapshotListeners();
  const target = listeners.find(l => l.port === port);
  if (!target) return { ok: false, reason: `端口 ${port} 无监听进程` };
  if (isHardeskOwned(opts.repoRoot, port, target.pid)) {
    return { ok: true, reason: `名册内 hardesk 进程（PID ${target.pid}，${target.process}）`, target };
  }
  const claim = findClaim(loadLedger().claims, port);
  const owner = claim ? `${claim.project}（领海）` : target.process;
  if (!opts.force) {
    return { ok: false, reason: `拒杀：端口 ${port} 属于名册外进程——PID ${target.pid} ${owner}，命令行：${target.cmdline.slice(0, 120)}。确认无误请加 --force`, target };
  }
  return { ok: true, reason: `--force 放行杀名册外进程（PID ${target.pid}，${owner}）`, target };
}

/** 执行杀（decision.ok 后调用；Windows taskkill 单 PID，不碰树外的别人） */
export function executeKillPid(pid: number): void {
  execFileSync('taskkill', ['/F', '/PID', String(pid)], { stdio: 'pipe', windowsHide: true });
}

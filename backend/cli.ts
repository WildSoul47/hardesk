// hardesk CLI：init / add / tasks / tick / start / stop / watchdog / ask / merge / retry-merge / resume / abandon / archive / revert / stats / digest / doctor / serve
// 用法示例：
//   pnpm hardesk init --repo /path/to/repo          # 看一眼配置（幂等）
//   pnpm hardesk add --repo . --workflow dev --title "..." --accept "..."
//   pnpm hardesk start --repo .                     # 常驻自转（默认 120s 一拍，每拍写心跳）
//   pnpm hardesk watchdog --repo . [--grace-ms 360000]  # 被动探活：心跳超时+有活单→detached 重拉 start
//   pnpm hardesk tasks --repo .                     # 看板（状态+闸）
//   pnpm hardesk ask "…" --agent <id> --repo .      # 问 Agent 库里的某份 Agent（只读不施工）
//   pnpm hardesk merge --repo . <taskId>            # 人审签字：git 闭环合并
//   pnpm hardesk resume --repo . <taskId> --note "..."   # 停下的单定向继续
//   pnpm hardesk harness status --repo .            # 执行器清单（装没装；执行器在每份 Agent 定义上指定）
//   pnpm hardesk doctor --repo .                    # 三查体检（pi 入口 / 模型供应商 / 目标仓）
import '../shared/schemas/locale.js'; // Zod 内置报错用中文（全局设置，入口引一次）
import path from 'node:path';
import { existsSync } from 'node:fs';
import { execFileSync, fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { emitKeypressEvents } from 'node:readline';
import { createInterface as createPrompter } from 'node:readline/promises';
import { eq } from 'drizzle-orm';
import { makeIdentity } from './auth.js';
import { dbError } from './db/pg.js';
import { listTasks, listEvents, setSetting, insertEvent, insertBrief, DB, TaskRow, getSetting, openDb, TERMINAL_STATUSES, getTask, taskCounts } from './db.js';
import { parseIntakeMaterials } from './db.js';
import { RepoConfig, worktreeRoot, revertMerge, parseWorktreeList, auditWorktrees } from './worktree.js';
import { engineTick, fileCheckedTask, listWorkflowFiles, mergeAndCloseAsync, retryTaskMerge, realAdapter, resumeTask, transitionTask, TickTimeoutError } from './engine.js';
import { ContractError } from './contract-error.js';
import { listLibraryAgents, resolveAgentVersion } from './agents-library.js';
import { claimLoop, DEFAULT_GRACE_MS, HEARTBEAT_REFRESH_MS, runWatchdog, stopLoop } from './loop.js';
import { startResidentLoops } from './resident-loops.js';
import { pmReport, statsOverviewLine, tasksBoardLines, projectSummary } from './report.js';
import { startServe, fullId as fullIdOf } from './serve.js';
import { addWorkspace, listWorkspaces, removeWorkspace } from './workspace.js';
import { tickSchedules } from './schedules.js';
import { parseKnowledge, searchKnowledge } from './knowledge.js';
import { loadLedger, snapshotListeners, classifyPort, safeKillPort, executeKillPid } from './ports.js';
import { runDoctorChecks, renderDoctorLine, exitCodeFor } from './doctor.js';
import { HARNESS_SPECS, harnessBinary } from './harness/registry.js';
import { shouldDowngradeAutoMerge } from './risk.js';
import { agentProfileOf } from './engine.js';

import { resolveCfg } from './config.js';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/** 命令后的第一个位置参数（跳过 --flag 及其值） */
function positionalArg(fromIndex: number): string | undefined {
  const argv = process.argv;
  for (let i = fromIndex; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      i += 1; // 跳过旗标的值
      continue;
    }
    return argv[i];
  }
  return undefined;
}

/** 首启密码只从 TTY 读取：不回显、不支持通过参数或管道传递。 */
function hiddenPassword(prompt: string): Promise<string> {
  const tty = process.stdin;
  return new Promise((resolve, reject) => {
    const wasRaw = tty.isRaw;
    let value = '';
    const finish = (cancelled: boolean) => {
      tty.off('keypress', onKey);
      tty.setRawMode(wasRaw);
      tty.pause();
      process.stdout.write('\n');
      if (cancelled) reject(new Error('初始化已取消'));
      else resolve(value);
    };
    const onKey = (text: string | undefined, key: { ctrl?: boolean; name?: string }) => {
      if (key.ctrl && (key.name === 'c' || key.name === 'd')) finish(true);
      else if (key.name === 'return' || key.name === 'enter') finish(false);
      else if (key.name === 'backspace') value = [...value].slice(0, -1).join('');
      else if (!key.ctrl && text && !/[\u0000-\u001f\u007f]/.test(text) && value.length + text.length <= 128) value += text;
    };
    emitKeypressEvents(tty);
    tty.setRawMode(true);
    process.stdout.write(prompt);
    tty.on('keypress', onKey);
    tty.resume();
  });
}

async function printTasks(db: DB): Promise<void> {
  const lines = await tasksBoardLines(db); // 纯函数渲染，cli 只负责打印
  if (lines.length === 0) console.log('（空）hardesk add 喂第一单');
  for (const line of lines) console.log(line);
}

/** 常驻命令（serve/start/watchdog）：进程靠 server/interval 存活，main 返回后绝不能散池 */
let longRunning = false;

async function main(): Promise<void> {
  const cmd = process.argv[2];
  if (!cmd) {
    console.log('hardesk —— 用法: init | add | tasks | tick | start | stop | watchdog | ask | harness | ports | knowledge | workspace | auth bootstrap | merge | retry-merge | resume | abandon | archive | revert | stats | digest | doctor | serve');
    process.exit(0);
  }
  if (cmd === 'auth') {
    if (process.argv[3] !== 'bootstrap') throw new Error('用法：hardesk auth bootstrap [--repo <路径>]');
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('初始化管理员需要交互终端（容器内用 exec -it）');
    const { db } = await resolveCfg(arg('repo'));
    const prompt = createPrompter({ input: process.stdin, output: process.stdout });
    const [email, name] = await (async () => {
      try { return [await prompt.question('管理员邮箱：'), await prompt.question('显示名称：')]; }
      finally { prompt.close(); }
    })();
    const password = await hiddenPassword('密码（不回显）：');
    if (password !== await hiddenPassword('确认密码（不回显）：')) throw new Error('两次输入的密码不一致');
    await makeIdentity().bootstrap(db.schema, { name, email, password });
    // 首次＝创建实例管理员；实例已有管理员且来的是他本人＝把他加进当前项目（仓库挪了位置就是新项目）
    console.log('管理员已就绪，并拥有当前项目的审批权。');
    return;
  }
  if (cmd === 'init') {
    const { cfg, db, dbPath, policy } = await resolveCfg(arg('repo'));
    console.log(`坞位根: ${worktreeRoot(cfg)}`);
    console.log(`状态库: ${dbPath}`);
    console.log(`门禁: ${cfg.checks.join(' && ')}`);
    console.log(`自动合并: ${policy.autoMerge ? '开（低风险单 T0 直合）' : '关（全部人签）'}`);
    const wf = listWorkflowFiles(cfg.repoRoot);
    if (wf.length === 0) console.log('（流程空）workflows/ 里还没有管线——在画布上建一条，提单要点名它');
    for (const w of wf) console.log(`  流程 ${w.file.padEnd(16)} ${w.name}${w.broken ? '（不合法，待修）' : ''}`);
    const lib = await listLibraryAgents(cfg.repoRoot, db);
    if (lib.agents.length === 0) console.log('（Agent 库空）agents/ 目录里还没有 Agent 定义');
    for (const a of lib.agents) console.log(`  Agent ${a.id.padEnd(16)} ${a.name.padEnd(12)} ${a.model.id} [v${a.version}]`);
    for (const b of lib.broken) console.log(`  ⚠ ${b.file}：${b.error}`);
    return;
  }
  if (cmd === 'add') {
    const { db, cfg } = await resolveCfg(arg('repo'));
    const title = arg('title');
    const accept = arg('accept');
    const workflow = arg('workflow');
    if (!title || !accept) throw new Error('--title 与 --accept 必填（验收标准=规格闸）');
    if (!workflow) throw new Error('--workflow 必填（提单要选一条流程；hardesk init 看清单）');
    // --material "名称=文本"（可重复）：提单时附带的材料，各成一份产物；只认第一个等号
    const given = process.argv.flatMap((a, i) => a === '--material' && process.argv[i + 1] ? [process.argv[i + 1]] : []);
    const materials = parseIntakeMaterials(given.map(m => { const k = m.indexOf('='); return k > 0 ? { name: m.slice(0, k), content: m.slice(k + 1) } : null; }));
    if (!materials.ok) throw new Error(materials.error);
    // --ref <指针> --url <链接> --merge-note <附言>（都可选，2027-01-01 Issue 当门）：任务的来源，记在任务上。Hardesk 不解释它们——
    // 比如「Closes owner/repo#12 能让 GitHub 在改动落地时关单」，写进 --merge-note 是提单的人自己知道的事
    const ref = arg('ref'), url = arg('url'), mergeNote = arg('merge-note');
    const external = ref !== undefined || url !== undefined || mergeNote !== undefined ? { ref, url, mergeNote } : undefined;
    // 检查与落库走 fileCheckedTask——与工作台提单、Agent 的 file_task 同一份规则（流程现在能不能跑、冻结快照都在这里）
    let t: Awaited<ReturnType<typeof fileCheckedTask>>;
    try {
      t = await fileCheckedTask(db, cfg.repoRoot, { title, acceptanceCriteria: accept, workflow, materials: materials.materials, external });
    } catch (err) {
      if (err instanceof ContractError) throw new Error(err.message); // 命令行只要人话，不要堆栈
      throw err;
    }
    console.log(`已进件 ${t.id.slice(0, 8)}：${t.title}（流程 ${workflow}）${t.external_url || t.external_ref ? `，来源 ${t.external_url || t.external_ref}` : ''}`);
    return;
  }
  if (cmd === 'tasks') {
    const { db } = await resolveCfg(arg('repo'));
    await printTasks(db);
    return;
  }
  if (cmd === 'harness') {
    // 执行器清单（只读）：注册表里每个执行器装没装。全局切换开关已随 zcode 轨删除（2026-12-20）——
    // Agent 定义上写哪个执行器就用哪个，不写就是 pi。
    const sub = positionalArg(3) ?? 'status';
    if (sub !== 'status') throw new Error('用法: hardesk harness [status]（执行器在每份 Agent 定义上指定，没有全局切换）');
    for (const [name, spec] of Object.entries(HARNESS_SPECS)) {
      const installed = Boolean(harnessBinary(spec));
      console.log(`${name}（${spec.displayName}）：${installed ? '已安装' : `未安装——${spec.installCmd}`}`);
    }
    return;
  }
  if (cmd === 'ports') {
    // 端口防线（M9）：活扫分类表 / check 单口诊断 / kill 安全杀闸（唯一杀口入口，C-007）
    const { cfg } = await resolveCfg(arg('repo'));
    const sub = positionalArg(3) ?? 'list';
    if (sub === 'list') {
      const ledger = loadLedger();
      if (ledger.warning) console.log(`⚠ ${ledger.warning}`);
      const listeners = snapshotListeners();
      const ctx = { repoRoot: cfg.repoRoot, claims: ledger.claims, forbidden: ledger.forbidden };
      console.log(`端口活扫（${listeners.length} 监听；领海登记 ${ledger.claims.length} 项目 / 勿动 ${ledger.forbidden.length} 口）：`);
      for (const l of listeners) {
        const c = classifyPort(l, ctx);
        const tag = { hardesk: '◆hardesk', claimed: '◀领海·勿动', forbidden: '⛔系统勿动', system: '·系统', other: '  其他' }[c.cls];
        console.log(`${String(l.port).padEnd(6)} ${tag.padEnd(10)} PID ${String(l.pid).padEnd(7)} ${(c.owner ?? l.process).slice(0, 24).padEnd(24)} ${l.process.slice(0, 18)}`);
      }
    } else if (sub === 'check') {
      const port = Number(positionalArg(4));
      if (!Number.isInteger(port)) throw new Error('用法: hardesk ports check <端口号>');
      const ledger = loadLedger();
      const l = snapshotListeners().find(x => x.port === port);
      if (!l) { console.log(`端口 ${port}：空闲`); return; }
      const c = classifyPort(l, { repoRoot: cfg.repoRoot, claims: ledger.claims, forbidden: ledger.forbidden });
      console.log(`端口 ${port}：${c.cls}${c.owner ? `（${c.owner}）` : ''}${c.note ? ` ${c.note}` : ''}`);
      console.log(`  PID ${l.pid} ${l.process}\n  命令行：${l.cmdline.slice(0, 200)}`);
    } else if (sub === 'kill') {
      const port = Number(positionalArg(4));
      if (!Number.isInteger(port)) throw new Error('用法: hardesk ports kill <端口号> [--force]');
      const d = safeKillPort(port, { repoRoot: cfg.repoRoot, force: arg('force') === 'true' || process.argv.includes('--force') });
      if (!d.ok) { console.log(d.reason); process.exitCode = 1; return; }
      console.log(d.reason);
      executeKillPid(d.target!.pid);
      console.log(`已杀 PID ${d.target!.pid}`);
    } else {
      throw new Error('用法: hardesk ports [list | check <口> | kill <口> [--force]]');
    }
    return;
  }
  if (cmd === 'knowledge') {
    // 项目知识库（M8）：KNOWLEDGE/ 三文件——list/show/search（draft 随 PM 工位退役）
    const { cfg } = await resolveCfg(arg('repo'));
    const sub = positionalArg(3) ?? 'list';
    const load = () => parseKnowledge(cfg.repoRoot);
    if (sub === 'list') {
      const file = arg('file');
      const entries = load().filter(e => !file || e.file === file);
      if (entries.length === 0) console.log('（空）KNOWLEDGE/ 无条目——手编三文件');
      for (const e of entries) console.log(`${e.id}  ${e.date}  [${e.file}]  ${e.title}`);
    } else if (sub === 'show') {
      const id = positionalArg(4);
      const e = load().find(x => x.id.toLowerCase() === String(id ?? '').toLowerCase());
      if (!e) throw new Error(`无条目 ${id}`);
      console.log(`### [${e.id}] ${e.date} ${e.title}\n\n${e.body}\n`);
    } else if (sub === 'search') {
      const q = positionalArg(4);
      if (!q) throw new Error('用法: hardesk knowledge search <关键词>');
      const hits = searchKnowledge(load(), q);
      if (hits.length === 0) console.log('（无命中）');
      for (const e of hits) console.log(`${e.id}  ${e.title}`);
    } else {
      throw new Error('用法: hardesk knowledge [list | show <id> | search <q>]');
    }
    return;
  }
  if (cmd === 'workspace') {
    // 多项目工作区注册表（M7a）：~/.hardesk/workspaces.json——serve 聚合模式的成员管理
    const sub = positionalArg(3) ?? 'list';
    if (sub === 'list') {
      const list = listWorkspaces();
      if (list.length === 0) console.log('（空）hardesk workspace add <名> <仓路径> 登记项目仓');
      for (const w of list) console.log(`${w.name.padEnd(16)} ${w.repoRoot}`);
    } else if (sub === 'add') {
      const name = positionalArg(4);
      const repoPath = positionalArg(5);
      if (!name || !repoPath) throw new Error('用法: hardesk workspace add <项目名> <仓绝对路径>');
      const list = addWorkspace(name, repoPath);
      console.log(`已登记 ${name} → ${repoPath}（共 ${list.length} 仓；serve 重启后进聚合模式）`);
    } else if (sub === 'remove') {
      const name = positionalArg(4);
      if (!name) throw new Error('用法: hardesk workspace remove <项目名>');
      const list = removeWorkspace(name);
      console.log(`已移除 ${name}（剩 ${list.length} 仓）`);
    } else {
      throw new Error('用法: hardesk workspace [list | add <名> <路径> | remove <名>]');
    }
    return;
  }
  if (cmd === 'serve') {
    // 观察窗（M5）：HTTP API+前端托管，端口 HARDESK_PORT ?? 4319，bind 127.0.0.1；
    // M7a：~/.hardesk/workspaces.json 有登记则自动进多项目聚合模式
    const { cfg, db, policy, legion } = await resolveCfg(arg('repo'));
    const port = Number(arg('port') ?? process.env.HARDESK_PORT ?? 4319);
    longRunning = true;
    await startServe({ db, cfg, policy, port, legion }); // legion 必传——2026-11-06 修复：此前漏传致 /api/legion relations 恒空（阵容页无边的真凶）
    return; // server 保持进程
  }
  if (cmd === 'tick') {
    const { cfg, db, policy } = await resolveCfg(arg('repo'));
    const r = await engineTick(db, realAdapter({ db, cfg }), policy, { repoRoot: cfg.repoRoot });
    console.log(`processed=${r.processed} transitions=${r.transitions} escalated=${r.escalated} awaitingHuman=${r.awaitingHuman}`);
    for (const l of r.log) console.log(` - ${l}`);
    return;
  }
  if (cmd === 'stop') {
    // 整树停 start 循环（首跑事故修刀）：按 start 落库的 PID 杀穿进程树（含执行器施工孙进程）
    const { db } = await resolveCfg(arg('repo'));
    const r = await stopLoop(db);
    console.log(r.stopped ? `✓ ${r.detail}` : `（${r.detail}）`);
    return;
  }
  if (cmd === 'start') {
    const repo = arg('repo');
    const initial = await resolveCfg(repo);
    const ms = Math.max(10_000, Number(arg('interval') ?? process.env.HARDESK_INTERVAL_MS ?? 120_000));
    if (!Number.isFinite(ms)) throw new Error('--interval 需为毫秒数（如 10000）');
    if (process.argv.includes('--web')) {
      const portArg = arg('port');
      const server = await startServe({ ...initial, ...(portArg ? { port: Number(portArg) } : {}), registry: [] }, false);
      longRunning = true;
      // 拍级超时只结束独立执行进程；工作台保留，仍可查看任务与失败记录。
      const worker = fork(fileURLToPath(import.meta.url), ['start', '--repo', initial.cfg.repoRoot, '--interval', String(ms)], {
        detached: true,
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
        windowsHide: true, // 无头：工作进程不占控制台窗口，它拉起的子进程同样无窗（见 harness/runner.ts）
      });
      let closing = false;
      const stopWeb = async () => {
        if (closing) return;
        closing = true;
        try {
          const pid = worker.pid;
          if (pid && worker.exitCode === null && worker.signalCode === null) {
            try { await stopLoop(initial.db, undefined, pid); }
            finally { if (worker.connected) worker.disconnect(); }
          }
        } finally {
          await new Promise<void>(resolve => server.close(() => resolve()));
          const { shutdownPool } = await import('./db/pg.js');
          await shutdownPool();
        }
      };
      worker.on('error', err => { console.error(`[start] 执行引擎启动失败：${err.message}`); });
      worker.on('exit', (code, signal) => {
        if (closing) return;
        // 已确认这个子进程退出；只清它自己的运行记录，不杀进程，也不清别的执行器。
        if (worker.pid) void stopLoop(initial.db, () => {}, worker.pid)
          .catch(err => console.error('[start] 清理退出状态失败', err));
        console.error(`[start] 执行引擎已退出（${code ?? signal}），工作台仍可查看；要重新执行请重启此命令`);
      });
      for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => {
        void stopWeb().catch(err => { console.error('[start] 停止失败', err); process.exitCode = 1; });
      });
      return;
    }
    const { cfg, db } = initial;
    const release = await claimLoop(db);
    longRunning = true;
    console.log(`hardesk 自转：每 ${Math.round(ms / 1000)}s 一拍（Ctrl+C 停；hardesk stop 整树停）自动档=${initial.policy.autoMerge ? '开' : '关'}`);
    let closing = false;
    const beat = async () => {
      const owns = await release.beat();
      if (!owns) throw new Error('此进程已不再持有项目执行权');
    };
    const loop = async () => {
      try {
        await beat();
        const next = await resolveCfg(cfg.repoRoot);
        const r = await engineTick(db, realAdapter(next), next.policy, { repoRoot: cfg.repoRoot });
        for (const l of r.log) console.log(`[tick] ${l}`);
        const rep = await pmReport(db);
        if (rep.hasAlerts) console.log(`[汇报] ${rep.render().split('\n').slice(0, 6).join('\n[汇报] ')}`);
      } catch (err) {
        if (err instanceof TickTimeoutError) {
          console.error(`[tick] ${err.message}`);
          console.error('[start] 引擎拍已超时，非零退出交外部监督；不写人工停机标记');
          clearInterval(hbTimer);
          process.exit(1);
        }
        console.error('[tick] 失败', dbError(err));
      }
    };
    // 定时任务（2026-12-22 丁档，规格 08）：调度挂在引擎进程里，与引擎拍分开计时（见 resident-loops.ts）——
    // 每个到点看一次有没有该触发的；合并闸里一道几分钟的门禁检查不再把到点的 cron 压到那一拍结束
    const scheduleLoop = async () => {
      try {
        await beat();
        const sched = await tickSchedules({ db, repoRoot: cfg.repoRoot });
        for (const id of sched.triggered) console.log(`[tick] 定时任务触发 ${id.slice(0, 8)}`);
      } catch (err) {
        console.error('[schedule] 失败', dbError(err));
      }
    };
    const hbTimer = setInterval(() => {
      if (!closing) void beat().catch(err => console.error('[heartbeat] 写入失败', err));
    }, HEARTBEAT_REFRESH_MS);
    const loops = startResidentLoops([
      { name: 'tick', ms, run: loop, onError: (err) => console.error('[tick] 失败', dbError(err)) },
      { name: 'schedule', ms, run: scheduleLoop, onError: (err) => console.error('[schedule] 失败', dbError(err)) },
    ]);
    const stop = async (sig: string) => {
      if (closing) return;
      closing = true;
      clearInterval(hbTimer);
      if (loops.isBusy()) console.log(`\n[start] 收到 ${sig}：等待当前这一轮结束后退出`);
      await loops.stop();
      await release();
      console.log(`\n[start] 收到 ${sig}：写 loop_stopped 后退出`);
      process.exit(0);
    };
    const requestStop = (sig: string) => {
      void stop(sig).catch(err => { console.error('[start] 停止失败', err); process.exit(1); });
    };
    for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => requestStop(sig));
    if (process.send) {
      process.once('disconnect', () => requestStop('工作台已退出'));
      if (!process.connected) { requestStop('工作台已退出'); return; }
    }
    void loops.kick('schedule');
    await loops.kick('tick');
    return;
  }
  if (cmd === 'watchdog') {
    // 被动探活（并行纪律：不监听端口、不常驻、自身不写心跳）——外部 schtasks/cron 周期驱动
    const { cfg, db } = await resolveCfg(arg('repo'));
    const graceRaw = arg('grace-ms');
    const graceMs = graceRaw !== undefined ? Math.max(1_000, Number(graceRaw)) : DEFAULT_GRACE_MS;
    if (!Number.isFinite(graceMs)) throw new Error('--grace-ms 需为毫秒数（如 360000）');
    await runWatchdog({ db, repoRoot: cfg.repoRoot, graceMs });
    return;
  }
  if (cmd === 'merge') {
    const id = positionalArg(3);
    if (!id) throw new Error('用法: hardesk merge <taskId>');
    const { cfg, db } = await resolveCfg(arg('repo'));
    const { task, mergeCommit } = await mergeAndCloseAsync(db, cfg, id.length < 36 ? await fullId(db, id) : id);
    console.log(`已合并 ${task.id.slice(0, 8)} → ${mergeCommit.slice(0, 12)}（分支与坞位已清理）`);
    return;
  }
  if (cmd === 'retry-merge') {
    // 瞬态合并失败重跑（2026-11-13 案收口）：合并失败停下的单环境处置后重跑合并（≠ resume 定向重做）
    const id = positionalArg(3);
    if (!id) throw new Error('用法: hardesk retry-merge <taskId>');
    const { cfg, db } = await resolveCfg(arg('repo'));
    const { task, mergeCommit } = await retryTaskMerge(db, cfg, id.length < 36 ? await fullId(db, id) : id);
    console.log(`已重试合并 ${task.id.slice(0, 8)} → ${mergeCommit.slice(0, 12)}（预算归零重跑，分支与坞位已清理）`);
    return;
  }
  if (cmd === 'resume') {
    const id = positionalArg(3);
    if (!id) throw new Error('用法: hardesk resume <taskId> --note "定向意见"');
    const { db, cfg } = await resolveCfg(arg('repo'));
    // 「继续」：停在通用节点上的留在原节点（说明交给它）；闸/终点原地重跑；升级位沿传递出口走
    const task = await resumeTask(db, cfg.repoRoot, await fullId(db, id), arg('note') ?? '');
    console.log(`已继续 ${task.id.slice(0, 8)}（${task.station ? `回到「${task.station}」` : '按流程入口起走'}）`);
    return;
  }
  if (cmd === 'abandon') {
    // 首跑事故修刀：废单出口——任何非终态皆可废弃（打回=重做≠否决）
    const id = positionalArg(3);
    if (!id) throw new Error('用法: hardesk abandon <taskId> [--note "废因"]');
    const { db } = await resolveCfg(arg('repo'));
    const full = await fullId(db, id);
    const note = arg('note') ?? '人工废弃';
    const task = await transitionTask(db, full, 'abandoned', note);
    console.log(`已废弃 ${task.id.slice(0, 8)}（${note}）——不再处理，战报已闭环`);
    return;
  }
  if (cmd === 'archive') {
    // Slice 2.8 归档正交：终态任务做完留档（板面默认隐，?archived=1/—all 可见）——≠abandoned 废弃
    const id = positionalArg(3);
    if (!id) throw new Error('用法: hardesk archive <taskId>（仅终态 merged/abandoned）');
    const { db } = await resolveCfg(arg('repo'));
    const full = await fullId(db, id);
    const t = await getTask(db, full);
    if (!t) throw new Error(`找不到任务 ${id}`);
    if (!TERMINAL_STATUSES.includes(t.status)) throw new Error(`只允许归档终态任务（当前 ${t.status}）`);
    const now = new Date().toISOString();
    const tk = db.t.tasks;
    await db.d.update(tk).set({ archived_at: now, updated_at: now }).where(eq(tk.id, full));
    await insertEvent(db, full, 'transition_note', { from: t.status, to: t.status, note: '归档（板面默认隐）' });
    console.log(`已归档 ${full.slice(0, 8)}（${t.status} 留档；板面 ?archived=1 可见）`);
    return;
  }
  if (cmd === 'revert') {
    const id = positionalArg(3);
    if (!id) throw new Error('用法: hardesk revert <taskId>');
    const { cfg, db } = await resolveCfg(arg('repo'));
    const full = await fullId(db, id);
    const task = await getTask(db, full);
    if (!task?.merge_commit) throw new Error(`任务 ${id} 无合并记录（未合并或老数据）`);
    const sha = await revertMerge(cfg, task.merge_commit);
    await insertEvent(db, task.id, 'transition_note', { from: 'merged', to: 'merged', note: `已回滚合并 ${task.merge_commit.slice(0, 12)} → revert ${sha.slice(0, 12)}` });
    // 回滚率熔断：达标自动压下 T0（Slice 2.8：带数字 reason + urgent 战报）
    const { merged, reverted } = await taskCounts(db);
    if (shouldDowngradeAutoMerge(merged, reverted)) {
      const pct = merged > 0 ? Math.round((reverted / merged) * 100) : 0;
      const why = `回滚率 ${pct}%（已合 ${merged} 单、回滚 ${reverted} 单，阈值 ≥5 单且 ≥20%）`;
      await setSetting(db, 'autoMergeDisabled', '1');
      await setSetting(db, 'autoMergeDisabledReason', why);
      await insertBrief(db, { task_id: null, type: 'error', priority: 'urgent', title: `自动档熔断：${why}`, summary: '回滚率超阈，自动合并已全转人审。', source: 'cli', actions: ['复盘回滚单 → 恢复 autoMerge'] });
      console.log(`⚠ 回滚率熔断触发（${reverted}/${merged}，${pct}%）：自动档已压下，全部转人审。恢复=hardesk.json 外改 settings 或删 autoMergeDisabled`);
    }
    console.log(`已回滚 ${task.id.slice(0, 8)}：${task.merge_commit.slice(0, 12)} → ${sha.slice(0, 12)}`);
    return;
  }
  if (cmd === 'stats') {
    const { db, policy } = await resolveCfg(arg('repo'));
    // 战况六项与 serve 的战况卡同一口径（db.taskCounts）
    const { merged, autoMerged, reverted, awaiting, escalated, rejects } = await taskCounts(db);
    const autoOff = (await getSetting(db, 'autoMergeDisabled')) === '1';
    console.log(await statsOverviewLine(db, { merged, autoMerged, reverted, awaiting, escalated, rejects }, { autoOff }));
    return;
  }
  if (cmd === 'ask') {
    // 问 Agent 库里的某份 Agent（2026-12-21）：--agent <id> 点名（必填）；只读不施工，上下文=项目/任务摘要
    const question = positionalArg(3);
    if (!question) throw new Error('用法: hardesk ask "问题" --agent <id>');
    const agentId = arg('agent');
    if (!agentId) throw new Error('未指定 Agent：hardesk ask "…" --agent <id>（agents/ 目录里的 id）');
    const { cfg, db } = await resolveCfg(arg('repo'));
    const agent = await resolveAgentVersion(db, cfg.repoRoot, agentId);
    const profile = agentProfileOf(agent.name || agentId, agent);
    const { createHarness } = await import('./harness/adapter.js');
    const r = await createHarness(undefined, { repoRoot: cfg.repoRoot }).askCard({ question, context: await projectSummary(db), profile });
    console.log(`—— ${agent.name || agentId}（${agent.model.id}）答 ——`);
    console.log(r.answer);
    return;
  }
  if (cmd === 'digest') {
    const { db } = await resolveCfg(arg('repo'));
    console.log('—— hardesk 日报（M4）——');
    const day = new Date(Date.now() - 24 * 3600_000).toISOString().slice(0, 10);
    const recent = (await listTasks(db, false)).filter(t => t.updated_at >= day);
    const auto: TaskRow[] = [];
    for (const t of recent) {
      if (t.status !== 'merged') continue;
      if ((await listEvents(db, t.id)).some(e => e.kind === 'state_change' && String((e.payload as any).auto) === 'true')) auto.push(t);
    }
    const signed = recent.filter(t => t.status === 'merged').length - auto.length;
    console.log(`近24h：合入 ${auto.length + signed}（自动 ${auto.length} + 签字 ${signed}）`);
    for (const t of auto) console.log(`  [自动] ${t.id.slice(0, 8)} ${t.title.slice(0, 40)}`);
    for (const t of (await listTasks(db, false)).filter(t => t.status === 'awaiting_merge')) console.log(`  [待签] ${t.id.slice(0, 8)} ${t.title.slice(0, 40)}`);
    for (const t of (await listTasks(db, false)).filter(t => t.status === 'awaiting_human')) console.log(`  [等人] ${t.id.slice(0, 8)} ${t.title.slice(0, 40)}`);
    const rep = await pmReport(db);
    console.log(rep.render()); // 异常摘要（待签/等人/熔断/心跳）复用同一份
    return;
  }
  if (cmd === 'doctor') {
    // 三查体检：不走 resolveCfg（它对非 git 仓直接抛错，而体检本身就要探这一点）
    const repoPath = path.resolve(arg('repo') ?? process.cwd()); // --repo 缺省 = 当前目录
    const reports = runDoctorChecks({ repoPath });
    for (const r of reports) console.log(renderDoctorLine(r));
    const code = exitCodeFor(reports);
    // 坞位对账（Slice 2.8 抄 hub sweeper）：state.db 存在且 git 仓体检绿才跑；只报不清（清理走既有闸）
    const dbPath = path.join(repoPath, '.hardesk', 'state.db');
    if (existsSync(dbPath) && reports.every(r => r.ok)) {
      try {
        const db = await openDb(dbPath);
        const out = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repoPath, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024, windowsHide: true });
        const entries = parseWorktreeList(out, worktreeRoot({ repoRoot: repoPath, baseBranch: 'master', checks: [] }));
        const findings = auditWorktrees((await listTasks(db)).map(t => ({ id: t.id, status: t.status })), TERMINAL_STATUSES, entries);
        if (findings.length === 0) console.log(`坞位对账：${entries.length} 位在册，无泄漏`);
        for (const f of findings) console.log(`坞位对账 ⚠ [${f.kind === 'leak' ? '泄漏' : '孤儿'}] ${f.taskId8}——${f.detail}：${f.dir}`);
      } catch (err) {
        console.log(`坞位对账：跳过（${err instanceof Error ? err.message.slice(0, 80) : String(err).slice(0, 80)}）`);
      }
    } else {
      console.log('坞位对账：跳过（无 .hardesk/state.db 或体检有红项）');
    }
    console.log(code === 0 ? '体检结论：三查全绿' : '体检结论：存在红项（退出码 1）');
    if (code !== 0) process.exitCode = code;
    return;
  }
  throw new Error(`未知命令 ${cmd}`);
}

/** CLI 侧的短号展开：找不到就报人话（serve 导出的 fullId 返回 null，由各自的调用方决定怎么处置） */
async function fullId(db: DB, short: string): Promise<string> {
  const id = await fullIdOf(db, short);
  if (!id) throw new Error(`找不到任务 ${short}`);
  return id;
}

main().then(async () => {
  // 一锤子命令跑完显式散池（PG 活连接会吊住事件循环不退出——旧 SQLite 无常驻句柄从没这病）；
  // 常驻命令（serve/start）挂 longRunning 旗标豁免——listen/interval 只是让 main 返回而进程不死，
  // 无旗标的话启动即散池→首个请求 CONNECTION_ENDED（实测教训）
  if (!longRunning) {
    const { shutdownPool } = await import('./db/pg.js');
    await shutdownPool();
  }
}).catch(err => {
  // 驱动错误还原成原始错误再打印（Drizzle 的包装消息带 SQL 全文与参数值）
  const e = dbError(err);
  console.error(String((e instanceof Error ? e.message : e) ?? e));
  process.exit(1);
});

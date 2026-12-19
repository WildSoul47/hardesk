// hardesk CLI：init / add / tasks / tick / start / watchdog / ask / merge / resume / revert / stats / digest
// 用法示例：
//   pnpm hardesk init --repo /path/to/repo          # 种档案（幂等）
//   pnpm hardesk add --repo . --title "..." --accept "..."
//   pnpm hardesk start --repo .                     # 常驻自转（默认 120s 一拍，每拍写心跳）
//   pnpm hardesk watchdog --repo . [--grace-ms 360000]  # 被动探活：心跳超时+有活单→detached 重拉 start
//   pnpm hardesk tasks --repo .                     # 看板（状态+三闸+升级）
//   pnpm hardesk ask "…" --agent reviewer --repo .  # 选卡直接问（缺省 PM；问谁带谁的上下文）
//   pnpm hardesk merge --repo . <taskId>            # 人审签字：git 闭环合并
//   pnpm hardesk resume --repo . <taskId> --note "..."   # 升级单打回定向重做
//   pnpm hardesk harness status --repo .            # 执行器状态/切换（zcode|pi）
//   pnpm hardesk doctor --repo .                    # 三查体检（按 harness 分轨）
//   pnpm hardesk agent list --repo .                # Agent 卡看板（hardesk.json 声明+默认三卡）
//   pnpm hardesk agent show <slug> --repo .         # 单卡全貌（含 props/mcps/skills）
import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync, fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createInterface, emitKeypressEvents } from 'node:readline';
import { createInterface as createPrompter } from 'node:readline/promises';
import { makeIdentity } from './auth.js';
import { dbError } from './db/pg.js';
import { listTasks, listEvents, listProfiles, setSetting, insertEvent, insertBrief, listAgents, getAgent, DB, TaskRow, getSetting, openDb, TERMINAL_STATUSES } from './db.js';
import { parseIntakeMaterials } from './db.js';
import { RepoConfig, worktreeRoot, revertMerge, parseWorktreeList, auditWorktrees } from './worktree.js';
import { createTask, engineTick, mergeAndCloseAsync, retryTaskMerge, realAdapter, transitionTask, syncStation, TickPolicy, TickTimeoutError, DEFAULT_WORKFLOW_SLOTS, resolveSlot, WorkflowSlots } from './engine.js';
import { claimLoop, DEFAULT_GRACE_MS, HEARTBEAT_REFRESH_MS, runWatchdog, stopLoop } from './loop.js';
import { createHarness } from './harness/adapter.js';
import { pmReport, statsOverviewLine, legionRoster, tasksBoardLines, askContextFor } from './report.js';
import { startServe } from './serve.js';
import { addWorkspace, listWorkspaces, removeWorkspace } from './workspace.js';
import { parseKnowledge, appendKnowledge, searchKnowledge } from './knowledge.js';
import { loadLedger, snapshotListeners, classifyPort, safeKillPort, executeKillPid } from './ports.js';
import { listProposals, proposerStatus, proposerPause, proposerResume, harnessStatus, harnessUse, harnessClear } from './db.js';
import { runDoctorChecks, renderDoctorLine, exitCodeFor, readHarnessMode } from './doctor.js';
import { shouldDowngradeAutoMerge } from './risk.js';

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
  const lines = await tasksBoardLines(db); // 纯函数渲染：根单原序+子单缩进归堆，cli 只负责打印
  if (lines.length === 0) console.log('（空）hardesk add 喂第一单');
  for (const line of lines) console.log(line);
}

/** 常驻命令（serve/start/watchdog）：进程靠 server/interval 存活，main 返回后绝不能散池 */
let longRunning = false;

async function main(): Promise<void> {
  const cmd = process.argv[2];
  if (!cmd) {
    console.log('hardesk —— 用法: init | add | tasks | tick | start | stop | watchdog | agent | ask | harness | ports | proposals | proposer | knowledge | workspace | auth bootstrap | merge | retry-merge | resume | abandon | archive | revert | stats | digest | doctor | serve');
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
    const wf = policy.workflow ?? DEFAULT_WORKFLOW_SLOTS;
    console.log(`坞位根: ${worktreeRoot(cfg)}`);
    console.log(`状态库: ${dbPath}`);
    console.log(`门禁: ${cfg.checks.join(' && ')}`);
    const slots = (await Promise.all([wf.planner, wf.implementer, wf.reviewer].map(async s => `${s}(${(await resolveSlot(db, s)).modelRef})`))).join(' → ');
    console.log(`工作流: ${slots}${wf.humanGates?.length ? ` 人闸=${wf.humanGates.join('/')}` : ''}`);
    const cards = await listAgents(db);
    if (cards.length === 0) console.log('（Agent 卡空）');
    for (const a of cards) console.log(`  卡 ${a.slug.padEnd(14)} ${a.role.padEnd(12)} ${a.model_ref} [${a.status}]`);
    return;
  }
  if (cmd === 'add') {
    const { db } = await resolveCfg(arg('repo'));
    const title = arg('title');
    const accept = arg('accept');
    if (!title || !accept) throw new Error('--title 与 --accept 必填（验收标准=规格闸）');
    // --material "名称=文本"（可重复）：提单时附带的材料，各成一份产物；只认第一个等号
    const given = process.argv.flatMap((a, i) => a === '--material' && process.argv[i + 1] ? [process.argv[i + 1]] : []);
    const materials = parseIntakeMaterials(given.map(m => { const k = m.indexOf('='); return k > 0 ? { name: m.slice(0, k), content: m.slice(k + 1) } : null; }));
    if (!materials.ok) throw new Error(materials.error);
    const t = await createTask(db, title, accept, undefined, null, materials.materials);
    console.log(`已进件 ${t.id.slice(0, 8)}：${t.title}`);
    return;
  }
  if (cmd === 'tasks') {
    const { db } = await resolveCfg(arg('repo'));
    await printTasks(db);
    return;
  }
  if (cmd === 'profiles') {
    const { db } = await resolveCfg(arg('repo'));
    for (const p of await listProfiles(db)) console.log(`${p.role.padEnd(11)} ${p.name} @ ${p.harness}/${p.model_ref} (${p.status})`);
    return;
  }
  if (cmd === 'agent') {
    // Agent 卡注册表（只读）：事实源=hardesk.json agents 段+默认三卡（resolveCfg 已同步落表）
    const { db } = await resolveCfg(arg('repo'));
    const sub = positionalArg(3) ?? 'list';
    if (sub === 'list') {
      const cards = await listAgents(db);
      if (cards.length === 0) console.log('（空）hardesk.json 声明 agents，或清库后重跑任一命令自动种默认三卡');
      for (const a of cards) {
        console.log(`${a.slug.padEnd(14)} ${a.role.padEnd(12)} ${a.model_ref.padEnd(16)} ${a.harness.padEnd(5)} ${a.source.padEnd(9)} ${a.status.padEnd(8)} ${a.name}`);
      }
    } else if (sub === 'show') {
      const slug = positionalArg(4);
      const a = slug ? await getAgent(db, slug) : undefined;
      if (!a) throw new Error(`无此 Agent 卡：${slug ?? '（缺 slug 参数）'}`);
      console.log(JSON.stringify(a, null, 2));
    } else {
      throw new Error('用法: hardesk agent [list | show <slug>]');
    }
    return;
  }
  if (cmd === 'proposals') {
    // 提案案底（M10）：轮次/裁决/理由——自主循环的可审计记录
    const { db } = await resolveCfg(arg('repo'));
    const list = await listProposals(db, 30);
    if (list.length === 0) console.log('（空）无提案——backlog 空且双卡声明时引擎自提');
    for (const p of list) {
      console.log(`R${String(p.round).padStart(3)} [${p.verdict === 'pass' ? '过' : '毙'}] ${p.title.slice(0, 40)}——${String(p.reason ?? '').slice(0, 50)}`);
    }
    return;
  }
  if (cmd === 'proposer') {
    // 自主循环开关（M10d/e）：status/pause/resume——逻辑走 db.ts 共用函数（serve 同源）
    const { db } = await resolveCfg(arg('repo'));
    const sub = positionalArg(3) ?? 'status';
    if (sub === 'status') {
      const st = await proposerStatus(db);
      console.log(`自主提案：${st.paused ? `已暂停——${st.reason ?? '手动'}` : '运行中'}`);
      console.log(`连毙轮数 ${st.dryRounds}｜自主任务连败 ${st.failedTasks}｜今日提案 ${st.todayCount}`);
      if (!st.paused) console.log('（熔断条件：连毙轮/连败 达 hardesk.json 的 proposerFuseRounds/Fails，默认 3/3）');
    } else if (sub === 'pause') {
      await proposerPause(db);
      console.log('已暂停自主提案（人工单不受影响；hardesk proposer resume 恢复）');
    } else if (sub === 'resume') {
      const base = await proposerResume(db);
      console.log(`已恢复自主提案（熔断基线重置到 R${base}——从此轮起重新计连毙/连败）`);
    } else {
      throw new Error('用法: hardesk proposer [status | pause | resume]');
    }
    return;
  }
  if (cmd === 'harness') {
    // 执行器切换（M11b）：settings 运行时覆盖，hardesk.json=基线；serve 观察窗同源
    const { db, cfg } = await resolveCfg(arg('repo'));
    const base = readHarnessMode(cfg.repoRoot); // 文件基线（status 显示用；resolveCfg 返回的已是覆盖后有效值）
    const sub = positionalArg(3) ?? 'status';
    if (sub === 'status') {
      const st = await harnessStatus(db, base);
      console.log(`执行器：${st.effective}${st.override ? `（运行时覆盖；hardesk.json 基线=${st.file}）` : `（hardesk.json 基线）`}`);
      console.log(`zcode 就绪：入口${st.zcodeReady.entry ? '✓' : '✗'} 凭据${st.zcodeReady.provider ? '✓' : '✗'}${st.zcodeReady.detail ? `——${st.zcodeReady.detail}` : ''}`);
      console.log('（切换：hardesk harness use zcode|pi；清覆盖回基线：hardesk harness clear）');
    } else if (sub === 'use') {
      const kind = positionalArg(4);
      if (kind !== 'pi' && kind !== 'zcode') throw new Error('用法: hardesk harness use <pi|zcode>');
      await harnessUse(db, kind);
      const st = await harnessStatus(db, base);
      console.log(`已切换执行器 → ${st.effective}（下一拍/下一次调用生效；正在跑的工位不中断；观察窗军团页同款开关）`);
    } else if (sub === 'clear') {
      await harnessClear(db);
      const st = await harnessStatus(db, base);
      console.log(`已清运行时覆盖，回到 hardesk.json 基线 → ${st.effective}`);
    } else {
      throw new Error('用法: hardesk harness [status | use <pi|zcode> | clear]');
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
    // 项目知识库（M8）：KNOWLEDGE/ 三文件——list/show/search/draft（PM 起草→人确认落盘）
    const { cfg, db, policy, harness } = await resolveCfg(arg('repo'));
    const sub = positionalArg(3) ?? 'list';
    const load = () => parseKnowledge(cfg.repoRoot);
    if (sub === 'list') {
      const file = arg('file');
      const entries = load().filter(e => !file || e.file === file);
      if (entries.length === 0) console.log('（空）KNOWLEDGE/ 无条目——手编三文件或 knowledge draft --task <id>');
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
    } else if (sub === 'draft') {
      const taskId = await fullId(db, String(arg('task') ?? positionalArg(4) ?? ''));
      if (!taskId) throw new Error('用法: hardesk knowledge draft --task <taskId>');
      if (!policy?.pm) throw new Error('未声明 PM 卡：hardesk.json 加 { "pm": "<slug>" }');
      const task = ((await db.sql`SELECT * FROM tasks WHERE id = ${taskId}`) as unknown as TaskRow[])[0];
      const material = (await listEvents(db, taskId))
        .filter(e => e.kind === 'cost' || e.kind === 'gate_result' || e.kind === 'state_change')
        .slice(-20)
        .map(e => `[${e.kind}] ${String(JSON.stringify(e.payload)).slice(0, 300)}`)
        .join('\n');
      const slot = await resolveSlot(db, policy.pm);
      const profile = { name: slot.name, role: slot.role, domain: 'general', modelRef: slot.modelRef, ...(slot.harness ? { harness: slot.harness } : {}), ...(slot.thinking ? { thinking: slot.thinking } : {}) };
      console.log('PM 起草中（读任务事件与评审意见）…');
      const r = await createHarness(harness, { repoRoot: cfg.repoRoot }).knowledgeDraft({ task: { id: task.id, title: task.title, acceptanceCriteria: task.acceptance_criteria }, material, profile });
      if (!r.draft.file) throw new Error('PM 判定本单无新知识值得入库（如不认同可手编 KNOWLEDGE/）');
      console.log(`\n起草（${r.draft.file}）：${r.draft.title}\n---\n${r.draft.body}\n---\n落盘到 KNOWLEDGE/${r.draft.file}.md？（y/N）`);
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const ok = await new Promise<boolean>(res => rl.question('> ', a => { res(a.trim().toLowerCase() === 'y'); }));
      rl.close();
      if (!ok) { console.log('已取消（未落盘）'); return; }
      const id = appendKnowledge(cfg.repoRoot, r.draft.file, { title: r.draft.title, body: r.draft.body });
      console.log(`已入库 ${id}（KNOWLEDGE/${r.draft.file}.md——记得 git 提交走评审）`);
    } else {
      throw new Error('用法: hardesk knowledge [list | show <id> | search <q> | draft --task <id>]');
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
    const { cfg, db, policy, harness, legion } = await resolveCfg(arg('repo'));
    const port = Number(arg('port') ?? process.env.HARDESK_PORT ?? 4319);
    longRunning = true;
    await startServe({ db, cfg, policy, port, harness, legion }); // legion 必传——2026-11-06 修复：此前漏传致 /api/legion relations 恒空（阵容页无边的真凶）
    return; // server 保持进程
  }
  if (cmd === 'tick') {
    const { cfg, db, policy, harness } = await resolveCfg(arg('repo'));
    const r = await engineTick(db, realAdapter({ db, cfg, harness }), policy, { repoRoot: cfg.repoRoot });
    console.log(`processed=${r.processed} transitions=${r.transitions} escalated=${r.escalated} awaitingHuman=${r.awaitingHuman}`);
    for (const l of r.log) console.log(` - ${l}`);
    return;
  }
  if (cmd === 'stop') {
    // 整树停 start 循环（首跑事故修刀）：按 start 落库的 PID 杀穿进程树（含 zcode 施工孙进程）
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
    console.log(`hardesk 自转：每 ${Math.round(ms / 1000)}s 一拍（Ctrl+C 停；hardesk stop 整树停）自动档=${initial.policy.autoMerge ? '开' : '关'} 执行器=${initial.harness}`);
    let stepping = false;
    let closing = false;
    const beat = async () => {
      const owns = await release.beat();
      if (!owns) throw new Error('此进程已不再持有项目执行权');
    };
    const loop = async () => {
      if (stepping || closing) return;
      stepping = true;
      try {
        await beat();
        const next = await resolveCfg(cfg.repoRoot);
        const r = await engineTick(db, realAdapter(next), next.policy, { repoRoot: cfg.repoRoot });
        for (const l of r.log) console.log(`[tick] ${l}`);
        const rep = await pmReport(db, next.policy.pm);
        if (rep.hasAlerts) console.log(`[汇报] ${rep.render().split('\n').slice(0, 6).join('\n[汇报] ')}`);
      } catch (err) {
        if (err instanceof TickTimeoutError) {
          console.error(`[tick] ${err.message}`);
          console.error('[start] 引擎拍已超时，非零退出交外部监督；不写人工停机标记');
          clearInterval(hbTimer);
          process.exit(1);
        }
        console.error('[tick] 失败', dbError(err));
      } finally {
        stepping = false;
      }
    };
    const hbTimer = setInterval(() => {
      if (!closing) void beat().catch(err => console.error('[heartbeat] 写入失败', err));
    }, HEARTBEAT_REFRESH_MS);
    const timer = setInterval(() => void loop(), ms);
    const stop = async (sig: string) => {
      if (closing) return;
      closing = true;
      clearInterval(hbTimer);
      clearInterval(timer);
      if (stepping) {
        console.log(`\n[start] 收到 ${sig}：等待当前任务拍结束后退出`);
        while (stepping) await new Promise(resolve => setTimeout(resolve, 250));
      }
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
    await loop();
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
    // 瞬态合并失败重跑（2026-11-13 案收口）：合并失败升级单环境处置后重跑合并（≠ resume 定向重做）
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
    const task = await transitionTask(db, await fullId(db, id), 'implementing', arg('note') ?? '人工打回重做');
    await syncStation(db, cfg.repoRoot, task.id, 'implementer'); // Slice 3a：打回后工位归位施工节点
    console.log(`已打回重做 ${task.id.slice(0, 8)}（带意见，反馈线生效）`);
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
    console.log(`已废弃 ${task.id.slice(0, 8)}（${note}）——军团不再处理，战报已闭环`);
    return;
  }
  if (cmd === 'archive') {
    // Slice 2.8 归档正交：终态任务做完留档（板面默认隐，?archived=1/—all 可见）——≠abandoned 废弃
    const id = positionalArg(3);
    if (!id) throw new Error('用法: hardesk archive <taskId>（仅终态 merged/abandoned）');
    const { db } = await resolveCfg(arg('repo'));
    const full = await fullId(db, id);
    const t = ((await db.sql`SELECT * FROM tasks WHERE id = ${full}`) as unknown as TaskRow[])[0];
    if (!t) throw new Error(`找不到任务 ${id}`);
    if (!TERMINAL_STATUSES.includes(t.status)) throw new Error(`只允许归档终态任务（当前 ${t.status}）`);
    const now = new Date().toISOString();
    await db.sql`UPDATE tasks SET archived_at = ${now}, updated_at = ${now} WHERE id = ${full}`;
    await insertEvent(db, full, 'transition_note', { from: t.status, to: t.status, note: '归档（板面默认隐）' });
    console.log(`已归档 ${full.slice(0, 8)}（${t.status} 留档；板面 ?archived=1 可见）`);
    return;
  }
  if (cmd === 'revert') {
    const id = positionalArg(3);
    if (!id) throw new Error('用法: hardesk revert <taskId>');
    const { cfg, db } = await resolveCfg(arg('repo'));
    const full = await fullId(db, id);
    const task = ((await db.sql`SELECT * FROM tasks WHERE id = ${full}`) as unknown as TaskRow[])[0];
    if (!task?.merge_commit) throw new Error(`任务 ${id} 无合并记录（未合并或老数据）`);
    const sha = await revertMerge(cfg, task.merge_commit);
    await insertEvent(db, task.id, 'transition_note', { from: 'merged', to: 'merged', note: `已回滚合并 ${task.merge_commit.slice(0, 12)} → revert ${sha.slice(0, 12)}` });
    // 回滚率熔断：达标自动压下 T0（Slice 2.8：带数字 reason + urgent 战报）
    const merged = ((await db.sql`SELECT COUNT(*)::int AS c FROM tasks WHERE status = 'merged'`) as unknown as { c: number }[])[0].c;
    const reverted = ((await db.sql`SELECT COUNT(*)::int AS c FROM events WHERE kind = 'transition_note' AND payload LIKE '%已回滚合并%'`) as unknown as { c: number }[])[0].c;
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
    const { db, policy } = await resolveCfg(arg('repo')); // policy.workflow：军团化工作流绑定（未声明=默认链）
    const merged = ((await db.sql`SELECT COUNT(*)::int AS c FROM tasks WHERE status = 'merged'`) as unknown as { c: number }[])[0].c;
    const autoMerged = ((await db.sql`SELECT COUNT(*)::int AS c FROM events WHERE kind='state_change' AND payload LIKE '%"auto":true%'`) as unknown as { c: number }[])[0].c;
    const reverted = ((await db.sql`SELECT COUNT(*)::int AS c FROM events WHERE kind = 'transition_note' AND payload LIKE '%已回滚合并%'`) as unknown as { c: number }[])[0].c;
    // 等人拍板：老线待签＋手搭流程停下等人（与 serve 的 statsJson 同口径）
    const awaiting = ((await db.sql`SELECT COUNT(*)::int AS c FROM tasks WHERE status IN ('awaiting_merge', 'awaiting_human')`) as unknown as { c: number }[])[0].c;
    const escalated = ((await db.sql`SELECT COUNT(*)::int AS c FROM escalations WHERE status = 'open'`) as unknown as { c: number }[])[0].c;
    const rejects = ((await db.sql`SELECT COUNT(*)::int AS c FROM events WHERE kind='gate_result' AND payload LIKE '%"gate":"review"%' AND payload LIKE '%"passed":false%'`) as unknown as { c: number }[])[0].c;
    const autoOff = (await getSetting(db, 'autoMergeDisabled')) === '1';
    console.log(await statsOverviewLine(db, { merged, autoMerged, reverted, awaiting, escalated, rejects }, { autoOff, wf: policy.workflow })); // 总览行吸收军团：卡数+绑定链，其余区块不动
    return;
  }
  if (cmd === 'ask') {
    // 选卡直接问（M12 泛化）：--agent <slug> 点名任一卡（缺省 PM）；问谁带谁的上下文，只读不施工
    const question = positionalArg(3);
    if (!question) throw new Error('用法: hardesk ask "问题" [--agent <slug>]（缺省问 PM）');
    const { cfg, db, policy, harness } = await resolveCfg(arg('repo'));
    const slug = arg('agent') ?? policy.pm;
    if (!slug) throw new Error('未指定卡且未声明 PM 卡：hardesk ask "…" --agent <slug>，或 hardesk.json 加 { "pm": "<slug>" }');
    const slot = await resolveSlot(db, slug);
    const profile = { name: slot.name, role: slot.role, domain: 'general', modelRef: slot.modelRef, ...(slot.systemPrompt ? { systemPrompt: slot.systemPrompt } : {}), ...(slot.harness ? { harness: slot.harness } : {}), ...(slot.thinking ? { thinking: slot.thinking } : {}) };
    const r = await createHarness(harness, { repoRoot: cfg.repoRoot }).askCard({ question, context: await askContextFor(db, slug, policy.workflow), profile });
    console.log(`—— ${slot.name}（${slot.role}）答 ——`);
    console.log(r.answer);
    return;
  }
  if (cmd === 'digest') {
    const { db, policy } = await resolveCfg(arg('repo'));
    const rep = await pmReport(db, policy.pm);
    console.log('—— hardesk 日报（M4：PM 署名）——');
    const day = new Date(Date.now() - 24 * 3600_000).toISOString().slice(0, 10);
    const recent = (await listTasks(db, false)).filter(t => t.updated_at >= day);
    const auto: TaskRow[] = [];
    for (const t of recent) {
      if (t.status !== 'merged') continue;
      if ((await listEvents(db, t.id)).some(e => e.kind === 'state_change' && String((e.payload as any).auto) === 'true')) auto.push(t);
    }
    const signed = recent.filter(t => t.status === 'merged').length - auto.length;
    console.log(`近24h：合入 ${auto.length + signed}（自动 ${auto.length} + 签字 ${signed}）｜父单聚合含内`);
    const propTotal = ((await db.sql`SELECT COUNT(*)::int AS c FROM proposals`) as unknown as { c: number }[])[0].c;
    const propPass = ((await db.sql`SELECT COUNT(*)::int AS c FROM proposals WHERE verdict='pass'`) as unknown as { c: number }[])[0].c;
    console.log(`自主提案：累计 ${propTotal}（过 ${propPass} / 毙 ${propTotal - propPass}）——hardesk proposals 看案底`);
    for (const t of auto) console.log(`  [自动] ${t.id.slice(0, 8)} ${t.title.slice(0, 40)}`);
    for (const t of (await listTasks(db, false)).filter(t => t.status === 'awaiting_merge')) console.log(`  [待签] ${t.id.slice(0, 8)} ${t.title.slice(0, 40)}`);
    for (const t of (await listTasks(db, false)).filter(t => t.status === 'awaiting_human')) console.log(`  [等人] ${t.id.slice(0, 8)} ${t.title.slice(0, 40)}`);
    console.log(rep.render()); // 异常摘要（升级/待签/熔断）复用同一份
    console.log('');
    console.log(await legionRoster(db, policy.workflow)); // 军团阵容段（卡表+工作流绑定，未声明=默认链；追加式不影响其余段落）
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
        const out = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repoPath, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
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

async function fullId(db: DB, short: string): Promise<string> {
  const rows = await db.sql`SELECT id FROM tasks WHERE id LIKE ${short + '%'}`;
  const row = (rows as unknown as { id: string }[])[0];
  if (!row) throw new Error(`找不到任务 ${short}`);
  return row.id;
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

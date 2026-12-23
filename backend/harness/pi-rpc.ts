// Pi RPC 会话驱动（乙档 3A）：把 Pi 以 --mode rpc 长驻子进程跑一次会话——事件边跑边流出（onEvent），
// 途中可 steer（中途追加指令，工具跑完、下一次模型调用前进轮）与 abort（打断）。
// 供应商解析、每调用独享 Pi 配置目录、模型参数透传、硬化 flag、工具白名单、MCP 桥全部与 runner.ts 的
// runPi（--mode json 一次性）同一套（helpers 从那里 export 复用）；差别只在交互面：
// prompt 走 stdin 的 prompt 命令（JSON 记录，无 Windows argv 上限，也不吃 @file——RPC 模式直接拒绝 @file），
// 事件按到达顺序原样外发。完成只认 agent_settled（agent_end 之后还可能有重试/压缩/转向/后续轮）。
// 帧式按 Pi 文档从严：stdout 只按 LF 切记录（readline 连 U+2028/U+2029 一起切，禁用）；stderr 只留诊断，
// 永不进结果——进错误信息前按 runner.ts 的口径脱敏（key→[REDACTED]、截断）。
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RUN_TIMEOUT_MS,
  resolveProviderKey,
  spawnVector,
  turnUsageOf,
  type RunOpts,
  type RunResult,
} from './runner.js';
import { normalizeOpenAIBaseURL, readProjectHarnessConfig } from './registry.js';
import { isThinkingLevel, thinkingLevelMap, type ThinkingLevel } from '../thinking.js';
import { projectChildEnv } from '../child-env.js';
import { startPiMcpBridge } from './pi-mcp-bridge.js';

/** Pi JSON 事件流的一条记录（docs/json.md）：type + 原样字段。透传，不改写。 */
export interface PiRpcEvent { type: string; [key: string]: unknown }

export interface PiSessionResult {
  text: string;                       // 最后一条 assistant 消息文本（json 跑法会带回来的那个）
  usage: { input: number; output: number; cacheRead?: number; cacheWrite?: number };  // 整次运行的合计
  aborted: boolean;                   // true＝这次运行是被打断收掉的（用户打断）
  stopReason?: string;                // 最终 assistant 消息的 stopReason（如 'stop'、'error'）
  spawn?: { pid: number; exitCode: number | null; durationMs: number };
  notices?: string[];                 // 同 json 跑法照实说明的事（执行器不透传的模型参数等）
}

export interface PiSessionRun {
  /** agent_settled 时带最终文本兑现；失败时按 runPi 同一套错误对象/错误码拒绝（超时、供应商 stopReason、预算耗尽、配置错），带 usage 的口径也一致。 */
  done: Promise<PiSessionResult>;
  /** 中途追加指令：Pi `steer`——在当前工具调用跑完后、下一次模型调用前进入本轮。只在运行中有效。 */
  steer(message: string): Promise<'queued' | 'handled' | 'rejected'>;
  /** 打断：Pi `abort`，宽限 graceMs（缺省 3000）内没停下就杀进程。run 停下来后兑现；done 随后以 aborted=true 收。 */
  abort(graceMs?: number): Promise<void>;
  /** 这次会话是否还在跑（prompt 已受理、尚未 agent_settled、进程未退）。 */
  running(): boolean;
}

const STEER_TIMEOUT_MS = 10_000;  // steer 响应上限：Pi 挂着不答＝按 rejected 收，不拖死调用方
const CLOSE_GRACE_MS = 3_000;     // 有序关停（stdin EOF）后的退出宽限，退不下来才补刀
const EVENT_FLUSH_MS = 5_000;     // settle 前等 onEvent 队列追平的上限（消费者挂死不拖死 done）
const HANDLED_IDLE_MS = 5_000;    // prompt 被「handled」（无 run）后，等不到 agent_start 就按无输出收
const STDERR_TAIL_BYTES = 16 * 1024; // stderr 只留尾巴供诊断，防长跑爆内存；永不进结果

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export function startPiSession(
  opts: RunOpts & { onEvent?: (event: PiRpcEvent) => void | Promise<void> },
  prompt: string,
): PiSessionRun {
  const t0 = Date.now();
  const notices: string[] = [];
  // —— 会话状态：事件到达时同步更新；done 只经由 finalize → complete 一条路 settle ——
  let text = '';
  let usage = { input: 0, output: 0 };
  let cacheRead = 0;
  let cacheWrite = 0;
  let stopReason: string | undefined;
  let finalErrorMessage: string | undefined;
  let eventCount = 0;
  let lastEventType: string | undefined;
  let sawAgentStart = false;
  let agentSettled = false;
  let settledAborted = false;
  let abortRequested = false;
  let promptAccepted = false;
  let exitInfo: { exitCode: number | null } | null = null;
  let outcome: (Error & { code?: string }) | null = null; // 强制结局（预算/超时/崩溃/prompt 被拒）：优先于一切自然结局
  let finished = false;
  let finalizeStarted = false;
  let child: ChildProcess | null = null;
  let piDir: string | undefined;
  let bridge: Awaited<ReturnType<typeof startPiMcpBridge>> | undefined;
  let budget: { cap: number } | undefined;
  let key = ''; // 错误信息脱敏用
  let timeoutTimer: NodeJS.Timeout | undefined;

  let doneResolve!: (r: PiSessionResult) => void;
  let doneReject!: (e: Error) => void;
  const done = new Promise<PiSessionResult>((resolve, reject) => { doneResolve = resolve; doneReject = reject; });

  // 事件按到达顺序串行外发；onEvent 自己出错不打断运行（同 execWatched 的 watch 口径）
  let eventChain: Promise<void> = Promise.resolve();

  // 「停下来」信号：agent_settled 或进程退出都算。等的人登记、到了挨个放行
  const stoppedWaiters: Array<() => void> = [];
  const signalStopped = () => { for (const w of stoppedWaiters.splice(0)) w(); };
  const stoppedSignal = () => new Promise<boolean>(resolve => stoppedWaiters.push(() => resolve(true)));
  let exitResolve: ((code: number | null) => void) | undefined;
  const exited = new Promise<number | null>(resolve => { exitResolve = resolve; });

  const spawnMeta = (exitCode: number | null) => ({ pid: child?.pid ?? 0, exitCode, durationMs: Date.now() - t0 });
  const buildUsage = () => ({
    ...usage,
    ...(cacheRead > 0 ? { cacheRead } : {}),
    ...(cacheWrite > 0 ? { cacheWrite } : {}),
  });

  /** 收口判定（只会跑一次）。结局优先级：强制 outcome > 打断收场 > 供应商 error stop > 无 assistant 文本 > 正常。 */
  function complete() {
    if (finished) return;
    finished = true;
    if (timeoutTimer) clearTimeout(timeoutTimer);
    // 预算/超时是我们杀的：留尸元数据 exitCode=null（同 runPi 的 BUDGET_EXCEEDED/ETIMEDOUT 口径）
    const exit = outcome && (outcome.code === 'BUDGET_EXCEEDED' || outcome.code === 'ETIMEDOUT')
      ? null
      : (exitInfo ? exitInfo.exitCode : null);
    if (outcome) {
      if ((outcome as { spawn?: unknown }).spawn === undefined) Object.assign(outcome, { spawn: spawnMeta(exit) });
      doneReject(outcome);
      return;
    }
    // 模型回声里的钥匙照 json 跑法脱敏（runPi 是整段 stdout 先脱敏再解析）
    const safeText = key ? text.replaceAll(key, '[REDACTED]') : text;
    const result: PiSessionResult = {
      text: safeText,
      usage: buildUsage(),
      aborted: settledAborted || abortRequested,
      ...(stopReason !== undefined ? { stopReason } : {}),
      spawn: spawnMeta(exit),
      ...(notices.length ? { notices } : {}),
    };
    if (settledAborted || abortRequested) { doneResolve(result); return; }
    if (stopReason === 'error') {
      // 供应商错误 stop：原话带供应商状态码进信息（retry.ts 只按状态码归类 401/402/429），脱敏截断
      const detail = (finalErrorMessage ?? '').replaceAll(key, '[REDACTED]').slice(0, 300);
      doneReject(Object.assign(new Error(`Pi 模型调用未完成（stopReason=error）${detail ? `：${detail}` : ''}`), {
        code: 'PI_STOP_REASON', spawn: spawnMeta(exit),
      }));
      return;
    }
    if (!text) {
      doneReject(Object.assign(new Error(`Pi JSON 事件流无 assistant 文本输出（事件 ${eventCount} 条，最后事件: ${lastEventType ?? '未知'}）`), {
        code: 'PI_NO_ASSISTANT_TEXT', spawn: spawnMeta(exit),
      }));
      return;
    }
    doneResolve(result);
  }

  function cleanup() {
    try { bridge?.close(); } catch { /* 清理失败不阻塞 */ }
    bridge = undefined;
    if (piDir) {
      try { rmSync(piDir, { recursive: true, force: true }); } catch { /* 清理失败不阻塞 */ }
      piDir = undefined;
    }
  }

  /** 唯一的 settle 漏斗：等 onEvent 队列追平 → 进程还在就有序关停（stdin EOF，宽限后补刀）→ 清理 → complete。 */
  async function finalize() {
    if (finalizeStarted) return;
    finalizeStarted = true;
    if (timeoutTimer) clearTimeout(timeoutTimer);
    try { await Promise.race([eventChain, sleep(EVENT_FLUSH_MS)]); } catch { /* 队列里已逐个吞错 */ }
    if (!exitInfo && child && child.exitCode === null) {
      try { child.stdin?.end(); } catch { /* 管道已断 */ }
      const closed = await Promise.race([exited, sleep(CLOSE_GRACE_MS).then(() => 'timeout' as const)]);
      if (closed === 'timeout' && child.exitCode === null && !exitInfo) {
        try { child.kill(); } catch { /* 已死不碍事 */ }
        await Promise.race([exited, sleep(CLOSE_GRACE_MS)]);
      }
    }
    cleanup();
    complete();
  }

  // —— stdin 写与命令应答的相关（按 id 配对；进程退出时挂着的应答一律放行，不许调用方挂死） ——

  function writeRaw(record: object | null) {
    if (!child?.stdin || child.stdin.destroyed) return;
    try {
      if (record === null) child.stdin.end();
      else child.stdin.write(JSON.stringify(record) + '\n');
    } catch { /* 管道已断：进程已在退 */ }
  }

  const pending = new Map<string, { resolve: (r: any) => void }>();
  let seq = 0;
  function request(record: Record<string, unknown>, timeoutMs?: number): Promise<any> {
    const id = `hardesk-${++seq}`;
    return new Promise(resolve => {
      let timer: NodeJS.Timeout | undefined;
      const entry = { resolve: (r: any) => { if (timer) clearTimeout(timer); resolve(r); } };
      if (timeoutMs) {
        timer = setTimeout(() => { if (pending.delete(id)) entry.resolve({ type: 'response', success: false, error: `响应超时（${timeoutMs}ms）` }); }, timeoutMs);
      }
      pending.set(id, entry);
      writeRaw({ ...record, id });
    });
  }

  function flushPending() {
    const entries = [...pending.values()];
    pending.clear();
    for (const e of entries) e.resolve({ type: 'response', success: false, error: '进程已退出' });
  }

  // —— stdout 行（严格 JSONL：只按 LF 切，行尾 CR 去掉）→ 应答相关 / 事件外发 + 状态吸收 ——

  let pendingOut = '';
  let stderrTail = '';

  function handleLine(line: string) {
    const s = line.trim();
    if (!s) return;
    let ev: any;
    try { ev = JSON.parse(s); } catch { return; } // stdout 是保留通道；万一混进非协议行不解析＝跳过（同 parsePiJson 口径）
    if (!ev || typeof ev !== 'object' || typeof ev.type !== 'string') return;
    if (ev.type === 'response') { // 命令应答不是会话事件：只做 id 相关，不外发
      const p = typeof ev.id === 'string' ? pending.get(ev.id) : undefined;
      if (p) { pending.delete(ev.id as string); p.resolve(ev); }
      return;
    }
    if (ev.type === 'extension_ui_request') return; // 扩展 UI 子协议不是会话事件（docs/rpc.md），不外发
    eventCount++;
    lastEventType = ev.type;
    eventChain = eventChain.then(() => Promise.resolve(opts.onEvent?.(ev as PiRpcEvent)).catch(() => { }));
    absorbEvent(ev);
  }

  function absorbEvent(ev: any) {
    switch (ev.type) {
      case 'agent_start':
        sawAgentStart = true;
        promptAccepted = true;
        break;
      case 'message_end':
      case 'turn_end': {
        const message = ev.message;
        if (message?.role !== 'assistant') break;
        // 最终 assistant 文本/停止原因随最后一条 assistant 消息走（口径同 parsePiJson：非空才覆盖）
        const blocks: any[] = Array.isArray(message.content) ? message.content : [];
        const t = blocks.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n').trim();
        if (t) text = t;
        if (typeof message.stopReason === 'string') {
          stopReason = message.stopReason;
          finalErrorMessage = typeof message.errorMessage === 'string' ? message.errorMessage : undefined;
        }
        if (ev.type !== 'turn_end') break;
        // 用量只在 turn_end 累计（同轮 message_end 同数，双计＝翻倍——口径同 turnUsageOf/parsePiJson）
        const turn = turnUsageOf(ev);
        if (turn) {
          usage = { input: usage.input + turn.input, output: usage.output + turn.output };
          const u = message.usage ?? {};
          cacheRead += Number(u.cacheRead ?? 0) || 0;
          cacheWrite += Number(u.cacheWrite ?? 0) || 0;
          // 预算保险丝（口径同 runner.ts）：一到上限立即终止——超限量最多在途的那一轮
          if (budget && (usage.input + usage.output) > budget.cap) {
            const spent = usage.input + usage.output;
            outcome = Object.assign(new Error(`预算耗尽：这次调用已用 ${spent} credits，超过上限 ${budget.cap}，已终止`), {
              code: 'BUDGET_EXCEEDED', usage: { input: usage.input, output: usage.output },
            });
            writeRaw({ type: 'abort' }); // 先发打断再杀，同任务书「abort + kill」
            try { child?.kill(); } catch { /* 已死不碍事 */ }
            signalStopped();
          }
        }
        break;
      }
      case 'agent_settled':
        // 完成只认这里：agent_end 之后 Pi 还可能自动重试/压缩恢复/跑转向与后续轮
        agentSettled = true;
        promptAccepted = false;
        if (ev.aborted === true) settledAborted = true;
        signalStopped();
        void finalize();
        break;
      default:
        break;
    }
  }

  /** 让运行停下来：先发 Pi `abort`（它的应答要等会话回 idle 才来——等的是「停下来」这个事实），
   *  宽限 graceMs 内没停就杀进程，然后等进程真正退干净。 */
  async function stopRun(graceMs: number) {
    if (finished || exitInfo || !child || child.exitCode !== null) return;
    void request({ type: 'abort' }, graceMs + 10_000);
    const stopped = await Promise.race([stoppedSignal(), sleep(graceMs).then(() => false)]);
    if (!stopped && !exitInfo && child.exitCode === null && !finished) {
      try { child.kill(); } catch { /* 已死不碍事 */ }
    }
    await Promise.race([exited, sleep(graceMs + 5_000)]);
  }

  // —— 子进程接线 ——

  function wireChild() {
    const c = child!;
    c.stdin?.on('error', () => { }); // kill 后再写（预算保险丝的 abort）不许 EPIPE 变成未处理的 rejection
    c.stdout!.setEncoding('utf8');
    c.stdout!.on('data', (chunk: string) => {
      pendingOut += chunk;
      for (let nl = pendingOut.indexOf('\n'); nl !== -1; nl = pendingOut.indexOf('\n')) {
        const line = pendingOut.slice(0, nl).replace(/\r$/, '');
        pendingOut = pendingOut.slice(nl + 1);
        handleLine(line);
      }
    });
    c.stderr!.setEncoding('utf8');
    c.stderr!.on('data', (chunk: string) => { stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_BYTES); });
    c.on('close', (code) => {
      exitInfo = { exitCode: code ?? null };
      exitResolve?.(code ?? null);
      if (pendingOut.trim()) { handleLine(pendingOut.replace(/\r$/, '')); pendingOut = ''; } // 残行兜底
      signalStopped();
      flushPending();
      if (!finished && !outcome && !abortRequested && !agentSettled) {
        // 没等到 agent_settled 就退了（崩溃/外部杀）：按执行失败收——同 runPi 的 catch 语义，脱敏截断
        const detail = (stderrTail || `(exit ${code ?? 'null'})`).replaceAll(key, '[REDACTED]').slice(0, 500);
        outcome = Object.assign(new Error(`Pi 执行失败：${detail}`), {});
      }
      void finalize();
    });
    c.on('error', (err) => {
      if (finished || outcome) return;
      outcome = wrapSetupError(err);
      signalStopped();
      flushPending();
      void finalize();
    });
  }

  function wrapSetupError(err: unknown): Error {
    const e = err as (Error & { code?: string; pid?: number; stderr?: string; stdout?: string });
    if (e?.code === 'PI_CONFIG') return e as Error; // 人话配置错原样（retry.ts 不重试）
    const detail = String(e?.stderr || e?.stdout || e?.message || '').replaceAll(key, '[REDACTED]').slice(0, 500);
    return Object.assign(new Error(`Pi 执行失败：${detail}`), {
      // CLI 没装也是配置问题（spawnVector 同步炸，没有 pid 可看）——同 runPi 的口径
      ...(e?.pid === undefined && /^(Pi CLI|DeepSeek Harness) 未安装/.test(String(e?.message)) ? { code: 'PI_CONFIG' } : {}),
    });
  }

  // —— 主流程（不许同步 throw：配置错也走 done 拒绝，调用方统一 await） ——

  async function run() {
    try {
      // planningOnly（建线支柱）与 attachFiles 不支持：建线走一次性 runPi；RPC 模式本身拒绝 @file 参数
      if (opts.planningOnly) throw configError('RPC 会话不支持 planningOnly——建线支柱走一次性 runPi');
      if (opts.attachFiles?.length) throw configError('RPC 会话不接受 attachFiles——Pi RPC 模式拒绝 @file 参数，大 prompt 走 stdin 不受限');
      // 供应商只来自项目 hardesk.json：解析/绑定/钥匙/思考档位全套与 runPi 同口径，错都打 PI_CONFIG（重试判定不重试）
      const { providers } = readProjectHarnessConfig(opts.repoRoot ?? opts.cwd, 'pi');
      const model = opts.profile.modelRef;
      if (Object.keys(providers).length === 0) {
        throw configError('本项目还没有配任何模型供应商——到项目设置的「模型」分区配一个（名字、API 地址、模型列表、钥匙）');
      }
      const matches = Object.entries(providers).filter(([, pc]) => pc.models.includes(model));
      if (matches.length === 0) {
        throw configError(`模型「${model}」不在本项目任何供应商的模型列表里——到项目设置的「模型」分区把它加进对应供应商，或把这张卡／节点换成列表里的模型`);
      }
      if (matches.length > 1) {
        throw configError(`模型「${model}」同时配置在多个供应商：${matches.map(([name]) => name).join('、')}——每个模型只能属于一家供应商`);
      }
      const [provider, pc] = matches[0];
      key = resolveProviderKey(pc.apiKeyEnv) ?? '';
      if (!key) throw configError(`供应商「${provider}」还没有 API Key——到项目设置的「模型」分区给它填上`);
      const thinking = opts.profile.thinking;
      if (thinking !== undefined && !isThinkingLevel(thinking)) throw configError(`思考档位「${String(thinking)}」无效`);
      const declared = pc.thinking?.[model] ?? null;
      if (thinking !== undefined && declared && !(declared as readonly string[]).includes(thinking)) {
        throw configError(`模型「${model}」的思考档位只认 ${declared.join('、')}，收到「${thinking}」`);
      }
      // 运行上限里的预算（limits.maxCredits）：跑的过程中按 turn_end 累计用量，一到上限就终止
      const cap = opts.profile.limits?.maxCredits;
      budget = cap !== undefined ? { cap } : undefined;
      // 模型参数透传（model.params，取超集）：Pi 的 models.json 认 samplingParams（OpenAI 兼容接口才生效）；
      // anthropic-messages 接口不认，照实说明、不拦（口径同 runPi）
      const params = opts.profile.params;
      const paramKeys = params ? Object.keys(params) : [];
      const anthropicApi = pc.baseURL.includes('/anthropic');
      const piModel: Record<string, unknown> = { id: model };
      if (paramKeys.length) {
        if (anthropicApi) notices.push(`当前执行器不透传模型参数（Pi 只在 OpenAI 兼容接口上认 samplingParams）：${paramKeys.join('、')}`);
        else piModel.samplingParams = params;
      }
      if (thinking !== undefined) {
        piModel.reasoning = true;
        piModel.thinkingLevelMap = thinkingLevelMap((declared ?? null) as ThinkingLevel[] | null);
      }

      // CLI 参数：prompt 不上 argv（走 stdin 的 prompt 命令）；工具/MCP/技能与硬化 flag 同 runPi
      const useMcp = opts.mcp && opts.mcp.tools.length > 0;
      const args = ['--mode', 'rpc', '--provider', provider, '--model', model];
      if (thinking !== undefined) args.push('--thinking', thinking);
      const tools = opts.tools;
      const list = tools !== undefined && tools.length > 0 ? [...tools, ...(useMcp ? opts.mcp!.tools.map(t => t.name) : [])] : null;
      if (list) args.push('--tools', list.join(','));
      else if (useMcp) args.push('--no-builtin-tools'); // 只有 MCP：内建全关，扩展工具留着
      else if (opts.bare || (tools !== undefined && tools.length === 0)) args.push('--no-tools');
      if (useMcp) args.push('--no-approve', '--no-context-files', '--extension', fileURLToPath(new URL('./pi-mcp-extension.ts', import.meta.url)));
      for (const dir of opts.skillDirs ?? []) args.push('--skill', dir);
      // 无人值守硬化（同 runPi）：免启动期网络探测/扩展/MCP/技能/模板/主题发现、免 session 落盘
      args.push('--offline', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-session');

      // 每次会话独享 Pi 配置，互不覆盖，也不读写用户桌面的 models.json/auth.json（同 runPi）
      piDir = mkdtempSync(path.join(os.tmpdir(), 'hardesk-pi-'));
      const anthropic = anthropicApi;
      const models = { providers: { [provider]: {
        baseUrl: anthropic ? pc.baseURL : normalizeOpenAIBaseURL(pc.baseURL),
        api: anthropic ? 'anthropic-messages' : 'openai-completions',
        apiKey: `$${pc.apiKeyEnv}`,
        models: [piModel],
      } } };
      writeFileSync(path.join(piDir, 'models.json'), JSON.stringify(models), 'utf8');
      const env = { ...projectChildEnv(), [pc.apiKeyEnv]: key, PI_CODING_AGENT_DIR: piDir };
      delete env.HARDESK_PI_MCP_MANIFEST;
      if (useMcp && opts.mcp) {
        bridge = await startPiMcpBridge(opts.mcp);
        const manifest = path.join(piDir, 'hardesk-mcp.json');
        writeFileSync(manifest, JSON.stringify(bridge.manifest), { mode: 0o600, flag: 'wx' });
        env.HARDESK_PI_MCP_MANIFEST = manifest;
        delete env.HARDESK_CREDENTIALS;
      }
      const vec = spawnVector('pi', args);
      child = spawn(vec.cmd, vec.args, { cwd: opts.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      wireChild();
    } catch (err) {
      cleanup();
      outcome = wrapSetupError(err);
      complete();
      return;
    }

    // 发 prompt（JSON 记录走 stdin）：response 只是受理回执（started/queued/handled），完成仍等 agent_settled
    const promptResp = await request({ type: 'prompt', message: prompt });
    if (finished) return; // 进程先退了：close 那边已按崩溃/打断收口
    if (outcome || promptResp?.success !== true) {
      // 受理被拒＝配置问题（PI_CONFIG）；崩溃的结局已在 close 那边落好，不覆盖
      if (!outcome) {
        const detail = String(promptResp?.error ?? '').replaceAll(key, '[REDACTED]').slice(0, 300);
        outcome = Object.assign(new Error(`Pi 拒绝 prompt${detail ? `：${detail}` : ''}`), { code: 'PI_CONFIG' });
      }
      void finalize();
      return;
    }
    promptAccepted = promptResp?.data?.disposition !== 'handled';
    if (!promptAccepted) {
      // 「handled」＝输入处理器吃掉了 prompt、没有 run（docs/rpc.md）：硬化配置下不该发生——
      // 稍等扩展自己起 run 的可能（agent_start），等不到就按无输出收，不让 done 干等超时
      setTimeout(() => {
        if (!finished && !outcome && !sawAgentStart && !agentSettled && !exitInfo) {
          outcome = Object.assign(new Error(`Pi JSON 事件流无 assistant 文本输出（事件 ${eventCount} 条，最后事件: ${lastEventType ?? '未知'}）`), {
            code: 'PI_NO_ASSISTANT_TEXT',
          });
          void finalize();
        }
      }, HANDLED_IDLE_MS);
    }
  }

  // 整体超时（同 runPi 缺省 10 分钟）：到点先 abort，宽限内没停就杀；close 后 complete 按 ETIMEDOUT 拒绝
  const timeoutMs = opts.timeoutMs ?? RUN_TIMEOUT_MS;
  timeoutTimer = setTimeout(() => {
    if (finished || outcome || finalizeStarted) return;
    outcome = Object.assign(new Error(`Pi 超时（${Math.round(timeoutMs / 60_000)} 分钟）被终止`), { code: 'ETIMEDOUT' });
    void stopRun(CLOSE_GRACE_MS);
  }, timeoutMs);
  timeoutTimer.unref?.(); // 收口后不再占事件循环（测试进程不许被它吊住）

  const steer = async (message: string): Promise<'queued' | 'handled' | 'rejected'> => {
    if (finished || !promptAccepted || exitInfo) return 'rejected'; // 只在跑的时候有效；不 throw
    const resp = await request({ type: 'steer', message }, STEER_TIMEOUT_MS);
    const d = resp?.data?.disposition;
    return resp?.success === true && (d === 'queued' || d === 'handled') ? d : 'rejected';
  };

  const abort = async (graceMs = 3_000) => {
    abortRequested = true;
    // 已停/已在收尾/进程已退/根本没起来：无事可做，运行已停
    if (finished || exitInfo || !child || child.exitCode !== null) return;
    await stopRun(graceMs);
  };

  const running = () => !finished && !agentSettled && !exitInfo && promptAccepted;

  void run();
  return { done, steer, abort, running };
}

/** 便利跑法：不消费事件、跑完拿结果——形状与 runHarness 的 RunResult 一致（text/usage/spawn/notices）。 */
export async function runPiSession(opts: RunOpts, prompt: string): Promise<RunResult> {
  const r = await startPiSession(opts, prompt).done;
  return {
    text: r.text,
    usage: { input: r.usage.input, output: r.usage.output },
    ...(r.spawn ? { spawn: r.spawn } : {}),
    ...(r.notices?.length ? { notices: r.notices } : {}),
  };
}

function configError(message: string): Error {
  return Object.assign(new Error(message), { code: 'PI_CONFIG' });
}

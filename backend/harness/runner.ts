// harness 统一运行器（Slice 7）：按 profile.harness 路由到正确的 CLI 工具。
// 每个 harness 的 CLI 参数构建+输出解析都在这里——adapter 文件只声明 spec。
// 供应商只来自项目 hardesk.json：没有内置缺省，模型不在任何供应商的列表里就报错并指路。
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import type { HarnessProfileSpec } from './prompts.js';
import type { McpRun } from '../mcp.js';
import { isProtectedChildEnv, projectChildEnv } from '../child-env.js';
import { startPiMcpBridge } from './pi-mcp-bridge.js';
import { HARNESS_SPECS, harnessBinary, isNodeScriptBinary, readProjectHarnessConfig, normalizeOpenAIBaseURL } from './registry.js';
import { isThinkingLevel, thinkingLevelMap, type ThinkingLevel } from '../thinking.js';

/** spawn 向量：JS 入口包用 node 直跑（Windows execFile 禁 .cmd），否则原样 execFile（导出＝RPC 会话驱动复用） */
export function spawnVector(harnessName: 'pi' | 'dsh', args: string[]): { cmd: string; args: string[] } {
  const spec = HARNESS_SPECS[harnessName];
  const bin = harnessBinary(spec);
  if (!bin) throw new Error(harnessName === 'pi' ? 'Pi CLI 未安装——npm install @earendil-works/pi-coding-agent' : 'DeepSeek Harness 未安装——npm install @deepseek-ai/dsh');
  return isNodeScriptBinary(spec) ? { cmd: process.execPath, args: [bin, ...args] } : { cmd: bin, args };
}
import { resolveKey } from '../credentials.js';

export const RUN_TIMEOUT_MS = 10 * 60_000; // 10 分钟（导出＝RPC 会话驱动共用同一缺省）

/** 供应商真钥按引用解析（导出＝RPC 会话驱动复用同一套安全检查） */
export function resolveProviderKey(apiKeyEnv: string): string | undefined {
  // Native environment lookup truncates at NUL; malformed names must fail before lookup.
  if (typeof apiKeyEnv !== 'string' || !apiKeyEnv || apiKeyEnv.includes('\0') || apiKeyEnv.includes('=')) {
    throw new Error('供应商 apiKeyEnv 环境变量名无效');
  }
  // Even a fixed child key name must not relay a backend secret.
  if (isProtectedChildEnv(apiKeyEnv)) throw new Error('供应商 apiKeyEnv 不得引用后端保留环境变量');
  return resolveKey(apiKeyEnv);
}

/** 进程跑完的结果。killed＝被我们终止（超时）；aborted＝被输出监听器终止（预算耗尽，见 execWatched） */
interface ExecResult { stdout: string; stderr: string; pid: number; exitCode: number | null; durationMs: number; killed: boolean; aborted: boolean }
function execTracked(cmd: string, args: string[], opts: { cwd?: string; timeout?: number; maxBuffer?: number; env?: NodeJS.ProcessEnv }, input?: string): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    let child: ChildProcess;
    try {
      // windowsHide：无头（2026-12-23）。Hardesk 自己没有控制台时（后台启动、桌面壳拉起），不带它的子进程会各开一个可见的控制台窗口；
      // 带上之后子进程挂在一个没有窗口的控制台上，Pi 再拉起来的命令都继承它，整棵树无窗。
      child = execFile(cmd, args, { ...opts, windowsHide: true }, (err, stdout, stderr) => {
        const durationMs = Date.now() - t0;
        const meta = { pid: child?.pid ?? 0, exitCode: child?.exitCode ?? (err ? 1 : 0), durationMs, killed: (err as any)?.killed ?? false, aborted: false };
        if (err) reject(Object.assign(err, { stdout, stderr, ...meta }));
        else resolve({ stdout, stderr, ...meta });
      });
      // 防 stdin 僵尸唯一正解=显式关管道：execFile 的类型定义不认 stdio 选项
      // （2026-11-16 血训：加 stdio:['ignore',...] 运行时无害但砸 TS 过载→typecheck 红→三单自检连环挂；
      // 运行时真正生效的修复一直是这行 end()——子 CLI 想交互问询=EOF 秒退留尸，不挂满超时窗）
      if (input === undefined) child.stdin?.end();
      else {
        // Pi can exit before consuming the prompt; let execFile report that exit, not an unhandled EPIPE.
        child.stdin?.on('error', () => {});
        child.stdin?.end(input);
      }
    } catch (err) {
      reject(err);
    }
  });
}

type ExecOpts = { cwd?: string; timeout: number; maxBuffer: number; env: NodeJS.ProcessEnv };

/** 边收输出边盯着的跑法（预算保险丝用；导出＝回归测试缝）：stdout 每凑齐一行交给 watch，watch 回 'abort' 就终止进程。
 *  结果与失败时的元数据同 execTracked，只是 aborted 另记；超时、输出超量、退出码非零同样按失败拒绝。
 *  stdin 一律直接关（只有不带预算的调用才走 prompt 进 stdin 的那条路）。 */
export function execWatched(cmd: string, args: string[], opts: ExecOpts, watch: (line: string) => 'continue' | 'abort'): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    let child: ChildProcess;
    try {
      child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      reject(err);
      return;
    }
    const meta = () => ({ pid: child.pid ?? 0, exitCode: child.exitCode, durationMs: Date.now() - t0 });
    let out = '';
    let errOut = '';
    let outBytes = 0;
    let errBytes = 0;
    let pending = ''; // 最后一条没换行的半行：凑齐再看
    let why: 'abort' | 'timeout' | 'overflow' | null = null;
    let done = false;
    const stop = (reason: 'abort' | 'timeout' | 'overflow') => { if (!why) why = reason; child.kill(); };
    const timer = setTimeout(() => stop('timeout'), opts.timeout);
    child.stdout!.setEncoding('utf8');
    child.stderr!.setEncoding('utf8');
    child.stdout!.on('data', (chunk: string) => {
      outBytes += Buffer.byteLength(chunk);
      if (outBytes > opts.maxBuffer) { stop('overflow'); return; }
      out += chunk;
      if (why === 'abort') return;
      pending += chunk;
      for (let nl = pending.indexOf('\n'); nl !== -1; nl = pending.indexOf('\n')) {
        const line = pending.slice(0, nl).replace(/\r$/, '');
        pending = pending.slice(nl + 1);
        let verdict: 'continue' | 'abort' = 'continue';
        try { verdict = watch(line); } catch { /* 监听器自己出错不打断这次调用 */ }
        if (verdict === 'abort') { stop('abort'); return; }
      }
    });
    child.stderr!.on('data', (chunk: string) => {
      errBytes += Buffer.byteLength(chunk);
      if (errBytes > opts.maxBuffer) { stop('overflow'); return; }
      errOut += chunk;
    });
    child.on('error', (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(Object.assign(err, meta()));
    });
    child.on('close', () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const m = meta();
      if (child.exitCode === 0 && !why) resolve({ stdout: out, stderr: errOut, ...m, killed: false, aborted: false });
      else reject(Object.assign(new Error(`${cmd} 没有正常退出（${why ?? `exit ${child.exitCode}`}）`), {
        stdout: out, stderr: errOut, ...m, killed: why === 'timeout' || why === 'overflow', aborted: why === 'abort',
        ...(why === 'overflow' ? { code: 'ENOBUFS' } : {}),
      }));
    });
    child.stdin!.on('error', () => {});
    child.stdin!.end();
  });
}

export interface RunOpts {
  cwd: string;
  repoRoot?: string;
  timeoutMs?: number;
  profile: HarnessProfileSpec;
  bare?: boolean;
  attachFiles?: string[];
  mcp?: McpRun;
  /** 允许的内置工具（执行器自己的工具名）：缺省＝执行器内建工具全开；[]＝不带工具；给了清单＝白名单。
   *  手搭管线的 Agent 节点按 Agent 的行为档预设＋逐工具开关算出来（effectiveBuiltinTools），再换成执行器的名字。 */
  tools?: string[];
  /** 技能目录（Pi 公开 CLI 的 --skill）：Agent 挂的「技能池」方式的技能，交给执行器按需取用 */
  skillDirs?: string[];
  planningOnly?: boolean; // Pi only: prompt on stdin, no tools, project context, or persistent session.
}

export interface RunResult {
  text: string;
  usage: { input: number; output: number };
  spawn?: { pid: number; exitCode: number | null; durationMs: number };
  /** 执行器照实说明的事（如「这个执行器不透传模型参数：temperature」）——引擎记进任务事件，给人看 */
  notices?: string[];
}

/** 按 profile.harness 路由到正确的 CLI 并执行 */
export async function runHarness(opts: RunOpts, prompt: string): Promise<RunResult> {
  const harness = opts.profile.harness ?? 'pi';
  if (opts.planningOnly && (harness !== 'pi' || (opts.tools !== undefined && opts.tools.length > 0) ||
    opts.mcp !== undefined || opts.attachFiles !== undefined)) {
    throw new Error('planningOnly 仅支持 Pi，tools 须为 none 或省略，不接受 mcp 或 attachFiles');
  }
  if (harness === 'pi') return runPi(opts, prompt);
  if (harness === 'dsh') return runDeepSeek(opts, prompt);
  throw new Error(`未知 harness「${harness}」——可用：pi, dsh`);
}

// —— Pi Coding Agent ———

const PLANNING_KEY_ENV = 'HARDESK_PI_PLANNING_KEY';
const PLANNING_SYSTEM_ENV = /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|NODE_USE_ENV_PROXY)$/i;

function planningPiEnv(piDir: string, key: string): NodeJS.ProcessEnv {
  // Use a fixed key reference so a configured apiKeyEnv cannot set a child runtime option.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => PLANNING_SYSTEM_ENV.test(name)));
  return { ...env, [PLANNING_KEY_ENV]: key, PI_CODING_AGENT_DIR: piDir };
}

async function runPi(opts: RunOpts, prompt: string): Promise<RunResult> {
  // 裸角色在临时目录运行，provider 始终取目标仓，不从子进程 cwd 猜。
  // 供应商只有一处：项目 hardesk.json 的 harnesses.pi.providers——卡、节点、AR 三支柱都按模型名在这里找；
  // 没有内置缺省，找不到就报错并指路（不留静默兜底）。
  const { providers } = readProjectHarnessConfig(opts.repoRoot ?? opts.cwd, 'pi');
  const model = opts.profile.modelRef;
  // 绑定/凭据/档位这类配置错误重试没用：打上 PI_CONFIG，重试判定（retry.ts）据此不重试
  const configError = (message: string) => Object.assign(new Error(message), { code: 'PI_CONFIG' });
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
  const key = resolveProviderKey(pc.apiKeyEnv);
  if (!key) throw configError(`供应商「${provider}」还没有 API Key——到项目设置的「模型」分区给它填上`);
  // 思考档位（2026-12-13）：Agent 自己选的；模型声明了档位就必须在其中。
  const thinking = opts.profile.thinking;
  if (thinking !== undefined && !isThinkingLevel(thinking)) throw configError(`思考档位「${String(thinking)}」无效`);
  const declared = pc.thinking?.[model] ?? null;
  if (thinking !== undefined && declared && !(declared as readonly string[]).includes(thinking)) {
    throw configError(`模型「${model}」的思考档位只认 ${declared.join('、')}，收到「${thinking}」`);
  }
  // 运行上限里的预算（limits.maxCredits）：跑的过程中累计用量，一到上限就终止。只在常规调用上生效——
  // 建线（planningOnly）的支柱上没有这一项。单位与成本页同口径（Pi 直连 1 token＝1 credit）。
  const cap = opts.profile.limits?.maxCredits;
  const budget = cap !== undefined && !opts.planningOnly ? { cap, usage: { input: 0, output: 0 } } : undefined;
  const notices: string[] = [];
  const piModel: Record<string, unknown> = { id: model };
  // 模型参数透传（model.params，取超集）：Pi 的 models.json 认 samplingParams（开放键值，OpenAI 兼容接口才生效——
  // 见 Pi 文档 models.md「Configure sampling」）。供应商是 anthropic-messages 接口时 Pi 不认，照实说明、不拦。
  const params = opts.profile.params;
  const paramKeys = params ? Object.keys(params) : [];
  const anthropicApi = pc.baseURL.includes('/anthropic');
  if (paramKeys.length && !opts.planningOnly) {
    if (anthropicApi) notices.push(`当前执行器不透传模型参数（Pi 只在 OpenAI 兼容接口上认 samplingParams）：${paramKeys.join('、')}`);
    else piModel.samplingParams = params;
  }
  if (thinking !== undefined) {
    // 选了档位才告诉 Pi 这个模型会思考：Pi 才会把档位翻成供应商的参数（OpenAI 兼容接口即 reasoning_effort）。
    // 不配映射时 Pi 最高只发到 high、max 会被压掉，所以按声明（没声明就全档位）给它一张 1:1 的映射表。
    piModel.reasoning = true;
    piModel.thinkingLevelMap = thinkingLevelMap((declared ?? null) as ThinkingLevel[] | null);
  }

  // 大 prompt 落附件（2026-11-16 血训三案·双实现分叉补齐）：Windows CreateProcess
  // 命令行硬上限 32,767 字符——评审 prompt 带全量 diff（实测 38KB/90KB）直接砸 spawn
  // 同步炸（pid=null/空 stderr 留尸），review 三连挂升级。pi.ts 早有此机制，分叉时没带。
  const ARGV_SAFE_LIMIT = 20_000;
  let finalPrompt = prompt;
  let attachFile: string | undefined;
  if (!opts.planningOnly && prompt.length > ARGV_SAFE_LIMIT) {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'hardesk-prompt-'));
    attachFile = path.join(dir, 'prompt.md');
    writeFileSync(attachFile, prompt, 'utf8');
    finalPrompt = '完整任务说明在附件 prompt.md 里，严格按附件内容执行并输出。';
  }
  // Using stdin avoids CLI interpretation of @file/options and handles long prompts on Windows.
  const args = opts.planningOnly ? ['-p'] : ['-p', finalPrompt];
  // JSON 输出（解析 usage）
  args.push('--mode', 'json');
  args.push('--provider', provider, '--model', model);
  if (thinking !== undefined) args.push('--thinking', thinking);
  // 附加文件（含超限 prompt 落的附件）
  if (attachFile) args.push(`@${attachFile}`);
  if (opts.attachFiles) {
    for (const f of opts.attachFiles) args.push(`@${f}`);
  }
  const useMcp = opts.mcp && opts.mcp.tools.length > 0;
  // 工具（Pi 公开 CLI）：tools 缺省＝内建工具全开；[]＝不带工具；清单＝--tools 白名单（Pi 的工具名）。
  // 挂 MCP 时靠 Pi 的扩展机制（自带的 pi-mcp-extension 把 Hardesk 核准的工具注册成扩展工具）。两条真 Pi 实测（2026-12-21）：
  //   ① --no-tools 连扩展注册的工具一起关——带 MCP 时内建全关要用 --no-builtin-tools；
  //   ② --tools 白名单只自动保留「原生」MCP 工具（mcp__ 前缀），扩展注册的照滤——内建与 MCP 并存时，
  //      把这次放行的 MCP 工具名一并写进白名单。
  if (opts.planningOnly) {
    args.push('--no-tools', '--no-context-files', '--no-approve');
  } else {
    const tools = opts.tools;
    const list = tools !== undefined && tools.length > 0 ? [...tools, ...(useMcp ? opts.mcp!.tools.map(t => t.name) : [])] : null;
    if (list) args.push('--tools', list.join(','));
    else if (useMcp) args.push('--no-builtin-tools'); // 只有 MCP：内建全关（tools 省略＝老调用点，同样是只要 MCP），扩展工具留着
    else if (opts.bare || (tools !== undefined && tools.length === 0)) args.push('--no-tools');
    if (useMcp) args.push('--no-approve', '--no-context-files', '--extension', fileURLToPath(new URL('./pi-mcp-extension.ts', import.meta.url)));
    // 技能池（skills[].mode=auto）：技能目录交给 Pi 的 --skill，用到时再取正文（钉住的仍全文进系统提示词）
    for (const dir of opts.skillDirs ?? []) args.push('--skill', dir);
  }
  // 无人值守硬化（2026-11-13 血训：pi 无 --cwd 参数——传了会在 stdin 等交互确认，挂满超时窗零产出；
  // 工作目录已由 execTracked 的 opts.cwd 传递。七 flag 与 pi.ts 血泪集对齐）：
  // 免启动期网络探测/扩展/MCP/技能/模板/主题发现、免 session 落盘——全是已知挂死源或无人值守不需要的东西。
  args.push('--offline', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-session');

  let r: ExecResult;
  let piDir: string | undefined;
  let bridge: Awaited<ReturnType<typeof startPiMcpBridge>> | undefined;
  try {
    // 每次调用独享 Pi 配置，互不覆盖，也不读写用户桌面的 models.json/auth.json。
    piDir = mkdtempSync(path.join(os.tmpdir(), 'hardesk-pi-'));
    const anthropic = anthropicApi;
    const models = { providers: { [provider]: {
      baseUrl: anthropic ? pc.baseURL : normalizeOpenAIBaseURL(pc.baseURL),
      api: anthropic ? 'anthropic-messages' : 'openai-completions',
      apiKey: `$${opts.planningOnly ? PLANNING_KEY_ENV : pc.apiKeyEnv}`,
      models: [piModel],
    } } };
    writeFileSync(path.join(piDir, 'models.json'), JSON.stringify(models), 'utf8');
    const env = opts.planningOnly ? planningPiEnv(piDir, key)
      : { ...projectChildEnv(), [pc.apiKeyEnv]: key, PI_CODING_AGENT_DIR: piDir };
    delete env.HARDESK_PI_MCP_MANIFEST;
    if (useMcp && opts.mcp) {
      bridge = await startPiMcpBridge(opts.mcp);
      const manifest = path.join(piDir, 'hardesk-mcp.json');
      writeFileSync(manifest, JSON.stringify(bridge.manifest), { mode: 0o600, flag: 'wx' });
      env.HARDESK_PI_MCP_MANIFEST = manifest;
      delete env.HARDESK_CREDENTIALS;
    }
    const vec = spawnVector('pi', args);
    const exec: ExecOpts = { cwd: opts.cwd, timeout: opts.timeoutMs ?? RUN_TIMEOUT_MS, maxBuffer: 20 * 1024 * 1024, env };
    if (budget) {
      // 预算保险丝：每凑齐一行就看是不是带用量的 turn_end，累计超过上限立即终止（超限量最多在途的那一轮）
      r = await execWatched(vec.cmd, vec.args, exec, (line) => {
        const turn = turnUsageOf(parseEventLine(line));
        if (!turn) return 'continue';
        budget.usage.input += turn.input;
        budget.usage.output += turn.output;
        // Pi 直连 1 token = 1 credit（旧的 zcode 加成倍率随 zcode 轨一起删除，所有执行器 1:1）
        return (budget.usage.input + budget.usage.output) > budget.cap ? 'abort' : 'continue';
      });
    } else {
      r = await execTracked(vec.cmd, vec.args, exec, opts.planningOnly ? prompt : undefined);
    }
  } catch (err) {
    const e = err as ExecResult & Error;
    if (budget && e.aborted) {
      // 预算耗尽不是瞬态故障：带上已经花掉的用量（台账照记）与留尸元数据，重试判定不重试
      const spent = budget.usage.input + budget.usage.output;
      throw Object.assign(new Error(`预算耗尽：这次调用已用 ${spent} credits，超过上限 ${budget.cap}，已终止`), {
        code: 'BUDGET_EXCEEDED', usage: { ...budget.usage }, spawn: { pid: e.pid, exitCode: null, durationMs: e.durationMs },
      });
    }
    if (e.killed) {
      throw Object.assign(new Error(`Pi 超时（${Math.round((opts.timeoutMs ?? RUN_TIMEOUT_MS) / 60_000)} 分钟）被终止`), {
        code: 'ETIMEDOUT', spawn: { pid: e.pid, exitCode: null, durationMs: e.durationMs },
      });
    }
    // 同步炸（无 pid/无 stderr）时把 err.message 本身带上——「Pi 执行失败：」后面不再永远空白
    const detail = opts.planningOnly ? planningFailureDetail(e.stderr || e.message, key) || '规划执行器未正常退出'
      : useMcp ? 'MCP 规划执行器未正常退出' : (e.stderr || e.stdout || e.message || '').replaceAll(key, '[REDACTED]').slice(0, 500);
    throw Object.assign(new Error(`Pi 执行失败：${detail}`), {
      spawn: { pid: e.pid, exitCode: e.exitCode ?? 1, durationMs: e.durationMs },
      // CLI 没装也是配置问题（spawnVector 在 try 里同步炸，没有 pid 可看）
      ...(e.pid === undefined && /^(Pi CLI|DeepSeek Harness) 未安装/.test(e.message) ? { code: 'PI_CONFIG' } : {}),
    });
  } finally {
    bridge?.close();
    for (const dir of [piDir, attachFile && path.dirname(attachFile)]) {
      if (!dir) continue;
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* 临时目录清理失败不阻塞 */ }
    }
  }
  // 解析在 try 外：parsePiJson 的判定性失败（stopReason error/aborted、事件流无 assistant 文本）
  // 必须原样冒泡——上面的 catch 会把它重包成「Pi 执行失败：」并弄丢 spawn 留尸元数据。
  if (opts.planningOnly) return parsePlanningPiJson(r, key);
  return { ...parsePiJson(r.stdout.replaceAll(key, '[REDACTED]'), r.durationMs, r.pid, useMcp), ...(notices.length ? { notices } : {}) };
}

// Never forward free-form diagnostics: these can echo the prompt, keys, or proxy credentials.
function planningFailureDetail(raw: unknown, key: string): string | undefined {
  if (typeof raw !== 'string') return;
  const safe = raw.replaceAll(key, '[REDACTED]').slice(0, 2048);
  const http = /\b(?:HTTP(?:\/\d(?:\.\d)?)?\s+|status(?:\s+code)?[:=]?\s*)([45]\d{2})\b/i.exec(safe)?.[1]
    ?? /^\s*([45]\d{2})\b/.exec(safe)?.[1];
  return http ? `HTTP ${http}`
    : /\b(?:ENOENT|EACCES|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ERR_CHILD_PROCESS_STDIO_MAXBUFFER)\b/.exec(safe)?.[0];
}

/** AR accepts only completed assistant output from a no-tool JSONL stream, never raw stdout. */
function parsePlanningPiJson({ stdout, pid, exitCode, durationMs }: ExecResult, key: string): RunResult {
  const meta = { pid, exitCode, durationMs };
  const fail = (code: string, message: string): never => { throw Object.assign(new Error(message), { code, spawn: meta }); };
  const stop = (reason: 'error' | 'aborted' | 'length' | 'unknown', raw?: unknown): never => {
    const detail = planningFailureDetail(raw, key);
    return fail('PI_STOP_REASON', `Pi 模型调用未完成（stopReason=${reason}）${detail ? `：${detail}` : ''}`);
  };
  const invalid = () => fail('PI_INVALID_JSON', 'Pi 规划输出不是有效的 JSON 事件流');
  const unexpectedTool = () => fail('PI_UNEXPECTED_TOOL', 'Pi 规划输出包含意外的工具调用');
  const count = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : 0;
  let final: { stopReason?: unknown; errorMessage?: unknown } | undefined;
  let text = '';
  const usage = { input: 0, output: 0 };
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    let ev: any;
    try { ev = JSON.parse(line); } catch { invalid(); }
    if (!ev || typeof ev.type !== 'string' || !ev.type) invalid();
    if (ev.type === 'agent_settled' && ev.aborted === true) stop('aborted');
    if (ev.type === 'auto_retry_end' && ev.success === false) stop('error', ev.finalError);
    const updateType = ev.assistantMessageEvent?.type;
    if (ev.type.startsWith('tool_execution_') || (typeof updateType === 'string' && updateType.startsWith('toolcall_')) ||
      ev.message?.role === 'toolResult' || (Array.isArray(ev.toolResults) && ev.toolResults.length)) unexpectedTool();
    if (ev.type !== 'message_end' && ev.type !== 'turn_end') continue;
    const message = ev.message;
    if (typeof message?.role !== 'string' || (ev.type === 'turn_end' && message.role !== 'assistant')) invalid();
    if (message.role !== 'assistant') continue;
    if (!Array.isArray(message.content)) invalid();
    const blocks: any[] = message.content;
    if (message.stopReason === 'tool_use' || blocks.some(b => b?.type === 'toolCall')) unexpectedTool();
    final = message;
    text = blocks.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n').trim();
    if (ev.type === 'turn_end') {
      usage.input += count(message.usage?.input ?? message.usage?.inputTokens);
      usage.output += count(message.usage?.output ?? message.usage?.outputTokens);
    }
  }
  const reason = final?.stopReason;
  if (reason === 'error' || reason === 'aborted' || reason === 'length') stop(reason, final?.errorMessage);
  if (final && reason !== 'stop') stop('unknown');
  if (!text) fail('PI_NO_ASSISTANT_TEXT', 'Pi JSON 事件流无 assistant 文本输出');
  return { text: text.replaceAll(key, '[REDACTED]'), usage, spawn: meta };
}

/**
 * 解析常规 Pi/MCP 的 --mode json JSONL 输出（导出=回归测试缝）。
 * 判定性失败直接 throw（角色层 catch 兜住转结构化结果，同执行失败语义）：
 * ① 终态 assistant 消息 stopReason=error/aborted → Pi 模型调用未完成。pi --mode json 恒 exit 0
 *   （print-mode.js 仅 text 模式才把 error/aborted 转 exit 1），不看 stopReason 就是假成功——
 *   provider 挂了评审层还把整坨事件流当模型回复去 JSON.parse，单卡进「施工✅→评审崩」死循环。
 * ② 结构化事件流（带 type 字段的 JSON 事件 ≥1 条）但无 assistant 文本 → 同样不许把整坨 stdout 当回复。
 * 失败错误信息只带 stopReason/provider errorMessage（截 300 字）与事件计数+末事件类型——
 * 禁打印全量事件流/stderr（评审层落 events 会把几 MB NDJSON 灌库）。
 * 保留：非 JSON 输出（模型裸文本/无 type 字段的 JSON）按纯文本兜底——旧语义「留尸可见」不动；
 * 多轮取最终 assistant 文本、usage 只在 turn_end 累计——最终 assistant 选择与计量语义不动。
 */
export function parsePiJson(stdout: string, durationMs = 0, pid = 0, strict = false): RunResult {
  // pi --mode json 输出=NDJSON 事件流（session/agent_start/turn_*/message_end/agent_settled 多行）。
  // 2026-11-13 血训：这里曾按不存在的 type:'assistant' 事件找——全流零匹配，兜底把整坨 stdout 当模型回复，
  // 评审层再 JSON.parse 这坨流=必炸（161 列），评审闸连环崩把单打进「施工✅→评审崩→打回」死循环，且 usage 恒 0 漏计量。
  // 正确形状（与 pi.ts 血泪解析器一致）：message_end/turn_end 事件 + message.role==='assistant'。
  let text = '';
  let usage = { input: 0, output: 0 };
  let sawStructuredEvent = false; // ≥1 条带 type 字段的 JSON 事件=pi 结构化事件流（模型自己输出的 JSON 无 type，不算）
  let eventCount = 0;
  let lastEventType: string | undefined;
  let finalStopReason: string | undefined; // 随最后一条 assistant message_end/turn_end 走（最终 assistant 选取）
  let finalErrorMessage: string | undefined;
  for (const line of stdout.split('\n')) {
    const s = line.trim();
    if (!s.startsWith('{')) continue;
    let ev: any;
    try {
      ev = JSON.parse(s);
    } catch {
      continue; // 跳过非 JSON 行（如多行 JSON 被截断的残行）
    }
    if (ev && typeof ev === 'object') {
      eventCount++;
      if (typeof ev.type === 'string') {
        sawStructuredEvent = true;
        lastEventType = ev.type;
      }
    }
    if ((ev.type === 'message_end' || ev.type === 'turn_end') && ev.message?.role === 'assistant') {
      const blocks: any[] = Array.isArray(ev.message.content) ? ev.message.content : [];
      const t = blocks
        .filter((b: any) => b?.type === 'text' && typeof b.text === 'string')
        .map((b: any) => b.text)
        .join('\n')
        .trim();
      if (t) text = t; // 后轮覆盖前轮：多轮 agentic 取最终 assistant 消息
      // usage 只在 turn_end 累计——同轮 message_end/turn_end 同数，双计=翻倍（读法见 turnUsageOf）
      if (ev.type === 'turn_end') {
        const turn = turnUsageOf(ev)!;
        usage = { input: usage.input + turn.input, output: usage.output + turn.output };
      }
      if (typeof ev.message.stopReason === 'string') {
        finalStopReason = ev.message.stopReason;
        finalErrorMessage = typeof ev.message.errorMessage === 'string' ? ev.message.errorMessage : undefined;
      }
    }
  }
  if (finalStopReason === 'error' || finalStopReason === 'aborted') {
    throw Object.assign(
      new Error(`Pi 模型调用未完成（stopReason=${finalStopReason}）${!strict && finalErrorMessage ? `：${finalErrorMessage.slice(0, 300)}` : ''}`),
      { code: 'PI_STOP_REASON', spawn: { pid, exitCode: 0, durationMs } },
    );
  }
  if ((sawStructuredEvent || strict) && !text) {
    throw Object.assign(
      new Error(`Pi JSON 事件流无 assistant 文本输出（事件 ${eventCount} 条，最后事件: ${lastEventType ?? '未知'}）`),
      { code: 'PI_NO_ASSISTANT_TEXT', spawn: { pid, exitCode: 0, durationMs } },
    );
  }
  if (!text) text = stdout.trim(); // 兜底：非 JSON 输出按纯文本处理（留尸可见）
  return { text, usage, spawn: { pid, exitCode: 0, durationMs } };
}

/** 一行输出解析成 Pi 的事件；不是 JSON 对象＝null */
function parseEventLine(line: string): any {
  const s = line.trim();
  if (!s.startsWith('{')) return null;
  try {
    const ev = JSON.parse(s);
    return ev && typeof ev === 'object' ? ev : null;
  } catch {
    return null; // 非完整 JSON（如多行 JSON 被截断的残行）
  }
}

/** 一条 Pi 事件带的用量：只有 turn_end 的 assistant 消息有（同轮的 message_end 同数，双计=翻倍）；别的事件＝null。
 *  预算保险丝边收边看、与跑完后的最终解析（parsePiJson）共用这一处读法，免得两边算法漂移。 */
export function turnUsageOf(ev: any): { input: number; output: number } | null {
  if (ev?.type !== 'turn_end' || ev.message?.role !== 'assistant') return null;
  const u = ev.message.usage ?? {};
  return { input: Number(u.input ?? u.inputTokens ?? 0), output: Number(u.output ?? u.outputTokens ?? 0) };
}

// —— DeepSeek Harness ———

async function runDeepSeek(opts: RunOpts, prompt: string): Promise<RunResult> {
  // 供应商同样只来自项目 hardesk.json（harnesses.dsh.providers），按模型名找；没有内置缺省。
  // API key 必须通过 env 传（credentials.json 优先，env 兜底——设置页配的 key 真到 CLI）。
  const { providers } = readProjectHarnessConfig(opts.repoRoot ?? opts.cwd, 'dsh');
  const model = opts.profile.modelRef;
  const configError = (message: string) => Object.assign(new Error(message), { code: 'PI_CONFIG' });
  if (Object.keys(providers).length === 0) {
    throw configError('本项目还没有给 DeepSeek Harness 配任何模型供应商——到项目设置的「模型」分区配一个（名字、API 地址、模型列表、钥匙）');
  }
  const matches = Object.entries(providers).filter(([, pc]) => pc.models.includes(model));
  if (matches.length === 0) {
    throw configError(`模型「${model}」不在本项目 DeepSeek Harness 任何供应商的模型列表里——到项目设置的「模型」分区把它加进去，或把这张卡／节点换成列表里的模型`);
  }
  const [providerName, dsConfig] = matches[0];
  const env = projectChildEnv();
  const key = resolveProviderKey(dsConfig.apiKeyEnv);
  if (!key) throw configError(`供应商「${providerName}」还没有 API Key——到项目设置的「模型」分区给它填上`);
  env.DEEPSEEK_API_KEY = key;

  const args: string[] = ['--profile', 'headless', prompt];
  const notices: string[] = [];
  const paramKeys = opts.profile.params ? Object.keys(opts.profile.params) : [];
  if (opts.tools && opts.tools.length > 0) notices.push('当前执行器（dsh）不支持按工具开关：内建工具按 dsh 的缺省');
  else if (opts.tools && opts.tools.length === 0) notices.push('当前执行器（dsh）不支持去掉内建工具：dsh 的缺省工具照开');
  if (paramKeys.length) notices.push(`当前执行器不透传模型参数：${paramKeys.join('、')}`);

  try {
    const vec = spawnVector('dsh', args);
    const r = await execTracked(vec.cmd, vec.args, {
      cwd: opts.cwd,
      timeout: opts.timeoutMs ?? RUN_TIMEOUT_MS,
      maxBuffer: 20 * 1024 * 1024,
      env,
    });
    return {
      text: r.stdout.trim(),
      usage: { input: 0, output: 0 }, // dsh headless 不报告 usage
      spawn: { pid: r.pid, exitCode: r.exitCode, durationMs: r.durationMs },
      ...(notices.length ? { notices } : {}),
    };
  } catch (err) {
    const e = err as ExecResult & Error;
    if (e.killed) {
      throw Object.assign(new Error(`DeepSeek Harness 超时被终止`), {
        code: 'ETIMEDOUT', spawn: { pid: e.pid, exitCode: null, durationMs: e.durationMs },
      });
    }
    throw Object.assign(new Error(`DeepSeek Harness 执行失败：${(e.stderr || e.stdout || '').slice(0, 500)}`), {
      spawn: { pid: e.pid, exitCode: e.exitCode ?? 1, durationMs: e.durationMs },
    });
  }
}


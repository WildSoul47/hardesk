// harness 统一运行器（Slice 7）：按 profile.harness 路由到正确的 CLI 工具。
// 替代旧 pi.ts + zcode.ts（两个都是 spawn zcode.cjs 的假 harness）。
// 每个 harness 的 CLI 参数构建+输出解析都在这里——adapter 文件只声明 spec。
import { execFile, type ChildProcess } from 'node:child_process';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import type { HarnessProfileSpec } from './prompts.js';
import type { McpRun } from '../mcp.js';
import { isProtectedChildEnv, projectChildEnv } from '../child-env.js';
import { startPiMcpBridge } from './pi-mcp-bridge.js';
import { HARNESS_SPECS, harnessBinary, isNodeScriptBinary, resolveHarnessConfig, readProjectHarnessConfig, normalizeOpenAIBaseURL } from './registry.js';
import { isThinkingLevel, thinkingLevelMap, type ThinkingLevel } from '../thinking.js';

/** spawn 向量：JS 入口包用 node 直跑（Windows execFile 禁 .cmd），否则原样 execFile */
function spawnVector(harnessName: 'pi' | 'deepseek-harness', args: string[]): { cmd: string; args: string[] } {
  const spec = HARNESS_SPECS[harnessName];
  const bin = harnessBinary(spec);
  if (!bin) throw new Error(harnessName === 'pi' ? 'Pi CLI 未安装——npm install @earendil-works/pi-coding-agent' : 'DeepSeek Harness 未安装——npm install @deepseek-ai/dsh');
  return isNodeScriptBinary(spec) ? { cmd: process.execPath, args: [bin, ...args] } : { cmd: bin, args };
}
import { resolveKey } from '../credentials.js';

const RUN_TIMEOUT_MS = 10 * 60_000; // 10 分钟

function resolveProviderKey(apiKeyEnv: string): string | undefined {
  // Native environment lookup truncates at NUL; malformed names must fail before lookup.
  if (typeof apiKeyEnv !== 'string' || !apiKeyEnv || apiKeyEnv.includes('\0') || apiKeyEnv.includes('=')) {
    throw new Error('供应商 apiKeyEnv 环境变量名无效');
  }
  // Even a fixed child key name must not relay a backend secret.
  if (isProtectedChildEnv(apiKeyEnv)) throw new Error('供应商 apiKeyEnv 不得引用后端保留环境变量');
  return resolveKey(apiKeyEnv);
}

/** execFile + 捕获子进程 PID/exitCode/durationMs（spawn 元数据取证用） */
interface ExecResult { stdout: string; stderr: string; pid: number; exitCode: number | null; durationMs: number; killed: boolean }
function execTracked(cmd: string, args: string[], opts: { cwd?: string; timeout?: number; maxBuffer?: number; env?: NodeJS.ProcessEnv }, input?: string): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    let child: ChildProcess;
    try {
      child = execFile(cmd, args, opts, (err, stdout, stderr) => {
        const durationMs = Date.now() - t0;
        const meta = { pid: child?.pid ?? 0, exitCode: child?.exitCode ?? (err ? 1 : 0), durationMs, killed: (err as any)?.killed ?? false };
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

export interface RunOpts {
  cwd: string;
  repoRoot?: string;
  timeoutMs?: number;
  profile: HarnessProfileSpec;
  bare?: boolean;
  attachFiles?: string[];
  mcp?: McpRun;
  tools?: 'none' | 'read' | 'write'; // 手搭管线 Agent 节点的工作方式（见 runPi 注释）；缺省=内建工具全开
  planningOnly?: boolean; // Pi only: prompt on stdin, no tools, project context, or persistent session.
  /** 显式供应商（仅 planningOnly）：实例级配置（AR 三支柱）不走项目模型设置——给谁用就是谁，
   *  不按模型名到项目里找，也不借项目的 Key。 */
  provider?: { name: string; baseURL: string; models: string[]; apiKeyEnv: string };
}

export interface RunResult {
  text: string;
  usage: { input: number; output: number };
  spawn?: { pid: number; exitCode: number | null; durationMs: number };
}

/** 按 profile.harness 路由到正确的 CLI 并执行 */
export async function runHarness(opts: RunOpts, prompt: string): Promise<RunResult> {
  const harness = opts.profile.harness ?? 'pi';
  if (opts.planningOnly && (harness !== 'pi' || (opts.tools !== undefined && opts.tools !== 'none') ||
    opts.mcp !== undefined || opts.attachFiles !== undefined)) {
    throw new Error('planningOnly 仅支持 Pi，tools 须为 none 或省略，不接受 mcp 或 attachFiles');
  }
  if (opts.provider && !opts.planningOnly) throw new Error('显式供应商仅支持 planningOnly');
  if (harness === 'pi') return runPi(opts, prompt);
  if (harness === 'deepseek-harness') return runDeepSeek(opts, prompt);
  throw new Error(`未知 harness「${harness}」——可用：pi, deepseek-harness`);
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
  // 显式供应商（实例级三支柱）只认给出的这一家；其余照旧在项目模型设置里按模型名选路。
  const { providers } = opts.provider ? { providers: { [opts.provider.name]: opts.provider } } : readProjectHarnessConfig(opts.repoRoot ?? opts.cwd, 'pi');
  const model = opts.profile.modelRef;
  const matches = Object.entries(providers).filter(([, pc]) => pc.models.includes(model));
  if (matches.length === 0) throw new Error(opts.planningOnly ? 'Pi 规划模型未在模型设置中绑定供应商' : `Pi 模型「${model}」未在模型设置中绑定供应商`);
  if (matches.length > 1) throw new Error(opts.planningOnly ? 'Pi 规划模型配置在多个供应商' : `Pi 模型「${model}」配置在多个供应商：${matches.map(([name]) => name).join('、')}`);
  const [provider, pc] = matches[0];
  const key = resolveProviderKey(pc.apiKeyEnv);
  if (!key) throw new Error(opts.planningOnly ? 'Pi 规划供应商未设置 API Key，请到模型设置配置' : `Pi 供应商「${provider}」未设置 API Key，请到模型设置配置`);
  // 思考档位（2026-12-13）：Agent 自己选的；模型声明了档位就必须在其中。实例级供应商（三支柱）不带声明，只认 Pi 的档位名。
  const thinking = opts.profile.thinking;
  if (thinking !== undefined && !isThinkingLevel(thinking)) throw new Error(`思考档位「${String(thinking)}」无效`);
  const declared = opts.provider ? null : (pc.thinking?.[model] ?? null);
  if (thinking !== undefined && declared && !(declared as readonly string[]).includes(thinking)) {
    throw new Error(`模型「${model}」的思考档位只认 ${declared.join('、')}，收到「${thinking}」`);
  }
  const piModel: Record<string, unknown> = { id: model };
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
  // 裸模式（无工具——评审/PM 等纯推理用）；手搭管线的 Agent 节点按工作方式给工具：
  // none=不带工具；read=只读（Pi 公开 CLI 的 --tools 白名单，只留读类内建工具）；write=缺省内建工具（读/改/写/命令）
  if (opts.planningOnly) {
    args.push('--no-tools', '--no-context-files', '--no-approve');
  } else if (useMcp) {
    args.push('--no-builtin-tools', '--no-approve', '--no-context-files',
      '--extension', fileURLToPath(new URL('./pi-mcp-extension.ts', import.meta.url)));
  } else if (opts.bare || opts.tools === 'none') {
    args.push('--no-tools');
  } else if (opts.tools === 'read') {
    args.push('--tools', 'read,grep,find,ls');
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
    const anthropic = pc.baseURL.includes('/anthropic');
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
    r = await execTracked(vec.cmd, vec.args, {
      cwd: opts.cwd,
      timeout: opts.timeoutMs ?? RUN_TIMEOUT_MS,
      maxBuffer: 20 * 1024 * 1024,
      env,
    }, opts.planningOnly ? prompt : undefined);
  } catch (err) {
    const e = err as ExecResult & Error;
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
  return parsePiJson(r.stdout.replaceAll(key, '[REDACTED]'), r.durationMs, r.pid, useMcp);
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
  const spawn = { pid, exitCode, durationMs };
  const fail = (code: string, message: string): never => { throw Object.assign(new Error(message), { code, spawn }); };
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
  return { text: text.replaceAll(key, '[REDACTED]'), usage, spawn };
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
      // usage 只在 turn_end 累计——同轮 message_end/turn_end 同数，双计=翻倍
      if (ev.type === 'turn_end') {
        const u = ev.message.usage ?? {};
        usage = {
          input: usage.input + Number(u.input ?? u.inputTokens ?? 0),
          output: usage.output + Number(u.output ?? u.outputTokens ?? 0),
        };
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

// —— DeepSeek Harness ———

async function runDeepSeek(opts: RunOpts, prompt: string): Promise<RunResult> {
  // API key 必须通过 env 传
  const config = resolveHarnessConfig('deepseek-harness');
  const dsConfig = config.providers.deepseek;
  const env = projectChildEnv();
  if (dsConfig) {
    const key = resolveProviderKey(dsConfig.apiKeyEnv); // credentials.json 优先，env 兜底（设置页配的 key 真到 CLI）
    if (key) env.DEEPSEEK_API_KEY = key;
  }

  const args: string[] = ['--profile', 'headless', prompt];

  try {
    const vec = spawnVector('deepseek-harness', args);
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


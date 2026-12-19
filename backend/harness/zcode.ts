// zcode harness 执行原语（M11）：ZCode Desktop 捆绑 agent bundle 的无头单发模式。
// 背景（2026-10-23 真机四发验证，用户拍板 bigmodel coding plan 走 zcode=1.5 倍用量优先）：
// ① 入口=Desktop 捆绑 bundle（C:\Program Files\ZCode\resources\glm\zcode.cjs，0.17.0），
//    不是 ~/.zcode/runtime 那条 CLI 更新轨（3.14.3 旧轨，provider 链断）。
// ② 无头契约：-p/--prompt + --output-format stream-json + --mode build|edit|plan|yolo
//    （--prompt 缺省即 yolo；纯推理工位用 plan 只读兜底）。
// ③ 独立进程最小 env 集（清空全部 ZCODE_* 后验证）：ZCODE_BUILTIN_PROVIDER_CONFIG_FILE
//    （版本化路径需动态发现）+ ZCODE_PERSONAL_PROVIDER_CONFIG_FILE。两缺一报
//    「Bundled 与 Active ZCode Built-in Release 均不可用」。
// ④ --model 不存在（issue #907 至 0.17.0 未修）→ 模型路由走 personal config 副本：
//    改 config.defaultModelSelection.modelId（实测 GLM-5.3-Flash 路由生效）。
// ⑤ 输出=NDJSON 事件流（snake_case 事件），尾行 type=result 带 response+usage
//    （inputTokens/outputTokens 驼峰）。
// ⑥ Windows argv ~32k units 上限（30k 字实测贴边通过），防线 20k：超限落临时文件，
//    prompt 改「先读文件」话术（plan/yolo 均有 Read 工具）。
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { spawnManaged } from './spawn.js';
import type { RoleRun } from './roles.js';
import { isThinkingLevel } from '../thinking.js';
import { tokenCount, zcodeResultSchema } from '../../shared/schemas/llm.js';

/** 模型名映射：卡里的裸 modelRef（pi 命名习惯，小写）→ zcode 官方模型 id（驼峰）。
 *  未知模型原样透传（zcode 侧认不出会报错，人话可见）。 */
const ZCODE_MODEL_MAP: Record<string, string> = {
  'glm-5.4': 'GLM-5.4',
  'glm-5.3-flash': 'GLM-5.3-Flash',
  'glm-5.1': 'GLM-5.1',
  'glm-5': 'GLM-5',
  'glm-5-turbo': 'GLM-5-Turbo',
  'glm-4.7': 'GLM-4.7',
  'glm-4.7-flash': 'GLM-4.7-Flash',
  'glm-4.6': 'GLM-4.6',
  'glm-4.5-air': 'GLM-4.5-Air',
};

export function mapZcodeModelName(modelRef: string): string {
  return ZCODE_MODEL_MAP[modelRef.trim().toLowerCase()] ?? modelRef;
}

/** zcode 入口解析：ZCODE_ENTRY 显式覆盖 → Desktop 安装默认位（win/mac）。
 *  注意走的是 Desktop 捆绑 bundle，不是 ~/.zcode/runtime CLI 轨（旧轨 provider 链断）。 */
export function resolveZcodeEntrySafe(): string | undefined {
  const candidates: string[] = [];
  if (process.env.ZCODE_ENTRY) candidates.push(process.env.ZCODE_ENTRY);
  if (process.platform === 'win32') {
    candidates.push('C:\\Program Files\\ZCode\\resources\\glm\\zcode.cjs');
    if (process.env.LOCALAPPDATA) candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'ZCode', 'resources', 'glm', 'zcode.cjs'));
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs');
  }
  for (const c of candidates) {
    try {
      if (existsSync(c) && statSync(c).isFile()) return c;
    } catch {
      // 试下一条
    }
  }
  return undefined;
}

/** 版本目录名降序取最新（3.16.3 > 3.9.1 > 0.0.0-dev；同长数字段逐段比） */
function newestVersionDir(dirs: string[]): string | undefined {
  const key = (v: string) => v.split('.').map(p => (/^\d+$/.test(p) ? String(Number(p)).padStart(6, '0') : p));
  const sorted = [...dirs].sort((a, b) => {
    const ka = key(a); const kb = key(b);
    for (let i = 0; i < Math.max(ka.length, kb.length); i++) {
      const cmp = (kb[i] ?? '').localeCompare(ka[i] ?? '');
      if (cmp !== 0) return cmp;
    }
    return 0;
  });
  return sorted[0];
}

/** 发现 builtin provider release 配置：~/.zcode/v2/runtime/provider/<平台>/<最新版本>/endpoint-x/zcode-builtin.json */
export function resolveZcodeBuiltinProviderConfig(deps: { home?: string } = {}): string | undefined {
  const root = path.join(deps.home ?? homedir(), '.zcode', 'v2', 'runtime', 'provider');
  try {
    const platforms = readdirSync(root).filter(d => { try { return statSync(path.join(root, d)).isDirectory(); } catch { return false; } });
    for (const plat of platforms) {
      const platDir = path.join(root, plat);
      const versions = readdirSync(platDir).filter(d => { try { return statSync(path.join(platDir, d)).isDirectory(); } catch { return false; } });
      const ver = newestVersionDir(versions);
      if (!ver) continue;
      const verDir = path.join(platDir, ver);
      const endpoints = readdirSync(verDir).filter(d => { try { return statSync(path.join(verDir, d)).isDirectory(); } catch { return false; } });
      for (const ep of endpoints) {
        const f = path.join(verDir, ep, 'zcode-builtin.json');
        if (existsSync(f)) return f;
      }
    }
  } catch {
    // 目录不存在/不可读 → undefined（doctor 人话报）
  }
  return undefined;
}

/** 个人 provider 配置（bigmodel 套餐登录态所在） */
export function resolveZcodePersonalProviderConfig(deps: { home?: string } = {}): string | undefined {
  const f = path.join(deps.home ?? homedir(), '.zcode', 'v2', 'provider_config.json');
  return existsSync(f) ? f : undefined;
}

export interface ZcodeEnv {
  env: NodeJS.ProcessEnv;
  /** provider env 是否齐备（doctor 诊断用） */
  builtinConfig: string | undefined;
  personalConfig: string | undefined;
}

/** 组装 zcode 子进程 env：继承父进程 + 两个 provider 指针。
 *  父进程已有值则尊重（在 zcode 会话内嵌跑时继承现值最稳）。 */
export function resolveZcodeEnv(): ZcodeEnv {
  const builtinConfig = process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE ?? resolveZcodeBuiltinProviderConfig();
  const personalConfig = process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE ?? resolveZcodePersonalProviderConfig();
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (builtinConfig) env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = builtinConfig;
  if (personalConfig) env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = personalConfig;
  return { env, builtinConfig, personalConfig };
}

/** 模型路由（--model 不存在的替代路）：复制 personal config 改 defaultModelSelection.modelId。
 *  副本按模型缓存于 tmpdir/hardesk-zcode-config/（幂等重写；源 config 变更靠重写覆盖）。
 *  失败（源缺失/无 defaultModelSelection/不可写）= undefined → 回退默认模型（doctor 提示）。 */
export function buildZcodeModelConfig(modelRef: string, thinking?: string): string | undefined {
  const src = process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE ?? resolveZcodePersonalProviderConfig();
  if (!src) return undefined;
  try {
    const raw = JSON.parse(readFileSync(src, 'utf8')) as {
      config?: { defaultModelSelection?: { providerId?: string; modelId?: string; options?: unknown } };
    };
    const sel = raw.config?.defaultModelSelection;
    if (!sel || typeof sel.providerId !== 'string') return undefined;
    const modelId = mapZcodeModelName(modelRef);
    const dir = path.join(tmpdir(), 'hardesk-zcode-config');
    mkdirSync(dir, { recursive: true });
    // 选了思考档位（2026-12-13）就写进 options.reasoningLevel；副本按「模型＋档位」缓存，不同档位互不覆盖
    const level = thinking && isThinkingLevel(thinking) ? thinking : undefined;
    const file = path.join(dir, `model-${modelId.replace(/[^A-Za-z0-9.-]/g, '_')}${level ? `-${level}` : ''}.json`);
    const options = sel.options && typeof sel.options === 'object' && !Array.isArray(sel.options) ? { ...(sel.options as Record<string, unknown>) } : {};
    const next = {
      ...raw,
      config: {
        ...raw.config,
        defaultModelSelection: { ...sel, modelId, ...(level ? { options: { ...options, reasoningLevel: level } } : {}) },
      },
    };
    writeFileSync(file, JSON.stringify(next), 'utf8');
    return file;
  } catch {
    return undefined;
  }
}

/** 解析 zcode stream-json 输出：尾行 type=result 带 response+usage（inputTokens/outputTokens 驼峰）。
 *  结果行的形状在仓库根 shared/schemas/llm.ts（Zod schema）；不是这种行的继续回扫。 */
export function parseZcodeStream(stdout: string): { text: string; usage: { input: number; output: number } } | null {
  const lines = stdout.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const s = lines[i].trim();
    if (!s.startsWith('{')) continue;
    let event: unknown;
    try {
      event = JSON.parse(s);
    } catch {
      continue; // 继续回扫
    }
    const parsed = zcodeResultSchema.safeParse(event);
    if (!parsed.success) continue;
    const u = parsed.data.usage;
    return {
      text: parsed.data.response,
      usage: { input: tokenCount(u?.inputTokens), output: tokenCount(u?.outputTokens) },
    };
  }
  return null;
}

/** zcode 执行原语（M11）：prompt → argv → stream-json 解析 → {text, usage, spawn} */
export function makeZcodeRun(): RoleRun {
  const entry = resolveZcodeEntrySafe();
  const baseEnv = resolveZcodeEnv();
  return async (prompt, opts) => {
    if (!entry) {
      throw new Error('zcode 入口未解析（Desktop 未安装或 ZCODE_ENTRY 未配置；入口=ZCode 安装目录 resources/glm/zcode.cjs）');
    }
    if (!baseEnv.builtinConfig || !baseEnv.personalConfig) {
      throw new Error(`zcode provider 环境不全（builtin=${baseEnv.builtinConfig ? 'ok' : '缺'}，personal=${baseEnv.personalConfig ? 'ok' : '缺'}；登录 ZCode Desktop 后重试）`);
    }
    const ARGV_SAFE_LIMIT = 20_000;
    let finalPrompt = prompt;
    let promptFileDir: string | undefined;
    if (prompt.length > ARGV_SAFE_LIMIT) {
      promptFileDir = mkdtempSync(path.join(tmpdir(), 'hardesk-zcode-prompt-'));
      const file = path.join(promptFileDir, 'prompt.md');
      writeFileSync(file, prompt, 'utf8');
      finalPrompt = `完整任务说明在文件 ${file} 中，请先用 Read 工具读取该文件，然后严格按其内容执行并输出。`;
    }
    const modelConfig = opts.profile.modelRef ? buildZcodeModelConfig(opts.profile.modelRef, opts.profile.thinking) : undefined;
    const env: NodeJS.ProcessEnv = { ...baseEnv.env };
    if (modelConfig) env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = modelConfig;
    const args = [
      entry,
      '-p', finalPrompt,
      '--output-format', 'stream-json',
      '--mode', opts.bare ? 'plan' : 'yolo',
    ];
    // M13b 附件通道：每文件一次 --attach（官方参数可重复；截图等多模态材料送 GLM-5.3-Flash 看图）
    for (const f of opts.attachFiles ?? []) {
      if (existsSync(f)) args.push('--attach', f);
    }
    try {
      const r = await spawnManaged(args, { cwd: opts.cwd, timeoutMs: opts.timeoutMs, env, label: 'zcode' });
      if (r.killed) {
        throw Object.assign(new Error(`zcode 超时（${Math.round(opts.timeoutMs / 60_000)} 分钟）被终止`), { spawn: r.meta });
      }
      const parsed = parseZcodeStream(r.stdout);
      if (parsed) return { ...parsed, spawn: r.meta };
      const diag = (r.stderr || r.stdout).slice(-1000);
      throw Object.assign(new Error(`zcode 执行失败（exit=${r.meta.exitCode}）：${diag}`), { spawn: r.meta });
    } finally {
      if (promptFileDir) {
        try {
          rmSync(promptFileDir, { recursive: true, force: true });
        } catch {
          // 临时目录清理失败不阻塞
        }
      }
    }
  };
}

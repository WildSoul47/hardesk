// pi harness 执行原语（M11 收缩：角色解析+降级层已上移 harness/roles.ts，本文件只剩进程层）。
// pi = @earendil-works/pi-coding-agent（BigModel 官方支持清单在列，zai-coding-cn 吃 coding plan）。
// 血换的四条命，一条不少地带走：
// ① --offline：pi.dev 模型目录拉取在本机网络挂死，离线走本地缓存零损失
// ② 裸 spawn：execFile 异步路径与 pi 组合必挂（零输出零网络），spawn+手动管道全绿
// ③ argv 防线：Windows 参数 ~32k 上限，超 20k prompt 落临时文件走 @file 附件
// ④ NDJSON 解析：message_end/turn_end 事件取 assistant 文本与 usage
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import type { HarnessProfileSpec } from './prompts.js';
import { spawnManaged, type PiSpawnMeta, type SpawnMeta } from './spawn.js';
import type { RoleRun } from './roles.js';

export function resolvePiEntrySafe(): string | undefined {
  const entryRel = path.join('@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'cli.js');
  const candidates: Array<() => string | undefined> = [
    () => {
      const req = createRequire(import.meta.url);
      const main = req.resolve('@earendil-works/pi-coding-agent');
      let dir = path.dirname(main);
      for (let i = 0; i < 6; i++) {
        if (existsSync(path.join(dir, 'package.json')) && existsSync(path.join(dir, entryRel))) {
          return path.join(dir, entryRel);
        }
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
      return main;
    },
    () => {
      const guess = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'node_modules', entryRel);
      return existsSync(guess) ? guess : undefined;
    },
    () => {
      const guess = path.resolve(process.cwd(), 'node_modules', entryRel);
      return existsSync(guess) ? guess : undefined;
    },
  ];
  for (const c of candidates) {
    try {
      const r = c();
      if (r) return r;
    } catch {
      // 试下一条路径
    }
  }
  return undefined;
}

const PI_ENTRY = process.env.PI_ENTRY ?? resolvePiEntrySafe();

export interface PiResult {
  text: string;
  usage: { input: number; output: number };
  /** 留尸元数据（2026-10-22 无声死亡案取证手段）：spawnManaged 层填充，角色层冒泡，engine 落 events */
  spawn?: PiSpawnMeta;
}

export function parsePiJson(stdout: string): PiResult | null {
  let result: PiResult | null = null;
  for (const line of stdout.split('\n')) {
    const s = line.trim();
    if (!s.startsWith('{')) continue;
    let j: any;
    try {
      j = JSON.parse(s);
    } catch {
      continue;
    }
    if ((j.type === 'message_end' || j.type === 'turn_end') && j.message?.role === 'assistant') {
      const blocks: any[] = Array.isArray(j.message.content) ? j.message.content : [];
      const text = blocks
        .filter(b => b?.type === 'text' && typeof b.text === 'string')
        .map(b => b.text)
        .join('\n')
        .trim();
      const u = j.message.usage ?? {};
      if (text) {
        result = {
          text,
          usage: { input: Number(u.input ?? u.inputTokens ?? 0), output: Number(u.output ?? u.outputTokens ?? 0) },
        };
      }
    }
  }
  if (result) return result;
  const lines = stdout.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].trimStart().startsWith('{')) continue;
    try {
      const j = JSON.parse(lines.slice(i).join('\n')) as {
        text?: unknown; content?: unknown; response?: unknown;
        usage?: { input?: unknown; inputTokens?: unknown; output?: unknown; outputTokens?: unknown };
      };
      const text = [j.text, j.content, j.response].find(v => typeof v === 'string' && v.length > 0);
      if (text === undefined) continue;
      return {
        text: text as string,
        usage: {
          input: Number(j.usage?.input ?? j.usage?.inputTokens ?? 0),
          output: Number(j.usage?.output ?? j.usage?.outputTokens ?? 0),
        },
      };
    } catch {
      // 继续回扫
    }
  }
  return null;
}

/** 兼容导出：留尸三件套类型（spawn.ts 为 owning 定义） */
export type { PiSpawnMeta } from './spawn.js';

/** 兼容保留：spawnPi 原接口（spawnManaged 的薄包装，test/pi-spawn.test.ts 引用） */
export function spawnPi(
  args: string[],
  opts: { cwd: string; timeoutMs: number },
): Promise<{ stdout: string; stderr: string; killed: boolean; meta: SpawnMeta }> {
  return spawnManaged(args, { cwd: opts.cwd, timeoutMs: opts.timeoutMs, label: 'pi' });
}

/** pi 执行原语（M11）：prompt → argv 组装 → NDJSON 解析 → {text, usage, spawn} */
export function makePiRun(): RoleRun {
  return async (prompt, opts) => {
    if (!PI_ENTRY) {
      throw new Error('pi 入口未解析（@earendil-works/pi-coding-agent 未安装或 PI_ENTRY 未配置）');
    }
    const ARGV_SAFE_LIMIT = 20_000;
    let finalPrompt = prompt;
    let attachFile: string | undefined;
    if (prompt.length > ARGV_SAFE_LIMIT) {
      const dir = mkdtempSync(path.join(tmpdir(), 'hardesk-pi-prompt-'));
      attachFile = path.join(dir, 'prompt.md');
      writeFileSync(attachFile, prompt, 'utf8');
      finalPrompt = '完整任务说明在附件 prompt.md 里，严格按附件内容执行并输出。';
    }
    const model = opts.profile.modelRef || process.env.PI_GLM_MODEL || 'glm-5.3';
    const args = [
      PI_ENTRY,
      '-p', finalPrompt,
      '--mode', 'json',
      '--no-session',
      '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes',
      '--offline',
      '--provider', process.env.PI_PROVIDER ?? 'zai-coding-cn',
      '--model', model,
    ];
    if (opts.bare) args.push('--no-tools', '--no-context-files');
    if (attachFile) args.push(`@${attachFile}`);
    try {
      const r = await spawnPi(args, { cwd: opts.cwd, timeoutMs: opts.timeoutMs });
      if (r.killed) {
        throw Object.assign(new Error(`pi 超时（${Math.round(opts.timeoutMs / 60_000)} 分钟）被终止`), { spawn: r.meta });
      }
      const parsed = parsePiJson(r.stdout);
      if (parsed) return { ...parsed, spawn: r.meta };
      throw Object.assign(new Error(`pi 执行失败：${(r.stderr || r.stdout).slice(0, 1000)}`), { spawn: r.meta });
    } finally {
      if (attachFile) {
        try {
          rmSync(path.dirname(attachFile), { recursive: true, force: true });
        } catch {
          // 临时目录清理失败不阻塞
        }
      }
    }
  };
}

/** 工位 profile 的 modelRef 兜底链（engine fallback 卡沿用） */
export function piFallbackModelRef(): string {
  return process.env.PI_GLM_MODEL ?? 'glm-5.3';
}

export type { HarnessProfileSpec } from './prompts.js';

// 子进程管理器（M11 自 pi.ts 泛化抽出）：各执行器（pi、deepseek-harness）共用的进程层。
// 血训（C-001/P-002）一条不少地带走：
// ① 裸 spawn：execFile 异步路径与 node CLI agent 子进程组合必挂（零输出零退出）
// ② stdout 32MB / stderr 1MB 上限（防事件流爆内存）
// ③ 超时 kill + killed 标记
// ④ 留尸三件套：pid（派接谁）/exitCode（怎么死的）/durationMs（活了多久）——
//   2026-10-22 无声死亡案取证手段，事件名沿用 pi_spawn（存量兼容）。
import { spawn } from 'node:child_process';

/** 留尸元数据（无声死亡案取证手段）：spawnManaged 层填充，角色层冒泡，engine 落 events */
export interface SpawnMeta {
  pid: number | null;
  exitCode: number | null;
  durationMs: number;
}

/** 兼容别名：pi 时代的事件/接口命名（engine events kind=pi_spawn 存量不动） */
export type PiSpawnMeta = SpawnMeta;

export const NO_SPAWN_META: SpawnMeta = { pid: null, exitCode: null, durationMs: 0 };

/** 从错误对象提取留尸元数据（超时/执行失败路径 throw 时附带；spawn 层炸裂则兜底空元数据） */
export function spawnMetaOf(err: unknown): SpawnMeta {
  return (err as { spawn?: SpawnMeta })?.spawn ?? NO_SPAWN_META;
}

export function spawnManaged(
  args: string[],
  opts: { cwd: string; timeoutMs: number; env?: NodeJS.ProcessEnv; label: string },
): Promise<{ stdout: string; stderr: string; killed: boolean; meta: SpawnMeta }> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const child = spawn('node', args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    // 留尸：pid 派接即得；exitCode/durationMs 在 close/error 时补齐（挂死排查靠这两样）
    const meta: SpawnMeta = { pid: child.pid ?? null, exitCode: null, durationMs: 0 };
    let stdout = '';
    let stderr = '';
    let killed = false;
    child.stdout.on('data', (d: Buffer) => {
      if (stdout.length < 32 * 1024 * 1024) stdout += d.toString();
    });
    child.stderr.on('data', (d: Buffer) => {
      if (stderr.length < 1024 * 1024) stderr += d.toString();
    });
    const timer = setTimeout(() => {
      killed = true;
      child.kill();
    }, opts.timeoutMs);
    child.on('error', (err: Error) => {
      clearTimeout(timer);
      meta.durationMs = Date.now() - startedAt;
      reject(Object.assign(err, { spawn: meta }));
    });
    child.on('close', (code: number | null) => {
      clearTimeout(timer);
      meta.exitCode = code;
      meta.durationMs = Date.now() - startedAt;
      void opts.label; // label 仅诊断用途（错误消息在调用方组装）
      resolve({ stdout, stderr, killed, meta });
    });
  });
}

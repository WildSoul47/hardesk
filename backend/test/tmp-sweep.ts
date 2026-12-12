// 测试临时目录的清扫：删掉系统 Temp 下已无主人的 hardesk-vitest-* 目录。
//   hardesk-vitest-<pid>       测试进程还可能在用——仅当 <pid> 已不存在才删
//   hardesk-vitest-<pid>.done  对应测试文件已跑完（tmp-root.ts 收尾改名让出）——无论进程死活都删
// 删除可能很慢（上千文件的 Git 工作树），所以钩子里一律 spawnSweep() 丢给后台进程做，不占测试时限。
import { spawn } from 'node:child_process';
import { readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { TestProject } from 'vitest/node';

const DIR = /^hardesk-vitest-(\d+)(\.done)?$/;

/** 进程还在（含无权限探活）= true；已不存在 = false */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** 同步清扫一轮，返回删掉的目录数；根目录读不到（如并发下已被删）按 0 处理。占用删不掉的留下轮。 */
export function sweepTestTmp(root: string = tmpdir()): number {
  let removed = 0;
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return 0;
  }
  for (const name of names) {
    const m = DIR.exec(name);
    if (!m || (!m[2] && alive(Number(m[1])))) continue;
    try {
      rmSync(join(root, name), { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      removed++;
    } catch {
      // 仍被占用：下轮再试
    }
  }
  return removed;
}

/** 后台清扫：脱离本进程树跑 sweepTestTmp()，不等待、不转发输出（测试进程退出不受影响） */
export function spawnSweep(): void {
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./tmp-sweep.ts', import.meta.url))], {
    stdio: 'ignore',
    windowsHide: true,
    detached: true,
  });
  child.unref();
}

/** 开工前扫一遍（上一次的遗留不等这一轮跑完才清）；返回的收尾函数再扫一遍（清本轮 .done 目录） */
export default function setup(_project: TestProject): () => void {
  spawnSweep();
  return () => spawnSweep();
}

// 作为脚本直接运行（spawnSweep 起的就是这个）：清完退出；10 分钟兜底防僵死
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  setTimeout(() => process.exit(0), 10 * 60_000).unref();
  sweepTestTmp();
}

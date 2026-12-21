// pi 入口解析（doctor 探测用）。
// 真正的 pi 运行器在 harness/runner.ts（按项目供应商选路、按 profile.harness 分派）；这里不再有执行原语。
// pi = @earendil-works/pi-coding-agent。
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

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

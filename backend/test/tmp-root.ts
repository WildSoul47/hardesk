// 测试进程专用临时根（2026-12-11）：用例里的临时仓/坞位此前直接建在系统 Temp 下且多数不删，
// 一次全量留下五千多个 hardesk-* 目录。setupFiles 里把 TEMP/TMP 指到「每个测试进程一个」的子目录，
// os.tmpdir() 每次现读环境变量，用例里所有 mkdtemp 便都落进去。
// 收尾只做一次瞬时改名（<pid> → <pid>.done）：目录里是上千文件的 Git 工作树，同步删会超过钩子时限；
// 真正的删除由 tmp-sweep.ts 在后台进程里做。
import '../../shared/schemas/locale.js'; // Zod 内置报错用中文：与 serve / cli 两个入口同一个全局设置
import { mkdirSync, realpathSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';

const system = realpathSync(tmpdir());
const mine = join(system, `hardesk-vitest-${process.pid}`);
if (process.env.HARDESK_TEST_TMP !== '1') {
  process.env.TEMP = process.env.TMP = mine;
  process.env.HARDESK_TEST_TMP = '1';
}

// 同一进程跑多个文件时 setupFiles 逐文件重跑：前一个文件的收尾已把目录改名让出，这里重建。
mkdirSync(mine, { recursive: true });

afterAll(() => {
  try {
    renameSync(mine, `${mine}.done`);
  } catch {
    // 改名失败（仍有句柄占用等）：目录名还带着本进程号，进程退出后由 tmp-sweep.ts 清扫
  }
});

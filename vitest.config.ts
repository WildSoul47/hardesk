// 测试发现收窄：坞位根已内迁主仓 .hardesk/wt——每个坞位都是整仓 checkout（含 backend/test/*.test.ts），
// vitest 默认 include（**/*.{test,spec}.?(c|m)[jt]s?(x)）会把坞内测试副本当主仓用例双跑
// （门禁翻倍+状态串扰）。锚定 backend/test/ 后主仓只跑自己的用例；backend/test/vitest-scope.test.ts 守此收窄。
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['backend/test/**/*.test.ts'],
    // 测试进程专用临时根：跑完自清，不在系统 Temp 里堆目录（说明见 backend/test/tmp-root.ts）
    setupFiles: ['backend/test/tmp-root.ts'],
    // 先判「只许连隔离库」（backend/test/isolated-db.ts：两个环境变量没带对就整轮拒跑），再清扫临时目录
    globalSetup: ['backend/test/isolated-db.ts', 'backend/test/tmp-sweep.ts'],
    // afterAll 里的 shutdownPool() 先删本文件建过的全部临时库（DROP SCHEMA CASCADE + 删角色）再断连：大文件几十个库，
    // 多 worker 并行删时 PG 还串行 DDL，收尾会超过默认的 10s——用例全过却报 Hook timed out（2026-12-18/19 两次
    // 全量各撞到 5 个和 1 个文件，单独重跑都绿）。这是打扫卫生的耗时不是挂死：钩子上限放到 60s。
    hookTimeout: 60_000,
  },
});

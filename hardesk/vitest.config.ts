// 测试发现收窄：坞位根已内迁主仓 .hardesk/wt——每个坞位都是整仓 checkout（含 backend/test/*.test.ts），
// vitest 默认 include（**/*.{test,spec}.?(c|m)[jt]s?(x)）会把坞内测试副本当主仓用例双跑
// （门禁翻倍+状态串扰）。锚定 backend/test/ 后主仓只跑自己的用例；backend/test/vitest-scope.test.ts 守此收窄。
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['backend/test/**/*.test.ts'],
    // 测试进程专用临时根：跑完自清，不在系统 Temp 里堆目录（说明见 backend/test/tmp-root.ts）
    setupFiles: ['backend/test/tmp-root.ts'],
    globalSetup: ['backend/test/tmp-sweep.ts'],
  },
});

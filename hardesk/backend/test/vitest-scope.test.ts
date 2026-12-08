// 防双跑锚：坞位内迁主仓 .hardesk/wt 后，每个坞位都是整仓 checkout（含 test/*.test.ts）。
// vitest 默认 include（**/*.{test,spec}.?(c|m)[jt]s?(x)）会把坞内测试副本当主仓用例双跑
// （门禁翻倍+状态串扰）。仓根 vitest.config.ts 已收窄 include 锚定 backend/test/（2026-11-06 src→backend 重构后）；本测试锁死该收窄不被回退。
import { describe, expect, it } from 'vitest';
import config from '../../vitest.config.js';

const include: readonly string[] = config.test?.include ?? [];

/** 最小 glob→RegExp：仅支持本配置用到的语义（** = 零或多段；* = 段内任意），零依赖。
 *  vitest 匹配前会把路径归一为 posix 分隔符，样例路径均以 posix 书写。 */
function globToRegExp(pattern: string): RegExp {
  const segs = pattern.split('/');
  let body = '';
  segs.forEach((seg, i) => {
    if (seg === '**') {
      body += '(?:[^/]+/)*'; // ** 段自带尾分隔符：可匹配零段（test/兜底直下文件也命中）
    } else {
      body += seg.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*');
      if (i < segs.length - 1) body += '/';
    }
  });
  return new RegExp(`^${body}$`);
}

describe('vitest 发现范围（防坞内测试副本双跑）', () => {
  it('include 恰为锚定 backend/test/ 的单模式', () => {
    expect([...include]).toEqual(['backend/test/**/*.test.ts']);
    for (const p of include) expect(p.startsWith('backend/test/')).toBe(true); // 只锚 test/，不宽于
  });

  it('按 include 求值：test/ 内命中，.hardesk 坞位内文件一律不捞', () => {
    const matchers = include.map(globToRegExp);
    const matched = (s: string) => matchers.some(re => re.test(s));
    // 正控：收窄不得误伤主仓自身用例（test/ 直下与深层子目录都要能命中）
    expect(matched('backend/test/worktree.test.ts')).toBe(true);
    expect(matched('backend/test/sub/deep.test.ts')).toBe(true);
    // 负控：坞内整仓副本的测试文件与 .hardesk 下任何测试形态，一个都不捞
    expect(matched('.hardesk/wt/abcd1234/backend/test/engine.test.ts')).toBe(false);
    expect(matched('.hardesk/wt/abcd1234/backend/test/sub/deep.test.ts')).toBe(false);
    expect(matched('.hardesk/wt/abcd1234-merge/test/x.test.ts')).toBe(false);
    expect(matched('.hardesk/wt/abcd1234/src/foo.test.ts')).toBe(false);
    expect(matched('.hardesk/misc.test.ts')).toBe(false);
  });
});

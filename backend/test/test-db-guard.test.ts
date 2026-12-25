// 守卫：测试只许连隔离库（2026-12-25）。
// 数据库地址的缺省值就是真实库（db/pg.ts），很多用例的 openDb(':memory:') 是在这个地址指向的库里建随机 schema——
// 漏带环境变量就静默落到真实库上。当天自迭代第二单验收时，验收人第一条命令漏带，测试在真实库里建了又删几十个临时 schema。
// 拒跑的逻辑在 globalSetup（isolated-db.ts，一次运行判一遍）；这里锁它不空转：环境变量没带对时起一次真 vitest，必须拒跑、说清怎么跑。
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../..', import.meta.url));

/** 去掉两个隔离变量后，按给定的环境起一次真 vitest（跑一个最快的配置守卫用例） */
function runVitest(env: Record<string, string | undefined>) {
  const { HARDESK_DATABASE_URL, HARDESK_IDENTITY_TEST, ...rest } = process.env;
  const r = spawnSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', 'backend/test/vitest-scope.test.ts'], {
    cwd: root,
    env: { ...rest, ...env },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 180_000,
  });
  return { status: r.status, output: `${r.stdout}${r.stderr}` };
}

describe('测试只许连隔离库', () => {
  // 每条都真起一次 vitest（4–7 秒，满载更久）：默认 5 秒的用例上限不够
  const LIMIT = 60_000;

  it('两个变量都没带（验收事故的原样）：拒跑，说清怎么跑，一条用例都不执行', () => {
    const r = runVitest({});
    expect(r.status).not.toBe(0);
    expect(r.output).toContain('测试拒跑');
    expect(r.output).toContain('hardesk_identity_test');
    expect(r.output).not.toContain('2 passed'); // 被拒的那次不许把用例跑起来
  }, LIMIT);

  it('带了测试开关但地址仍是真实库：同样拒跑——这是最危险的一种', () => {
    const r = runVitest({ HARDESK_IDENTITY_TEST: '1', HARDESK_DATABASE_URL: 'postgres://hardesk:hardesk@127.0.0.1:5433/hardesk' });
    expect(r.status).not.toBe(0);
    expect(r.output).toContain('测试拒跑');
    expect(r.output).not.toContain('2 passed');
  }, LIMIT);

  it('两个变量带对了：照常跑（本套件自己就是这么跑起来的）', () => {
    const r = runVitest({ HARDESK_IDENTITY_TEST: '1', HARDESK_DATABASE_URL: process.env.HARDESK_DATABASE_URL });
    expect(r.status).toBe(0);
    expect(r.output).toContain('2 passed');
  }, LIMIT);
});

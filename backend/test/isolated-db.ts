// 测试只许连隔离库（2026-12-25）——globalSetup：一次运行只判一遍，两个环境变量没带对就整轮拒跑。
// 数据库地址的缺省值就是真实库（db/pg.ts），很多用例的 openDb(':memory:') 是在这个地址指向的库里建随机 schema——
// 漏带环境变量就静默落到真实库上（当天自迭代第二单验收时，验收人第一条命令漏带，测试在真实库里建了又删几十个临时 schema）。
// 所以不靠「记得带」。放 globalSetup 而不是每个文件都跑的 setupFiles：判的是启动器的环境，
// 用例里 vi.stubEnv 改写环境变量串不到这条判断上。test-db-guard.test.ts 锁这条不空转。
const TEST_DATABASE = 'hardesk_identity_test';

/** 连接串里的库名；不是合法连接串返回空 */
function databaseOf(url: string | undefined): string {
  try {
    return new URL(url ?? '').pathname.replace(/\/+$/, '').replace(/^\//, '');
  } catch {
    return '';
  }
}

export default function isolatedDatabaseOnly(): void {
  if (process.env.HARDESK_IDENTITY_TEST === '1' && databaseOf(process.env.HARDESK_DATABASE_URL) === TEST_DATABASE) return;
  // 不用 throw：vitest 5.0.5 打印 globalSetup 里抛出的错时会撞自己的内部 bug（code.charCodeAt is not a function），
  // 「怎么跑」的人话被吞掉，只剩一行莫名其妙的错误。这里自己打印并退出：此时工作进程还没起，没有东西要收尾。
  console.error([
    `测试拒跑：测试只许连隔离库 ${TEST_DATABASE}，当前环境变量没带对（漏带时缺省连到的是真实库）。`,
    `单文件：HARDESK_DATABASE_URL 指向隔离库（连接串同正式库，只把库名换成 ${TEST_DATABASE}），并设 HARDESK_IDENTITY_TEST=1，再 pnpm exec vitest run <文件>。`,
    '全量：node scripts/gate-test.mjs（这两个变量它自己带）。',
  ].join('\n'));
  process.exit(1);
}

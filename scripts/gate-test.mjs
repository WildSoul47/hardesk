// node scripts/gate-test.mjs
// 合并闸用的全量测试（2026-12-22）：门禁命令继承引擎进程的环境变量——引擎没带 HARDESK_DATABASE_URL 时，
// vitest 的缺省连接就是本项目的真实库：一次合并就在真实库里留下几百个一次性项目（proj_t_* schema 与角色），
// 还在里面成片超时。这条命令把连接钉在隔离库 hardesk_identity_test 上（缺库先建），并把并行度压到 4——
// 16 核全开时数据库重的用例会被挤过 vitest 缺省的 5 秒上限（CI 的 4 核跑机正好也是 4）。
// 写在 hardesk.json 的 checks 里；CI 不经引擎跑，照旧直接 pnpm test。
import { spawnSync } from 'node:child_process';
import postgres from 'postgres';

const database = 'hardesk_identity_test';
const server = new URL(process.env.HARDESK_GATE_TEST_SERVER_URL ?? 'postgres://hardesk:hardesk@127.0.0.1:5433');
const testUrl = new URL(server);
testUrl.pathname = `/${database}`;
const adminUrl = new URL(server);
adminUrl.pathname = '/postgres';

const admin = postgres(adminUrl.toString(), { max: 1, onnotice: () => {} });
try {
  await admin`CREATE DATABASE ${admin(database)}`;
} catch (err) {
  if (err?.code !== '42P04') throw err; // 42P04 = duplicate_database：库在就行
}
await admin.end();

const run = spawnSync('pnpm', ['exec', 'vitest', 'run', '--maxWorkers=4'], {
  stdio: 'inherit',
  shell: process.platform === 'win32',
  env: { ...process.env, HARDESK_DATABASE_URL: testUrl.toString(), HARDESK_IDENTITY_TEST: '1' },
});
process.exit(run.status ?? 1);

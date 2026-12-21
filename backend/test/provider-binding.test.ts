// 供应商绑定新契约（2026-12-20 规格第一步：内置缺省供应商已删）：
//   ① runner：供应商只来自项目 hardesk.json，按模型名找；没配供应商/模型不在列表里/模型撞两家/钥匙缺，
//      全部人话报错（PI_CONFIG）并指路项目设置的「模型」分区，绝不起进程、绝不静默兜底。
//   ② resolveCfg：卡声明的 modelRef 必须恰好落在一家项目供应商的模型列表里——配置错在入口就拦（PUT 回滚靠它）。
//   ③ doctor checkProjectProviders 与 CLI `harness` 命令的新用法在 doctor.test.ts / 本文件末尾。
// 铁律：假供应商地址指向 127.0.0.1:9（discard），配置错误路径零 spawn、零外联。
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runHarness } from '../harness/runner.js';
import { TEST_PROVIDER, TEST_KEY_ENV, writeTestProject } from './project-fixture.js';

const { exec } = vi.hoisted(() => ({ exec: vi.fn() }));
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  execFile: exec, // 配置错误必须在 spawn 之前就拦下；真起进程=回归
}));

const dirs: string[] = [];
const profile = { name: '评审者', role: 'reviewer', domain: 'general', modelRef: 'glm-5.4' };

function plainRepo(harnesses: unknown): string {
  const repoRoot = mkdtempSync(path.join(tmpdir(), 'hardesk-prov-bind-'));
  dirs.push(repoRoot);
  mkdirSync(path.join(repoRoot, '.git'), { recursive: true });
  writeFileSync(path.join(repoRoot, 'hardesk.json'), JSON.stringify({ harnesses }));
  return repoRoot;
}

/** 真正的 execFile（本文件顶部把 node:child_process 桩掉了，CLI 子进程要原件） */
const spawnReal = async (args: string[]) => {
  const { execFile } = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  return promisify(execFile)(process.execPath, [path.join(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs'), 'backend/cli.ts', ...args], {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: process.env, // vitest 进程自带 throwaway 库的两个环境变量，CLI 的 import 链需要
    timeout: 90_000,
    windowsHide: true,
  });
};

afterEach(() => {
  exec.mockReset();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('runner：供应商只来自项目，配置不对就报人话（PI_CONFIG，绝不起进程）', () => {
  it('项目一个供应商都没配 → 「还没有配任何模型供应商」+ 指路「模型」分区', async () => {
    const repoRoot = plainRepo({ pi: { providers: {} } });
    await expect(runHarness({ cwd: repoRoot, repoRoot, profile }, '测试')).rejects.toMatchObject({
      code: 'PI_CONFIG',
      message: expect.stringContaining('本项目还没有配任何模型供应商——到项目设置的「模型」分区配一个'),
    });
    expect(exec).not.toHaveBeenCalled();
  });

  it('模型不在任何供应商的模型列表里 → 点名模型 + 指路（把它加进供应商或换卡模型）', async () => {
    const repoRoot = plainRepo({ pi: { providers: { relay: { apiKeyEnv: TEST_KEY_ENV, baseURL: 'http://127.0.0.1:9/v1', models: ['other-model'] } } } });
    await expect(runHarness({ cwd: repoRoot, repoRoot, profile }, '测试')).rejects.toMatchObject({
      code: 'PI_CONFIG',
      message: expect.stringContaining('模型「glm-5.4」不在本项目任何供应商的模型列表里——到项目设置的「模型」分区'),
    });
    expect(exec).not.toHaveBeenCalled();
  });

  it('同一个模型配置在两家供应商 → 「同时配置在多个供应商」点名两家（每个模型只属一家）', async () => {
    const provider = { apiKeyEnv: TEST_KEY_ENV, baseURL: 'http://127.0.0.1:9/v1', models: ['glm-5.4'] };
    const repoRoot = plainRepo({ pi: { providers: { relay: provider, other: { ...provider, baseURL: 'http://127.0.0.1:9/v2' } } } });
    const err = await runHarness({ cwd: repoRoot, repoRoot, profile }, '测试').catch((e: Error) => e);
    expect((err as Error & { code?: string }).code).toBe('PI_CONFIG');
    expect((err as Error).message).toContain('模型「glm-5.4」同时配置在多个供应商：relay、other——每个模型只能属于一家供应商');
    expect(exec).not.toHaveBeenCalled();
  });

  it('供应商没配钥匙 → 「供应商「relay」还没有 API Key」+ 指路（不回落任何缺省钥）', async () => {
    const repoRoot = plainRepo({ pi: { providers: { relay: { apiKeyEnv: 'PROVIDER_BINDING_MISSING_KEY', baseURL: 'http://127.0.0.1:9/v1', models: ['glm-5.4'] } } } });
    vi.stubEnv('HARDESK_CREDENTIALS', path.join(repoRoot, 'no-such-credentials.json')); // 空 vault
    vi.stubEnv('PROVIDER_BINDING_MISSING_KEY', ''); // 环境变量也没给
    await expect(runHarness({ cwd: repoRoot, repoRoot, profile }, '测试')).rejects.toMatchObject({
      code: 'PI_CONFIG',
      message: expect.stringContaining('供应商「relay」还没有 API Key——到项目设置的「模型」分区给它填上'),
    });
    expect(exec).not.toHaveBeenCalled();
  });

  it('dsh 没配供应商 → 同款人话，带执行器定语', async () => {
    const repoRoot = plainRepo({ pi: { providers: { relay: { apiKeyEnv: TEST_KEY_ENV, baseURL: 'http://127.0.0.1:9/v1', models: ['glm-5.4'] } } } });
    await expect(runHarness({ cwd: repoRoot, repoRoot, profile: { ...profile, harness: 'dsh' } }, '测试'))
      .rejects.toMatchObject({
        code: 'PI_CONFIG',
        message: expect.stringContaining('本项目还没有给 DeepSeek Harness 配任何模型供应商'),
      });
    expect(exec).not.toHaveBeenCalled();
  });
});

describe('resolveCfg：卡声明的 modelRef 必须恰好落在一家项目供应商里（入口就拦）', () => {
  const cleanup: string[] = [];
  async function resolveIn(repoRoot: string) {
    const { resolveCfg } = await import('../config.js');
    const { schemaKeyOfPath, dropPg } = await import('../db/pg.js');
    cleanup.push(schemaKeyOfPath(path.join(repoRoot, '.hardesk', 'state.db')));
    return resolveCfg(repoRoot);
  }
  afterEach(async () => {
    const { dropPg } = await import('../db/pg.js');
    for (const key of cleanup.splice(0)) { try { await dropPg(key); } catch { /* 清理尽力而为 */ } }
  });

  it('Agent 模型不在任何供应商 → 人话点名 Agent 与模型，指路项目设置（2026-12-21 走 Agent 库保存闸）', { timeout: 60_000 }, async () => {
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'hardesk-prov-bind-cfg-'));
    dirs.push(repoRoot);
    mkdirSync(path.join(repoRoot, '.git'), { recursive: true });
    writeTestProject(repoRoot);
    const { saveLibraryAgent } = await import('../agents-library.js');
    const { openDb } = await import('../db.js');
    const db = await openDb(':memory:');
    await expect(saveLibraryAgent({ repoRoot, db, patch: { id: 'writer', name: '写手', harness: 'pi', mode: 'implement', model: { id: 'glm-9.9' } }, actor: 't', via: 'test' })).rejects.toThrow(
      /模型「glm-9\.9」没有绑定供应商——到项目设置的「模型」分区/);
  });

  it('Agent 模型同时配置在两家供应商 → 人话点名两家', { timeout: 60_000 }, async () => {
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'hardesk-prov-bind-cfg2-'));
    dirs.push(repoRoot);
    mkdirSync(path.join(repoRoot, '.git'), { recursive: true });
    writeTestProject(repoRoot, {
      harnesses: { pi: { providers: { test: { ...TEST_PROVIDER }, extra: { apiKeyEnv: TEST_KEY_ENV, baseURL: 'http://127.0.0.1:9/v1', models: ['glm-5.4'] } } } },
    });
    const { saveLibraryAgent } = await import('../agents-library.js');
    const { openDb } = await import('../db.js');
    const db = await openDb(':memory:');
    await expect(saveLibraryAgent({ repoRoot, db, patch: { id: 'writer', name: '写手', harness: 'pi', mode: 'implement', model: { id: 'glm-5.4' } }, actor: 't', via: 'test' })).rejects.toThrow(
      /同时配置在多个供应商（test、extra）——留一个，执行器才知道走哪家/);
  });

  it('恰好一家供应商有这个模型 → 放行（resolveCfg 无卡校验照常起）', { timeout: 60_000 }, async () => {
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'hardesk-prov-bind-ok-'));
    dirs.push(repoRoot);
    mkdirSync(path.join(repoRoot, '.git'), { recursive: true });
    writeTestProject(repoRoot);
    const cfg = await resolveIn(repoRoot);
    await cfg.db.close();
  });
});

// CLI `harness` 命令（2026-12-20）：全局切换开关（use/clear）随 zcode 轨删除，只剩 status 只读清单。
// 子进程真跑 tsx cli——启动要几秒，且走的是仓库自己的 CLI 入口（与单测不同源，值得端到端钉一次）。
describe('CLI harness 命令：只认 status；use/clear 拒绝并给新用法', () => {
  it('status 列出注册表里的 pi 与 dsh（本仓都装了）；use 拒绝带用法', { timeout: 120_000 }, async () => {
    const status = await spawnReal(['harness', 'status']);
    expect(status.stdout).toContain('pi（Pi Coding Agent）');
    expect(status.stdout).toContain('dsh（DeepSeek Harness）');
    expect(status.stdout).toContain('已安装');
    const use = await spawnReal(['harness', 'use', 'pi']).then(
      r => ({ ...r, code: 0 }), (e: { code?: number; stderr: string }) => ({ stdout: '', stderr: e.stderr, code: e.code ?? 1 }));
    expect(use.code).not.toBe(0); // 报错退出
    expect(`${use.stderr}${use.stdout}`).toContain('用法: hardesk harness [status]');
    expect(`${use.stderr}${use.stdout}`).toContain('没有全局切换');
  });
});

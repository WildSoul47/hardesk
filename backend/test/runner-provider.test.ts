import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runHarness } from '../harness/runner.js';
import { createHarness } from '../harness/adapter.js';

const { exec } = vi.hoisted(() => ({ exec: vi.fn() }));
vi.mock('node:child_process', async importOriginal => ({ ...await importOriginal<typeof import('node:child_process')>(), execFile: exec }));

const dirs: string[] = [];
const profile = { name: '评审者', role: 'reviewer', domain: 'general', modelRef: 'relay-model' };
function project(duplicate = false, apiKeyEnv = 'TEST_RELAY_KEY') {
  const repoRoot = mkdtempSync(path.join(tmpdir(), 'hardesk-runner-provider-'));
  dirs.push(repoRoot);
  vi.stubEnv('HARDESK_CREDENTIALS', path.join(repoRoot, 'credentials.json'));
  vi.stubEnv('TEST_RELAY_KEY', 'fixture-key');
  const provider = { baseURL: 'http://127.0.0.1:9001', apiKeyEnv, models: ['relay-model'] };
  writeFileSync(path.join(repoRoot, 'hardesk.json'), JSON.stringify({ harnesses: { pi: { providers: {
    relay: provider,
    ...(duplicate ? { other: { ...provider, baseURL: 'http://127.0.0.1:9002' } } : {}),
  } } } }));
  return repoRoot;
}

afterEach(() => {
  exec.mockReset();
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('Pi planningOnly', () => {
  it.each([
    { profile: { ...profile, harness: 'deepseek-harness' } },
    { profile: { ...profile, harness: 'unknown' } },
    { tools: 'read' as const },
    { tools: 'write' as const },
    { mcp: { tools: [], call: vi.fn() } },
    { attachFiles: [] },
    { attachFiles: ['notes.md'] },
  ])('rejects conflicting options before spawning: %o', async (conflict) => {
    const repoRoot = project();
    await expect(runHarness({ cwd: repoRoot, profile, planningOnly: true, ...conflict }, 'plan')).rejects.toThrow(/planningOnly/);
    expect(exec).not.toHaveBeenCalled();
  });

  it('passes only the prompt on stdin, skips Pi extras, and scopes the child environment', async () => {
    const repoRoot = project();
    const cwd = mkdtempSync(path.join(tmpdir(), 'hardesk-planning-cwd-'));
    dirs.push(cwd);
    writeFileSync(path.join(repoRoot, 'credentials.json'), JSON.stringify({ TEST_RELAY_KEY: 'vault-key' }));
    vi.stubEnv('HARDESK_PI_MCP_MANIFEST', 'unrelated-manifest');
    vi.stubEnv('HARDESK_DATABASE_URL', 'database-secret');
    vi.stubEnv('OTHER_API_KEY', 'unrelated-key');
    vi.stubEnv('NODE_OPTIONS', '--require=unexpected.js');
    vi.stubEnv('PI_CODING_AGENT_DIR', 'unrelated-config');
    vi.stubEnv('SYSTEMROOT', 'fixture-system-root');
    vi.stubEnv('HTTPS_PROXY', 'http://127.0.0.1:7890');
    const prompt = `@notes.md --extension unexpected.js\n${'大'.repeat(40_000)}`;
    const assistant = { role: 'assistant', content: [{ type: 'text', text: 'a plan' }], stopReason: 'stop', usage: { input: 5, output: 2 } };
    const stdout = ['message_end', 'turn_end'].map(type => JSON.stringify({ type, message: assistant })).join('\n');
    let piDir = '';
    const stdin = { end: vi.fn(), on: vi.fn() };
    exec.mockImplementation((_cmd, [, ...flags], opts, callback) => {
      expect(opts.cwd).toBe(cwd);
      expect(opts.timeout).toBe(12_345);
      expect(flags).toEqual(expect.arrayContaining([
        '-p', '--mode', 'json', '--provider', 'relay', '--model', 'relay-model',
        '--no-tools', '--no-context-files', '--no-approve', '--no-session', '--offline',
        '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes',
      ]));
      expect(flags.filter((arg: string) => arg.startsWith('@'))).toEqual([]);
      expect(flags).not.toContain(prompt);
      expect(opts.env.SYSTEMROOT).toBe('fixture-system-root');
      expect(opts.env.HTTPS_PROXY).toBe('http://127.0.0.1:7890');
      for (const name of ['HARDESK_DATABASE_URL', 'HARDESK_CREDENTIALS', 'NODE_OPTIONS', 'HARDESK_PI_MCP_MANIFEST', 'OTHER_API_KEY']) {
        expect(opts.env).not.toHaveProperty(name);
      }
      piDir = opts.env.PI_CODING_AGENT_DIR;
      expect(piDir).not.toBe('unrelated-config');
      const config = readFileSync(path.join(piDir, 'models.json'), 'utf8');
      expect(config).not.toContain('vault-key');
      expect(JSON.parse(config).providers.relay).toMatchObject({ baseUrl: 'http://127.0.0.1:9001/v1', models: [{ id: 'relay-model' }] });
      const keyRef = JSON.parse(config).providers.relay.apiKey as string;
      expect(keyRef).toMatch(/^\$/);
      expect(opts.env[keyRef.slice(1)]).toBe('vault-key');
      expect(Object.values(opts.env)).not.toContain('fixture-key');
      queueMicrotask(() => callback(null, stdout, ''));
      return { pid: 123, exitCode: 0, stdin };
    });
    const result = await runHarness({ cwd, repoRoot, profile, planningOnly: true, tools: 'none', timeoutMs: 12_345 }, prompt);
    expect(stdin.end).toHaveBeenCalledWith(prompt);
    expect(result).toMatchObject({ text: 'a plan', usage: { input: 5, output: 2 }, spawn: { pid: 123, exitCode: 0 } });
    expect(() => readFileSync(path.join(piDir, 'models.json'))).toThrow();
  });

  const assistantEvent = (text: string, stopReason = 'stop', errorMessage?: string) => JSON.stringify({
    type: 'turn_end', message: { role: 'assistant', content: [{ type: 'text', text }], stopReason, errorMessage }, toolResults: [],
  });

  it.each([
    ['plain-text fallback', 'a plan', 'PI_INVALID_JSON'],
    ['malformed JSON after an answer', `${assistantEvent('a plan')}\n{"type":`, 'PI_INVALID_JSON'],
    ['malformed final event after an answer', `${assistantEvent('a plan')}\n{"type":"turn_end"}`, 'PI_INVALID_JSON'],
    ['untrusted event diagnostic', JSON.stringify({ type: 'fixture-key' + 'x'.repeat(3000) }), 'PI_NO_ASSISTANT_TEXT'],
    ['empty final answer', `${assistantEvent('a plan')}\n${assistantEvent(' ')}`, 'PI_NO_ASSISTANT_TEXT'],
    ['truncated answer', assistantEvent('partial plan', 'length'), 'PI_STOP_REASON'],
    ['tool activity', `{"type":"tool_execution_start","args":{"secret":"fixture-key"}}\n${assistantEvent('a plan')}`, 'PI_UNEXPECTED_TOOL'],
    ['abort after text', `${assistantEvent('a plan')}\n{"type":"agent_settled","aborted":true}`, 'PI_STOP_REASON'],
  ])('fails closed on %s', async (_case, stdout, code) => {
    const cwd = project();
    exec.mockImplementation((_cmd, _args, _opts, callback) => {
      queueMicrotask(() => callback(null, stdout, ''));
      return { pid: 123, exitCode: 0 };
    });
    await expect(runHarness({ cwd, profile, planningOnly: true }, 'plan')).rejects.toMatchObject({
      code, message: expect.not.stringContaining('fixture-key'), spawn: { pid: 123, exitCode: 0 },
    });
  });

  it.each(['provider', 'exit', 'spawn'] as const)('bounds and sanitizes %s error details', async (failure) => {
    const cwd = project();
    const prompt = 'private planning prompt';
    const detail = `HTTP 502 ${prompt}\u001b[31m fixture-key proxy-user:proxy-password ${'x'.repeat(5000)}`;
    exec.mockImplementation((_cmd, _args, _opts, callback) => {
      if (failure === 'spawn') throw new Error(detail);
      if (failure === 'exit') queueMicrotask(() => callback(new Error(detail), prompt, detail));
      else queueMicrotask(() => callback(null, assistantEvent('partial plan', 'error', detail), ''));
      return { pid: 123, exitCode: failure === 'exit' ? 1 : 0 };
    });
    const error = await runHarness({ cwd, profile, planningOnly: true }, prompt).catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ message: expect.stringContaining('HTTP 502') });
    const { message } = error as Error;
    expect(message.length).toBeLessThan(200);
    for (const fragment of [prompt, 'fixture-key', 'proxy-password', '\u001b', 'x'.repeat(10)]) {
      expect(message).not.toContain(fragment);
    }
  });
});

describe('思考档位（2026-12-13）', () => {
  const assistant = (text: string) => JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop', usage: { input: 5, output: 2 } } });
  function declared(thinking?: Record<string, string[]>) {
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'hardesk-runner-thinking-'));
    dirs.push(repoRoot);
    vi.stubEnv('TEST_RELAY_KEY', 'fixture-key');
    const provider = { baseURL: 'http://127.0.0.1:9001', apiKeyEnv: 'TEST_RELAY_KEY', models: ['relay-model'], ...(thinking ? { thinking } : {}) };
    writeFileSync(path.join(repoRoot, 'hardesk.json'), JSON.stringify({ harnesses: { pi: { providers: { relay: provider } } } }));
    return repoRoot;
  }
  /** 假 Pi：记下参数和每轮配置，回一句证词 */
  function capture() {
    const seen: { args: string[]; model: Record<string, unknown> }[] = [];
    exec.mockImplementation((_cmd, args, opts, callback) => {
      const conf = JSON.parse(readFileSync(path.join(opts.env.PI_CODING_AGENT_DIR, 'models.json'), 'utf8')).providers;
      seen.push({ args, model: conf[Object.keys(conf)[0]!].models[0] });
      queueMicrotask(() => callback(null, assistant('ok'), ''));
      return { pid: 123, exitCode: 0, stdin: { end: vi.fn(), on: vi.fn() } };
    });
    return seen;
  }

  it('选了档位：传 --thinking，每轮配置声明 reasoning 与 1:1 映射表（max 不被压成 high）', async () => {
    const repoRoot = declared({ 'relay-model': ['low', 'high', 'max'] });
    const seen = capture();
    await expect(runHarness({ cwd: repoRoot, repoRoot, profile: { ...profile, thinking: 'max' }, planningOnly: true }, 'x')).resolves.toMatchObject({ text: 'ok' });
    expect(seen[0]!.args).toEqual(expect.arrayContaining(['--thinking', 'max']));
    expect(seen[0]!.model).toEqual({ id: 'relay-model', reasoning: true, thinkingLevelMap: { low: 'low', high: 'high', max: 'max' } });
  });

  it('没选档位：行为与以前完全一致——不传 --thinking，模型配置只有 id', async () => {
    const repoRoot = declared({ 'relay-model': ['low'] });
    const seen = capture();
    await runHarness({ cwd: repoRoot, repoRoot, profile, planningOnly: true }, 'x');
    expect(seen[0]!.args).not.toContain('--thinking');
    expect(seen[0]!.model).toEqual({ id: 'relay-model' });
  });

  it('模型声明了档位而所选不在其中，或名字根本不是档位：报人话，不起进程', async () => {
    const repoRoot = declared({ 'relay-model': ['low', 'max'] });
    await expect(runHarness({ cwd: repoRoot, repoRoot, profile: { ...profile, thinking: 'medium' }, planningOnly: true }, 'x')).rejects.toThrow(/只认 low、max/);
    await expect(runHarness({ cwd: repoRoot, repoRoot, profile: { ...profile, thinking: 'ultra' }, planningOnly: true }, 'x')).rejects.toThrow(/无效/);
    expect(exec).not.toHaveBeenCalled();
  });

  it('模型没声明档位：任何 Pi 档位都放行，映射表给全档位；实例级供应商（三支柱）不按项目声明拦', async () => {
    const bare = declared();
    const seen = capture();
    await runHarness({ cwd: bare, repoRoot: bare, profile: { ...profile, thinking: 'medium' }, planningOnly: true }, 'x');
    expect(seen[0]!.model).toEqual({ id: 'relay-model', reasoning: true, thinkingLevelMap: expect.objectContaining({ medium: 'medium', max: 'max' }) });
    const strict = declared({ 'relay-model': ['low'] });
    exec.mockClear();
    await expect(runHarness({ cwd: strict, repoRoot: strict, planningOnly: true, provider: { name: 'inst', baseURL: 'http://127.0.0.1:9001', models: ['relay-model'], apiKeyEnv: 'TEST_RELAY_KEY' },
      profile: { ...profile, thinking: 'medium' } }, 'x')).resolves.toMatchObject({ text: 'ok' });
    expect(exec).toHaveBeenCalledOnce();
  });
});

describe('Pi 使用项目设置', () => {
  it('裸评审在临时目录运行，仍使用目标项目的供应商和凭据', async () => {
    const repoRoot = project();
    exec.mockImplementation((_cmd, args, opts, callback) => {
      expect(opts.cwd).toBe(tmpdir());
      expect(args).toEqual(expect.arrayContaining(['--provider', 'relay', '--model', 'relay-model']));
      expect(args).not.toContain('fixture-key');
      expect(opts.env.TEST_RELAY_KEY).toBe('fixture-key');
      const config = readFileSync(path.join(opts.env.PI_CODING_AGENT_DIR, 'models.json'), 'utf8');
      expect(config).not.toContain('fixture-key');
      expect(JSON.parse(config).providers.relay).toMatchObject({ baseUrl: 'http://127.0.0.1:9001/v1', apiKey: '$TEST_RELAY_KEY' });
      const child = { pid: 123, exitCode: 0 };
      queueMicrotask(() => callback(null, '{"passed":true,"comments":"已核验"}', ''));
      return child;
    });
    const r = await createHarness('pi', { repoRoot }).reviewer({ task: { id: '1', title: '示例', acceptanceCriteria: '通过' }, profile, diff: '' });
    expect(r.passed).toBe(true);
    expect(exec).toHaveBeenCalledOnce();
  });

  it.each(['pi', 'deepseek-harness'] as const)('%s drops only protected inherited variables and keeps provider keys', async (harness) => {
    const cwd = project();
    vi.stubEnv('DEEPSEEK_API_KEY', 'fixture-deepseek-key');
    vi.stubEnv('TEST_PROVIDER_PASSWORD', 'fixture-provider-password');
    const protectedNames = ['hardesk_database_url', 'HARDESK_AUTH_SECRET', 'DATABASE_URL', 'POSTGRES_PASSWORD', 'PGPASSWORD'];
    for (const name of protectedNames) vi.stubEnv(name, 'fixture-protected');
    exec.mockImplementation((_cmd, _args, opts, callback) => {
      const childNames = Object.keys(opts.env).map(name => name.toUpperCase());
      for (const name of protectedNames) expect(childNames).not.toContain(name.toUpperCase());
      expect(opts.env).toMatchObject({
        TEST_RELAY_KEY: 'fixture-key', DEEPSEEK_API_KEY: 'fixture-deepseek-key', TEST_PROVIDER_PASSWORD: 'fixture-provider-password',
      });
      queueMicrotask(() => callback(null, 'ok', ''));
      return { pid: 123, exitCode: 0 };
    });
    await expect(runHarness({ cwd, profile: { ...profile, harness } }, 'test')).resolves.toMatchObject({ text: 'ok' });
    for (const name of protectedNames) expect(process.env[name]).toBe('fixture-protected');
  });

  it.each([
    ['HARDESK_DATABASE_URL', false],
    ['hardesk_auth_secret', true],
    ['pgpassword', false],
  ] as const)('rejects reserved provider key name %s before spawning (planning=%s)', async (apiKeyEnv, planningOnly) => {
    const cwd = project(false, apiKeyEnv);
    vi.stubEnv(apiKeyEnv, 'fixture-protected');
    await expect(runHarness({ cwd, profile, planningOnly }, 'test')).rejects.toThrow(/apiKeyEnv.*保留/);
    expect(exec).not.toHaveBeenCalled();
  });

  it('rejects malformed provider names rather than resolving a truncated environment key', async () => {
    const cwd = project(false, 'HARDESK_AUTH_SECRET\0suffix');
    vi.stubEnv('HARDESK_AUTH_SECRET', 'fixture-protected');
    await expect(runHarness({ cwd, profile, planningOnly: true }, 'test')).rejects.toThrow(/apiKeyEnv.*无效/);
    expect(exec).not.toHaveBeenCalled();
  });

  it('同一模型被多个供应商配置时拒绝执行，不把凭据发送到猜测的端点', async () => {
    const repoRoot = project(true);
    await expect(runHarness({ cwd: repoRoot, profile }, '测试')).rejects.toThrow(/多个供应商/);
    expect(exec).not.toHaveBeenCalled();
  });
});

// 预算保险丝的进程层（execWatched）：真 node 子进程实测——边收边看、让停就停；超时、输出超量、非零退出照旧按失败拒绝。
// 结果与失败时的元数据同 execTracked（pid/exitCode/durationMs），只是多一个 aborted。
import { describe, expect, it } from 'vitest';
import { execWatched, turnUsageOf } from '../harness/runner.js';

const run = (script: string, watch: (line: string) => 'continue' | 'abort', opts: { timeout?: number; maxBuffer?: number } = {}) =>
  execWatched(process.execPath, ['-e', script], { timeout: opts.timeout ?? 30_000, maxBuffer: opts.maxBuffer ?? 1024 * 1024, env: process.env }, watch);
const collect = () => { const lines: string[] = []; return { lines, watch: (line: string) => { lines.push(line); return 'continue' as const; } }; };

describe('execWatched（预算保险丝的进程层，真 node 子进程）', () => {
  it('正常收完：stdout 原样带回，每凑齐一行看一次；最后没换行的半行留在 stdout 里', async () => {
    const c = collect();
    const r = await run('process.stdout.write("a\\nb\\nc")', c.watch);
    expect(r).toMatchObject({ stdout: 'a\nb\nc', exitCode: 0, killed: false, aborted: false });
    expect(c.lines).toEqual(['a', 'b']);
    expect(r.pid).toBeGreaterThan(0);
  });

  it('让停就停：第一行一看就终止，进程没机会写后面的；元数据里 aborted=true、killed=false', async () => {
    const lines: string[] = [];
    const started = Date.now();
    await expect(run('process.stdout.write("first\\n");setTimeout(() => process.stdout.write("late\\n"), 4000)', (line) => {
      lines.push(line);
      return 'abort';
    }, { timeout: 20_000 })).rejects.toMatchObject({ killed: false, aborted: true, exitCode: null });
    expect(Date.now() - started).toBeLessThan(3500); // 没等那 4 秒：确实是被终止的
    expect(lines).toEqual(['first']);
  }, 15_000);

  it('跨块与 CRLF：一行被拆在两块里发、行尾带 \\r，看行的那边拿到的仍是完整的一行', async () => {
    const c = collect();
    const r = await run('process.stdout.write("first par");setTimeout(() => process.stdout.write("t\\r\\nsecond\\r\\n"), 150)', c.watch);
    expect(r.stdout).toBe('first part\r\nsecond\r\n');
    expect(c.lines).toEqual(['first part', 'second']);
  });

  it('监听器自己出错不打断这次调用', async () => {
    const r = await run('process.stdout.write("x\\ny\\n")', () => { throw new Error('监听器坏了'); });
    expect(r.stdout).toBe('x\ny\n');
  });

  it('超时照旧：到点终止，killed=true、不是 aborted', async () => {
    await expect(run('setTimeout(() => {}, 10000)', () => 'continue', { timeout: 400 })).rejects.toMatchObject({ killed: true, aborted: false, exitCode: null });
  });

  it('非零退出照旧按失败拒绝，退出码带出', async () => {
    await expect(run('process.exit(3)', () => 'continue')).rejects.toMatchObject({ killed: false, aborted: false, exitCode: 3 });
  });

  it('输出超量：超过 maxBuffer 就终止，按失败拒绝', async () => {
    await expect(run('process.stdout.write("x".repeat(300000))', () => 'continue', { maxBuffer: 64 * 1024 })).rejects.toMatchObject({ killed: true, aborted: false, code: 'ENOBUFS' });
  });

  it('stdin 直接关掉：子进程读到 EOF 就能往下走（不留着管道等交互）', async () => {
    const r = await run('process.stdin.on("data", () => {});process.stdin.on("end", () => process.stdout.write("eof\\n"))', () => 'continue');
    expect(r.stdout).toBe('eof\n');
  });

  it('起不来（命令不存在）＝拒绝', async () => {
    await expect(execWatched('hardesk-no-such-binary-xyz', [], { timeout: 5_000, maxBuffer: 1024, env: process.env }, () => 'continue')).rejects.toThrow();
  });
});

describe('Pi 事件里的用量（turnUsageOf）：监听器与最终解析共用同一处读法', () => {
  it('只认 turn_end 的 assistant 消息；inputTokens/outputTokens 的写法也认；别的事件＝null', () => {
    expect(turnUsageOf({ type: 'turn_end', message: { role: 'assistant', usage: { input: 100, output: 20 } } })).toEqual({ input: 100, output: 20 });
    expect(turnUsageOf({ type: 'turn_end', message: { role: 'assistant', usage: { inputTokens: 7, outputTokens: 3 } } })).toEqual({ input: 7, output: 3 });
    expect(turnUsageOf({ type: 'turn_end', message: { role: 'assistant' } })).toEqual({ input: 0, output: 0 });
    expect(turnUsageOf({ type: 'message_end', message: { role: 'assistant', usage: { input: 100, output: 20 } } })).toBeNull(); // 同轮 message_end 同数，双计＝翻倍
    expect(turnUsageOf({ type: 'turn_end', message: { role: 'toolResult', usage: { input: 100 } } })).toBeNull();
    expect(turnUsageOf(null)).toBeNull();
  });
});

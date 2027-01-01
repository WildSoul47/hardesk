// PG 存得下的字符（2027-01-01 引擎被打死一案）：NUL 与落单的代理项在列定义这一层清掉——所有项目表的 text / jsonb 列
// 都走 backend/db/pg-safe.ts 的两个定义。那次：Agent 用 bash 打印了一个二进制素材，tool_result 事件带 \u0000，
// PG 拒收（22P05），没被接住，引擎进程退出。这里一半是纯函数，一半在真库上走真实写入口。
import { describe, it, expect, afterAll } from 'vitest';
import { eq } from 'drizzle-orm';
import { openDb, type DB, insertEvent, insertArtifact } from '../db.js';
import { createTask } from '../engine.js';
import { createSession, emitSessionEvent, listSessionEvents } from '../sessions.js';
import { cleanText, cleanJson } from '../db/pg-safe.js';
import { shutdownPool } from '../db/pg.js';

let db: DB;
afterAll(async () => { await shutdownPool(); });

describe('cleanText / cleanJson（纯函数）', () => {
  it('NUL 删掉、落单的代理项换成 U+FFFD；合法的代理对与字面量的「\\u0000」六个字符不动', () => {
    expect(cleanText('a\u0000b\u0000')).toBe('ab');
    expect(cleanText('x\ud800y')).toBe('x\uFFFdy');
    expect(cleanText('x\udc00y')).toBe('x\uFFFdy');
    expect(cleanText('x\ud83d\ude00y')).toBe('x\ud83d\ude00y'); // 合法的代理对（一个 emoji）原样
    expect(cleanText('x\\u0000y')).toBe('x\\u0000y'); // 字面量的反斜杠加 u0000，不是 NUL
    expect(cleanText('')).toBe('');
    expect(cleanText('换了\u0001\u0003行')).toBe('换了\u0001\u0003行'); // 别的控制字符 PG 存得下，不动
  });

  it('干净的串、没改动的子树都返回同一个引用；Date 不被拆成普通对象', () => {
    const clean = '干净';
    expect(cleanText(clean)).toBe(clean);
    const date = new Date('2026-01-01T00:00:00.000Z');
    const untouched = { a: [1, 'x', { b: date }], c: { d: null } };
    expect(cleanJson(untouched)).toBe(untouched);
    expect(cleanJson(untouched.a[2])).toBe(untouched.a[2]);
    expect(cleanJson(date)).toBe(date);
    expect(cleanJson(null)).toBeNull();
    expect(cleanJson(7)).toBe(7);
  });

  it('深度清：数组的元素、对象的值与键；只重建改过的那一层', () => {
    const inner = { 'k\u0000ey': 'v\ud800', ok: '留' };
    const value = { list: ['a\u0000b', inner, 3], top: 't', keep: { same: 'same' } };
    const out = cleanJson(value) as typeof value;
    expect(out).not.toBe(value);
    expect(out).toEqual({ list: ['ab', { key: 'v\uFFFD', ok: '留' }, 3], top: 't', keep: { same: 'same' } });
    expect(out.keep).toBe(value.keep); // 没动的子树还是原来的引用
    expect(out.list[2]).toBe(3);
    // 原值没被就地改
    expect(value.list[0]).toBe('a\u0000b');
    expect(Object.keys(value.list[1] as object)).toEqual(['k\u0000ey', 'ok']);
  });
});

describe('项目表的 text / jsonb 列（真库）', () => {
  it('出事的那条：tool_result 的 output 带 NUL 与控制字符 → 落库成功，NUL 没了，别的字节都在', async () => {
    db = await openDb(':memory:');
    const s = await createSession(db, { kind: 'node', taskId: 'probe-task', nodeName: '拆解', snapshot: {} });
    const output = '=== assets/settings.json ===\n{"a":1}\n=== xml/splits0.xml (8512 bytes) ===\n\u0003\u0000\u0001\u0000end';
    await expect(emitSessionEvent(db, s.id, 'agent.tool_result', { id: 'call_1', name: 'bash', output, isError: false })).resolves.toBeTruthy();
    const { events } = await listSessionEvents(db, s.id, { names: ['agent.tool_result'] });
    expect(events).toHaveLength(1);
    const payload = events[0]!.payload as { id: string; name: string; output: string };
    expect(typeof events[0]!.payload).toBe('object'); // 存进去是 JSON 对象，不是被二次编码的字符串
    expect(payload.id).toBe('call_1');
    expect(payload.name).toBe('bash');
    expect(payload.output).toBe('=== assets/settings.json ===\n{"a":1}\n=== xml/splits0.xml (8512 bytes) ===\n\u0003\u0001end');
    expect(payload.output.includes('\u0000')).toBe(false);
  });

  it('jsonb：字符串值与对象键里的 NUL、落单的代理项都清掉；读回来还是对象', async () => {
    db = await openDb(':memory:');
    const s = await createSession(db, { kind: 'chat', snapshot: {} });
    await emitSessionEvent(db, s.id, 'agent.tool_use', { id: 't1', name: 'bash', input: { 'ke\u0000y': 'a\u0000b', lone: '\ud800', pair: '\ud83d\ude00' } });
    const { events } = await listSessionEvents(db, s.id, { names: ['agent.tool_use'] });
    const payload = events[0]!.payload as { input: Record<string, string> };
    expect(payload.input).toEqual({ key: 'ab', lone: '\uFFFD', pair: '\ud83d\ude00' });
    // 快照列同理：嵌在对象里的字符串
    const s2 = await createSession(db, { kind: 'chat', snapshot: { agent: { system: '别\u0000删' } } });
    const row = await db.d.select().from(db.t.sessions).where(eq(db.t.sessions.id, s2.id));
    expect((row[0]!.snapshot as { agent: { system: string } }).agent.system).toBe('别删');
  });

  it('text：任务标题、产物正文、事件附言里的 NUL 去掉；普通的值原样往返', async () => {
    db = await openDb(':memory:');
    const task = await createTask(db, 'L1 技术拆解\u0000（静态）', '验收\u0000标准');
    const got = await db.d.select().from(db.t.tasks).where(eq(db.t.tasks.id, task.id));
    expect(got[0]!.title).toBe('L1 技术拆解（静态）');
    expect(got[0]!.acceptance_criteria).toBe('验收标准');
    const art = await insertArtifact(db, { taskId: task.id, name: '拆解报告', kind: 'doc', content: '正文\u0000\u0000完' });
    expect(art.content).toBe('正文完');
    const back = await db.d.select().from(db.t.artifacts).where(eq(db.t.artifacts.id, art.id));
    expect(back[0]!.content).toBe('正文完');
    await insertEvent(db, task.id, 'transition_note', { note: '记一笔\u0000' }); // 这张表的 payload 是 JSON 文本：NUL 本来就以 \u0000 转义存着
    const ev = await db.d.select().from(db.t.events).where(eq(db.t.events.task_id, task.id));
    expect((ev[ev.length - 1]!.payload as unknown as string).includes('\u0000')).toBe(false);
    expect(JSON.parse(ev[ev.length - 1]!.payload as unknown as string)).toEqual({ note: '记一笔\u0000' });
    // 普通值：中文、emoji、字面量的 \u0000、换行与其它控制字符，一个字节不差
    const plain = '字面量 \\u0000 😀\n\u0001\u0003\t';
    const t2 = await createTask(db, plain, 'x');
    const got2 = await db.d.select().from(db.t.tasks).where(eq(db.t.tasks.id, t2.id));
    expect(got2[0]!.title).toBe(plain);
  });
});

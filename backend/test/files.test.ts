// 文件（Files，2026-12-21 丙档）：真文件资源的服务层与 REST 面——上传（流式落盘/上限）、挂任务、
// 挂载去重、产物编目、下载权限；进件材料带 fileId 的接线（fileTask → writeIntakeArtifacts）。
// 走隔离库（HARDESK_DATABASE_URL 指向测试库；openDb(':memory:') 随机 schema），临时仓落测试专用临时根。
import { describe, it, expect, afterEach, afterAll } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { openDb, listArtifacts, getArtifact } from '../db.js';
import { createTask } from '../engine.js';
import {
  FILE_LIMITS, attachFilesToTask, catalogOutputFiles, filesRoot, getFileMeta, listTaskFiles,
  mountInputFiles, openFileForDownload, saveUploadedFile, taskInputFiles,
} from '../files.js';
import { parseIntakeMaterials } from '../intake.js';
import { ContractError } from '../contract-error.js';
import { callerOf, createTestServer, rest } from './serve-fixture.js';
import { shutdownPool } from '../db/pg.js';

const tmps: string[] = [];
const servers: Server[] = [];
afterEach(() => { for (const t of tmps.splice(0)) { try { rmSync(t, { recursive: true, force: true }); } catch { /* 锁容忍 */ } } });
afterAll(async () => { for (const s of servers) s.close(); await shutdownPool(); });

function repo(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'hardesk-files-'));
  tmps.push(dir);
  mkdirSync(path.join(dir, '.git'));
  mkdirSync(path.join(dir, 'workflows'));
  const N = (name: string, type: string) => ({ name, type, typeVersion: 1, position: [0, 0], parameters: {} });
  writeFileSync(path.join(dir, 'workflows', 'p.json'), JSON.stringify({
    name: 'p',
    nodes: [N('进件', 'hardesk.station.intake'), N('完成', 'hardesk.station.done')],
    connections: { 进件: { main: [[{ node: '完成', type: 'main', index: 0 }]] } },
  }));
  writeFileSync(path.join(dir, 'hardesk.json'), JSON.stringify({
    commands: [],
    harnesses: { pi: { providers: { 测试: { apiKeyEnv: 'TEST_KEY', baseURL: 'http://127.0.0.1:9/v1', models: ['m1'] } } } },
  }));
  return dir;
}

async function boot(repoRoot: string) {
  const db = await openDb(':memory:');
  const server = await createTestServer({
    db, cfg: { repoRoot, baseBranch: 'master', checks: [] },
    policy: { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 1 },
  } as never);
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  return { db, c: callerOf(server), base: `http://127.0.0.1:${port}` };
}

/** 一份内存里的上传流（content 拆成几段吐出） */
function streamOf(content: string): Readable {
  const chunks = content.match(/.{1,3}/gs) ?? [];
  return Readable.from(chunks);
}

const caught = (p: Promise<unknown>) => p.catch(e => e);

describe('文件资源：上传（流式与上限）', () => {
  it('saveUploadedFile：暂存输入（taskId 空、不可下载、scope 空）；内容按 id 落在文件库', async () => {
    const repoRoot = repo();
    const db = await openDb(':memory:');
    const f = await saveUploadedFile(db, repoRoot, { filename: '  报告.pdf  ', mimeType: 'application/pdf', stream: streamOf('hello world') });
    expect(f).toMatchObject({ kind: 'input', taskId: null, filename: '报告.pdf', mimeType: 'application/pdf', sizeBytes: 11, downloadable: false, scope: null, mountPath: null, artifactId: null });
    expect(readFileSync(path.join(filesRoot(repoRoot), f.id), 'utf8')).toBe('hello world');
  });

  it('saveUploadedFile：不传 mimeType 按 application/octet-stream', async () => {
    const db = await openDb(':memory:');
    const f = await saveUploadedFile(db, repo(), { filename: 'x.bin', stream: streamOf('a') });
    expect(f.mimeType).toBe('application/octet-stream');
  });

  it('文件名规则：空名、超长、带路径分隔符、控制字符都是 400 人话', async () => {
    const db = await openDb(':memory:');
    const repoRoot = repo();
    for (const [name, at] of [['', '文件名'], ['   ', '文件名'], ['a'.repeat(256), '过长'], ['a/b.txt', '路径'], [String.fromCharCode(7), '控制字符']] as const) {
      const err = await caught(saveUploadedFile(db, repoRoot, { filename: name, stream: streamOf('x') })) as ContractError;
      expect(err, name).toBeInstanceOf(ContractError);
      expect(err.status, name).toBe(400);
      expect(err.message, name).toContain(at);
    }
  });

  it('超上限立刻断流：不等读完就拒（413），半截文件不留尸', async () => {
    const repoRoot = repo();
    const db = await openDb(':memory:');
    let generated = 0;
    const endless = new Readable({ read() { generated += 4; this.push(Buffer.alloc(4, 0x61)); } });
    const err = await caught(saveUploadedFile(db, repoRoot, { filename: 'big.bin', stream: endless, limits: { maxFileBytes: 8 } })) as ContractError;
    expect(err).toBeInstanceOf(ContractError);
    expect(err.status).toBe(413);
    expect(err.extra.reason).toBe('file_too_large');
    // 4 字节一块：写出第三块前拒收——落盘只消费 12 字节；源头的 read() 会预读进 16KB 缓冲（Node 默认
    // highWaterMark），那不是「读完整流」。无限假流如果被读穿会远超这个数（500 MB 上限的朴素实现要读 5 亿字节）。
    // 预读多深由 Node 流内部决定、随平台和调度而变（本机 Windows 不到 64KB，GitHub 的 Linux 跑机实测 65548）——
    // 这里只守「远没读完整流」，不押具体缓冲深度。
    expect(generated).toBeLessThan(1024 * 1024);
    expect(readdirSync(filesRoot(repoRoot))).toEqual([]);
  });
});

describe('文件资源：挂任务与清单', () => {
  it('attachFilesToTask：未知 id 404；已挂别处 409；重复挂同一任务幂等；返回按入参顺序', async () => {
    const repoRoot = repo();
    const db = await openDb(':memory:');
    const [f1, f2] = await Promise.all([
      saveUploadedFile(db, repoRoot, { filename: 'a.txt', stream: streamOf('a') }),
      saveUploadedFile(db, repoRoot, { filename: 'b.txt', stream: streamOf('b') }),
    ]);
    const task = await createTask(db, '挂文件', '验收', 'p');
    expect(await attachFilesToTask(db, task.id, [f2.id, f1.id]).then(fs => fs.map(f => f.filename))).toEqual(['b.txt', 'a.txt']);
    expect((await getFileMeta(db, f1.id)).taskId).toBe(task.id);
    const err = await caught(attachFilesToTask(db, task.id, ['no-such-id'])) as ContractError;
    expect(err.status).toBe(404);
    const other = await createTask(db, '另一单', '验收', 'p');
    const dup = await caught(attachFilesToTask(db, other.id, [f1.id])) as ContractError;
    expect(dup.status).toBe(409);
    expect(dup.extra.reason).toBe('already_attached');
    await attachFilesToTask(db, task.id, [f1.id, f1.id]); // 幂等：本任务重复挂原样返回
    expect((await taskInputFiles(db, task.id)).map(f => f.filename).sort()).toEqual(['a.txt', 'b.txt']);
  });

  it('每任务文件数上限：超过 maxFilesPerTask 拒收（409）', async () => {
    const repoRoot = repo();
    const db = await openDb(':memory:');
    const files = [];
    for (let i = 0; i < 3; i++) files.push(await saveUploadedFile(db, repoRoot, { filename: `f${i}.txt`, stream: streamOf('x') }));
    const task = await createTask(db, '上限', '验收', 'p');
    await attachFilesToTask(db, task.id, [files[0].id, files[1].id], { maxFilesPerTask: 2 });
    const err = await caught(attachFilesToTask(db, task.id, [files[2].id], { maxFilesPerTask: 2 })) as ContractError;
    expect(err.status).toBe(409);
    expect(err.extra.reason).toBe('too_many_files');
  });

  it('listTaskFiles：输入与编目产物都列；taskInputFiles 只列输入', async () => {
    const repoRoot = repo();
    const db = await openDb(':memory:');
    const wt = path.join(repoRoot, 'wt-out');
    mkdirSync(wt, { recursive: true });
    writeFileSync(path.join(wt, 'report.pdf'), 'PDF');
    const f = await saveUploadedFile(db, repoRoot, { filename: 'in.txt', stream: streamOf('in') });
    const task = await createTask(db, '清单', '验收', 'p');
    await attachFilesToTask(db, task.id, [f.id]);
    await catalogOutputFiles(db, repoRoot, task.id, 9, wt, ['report.pdf']);
    expect((await listTaskFiles(db, task.id)).map(x => [x.kind, x.filename])).toEqual([['input', 'in.txt'], ['output', 'report.pdf']]);
    expect((await taskInputFiles(db, task.id)).map(x => x.filename)).toEqual(['in.txt']);
  });
});

describe('文件资源：挂载与编目', () => {
  it('mountInputFiles：拷进 inputs/，重名加 -2 后缀；返回提示词清单；mountPath 记到文件行', async () => {
    const repoRoot = repo();
    const db = await openDb(':memory:');
    const wt = path.join(repoRoot, 'wt-mount');
    const [a1, a2, b] = await Promise.all([
      saveUploadedFile(db, repoRoot, { filename: 'a.txt', stream: streamOf('first') }),
      saveUploadedFile(db, repoRoot, { filename: 'a.txt', stream: streamOf('second') }),
      saveUploadedFile(db, repoRoot, { filename: 'b.md', stream: streamOf('doc') }),
    ]);
    const task = await createTask(db, '挂载', '验收', 'p');
    const files = await attachFilesToTask(db, task.id, [a1.id, a2.id, b.id]);
    const mounted = await mountInputFiles(repoRoot, wt, files, db);
    expect(mounted.map(m => [m.name, m.mountPath])).toEqual([
      ['a.txt', 'inputs/a.txt'], ['a.txt', 'inputs/a-2.txt'], ['b.md', 'inputs/b.md'],
    ]);
    expect(readFileSync(path.join(wt, 'inputs', 'a.txt'), 'utf8')).toBe('first');
    expect(readFileSync(path.join(wt, 'inputs', 'a-2.txt'), 'utf8')).toBe('second');
    expect(readFileSync(path.join(wt, 'inputs', 'b.md'), 'utf8')).toBe('doc');
    const after = await taskInputFiles(db, task.id);
    expect(after.map(f => f.mountPath).sort()).toEqual(['inputs/a-2.txt', 'inputs/a.txt', 'inputs/b.md']);
    expect(mounted[2].sizeBytes).toBe(3);
  });

  it('catalogOutputFiles：编目成可下载产物（downloadable、artifactId、任务域 scope）；缺的路径静默跳过；跑出工作树的不收', async () => {
    const repoRoot = repo();
    const db = await openDb(':memory:');
    const wt = path.join(repoRoot, 'wt-cat');
    mkdirSync(path.join(wt, 'logs'), { recursive: true });
    writeFileSync(path.join(wt, 'report.pdf'), '%PDF-1.4');
    writeFileSync(path.join(wt, 'logs', 'run.log'), 'ok');
    writeFileSync(path.join(repoRoot, 'escape.txt'), 'outside');
    const task = await createTask(db, '编目', '验收', 'p');
    const out = await catalogOutputFiles(db, repoRoot, task.id, 42, wt, ['report.pdf', 'logs/run.log', 'missing.txt', '../escape.txt']);
    expect(out.map(f => f.filename)).toEqual(['report.pdf', 'run.log']);
    for (const f of out) {
      expect(f).toMatchObject({ kind: 'output', taskId: task.id, artifactId: 42, downloadable: true, scope: { task: task.id }, mountPath: null });
    }
    expect(out[0].mimeType).toBe('application/pdf');
    expect(out[1].mimeType).toBe('text/plain');
    expect(readFileSync(path.join(filesRoot(repoRoot), out[0].id), 'utf8')).toBe('%PDF-1.4');
    expect(existsSync(path.join(filesRoot(repoRoot), 'escape.txt'))).toBe(false);
  });

  it('openFileForDownload：输入 403 人话；产物放行且流式给全文', async () => {
    const repoRoot = repo();
    const db = await openDb(':memory:');
    const f = await saveUploadedFile(db, repoRoot, { filename: 'in.txt', stream: streamOf('in') });
    const denied = await caught(openFileForDownload(repoRoot, f)) as ContractError;
    expect(denied.status).toBe(403);
    expect(denied.message).toContain('不可下载');
    const wt = path.join(repoRoot, 'wt-dl');
    mkdirSync(wt, { recursive: true });
    writeFileSync(path.join(wt, 'out.csv'), 'a,b\n1,2');
    const task = await createTask(db, '下载', '验收', 'p');
    const [out] = await catalogOutputFiles(db, repoRoot, task.id, 1, wt, ['out.csv']);
    const dl = await openFileForDownload(repoRoot, out);
    expect(dl).toMatchObject({ sizeBytes: 7, mimeType: 'text/csv', filename: 'out.csv' });
    const chunks: Buffer[] = [];
    for await (const c of dl.stream) chunks.push(c as Buffer);
    expect(Buffer.concat(chunks).toString('utf8')).toBe('a,b\n1,2');
  });

  it('getFileMeta：未知 id 404', async () => {
    const db = await openDb(':memory:');
    const err = await caught(getFileMeta(db, 'nope')) as ContractError;
    expect(err.status).toBe(404);
  });
});

describe('REST 文件合同（/api/files）', () => {
  it('上传 → 元数据 → 下载的来回：multipart 流式落盘；输入拒下载；产物可下载', async () => {
    const repoRoot = repo();
    const { db, base } = await boot(repoRoot);
    const upload = async (fieldName: string, filename: string, content: string, type = 'text/plain') => {
      const form = new FormData();
      form.append(fieldName, new Blob([content], { type }), filename);
      const res = await fetch(`${base}/api/files`, { method: 'POST', headers: { origin: base }, body: form });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    // 上传：暂存输入
    const up = await upload('file', 'hello.txt', 'hello');
    expect(up.status).toBe(200);
    const file = up.body as { id: string; filename: string; mimeType: string; sizeBytes: number; kind: string; taskId: string | null; downloadable: boolean };
    expect(file).toMatchObject({ filename: 'hello.txt', mimeType: 'text/plain', sizeBytes: 5, kind: 'input', taskId: null, downloadable: false });
    expect(readFileSync(path.join(filesRoot(repoRoot), file.id), 'utf8')).toBe('hello');
    // 元数据
    const meta = await fetch(`${base}/api/files/${file.id}`);
    expect(meta.status).toBe(200);
    expect((await meta.json() as Record<string, unknown>)).toMatchObject({ id: file.id, filename: 'hello.txt' });
    // 未知 id → 404
    expect((await fetch(`${base}/api/files/no-such`)).status).toBe(404);
    // 输入拒下载（403 人话）
    const denied = await fetch(`${base}/api/files/${file.id}/content`);
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as { error: string }).error).toContain('不可下载');
    // 编目成产物后可下载（同样的 id 直通 REST 下载）
    const wt = path.join(repoRoot, 'wt-rest');
    mkdirSync(wt, { recursive: true });
    writeFileSync(path.join(wt, '结果.csv'), '列一,列二\n1,2');
    const task = await createTask(db, 'REST 下载', '验收', 'p');
    const [out] = await catalogOutputFiles(db, repoRoot, task.id, 1, wt, ['结果.csv']);
    const dl = await fetch(`${base}/api/files/${out.id}/content`);
    expect(dl.status).toBe(200);
    expect(dl.headers.get('content-type')).toBe('text/csv');
    expect(dl.headers.get('content-disposition')).toContain("attachment");
    expect(dl.headers.get('content-disposition')).toContain(encodeURIComponent('结果.csv'));
    expect(await dl.text()).toBe('列一,列二\n1,2');
    // 非 multipart 的写请求 → 400 人话
    const bad = await fetch(`${base}/api/files`, { method: 'POST', headers: { origin: base, 'content-type': 'application/json' }, body: '{}' });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toContain('multipart');
    // 字段名不是 file → 400
    const wrongField = await upload('doc', 'x.txt', 'x');
    expect(wrongField.status).toBe(400);
    expect((wrongField.body as { error: string }).error).toContain('file');
  });
});

describe('进件材料带文件（fileTask → writeIntakeArtifacts）', () => {
  it('材料校验：fileId 材料（无正文）过；content 与 fileId 都没有才拦', () => {
    expect(parseIntakeMaterials([{ name: '规格书', fileId: 'f-1' }])).toEqual({ ok: true, materials: [{ name: '规格书', fileId: 'f-1' }] });
    expect(parseIntakeMaterials([{ name: '规格书', content: '', fileId: 'f-1' }])).toEqual({ ok: true, materials: [{ name: '规格书', content: '', fileId: 'f-1' }] });
    expect(parseIntakeMaterials([{ name: '规格书' }]).ok).toBe(false);
    expect(parseIntakeMaterials([{ name: '规格书', content: '  ' }]).ok).toBe(false);
    const bad = parseIntakeMaterials([{ name: '规格书' }]);
    if (!bad.ok) expect(bad.error).toContain('缺正文');
  });

  it('fileTask：fileId 材料挂到新任务上，落 kind=file 的进件产物（正文空，files=[fileId]）；文本材料照旧', async () => {
    const repoRoot = repo();
    const { db, c, base } = await boot(repoRoot);
    const form = new FormData();
    form.append('file', new Blob(['规格 v1'], { type: 'text/plain' }), '规格书.txt');
    const up = await (await fetch(`${base}/api/files`, { method: 'POST', headers: { origin: base }, body: form })).json() as { id: string };
    const filed = await c.fileTask({
      title: '带文件提单', acceptanceCriteria: '验收', workflow: 'p',
      materials: [{ name: '规格', fileId: up.id }, { name: '笔录', content: '口头交底' }],
    }) as { filed: string };
    const arts = await listArtifacts(db, filed.filed);
    expect(arts.map(a => [a.name, a.kind])).toEqual([['任务单', 'doc'], ['规格', 'file'], ['笔录', 'doc']]);
    expect(arts[1].files).toEqual([up.id]);
    expect((await getArtifact(db, arts[1].id))?.content).toBeNull(); // 清单不带正文（正文按 id 取），落库是 null
    expect((await getFileMeta(db, up.id)).taskId).toBe(filed.filed); // 文件已挂到任务
    expect((await taskInputFiles(db, filed.filed)).map(f => f.filename)).toEqual(['规格书.txt']);
  });

  it('fileTask：不存在的 fileId 拦下（文件不落库、不挂任务）', async () => {
    const repoRoot = repo();
    const { db, c } = await boot(repoRoot);
    await expect(c.fileTask({ title: '坏文件', acceptanceCriteria: '验收', workflow: 'p', materials: [{ name: '规格', fileId: 'no-such' }] })).rejects.toThrow();
    const tasks = await db.d.select().from(db.t.tasks);
    expect(tasks).toHaveLength(1); // 任务单已建（材料在任务行之后写入），但文件没挂上
    expect((await listArtifacts(db, tasks[0].id)).map(a => a.name)).toEqual(['任务单']);
  });
});

describe('上限常量', () => {
  it('FILE_LIMITS：单文件 500 MB、每任务 500 个、文件名 255（规格数字）', () => {
    expect(FILE_LIMITS.maxFileBytes).toBe(500 * 1024 * 1024);
    expect(FILE_LIMITS.maxFilesPerTask).toBe(500);
    expect(FILE_LIMITS.maxFilenameLength).toBe(255);
  });
});

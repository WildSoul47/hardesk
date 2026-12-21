// 文件（Files，2026-12-21 丙档）：输入与产物是**同一个资源对象**（规格 docs/agent-definition/08-roadmap.md §二「文件」）。
// - 内容落盘：恒为 `<repoRoot>/.hardesk/files/<file id>`（id 是主键，内容定位不依赖列值）；
//   元数据在项目库 files 表（backend/db/project-schema.ts）。上限（shared/schemas/files.ts 的 FILE_LIMITS）：
//   单文件 500 MB、每任务最多挂 500 个文件资源、文件名 1–255 字符。
// - 上传（saveUploadedFile / saveUploadedMultipartFile）：存为暂存输入（task_id 空，提单/补交时才挂）；
//   流式写盘——500 MB 永不整体进内存，超限即断流、清掉半截文件。
// - 挂载（mountInputFiles）：引擎在节点跑之前把任务的输入文件拷进工作树 inputs/，重名加后缀；返回提示词里
//   要列的清单，并把 mountPath 记到文件行（path 列的双重语义见 mountPathOf——存储定位不靠它）。
// - 编目（catalogOutputFiles）：交付后把 file 类产物点名的仓库内相对路径拷进文件库、登记成产物文件
//   （downloadable=true、artifact_id 指回命名产物）——只有编目后的产物可下载。
// - 下载（openFileForDownload）：输入一律 403（使用者本就持有源文件），产物可取。
// 服务层只抛 ContractError（人话），REST / tRPC / 引擎三个调用方共用；错误风格照 backend/memory-stores.ts。
import { copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import path from 'node:path';
import { PassThrough, Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { FILE_LIMITS, filenameIssues } from '../shared/schemas/files.js';
import { ContractError } from './contract-error.js';
import type { ProjectSchema } from './db/project-schema.js';
import type { DbHandle } from './db/pg.js';

export { FILE_LIMITS } from '../shared/schemas/files.js';

/** 文件对象（REST / tRPC / 引擎三个面共用）：scope 只有任务域的文件带；mountPath 只有挂载过的输入有 */
export interface FileObject {
  id: string;
  taskId: string | null;
  kind: 'input' | 'output';
  filename: string;
  mimeType: string;
  sizeBytes: number;
  downloadable: boolean;
  scope: { task: string } | null;
  mountPath: string | null;
  artifactId: number | null;
}

/** 文件内容的存放根：<repoRoot>/.hardesk/files（内容按文件 id 存） */
export function filesRoot(repoRoot: string): string {
  return path.join(repoRoot, '.hardesk', 'files');
}

/** files 表的行形状（列名 → 值，由表定义推导，见 project-schema.ts 头注释） */
type FileDbRow = ProjectSchema['files']['$inferSelect'];

/** path 列的双重语义：内容恒存 `<filesRoot>/<id>`（定位不依赖列值），所以未挂载的行 path=id；
 *  输入挂载后把 mountPath（`inputs/<文件名>`，必含分隔符；id 是 UUID 不含）记进 path 列——引擎重复挂载
 *  与文件清单据此展示「挂在哪」。 */
function mountPathOf(row: Pick<FileDbRow, 'kind' | 'task_id' | 'path'>): string | null {
  return row.kind === 'input' && row.task_id !== null && row.path.includes('/') ? row.path : null;
}

function rowToFileObject(row: FileDbRow): FileObject {
  return {
    id: row.id,
    taskId: row.task_id,
    kind: row.kind,
    filename: row.filename,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    downloadable: row.downloadable,
    scope: row.task_id ? { task: row.task_id } : null,
    mountPath: mountPathOf(row),
    artifactId: row.artifact_id,
  };
}

const FILENAME_LEAD = '文件名不合规格';

/** 文件名先过 shared 的规则（multipart 传来的 filename 也没过这道闸——路径安全不托大） */
function assertFilename(raw: unknown): string {
  const name = String(raw ?? '').trim();
  const problems = filenameIssues(name);
  if (problems.length) throw new ContractError(400, `${FILENAME_LEAD}：${problems.join('；')}`);
  return name;
}

/** 上限的覆盖值（测试用小上限）；数值放宽为 number——FILE_LIMITS 的字面量类型只管缺省值 */
export type FileLimitsOverride = { [K in keyof typeof FILE_LIMITS]?: number };
/** 生效中的上限（缺省值并入覆盖值之后） */
export type FileLimits = { [K in keyof typeof FILE_LIMITS]: number };

function assertLimits(over?: FileLimitsOverride): FileLimits {
  return { ...FILE_LIMITS, ...(over ?? {}) };
}

/** 常见扩展名 → MIME（编目产物时猜不出就 octet-stream；上传以请求声明的为准，不猜） */
const MIME_BY_EXT: Record<string, string> = {
  '.txt': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv', '.json': 'application/json',
  '.log': 'text/plain', '.yml': 'text/yaml', '.yaml': 'text/yaml',
  '.pdf': 'application/pdf', '.html': 'text/html', '.htm': 'text/html', '.xml': 'application/xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.svg': 'image/svg+xml', '.webp': 'image/webp',
  '.zip': 'application/zip', '.gz': 'application/gzip',
  '.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

function mimeOfName(name: string): string {
  return MIME_BY_EXT[path.extname(name).toLowerCase()] ?? 'application/octet-stream';
}

// —— 上传（暂存输入）——————————————————————————————————————————————

/** 流式落盘的共用实现：一边数一边写，超过上限立刻断（上游流一并毁掉——不再读）、半截文件由调用方删。 */
async function streamToFile(stream: Readable, dest: string, maxBytes: number): Promise<number> {
  let written = 0;
  const counting = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      written += chunk.length;
      if (written > maxBytes) {
        cb(new ContractError(413, `文件超过 ${Math.round(maxBytes / (1024 * 1024))} MB 上限——拆小或压缩后再传`, { reason: 'file_too_large' }));
        return;
      }
      cb(null, chunk);
    },
  });
  const ws = createWriteStream(dest);
  try {
    await pipeline(stream, counting, ws);
  } catch (err) {
    stream.destroy();
    ws.destroy();
    throw err;
  }
  return written;
}

/** 存一份上传的文件为暂存输入（taskId 空，提单 attachFilesToTask 时才挂）：流式写盘，超限即断流清尾。
 *  limits 可覆盖（测试用小上限验证「超限不等读完就拒」）。 */
export async function saveUploadedFile(
  db: DbHandle,
  repoRoot: string,
  input: { filename: string; mimeType?: string; stream: Readable; limits?: FileLimitsOverride },
): Promise<FileObject> {
  const limits = assertLimits(input.limits);
  const filename = assertFilename(input.filename);
  const mimeType = input.mimeType?.trim() || 'application/octet-stream';
  mkdirSync(filesRoot(repoRoot), { recursive: true });
  const id = randomUUID();
  const dest = path.join(filesRoot(repoRoot), id);
  let written: number;
  try {
    written = await streamToFile(input.stream, dest, limits.maxFileBytes);
  } catch (err) {
    rmSync(dest, { force: true }); // 半截文件不留尸
    throw err;
  }
  const fl = db.t.files;
  const [row] = await db.d.insert(fl).values({
    id, task_id: null, kind: 'input', filename, mime_type: mimeType,
    size_bytes: written, path: id, artifact_id: null, downloadable: false,
  }).returning();
  return rowToFileObject(row!);
}

// —— multipart 上传的流式解析（REST POST /files 专用）—————————————————————
// Hono 的 c.req.parseBody() 会把整个 body 读进内存（request.arrayBuffer()）——500 MB 不允许。
// 这里直接吃 node:http 的 IncomingMessage，单趟增量解析 multipart 框架：文件部分经 PassThrough
// 边解析边交给 saveUploadedFile 落盘；其余字段丢弃；框架字节也计入总量上限，没有无限吞吐的口子。

function boundaryOf(headers: IncomingHttpHeaders | undefined): string {
  const type = String(headers?.['content-type'] ?? '');
  const m = type.match(/multipart\/form-data\s*;.*boundary=(?:"([^"]+)"|([^;,\s]+))/i);
  const boundary = (m?.[1] ?? m?.[2] ?? '').trim();
  if (!boundary) throw new ContractError(400, '上传须为 multipart/form-data（带 boundary）');
  return boundary;
}

const CRLF = Buffer.from('\r\n');
const HEAD_TAIL = Buffer.from('\r\n\r\n');
const MAX_HEAD_BYTES = 16 * 1024;
const MAX_PARTS = 32; // 表单就是一份 file 字段；多出来的部分只丢不收，这里只是防滥用

/** 把 multipart 请求体里 name=file 的部分流式交给 saveUploadedFile（多个 file 字段取第一个）。
 *  整体上限 = maxFileBytes + 1 MB 框架余量（边界、头部、被丢弃的字段都计入）。 */
export async function saveUploadedMultipartFile(
  db: DbHandle,
  repoRoot: string,
  req: IncomingMessage,
  limits?: FileLimitsOverride,
): Promise<FileObject> {
  const caps = assertLimits(limits);
  const boundary = boundaryOf(req.headers);
  const lead = Buffer.from(`--${boundary}`); // 首边界（preamble 之后）
  const delim = Buffer.from(`\r\n--${boundary}`); // 部分之间的边界
  const totalCap = caps.maxFileBytes + 1024 * 1024;

  const body = req[Symbol.asyncIterator]();
  let buf = Buffer.alloc(0);
  let seen = 0; // 请求体总字节数（框架字节也计）
  let done = false;
  const pull = async (): Promise<void> => {
    if (done) throw new ContractError(400, 'multipart 请求体不完整（连接中断）');
    const { value, done: end } = await body.next();
    if (end) { done = true; return; }
    seen += value.length;
    if (seen > totalCap) throw new ContractError(413, `文件超过 ${Math.round(caps.maxFileBytes / (1024 * 1024))} MB 上限——拆小或压缩后再传`, { reason: 'file_too_large' });
    buf = buf.length ? Buffer.concat([buf, value]) : value;
  };

  let saved: Promise<FileObject> | null = null;
  let pass: PassThrough | null = null;
  const endPart = () => { pass?.end(); pass = null; };
  const startsWithBuf = (b: Buffer, prefix: Buffer): boolean =>
    b.length >= prefix.length && b.subarray(0, prefix.length).equals(prefix);

  try {
    // ① 跳过 preamble，找到首边界 `--boundary`（留半个边界的尾巴跨 chunk 等齐）
    for (;;) {
      const at = buf.indexOf(lead);
      if (at >= 0) { buf = buf.subarray(at + lead.length); break; }
      buf = buf.subarray(Math.max(0, buf.length - (lead.length - 1)));
      await pull();
    }

    // ② 逐部分循环：头部块 → 内容（直到下一边界）→ 边界后缀（`--`=收尾）
    for (let part = 0; part < MAX_PARTS; part++) {
      // 边界后缀：`--`=收尾；否则消费一个 CRLF（传输补齐），进入头部块
      if (startsWithBuf(buf, Buffer.from('--'))) { endPart(); break; }
      if (startsWithBuf(buf, CRLF)) buf = buf.subarray(2);
      let head: Buffer;
      for (;;) {
        const at = buf.indexOf(HEAD_TAIL);
        if (at >= 0) { head = buf.subarray(0, at); buf = buf.subarray(at + HEAD_TAIL.length); break; }
        if (buf.length > MAX_HEAD_BYTES) throw new ContractError(400, 'multipart 头部块过大');
        await pull();
      }
      const text = head.toString('utf8');
      const name = /name="([^"]*)"/.exec(text)?.[1] ?? '';
      const filenameRaw = /filename\*=(?:utf-8|UTF-8)''([!#$%&'*+.^\w|~-]+)/i.exec(text)?.[1]
        ?? /filename="((?:[^"\\]|\\.)*)"/.exec(text)?.[1]?.replaceAll('\\"', '"');
      const partType = /^content-type:[ \t]*(.+)[ \t]*$/im.exec(text)?.[1] ?? '';
      const isFile = name === 'file' && filenameRaw !== undefined && !saved;
      if (isFile) {
        pass = new PassThrough();
        pass.on('error', () => { /* 超限断流时写端已毁：这里不再炸 unhandled */ });
        let decoded = String(filenameRaw);
        try { decoded = decodeURIComponent(decoded); } catch { /* filename* 的百分号编码坏了就按原样收 */ }
        saved = saveUploadedFile(db, repoRoot, {
          filename: decoded,
          mimeType: partType || 'application/octet-stream',
          stream: pass,
          limits: caps,
        });
        void saved.catch(() => { /* 稍后 return await saved 处取同一份拒绝——这里先标记已处理，防中途异常时变成 unhandled */ });
      }
      // 内容：直到下一边界；尾部留 window 字节跨 chunk 等齐
      for (;;) {
        const at = buf.indexOf(delim);
        if (at >= 0) {
          if (at > 0) await emit(buf.subarray(0, at));
          buf = buf.subarray(at + delim.length);
          break;
        }
        const keep = Math.min(buf.length, delim.length - 1);
        const safeEnd = buf.length - keep;
        if (safeEnd > 0) await emit(buf.subarray(0, safeEnd));
        buf = buf.subarray(Math.max(0, safeEnd));
        await pull();
      }
      endPart();
    }
    if (!saved) throw new ContractError(400, 'multipart 里缺 file 字段（字段名=file）');
    // 收尾边界之后还有尾巴（最后的 \r\n 等）：读到 EOF 再回包——提前回包会让 @hono/node-server 拆 socket，
    // 客户端（fetch/XHR）看到「连接被掐断」。tail 超总量上限同样拒（没有闭合边界的恶意大尾巴）。
    while (!done) await pull();
    return await saved;
  } catch (err) {
    if (saved) void saved.catch(() => { /* 真错误是当前正在抛的这份；这里只防 unhandled */ });
    // 清理分两档：413（超限止损/流已坏）断连接——上传中的客户端要的就是「别再传了」；
    // 校验类 400（缺 file 字段、缺边界、请求体不完整）要收干剩下的请求体再回包——keep-alive 连接
    // 带着没读的尾巴回包，下一个请求就串台；req.destroy() 同样会掐断回包（fetch 报 other side closed）。
    if (err instanceof ContractError && err.status === 413) {
      req.destroy();
    } else if (!done) {
      try { while (!done) await pull(); } catch { req.destroy(); }
    }
    throw err;
  }

  async function emit(piece: Buffer): Promise<void> {
    if (!pass || pass.destroyed) return; // 非 file 字段丢弃；落盘已断（超限）就不再喂
    if (!pass.write(piece)) await new Promise<void>(resolve => pass!.once('drain', resolve));
  }
}

// —— 挂任务 / 列清单 ——————————————————————————————————————————————

/** 把暂存文件挂到任务上（提单建档、补交材料共用）。拒绝：未知 id、已挂在别的任务上、超出每任务上限。
 *  已挂在本任务上的 id 原样幂等。返回按入参顺序的文件对象。limits 可覆盖（测试用小上限）。 */
export async function attachFilesToTask(db: DbHandle, taskId: string, fileIds: string[], limits?: FileLimitsOverride): Promise<FileObject[]> {
  const caps = assertLimits(limits);
  const ids = [...new Set(fileIds.filter(id => typeof id === 'string' && id))];
  if (ids.length === 0) return [];
  const fl = db.t.files;
  const rows = await db.d.select().from(fl).where(inArray(fl.id, ids));
  const byId = new Map(rows.map(r => [r.id, r]));
  const unknown = ids.filter(id => !byId.has(id));
  if (unknown.length) {
    throw new ContractError(404, `找不到文件资源 ${unknown.join('、')}——可能是上传没完成，或 id 传错了`, { reason: 'file_not_found' });
  }
  const elsewhere = ids.filter((id) => {
    const row = byId.get(id)!;
    return row.task_id !== null && row.task_id !== taskId;
  });
  if (elsewhere.length) {
    throw new ContractError(409, `文件 ${elsewhere.join('、')} 已经挂在别的任务上了——一份材料只跟一个任务走`, { reason: 'already_attached' });
  }
  const [countRow] = await db.d.select({ c: sql<number>`count(*)::int` }).from(fl).where(eq(fl.task_id, taskId));
  const fresh = ids.filter(id => byId.get(id)!.task_id === null).length;
  if (countRow!.c + fresh > caps.maxFilesPerTask) {
    throw new ContractError(409, `一个任务最多挂 ${caps.maxFilesPerTask} 个文件资源——这个任务已挂 ${countRow!.c} 个，再加 ${fresh} 个就超了`, { reason: 'too_many_files' });
  }
  await db.d.update(fl).set({ task_id: taskId }).where(inArray(fl.id, ids));
  const after = await db.d.select().from(fl).where(inArray(fl.id, ids));
  const order = new Map(ids.map((id, i) => [id, i]));
  return after.map(rowToFileObject).sort((a, b) => order.get(a.id)! - order.get(b.id)!);
}

/** 任务的输入文件（挂载用的清单：提单材料里的真文件；按入库时间顺排，同刻按名字） */
export async function taskInputFiles(db: DbHandle, taskId: string): Promise<FileObject[]> {
  const fl = db.t.files;
  const rows = await db.d.select().from(fl)
    .where(and(eq(fl.task_id, taskId), eq(fl.kind, 'input')))
    .orderBy(asc(fl.created_at), asc(fl.filename));
  return rows.map(rowToFileObject);
}

/** 任务的全部文件（输入＋编目产物；文件清单页/任务台共用；按入库时间顺排，同刻按名字） */
export async function listTaskFiles(db: DbHandle, taskId: string): Promise<FileObject[]> {
  const fl = db.t.files;
  const rows = await db.d.select().from(fl).where(eq(fl.task_id, taskId))
    .orderBy(asc(fl.created_at), asc(fl.filename));
  return rows.map(rowToFileObject);
}

/** 按 id 取文件元数据（REST GET /files/:id）；没有=404 人话 */
export async function getFileMeta(db: DbHandle, id: string): Promise<FileObject> {
  const [row] = await db.d.select().from(db.t.files).where(eq(db.t.files.id, id));
  if (!row) throw new ContractError(404, `找不到文件资源 ${id}`, { reason: 'file_not_found' });
  return rowToFileObject(row);
}

// —— 挂载（引擎在节点跑之前调）与编目（交付之后调）——————————————————

/** 工作树内不重名的落地名：重名加 -2、-3 后缀（report.pdf → report-2.pdf） */
function dedupeName(name: string, taken: Set<string>): string {
  if (!taken.has(name)) return name;
  const ext = path.extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  for (let n = 2; ; n++) {
    const candidate = `${stem}-${n}${ext}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** 节点跑之前：把任务的输入文件拷进 <worktree>/inputs/（重名加 -2、-3 后缀），返回提示词要列的清单
 *  （mountPath 是工作树内相对路径，如 inputs/report.pdf），并把 mountPath 记到文件行（path 列，见 mountPathOf；
 *  db 缺省=只拷不记——引擎会传）。 */
export async function mountInputFiles(
  repoRoot: string,
  worktreePath: string,
  files: readonly FileObject[],
  db?: DbHandle,
): Promise<{ name: string; mountPath: string; mimeType?: string; sizeBytes?: number }[]> {
  const inputsDir = path.join(worktreePath, 'inputs');
  mkdirSync(inputsDir, { recursive: true });
  const out: { name: string; mountPath: string; mimeType?: string; sizeBytes?: number }[] = [];
  for (const file of files) {
    if (file.kind !== 'input') continue; // 只有输入挂载；产物在工作树里本来就有
    const taken = new Set(out.map(o => o.mountPath.split('/').at(-1)!));
    const mountName = dedupeName(file.filename, taken);
    const mountPath = `inputs/${mountName}`;
    copyFileSync(path.join(filesRoot(repoRoot), file.id), path.join(inputsDir, mountName));
    out.push({ name: file.filename, mountPath, mimeType: file.mimeType, sizeBytes: file.sizeBytes });
    if (db && mountPath !== file.mountPath) {
      await db.d.update(db.t.files).set({ path: mountPath }).where(eq(db.t.files.id, file.id));
    }
  }
  return out;
}

/** 交付之后：把 file 类产物点名的仓库内相对路径拷进文件库，登记成产物文件（downloadable=true、artifact_id 指回
 *  那份命名产物）。缺的路径静默跳过（管线在交付闸已验过文件齐不齐）；跑出工作树的路径一律不收。 */
export async function catalogOutputFiles(
  db: DbHandle,
  repoRoot: string,
  taskId: string,
  artifactId: number,
  worktreePath: string,
  relPaths: string[],
): Promise<FileObject[]> {
  const out: FileObject[] = [];
  mkdirSync(filesRoot(repoRoot), { recursive: true });
  for (const rel of relPaths) {
    const root = path.resolve(worktreePath);
    const abs = path.resolve(root, rel);
    if (!abs.startsWith(root + path.sep)) continue; // 越出工作树的路径不收（含兄弟目录同名前缀）
    if (!existsSync(abs) || !statSync(abs).isFile()) continue; // 缺了就跳过（交付闸已验）
    const filename = path.basename(abs);
    if (filenameIssues(filename).length) continue;
    const id = randomUUID();
    copyFileSync(abs, path.join(filesRoot(repoRoot), id));
    const size = statSync(abs).size;
    const fl = db.t.files;
    const [row] = await db.d.insert(fl).values({
      id, task_id: taskId, kind: 'output', filename, mime_type: mimeOfName(filename),
      size_bytes: size, path: id, artifact_id: artifactId, downloadable: true,
    }).returning();
    out.push(rowToFileObject(row!));
  }
  return out;
}

// —— 下载（只有编目后的产物可下载）————————————————————————————————

/** 下载打开：输入一律 403（使用者本就持有源文件；可下载的只有编目后的产物）。内容按 id 从文件库流式读。 */
export async function openFileForDownload(repoRoot: string, file: FileObject): Promise<{
  stream: Readable; sizeBytes: number; mimeType: string; filename: string;
}> {
  if (!file.downloadable || file.kind !== 'output') {
    throw new ContractError(403, '输入文件不可下载——上传的材料你自己手里就有，能下载的只有编目后的产物', { reason: 'not_downloadable' });
  }
  const abs = path.join(filesRoot(repoRoot), file.id);
  if (!existsSync(abs)) throw new ContractError(404, `文件内容不在文件库里（${file.filename}）——可能被清理了`, { reason: 'content_missing' });
  return { stream: createReadStream(abs), sizeBytes: file.sizeBytes, mimeType: file.mimeType, filename: file.filename };
}

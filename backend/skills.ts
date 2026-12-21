// 技能库（Slice 2.8，格式照抄 Anthropic Claude Skills / hub 同构）：
// 仓根 SKILLS/<identifier>/SKILL.md = frontmatter（name/description 必填，version 可选）+ markdown 正文。
// 无 frontmatter 时兜底：name=首个 H1，description=首段（截 300 字）——兼容裸技能文件。
// 版本（2026-12-21 甲档）：版本=SKILL.md frontmatter 的 version 键，缺省 '1'。首次见到某版本就把全文记进
// skill_versions 快照表（幂等，版本不可变——同版本内容不一致时保留首份并告警）。钉住（pinned）的挂载解析到
// 快照并把 SKILL.md 物化到 .hardesk/skill-versions/<id>/<version>/，摘牌（目录移出 SKILLS/）不影响它们。
// 消费（v1）：pinned 技能正文全文进该卡 systemPrompt（hub SkillContextProvider 同款语义）；
// auto 技能进军团技能池（界面展示，activateSkill 惰性加载随 Slice 3 工具层）。
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { and, asc, eq } from 'drizzle-orm';
import { formatZodError } from '../shared/schemas/format.js';
import { normalizeSkillVersion, skillBindingSchema, type NormalizedSkillBinding, type SkillBinding, type SkillMode } from '../shared/schemas/skills.js';
import type { DbHandle } from './db/pg.js';
import { ContractError } from './contract-error.js';

export type { NormalizedSkillBinding, SkillBinding, SkillMode };

const RETIRED_SKILLS = new Set(['plane-tools', 'plane-signoff']);

/** 旧项目可带着这些绑定升级，但不再加载或校验已退役的技能。 */
export function activeSkillBindings(bindings: SkillBinding[]): SkillBinding[] {
  return bindings.filter(b => !RETIRED_SKILLS.has(typeof b === 'string' ? b : b.identifier));
}

export interface SkillManifest {
  identifier: string; // 目录名（绑定键）
  name: string;
  description: string;
  version: string; // frontmatter 的 version 键；缺省 '1'（规格 03 §5：省略或 latest=跟随最新）
  dir: string;
  content: string; // 正文（不含 frontmatter）
  raw: string; // SKILL.md 全文（含 frontmatter）——快照与钉版物化都抄它
  resources: string[]; // 同目录非 SKILL.md 文件（参考材料名册）
}

/** 一条技能挂载（Agent 定义里的 skills[] 条目，规格 03 §5）：version 省略=跟随最新，具体版本=钉住 */
export interface SkillMountRef { id: string; version?: string; mode?: SkillMode }
/** 解析结果：text 一律是不含 frontmatter 的正文（latest=现文件；钉版=快照）；钉版的 dir 指向物化副本；name＝frontmatter 的 name（钉旧版时取自快照自己） */
export interface ResolvedSkillMount { id: string; name: string; version: string; text: string; dir: string; mode?: SkillMode }

/** 极简 frontmatter：--- 块内 key: value（零依赖；值不跨行，够用） */
function parseFrontmatter(text: string): { fm: Record<string, string>; body: string } {
  if (!text.startsWith('---')) return { fm: {}, body: text };
  const end = text.indexOf('\n---', 3);
  if (end === -1) return { fm: {}, body: text };
  const fm: Record<string, string> = {};
  for (const line of text.slice(4, end).split('\n')) {
    const m = line.match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/);
    if (m) fm[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
  }
  return { fm, body: text.slice(end + 4).replace(/^\n+/, '') };
}

/** 无 frontmatter 兜底（hub parser 同规）：name=首 H1；description=首段截 300 */
function deriveFromContent(body: string): { name: string; description: string } {
  const h1 = body.match(/^#\s+(.+)$/m)?.[1]?.trim();
  const firstPara = body.split(/\n\s*\n/).find(p => p.trim() && !p.trim().startsWith('#'))?.trim() ?? '';
  return {
    name: h1 ?? '（未命名技能）',
    description: firstPara.replace(/[#>*-]/g, '').trim().slice(0, 300),
  };
}

/** 技能文件里的版本：frontmatter 的 version 键；缺省/空='1'（规格 03 §5） */
export function skillFileVersion(text: string): string {
  return parseFrontmatter(text).fm.version?.trim() || '1';
}

/** 标识/版本要当目录名用（钉版物化在 .hardesk/skill-versions/<id>/<version>/），挡掉路径分隔与相对跳转 */
function assertPathSafe(kind: string, value: string): void {
  if (!/^[\w][\w.-]*$/.test(value) || value === '.' || value === '..') {
    throw new ContractError(400, `技能${kind}「${value}」不合法——只能用字母、数字、点、连字符、下划线（它要当目录名用）`);
  }
}

/** 快照输入：技能身份 + 全文（loadSkills 的清单或上传的整份文件都能给） */
type SnapshotInput = { identifier: string; version: string; raw: string };

/** 首见录快照（幂等）：该版本还没有快照就记全文；已有且内容不同=不一致——保留首份（版本不可变）并经 warn 告警。
 *  调用点：tRPC skills 查询（界面每次开技能库）与 resolveSkillMounts（引擎解析挂载）——都是「见到技能」的地方。 */
export async function snapshotSkillVersions(db: DbHandle, skills: SnapshotInput[], opts: { warn?: (msg: string) => void } = {}): Promise<void> {
  const sv = db.t.skill_versions;
  for (const s of skills) {
    const rows = await db.d.select({ content: sv.content }).from(sv)
      .where(and(eq(sv.skill_id, s.identifier), eq(sv.version, s.version))).limit(1);
    if (rows.length > 0) {
      if (rows[0]!.content !== s.raw) {
        opts.warn?.(`技能「${s.identifier}」第 ${s.version} 版的快照已存在且与 SKILLS/ 现文不一致——保留首份快照（版本不可变），跟随最新的挂载以文件为准`);
      }
      continue;
    }
    await db.d.insert(sv).values({ skill_id: s.identifier, version: s.version, content: s.raw }).onConflictDoNothing();
  }
}

/** 已记录的版本（按入库先后）：钉版报错时点名「有哪些可钉」用 */
async function recordedVersions(db: DbHandle, skillId: string): Promise<string[]> {
  const sv = db.t.skill_versions;
  return (await db.d.select({ version: sv.version }).from(sv).where(eq(sv.skill_id, skillId)).orderBy(asc(sv.id))).map(r => r.version);
}

/** 把钉版快照物化成目录（<repoRoot>/.hardesk/skill-versions/<id>/<version>/SKILL.md，缺文件才写）：
 *  摘牌移走 SKILLS/<id> 后，钉住的 Agent 照常拿得到一个能交给执行器的目录。已存在则原样复用（幂等）。 */
function materializePinned(repoRoot: string, id: string, version: string, fullText: string): string {
  assertPathSafe('标识', id);
  assertPathSafe('版本', version);
  const dir = path.join(repoRoot, '.hardesk', 'skill-versions', id, version);
  const file = path.join(dir, 'SKILL.md');
  if (!existsSync(file)) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, fullText);
  }
  return dir;
}

/** 解析技能挂载（规格 03 §5：版本在创建会话时固定——引擎开工前对每个挂载调这里）：
 *  跟随最新 → 现文件（dir=SKILLS/<id>），顺带首见录快照；钉住 → 快照全文 + 物化目录。
 *  未知技能 / 不存在的钉版都抛人话（钉版报错点名该技能已记录的全部版本）。 */
export async function resolveSkillMounts(repoRoot: string, db: DbHandle, mounts: SkillMountRef[], opts: { warn?: (msg: string) => void } = {}): Promise<ResolvedSkillMount[]> {
  const warn = opts.warn ?? ((msg: string) => console.warn(`[skills] ${msg}`));
  const skills = loadSkills(repoRoot, { warn });
  const out: ResolvedSkillMount[] = [];
  for (const mount of mounts) {
    const wanted = normalizeSkillVersion(mount.version);
    if (wanted === undefined) {
      const s = skills.find(x => x.identifier === mount.id);
      if (!s) throw new ContractError(404, `技能「${mount.id}」不在技能库——SKILLS/ 目录查名，或先建目录（摘了牌的技能只能钉住已记录的版本）`);
      await snapshotSkillVersions(db, [s], { warn });
      out.push({ id: s.identifier, name: s.name, version: s.version, text: s.content, dir: s.dir, ...(mount.mode ? { mode: mount.mode } : {}) });
    } else {
      const sv = db.t.skill_versions;
      const rows = await db.d.select({ content: sv.content }).from(sv)
        .where(and(eq(sv.skill_id, mount.id), eq(sv.version, wanted))).limit(1);
      if (rows.length === 0) {
        const known = await recordedVersions(db, mount.id);
        throw new ContractError(404, `技能「${mount.id}」没有钉住的版本「${wanted}」——已记录的版本：${known.length ? known.join('、') : '（无）'}；改成 latest 或已记录的版本，或先在技能库上传该版本`);
      }
      const parsed = parseFrontmatter(rows[0]!.content); // 快照存全文（含 frontmatter）；注入提示词用正文，与 latest 同规
      out.push({
        id: mount.id,
        name: parsed.fm.name || mount.id, // 钉的是旧版时技能库里的现文件已是别的版本，名字只能从快照自己取
        version: wanted,
        text: parsed.body.trim(),
        dir: materializePinned(repoRoot, mount.id, wanted, rows[0]!.content),
        ...(mount.mode ? { mode: mount.mode } : {}),
      });
    }
  }
  return out;
}

/** 钉版核对（保存期兄弟函数，agentDefinitionProblems 一族）：钉住的具体版本必须已有快照；跟随最新不用查。
 *  返回人话列表（空=放行），不抛——保存入口要一次列全所有问题。 */
export async function skillVersionProblems(db: DbHandle, mounts: SkillMountRef[], at: string): Promise<string[]> {
  const problems: string[] = [];
  for (const mount of mounts) {
    const wanted = normalizeSkillVersion(mount.version);
    if (wanted === undefined) continue; // 省略或 latest=跟随最新，没有「必须已存在」一说
    const sv = db.t.skill_versions;
    const rows = await db.d.select({ version: sv.version }).from(sv)
      .where(and(eq(sv.skill_id, mount.id), eq(sv.version, wanted))).limit(1);
    if (rows.length > 0) continue;
    const known = await recordedVersions(db, mount.id);
    problems.push(`${at}的技能「${mount.id}」钉住的版本「${wanted}」还没有记录——已记录的版本：${known.length ? known.join('、') : '（无）'}；改成 latest 或已记录的版本，或先在技能库上传该版本`);
  }
  return problems;
}

/** 上传新版本（设置页技能库）：整份 SKILL.md 落盘 + 首见录快照。版本以文件 frontmatter 为准
 *  （入参 version 与之不一致=拒收；两者都缺='1'）；同版本快照已存在且内容不同=拒收（版本不可变）。
 *  落盘后失效技能缓存——同进程立刻读到新文。 */
export async function uploadSkillVersion(repoRoot: string, db: DbHandle, identifier: string, content: string, version?: string): Promise<{ identifier: string; version: string }> {
  assertPathSafe('标识', identifier);
  const skillDir = path.join(repoRoot, 'SKILLS', identifier);
  if (!existsSync(skillDir)) throw new ContractError(404, `技能「${identifier}」不在 SKILLS/——上传新版本前先建目录（新技能直接建目录放 SKILL.md）`);
  const fileVersion = skillFileVersion(content);
  if (version !== undefined && version !== fileVersion) {
    throw new ContractError(400, `上传的版本号（${version}）与 SKILL.md frontmatter 里的 version（${fileVersion}）不一致——改成一致，或省略 version 让文件说了算`);
  }
  const sv = db.t.skill_versions;
  const rows = await db.d.select({ content: sv.content }).from(sv)
    .where(and(eq(sv.skill_id, identifier), eq(sv.version, fileVersion))).limit(1);
  if (rows.length > 0 && rows[0]!.content !== content) {
    throw new ContractError(409, `技能「${identifier}」第 ${fileVersion} 版已有快照且内容不同——版本不可变，请换一个新的版本号再传`);
  }
  writeFileSync(path.join(skillDir, 'SKILL.md'), content);
  invalidateSkillsCache(repoRoot);
  await snapshotSkillVersions(db, [{ identifier, version: fileVersion, raw: content }]);
  return { identifier, version: fileVersion };
}

/** 摘牌（设置页技能库）：把技能目录移出 SKILLS/；快照留存，钉住该技能的 Agent 照常解析（物化目录照给）。
 *  跟随最新的挂载会解析失败——引擎入口报「不在技能库」。 */
export function retireSkill(repoRoot: string, identifier: string): void {
  assertPathSafe('标识', identifier);
  const dir = path.join(repoRoot, 'SKILLS', identifier);
  if (!existsSync(dir)) throw new ContractError(404, `技能「${identifier}」不在 SKILLS/——没有可摘牌的目录`);
  rmSync(dir, { recursive: true, force: true });
  invalidateSkillsCache(repoRoot);
}

// 进程级缓存（键=repoRoot），按指纹失效（2026-12-21）：指纹＝SKILLS/ 目录、每个技能目录与 SKILL.md 的修改时间与大小。
// 指纹对上才用缓存——人在仓库里直接改 SKILLS/、或合并带进来新的技能，下一次解析读到的就是新的，不用重启；
// 上传/摘牌落盘后照旧 invalidate。算指纹只要十几次 stat，比每个节点开跑都重读全部技能文件便宜得多。
const cache = new Map<string, { fingerprint: string; skills: SkillManifest[] }>();

export function invalidateSkillsCache(repoRoot?: string): void {
  if (repoRoot) cache.delete(repoRoot);
  else cache.clear();
}

/** SKILLS/ 的现状指纹：目录与文件的修改时间、大小；技能目录里增删文件（参考材料）也会变。目录不存在＝空串 */
function skillsFingerprint(root: string): string {
  const dir = path.join(root, 'SKILLS');
  if (!existsSync(dir)) return '';
  const parts: string[] = [`${statSync(dir).mtimeMs}`];
  for (const name of readdirSync(dir).sort()) {
    const sub = path.join(dir, name);
    const st = statSync(sub, { throwIfNoEntry: false });
    if (!st) continue;
    if (!st.isDirectory()) { parts.push(`${name}:${st.mtimeMs}:${st.size}`); continue; }
    parts.push(`${name}:${st.mtimeMs}`);
    const file = statSync(path.join(sub, 'SKILL.md'), { throwIfNoEntry: false });
    if (file) parts.push(`${name}/SKILL.md:${file.mtimeMs}:${file.size}`);
  }
  return parts.join('|');
}

/** 载入仓根 SKILLS/：目录不存在=空数组不炸；坏技能跳过并带警告（不拦引擎）。
 *  版本随文件读（frontmatter 的 version 键，缺省 '1'）；进程级缓存按指纹失效（见 cache）。 */
export function loadSkills(repoRoot: string, opts: { warn?: (msg: string) => void } = {}): SkillManifest[] {
  const fingerprint = skillsFingerprint(repoRoot);
  const hit = cache.get(repoRoot);
  if (hit && hit.fingerprint === fingerprint) return hit.skills;
  const dir = path.join(repoRoot, 'SKILLS');
  if (!existsSync(dir)) return [];
  const out: SkillManifest[] = [];
  for (const name of readdirSync(dir)) {
    const sub = path.join(dir, name);
    if (!statSync(sub).isDirectory() || name.startsWith('.') || name.startsWith('_') || RETIRED_SKILLS.has(name)) continue;
    const file = path.join(sub, 'SKILL.md');
    if (!existsSync(file)) continue;
    const raw = readFileSync(file, 'utf8');
    const { fm, body } = parseFrontmatter(raw);
    if (!fm.name && !body.match(/^#\s+/m)) {
      opts.warn?.(`SKILLS/${name}/SKILL.md 无 frontmatter 也无 H1，跳过`);
      continue;
    }
    const derived = fm.name ? { name: fm.name, description: fm.description ?? '' } : deriveFromContent(body);
    if (!derived.description) opts.warn?.(`SKILLS/${name}/SKILL.md 缺 description（frontmatter 或首段）`);
    out.push({
      identifier: name,
      name: derived.name,
      description: derived.description,
      version: skillFileVersion(raw),
      dir: sub,
      content: body.trim(),
      raw,
      resources: readdirSync(sub).filter(f => f !== 'SKILL.md' && !f.startsWith('.')),
    });
  }
  cache.set(repoRoot, { fingerprint, skills: out });
  return out;
}

/** 绑一化：裸字符串=pinned（懒升级，hub 同款）；对象 mode 缺省 pinned。规则在 shared 的 schema；
 *  不合规的条目与已退役的技能都跳过（配置入口另有 validateBindings 指路）。 */
export function normalizeBindings(bindings: SkillBinding[] | null | undefined): NormalizedSkillBinding[] {
  return (bindings ?? []).flatMap((binding) => {
    const parsed = skillBindingSchema.safeParse(binding);
    return parsed.success && !RETIRED_SKILLS.has(parsed.data.identifier) ? [parsed.data] : [];
  });
}

/** pinned 技能正文 → systemPrompt 附加段（hub SkillContextProvider 同款：全文直注） */
export function pinnedSkillPrompt(skills: SkillManifest[], bindings: SkillBinding[] | null | undefined): string {
  const parts: string[] = [];
  for (const b of normalizeBindings(bindings)) {
    if (b.mode !== 'pinned') continue;
    const s = skills.find(x => x.identifier === b.identifier);
    if (!s) continue; // 未知 identifier 不炸（校验在配置入口管）
    parts.push(`## 技能：${s.name}\n${s.content}${s.resources.length ? `\n（参考材料：${s.resources.join('、')}——随任务上下文提供）` : ''}`);
  }
  return parts.join('\n\n');
}

/** 卡片行为模式档 → systemPrompt 提示行（硬闸随 Slice 3 工位接线，先声明语义） */
export function modePrompt(mode: 'auto' | 'plan' | 'ask' | 'implement'): string {
  const lines: Record<string, string> = {
    auto: '自主执行：按验收标准直接交付，卡壳再问人',
    plan: '只出方案不动工：输出计划/拆解/风险评估，不写产品代码',
    ask: '问答模式：答疑与咨询为主，不主动改任何东西',
    implement: '施工模式：专注落地实现，方案由上游给',
  };
  return `【行为模式：${mode}】${lines[mode]}`;
}

/** 绑定校验（config 入口用）：每条先过 shared 的 schema（标识非空、mode 只认三态），identifier 必须在 SKILLS/ 里 → 人话报错 */
export function validateBindings(repoRoot: string, bindingsBySlug: { slug: string; bindings: SkillBinding[] | null | undefined }[]): string[] {
  const problems: string[] = [];
  const skills = loadSkills(repoRoot);
  const known = new Set(skills.map(s => s.identifier));
  for (const { slug, bindings } of bindingsBySlug) {
    for (const binding of bindings ?? []) {
      const identifier = typeof binding === 'string' ? binding : (binding?.identifier ?? '');
      if (RETIRED_SKILLS.has(identifier)) continue;
      const parsed = skillBindingSchema.safeParse(binding);
      if (!parsed.success) {
        for (const problem of formatZodError(parsed.error, { locate: false }).errors) problems.push(`agents.${slug}.skills「${identifier}」${problem}`);
        continue;
      }
      if (!known.has(parsed.data.identifier)) problems.push(`agents.${slug}.skills 引用未知技能「${parsed.data.identifier}」（SKILLS/ 目录查名，或先建目录）`);
    }
  }
  return problems;
}

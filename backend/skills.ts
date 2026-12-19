// 技能库（Slice 2.8，格式照抄 Anthropic Claude Skills / hub 同构）：
// 仓根 SKILLS/<identifier>/SKILL.md = frontmatter（name/description 必填）+ markdown 正文。
// 无 frontmatter 时兜底：name=首个 H1，description=首段（截 300 字）——兼容裸技能文件。
// 消费（v1）：pinned 技能正文全文进该卡 systemPrompt（hub SkillContextProvider 同款语义）；
// auto 技能进军团技能池（界面展示，activateSkill 惰性加载随 Slice 3 工具层）。
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { formatZodError } from '../shared/schemas/format.js';
import { skillBindingSchema, type NormalizedSkillBinding, type SkillBinding } from '../shared/schemas/skills.js';

export type { NormalizedSkillBinding, SkillBinding };

const RETIRED_SKILLS = new Set(['plane-tools', 'plane-signoff']);

/** 旧项目可带着这些绑定升级，但不再加载或校验已退役的技能。 */
export function activeSkillBindings(bindings: SkillBinding[]): SkillBinding[] {
  return bindings.filter(b => !RETIRED_SKILLS.has(typeof b === 'string' ? b : b.identifier));
}

export interface SkillManifest {
  identifier: string; // 目录名（绑定键）
  name: string;
  description: string;
  dir: string;
  content: string; // 正文（不含 frontmatter）
  resources: string[]; // 同目录非 SKILL.md 文件（参考材料名册）
}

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

// 进程级缓存（键=repoRoot）：resolveSlot/profileOf 高频调，不反复读盘；
// 配置落盘（PUT /api/config）后 invalidate 重读——技能文件改动走配置保存或重启。
const cache = new Map<string, SkillManifest[]>();

export function invalidateSkillsCache(repoRoot?: string): void {
  if (repoRoot) cache.delete(repoRoot);
  else cache.clear();
}

/** 载入仓根 SKILLS/：目录不存在=空数组不炸；坏技能跳过并带警告（不拦引擎） */
export function loadSkills(repoRoot: string, opts: { warn?: (msg: string) => void } = {}): SkillManifest[] {
  const hit = cache.get(repoRoot);
  if (hit) return hit;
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
      dir: sub,
      content: body.trim(),
      resources: readdirSync(sub).filter(f => f !== 'SKILL.md' && !f.startsWith('.')),
    });
  }
  cache.set(repoRoot, out);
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

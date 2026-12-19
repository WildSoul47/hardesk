// 技能绑定（前后端共用）：hardesk.json 的 skills[] 与库里 agents.skills 的写法，以及 Zod schema。
// 约束同 shared/schemas/common.ts：只依赖 zod 与 shared/ 内部的相对路径，不碰 Node 与浏览器 API。
import { z } from 'zod';

/** 绑定三态：pinned=全文注入 / auto=按需取用 / disabled=保留绑定不注入 */
export const SKILL_MODES = ['pinned', 'auto', 'disabled'] as const;
export type SkillMode = (typeof SKILL_MODES)[number];

/** 绑定的原始写法（配置文件、库里的 JSON 列）：裸字符串=pinned（懒升级，hub 同款）；对象可指三态 */
export type SkillBinding = string | { identifier: string; mode?: SkillMode };
/** 读出来的形状：一律是对象，mode 必有 */
export type NormalizedSkillBinding = { identifier: string; mode: SkillMode };

const skillModeSchema = z.enum(SKILL_MODES, { error: (issue) => `mode 只认 pinned/auto/disabled（收到 ${JSON.stringify(issue.input)}）` });
const identifier = z.string({ error: '技能标识不能为空' }).min(1, '技能标识不能为空');

/** 一条绑定的读法：裸字符串=pinned；对象 mode 缺省 pinned */
export const skillBindingSchema: z.ZodType<NormalizedSkillBinding, SkillBinding> = z.preprocess(
  (binding) => (typeof binding === 'string' ? { identifier: binding } : binding),
  z.object({ identifier, mode: skillModeSchema.default('pinned') }, { error: '技能绑定须为字符串或 { identifier, mode }' }),
);

/** 库里 agents.skills 一列（JSON 文本）：读出来保持原样（裸字符串仍是字符串），不合规范的条目丢弃、不连累整张卡；
 *  这一列是空的或不是数组=null（「没写」）。mode 的缺省留给 skillBindingSchema 在读法里补。 */
export function storedSkillBindings(raw: string | null): SkillBinding[] | null {
  if (raw === null) return null;
  const list: unknown = JSON.parse(raw);
  if (!Array.isArray(list)) return null;
  return list.filter((entry): entry is SkillBinding => {
    if (typeof entry === 'string') return entry !== '';
    return typeof entry?.identifier === 'string' && entry.identifier !== '' && skillBindingSchema.safeParse(entry).success;
  });
}

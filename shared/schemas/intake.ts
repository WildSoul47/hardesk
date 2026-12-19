// 进件产物（前后端共用）：名称、上限，以及提单材料的 Zod schema。约束同 shared/schemas/common.ts：只依赖 zod 与
// shared/ 内部的相对路径，不碰 Node 与浏览器 API。
// 任务单一创建就自带一份「任务单」；提单时可附命名的文本材料。二者都是产物，
// 下游节点在 receives 里接收任务单、在 materials 里点名要哪些材料，缺了会停下等人（任务页可补交）。

import { z } from 'zod';

/** 进件固定交付的那份产物：提单时的标题＋验收标准 */
export const TASK_SHEET_ARTIFACT = '任务单';
/** 进件产物在产物表里的交付方 */
export const INTAKE_PRODUCER = '进件';
export const INTAKE_MATERIALS_MAX = 20;
/** 单份产物正文上限（字节；超限拒收） */
export const ARTIFACT_MAX_CHARS = 64 * 1024;

/** UTF-8 字节数（与 Node 的 Buffer.byteLength 一致），浏览器里也能跑 */
const utf8Bytes = (text: string): number => new TextEncoder().encode(text).length;

/** 一份材料：名称非空、不超过 200 字、不叫「任务单」；正文非空、单份不超上限 */
export const intakeMaterialSchema = z.object({
  name: z.string({ error: '缺名称' }).trim().min(1, '缺名称').max(200, '名称过长（≤200 字）')
    .refine((name) => name !== TASK_SHEET_ARTIFACT, `不能叫「${TASK_SHEET_ARTIFACT}」——它是任务自带的那份产物，材料换个名字`),
  content: z.string({ error: '缺正文（content）' }).refine((text) => text.trim().length > 0, '正文是空的'),
}).superRefine((material, ctx) => {
  // 名称或正文自己没过时外层拿到的可能是残缺值：只在正文确实是文本时才量大小
  if (typeof material.content === 'string' && utf8Bytes(material.content) > ARTIFACT_MAX_CHARS) {
    ctx.addIssue({ code: 'custom', path: ['content'], message: `「${String(material.name)}」正文超过 ${ARTIFACT_MAX_CHARS / 1024}KB 上限——请拆小` });
  }
});

/** 提单附带的材料清单：至多 INTAKE_MATERIALS_MAX 份、彼此不重名；没给（undefined / null）= 没附 */
export const intakeMaterialsSchema = z.preprocess(
  (value) => (value === undefined || value === null ? [] : value),
  z.array(intakeMaterialSchema, { error: 'materials 须为数组：[{ name, content }]' })
    .max(INTAKE_MATERIALS_MAX, `材料最多 ${INTAKE_MATERIALS_MAX} 份`)
    .superRefine((list, ctx) => {
      const firstOf = new Map<string, number>();
      list.forEach((material, i) => {
        const name = material?.name;
        if (typeof name !== 'string' || !name) return; // 名称自己没过的另有指路，这里不把它报成重名
        const first = firstOf.get(name);
        if (first !== undefined) ctx.addIssue({ code: 'custom', path: [i, 'name'], message: `「${name}」和另一份材料重名` });
        else firstOf.set(name, i);
      });
    }),
);
export type IntakeMaterial = z.infer<typeof intakeMaterialSchema>;

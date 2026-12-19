// 进件产物（2026-12-11）的入参校验与任务单正文——不依赖任何其它模块（db / workflow / 引擎都从这里取）。
// 任务单一创建就自带一份「任务单」；提单时可附命名的文本材料。二者都是产物（落库见 db.ts writeIntakeArtifacts），
// 下游节点在 receives 里接收任务单、在 materials 里点名要哪些材料，缺了会停下等人（任务页可补交）。
// 批 8 起：名称与上限、材料的 Zod schema 都在仓库根 shared/schemas/intake.ts（前端进件表单用同一份），这里原样转出。
import { formatZodError } from '../shared/schemas/format.js';
import { ARTIFACT_MAX_CHARS, INTAKE_MATERIALS_MAX, INTAKE_PRODUCER, TASK_SHEET_ARTIFACT, intakeMaterialsSchema, type IntakeMaterial } from '../shared/schemas/intake.js';

export { ARTIFACT_MAX_CHARS, INTAKE_MATERIALS_MAX, INTAKE_PRODUCER, TASK_SHEET_ARTIFACT };
export type { IntakeMaterial };

/** 提单附带的材料：规则在 shared 的 schema 里。通过=整理好的材料（名称已去首尾空白）；
 *  不通过=人话（一次列全、分号隔开，每条带位置）。 */
export function parseIntakeMaterials(raw: unknown): { ok: true; materials: IntakeMaterial[] } | { ok: false; error: string } {
  const parsed = intakeMaterialsSchema.safeParse(raw);
  return parsed.success ? { ok: true, materials: parsed.data } : { ok: false, error: formatZodError(parsed.error, { root: 'materials' }).error };
}

export function taskSheetContent(title: string, acceptanceCriteria: string): string {
  return `# ${title}\n\n## 验收标准\n\n${acceptanceCriteria}`;
}

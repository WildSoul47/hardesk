// 进件产物（2026-12-11）的名称、上限与入参校验——不依赖任何其它模块（db / workflow / 引擎都从这里取）。
// 任务单一创建就自带一份「任务单」；提单时可附命名的文本材料。二者都是产物（落库见 db.ts writeIntakeArtifacts），
// 下游节点在 receives 里接收任务单、在 materials 里点名要哪些材料，缺了会停下等人（任务页可补交）。
// 常量在仓库根 shared/schemas/intake.ts（前端进件表单也用同一份），这里原样转出。
import { ARTIFACT_MAX_CHARS, INTAKE_MATERIALS_MAX, INTAKE_PRODUCER, TASK_SHEET_ARTIFACT } from '../shared/schemas/intake.js';

export { ARTIFACT_MAX_CHARS, INTAKE_MATERIALS_MAX, INTAKE_PRODUCER, TASK_SHEET_ARTIFACT };

export interface IntakeMaterial { name: string; content: string }

/** 提单附带的材料：[{name, content}]；名称非空、彼此不重名、不叫「任务单」，单份不超产物上限。报错是人话。 */
export function parseIntakeMaterials(raw: unknown): { ok: true; materials: IntakeMaterial[] } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, materials: [] };
  if (!Array.isArray(raw)) return { ok: false, error: 'materials 须为数组：[{ name, content }]' };
  if (raw.length > INTAKE_MATERIALS_MAX) return { ok: false, error: `材料最多 ${INTAKE_MATERIALS_MAX} 份` };
  const seen = new Set<string>();
  const materials: IntakeMaterial[] = [];
  for (const [i, m] of raw.entries()) {
    const item = (m ?? {}) as { name?: unknown; content?: unknown };
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    const at = `materials[${i}]`;
    if (!name) return { ok: false, error: `${at} 缺名称` };
    if (name.length > 200) return { ok: false, error: `${at}「${name.slice(0, 40)}…」名称过长（≤200 字）` };
    if (name === TASK_SHEET_ARTIFACT) return { ok: false, error: `${at}：「${TASK_SHEET_ARTIFACT}」是任务自带的那份产物，材料换个名字` };
    if (seen.has(name)) return { ok: false, error: `${at}「${name}」和另一份材料重名` };
    if (typeof item.content !== 'string') return { ok: false, error: `${at}「${name}」缺正文（content）` };
    if (!item.content.trim()) return { ok: false, error: `${at}「${name}」正文是空的` };
    if (Buffer.byteLength(item.content) > ARTIFACT_MAX_CHARS) return { ok: false, error: `材料「${name}」超过 ${ARTIFACT_MAX_CHARS / 1024}KB 上限——请拆小` };
    seen.add(name);
    materials.push({ name, content: item.content });
  }
  return { ok: true, materials };
}

export function taskSheetContent(title: string, acceptanceCriteria: string): string {
  return `# ${title}\n\n## 验收标准\n\n${acceptanceCriteria}`;
}

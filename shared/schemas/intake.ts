// 进件产物的常量（前后端共用）：名称与上限。约束同 shared/schemas/common.ts：只依赖 zod 与 shared/ 内部的相对路径。
// 任务单一创建就自带一份「任务单」；提单时可附命名的文本材料。二者都是产物，
// 下游节点在 receives 里接收任务单、在 materials 里点名要哪些材料，缺了会停下等人（任务页可补交）。

/** 进件固定交付的那份产物：提单时的标题＋验收标准 */
export const TASK_SHEET_ARTIFACT = '任务单';
/** 进件产物在产物表里的交付方 */
export const INTAKE_PRODUCER = '进件';
export const INTAKE_MATERIALS_MAX = 20;
/** 单份产物正文上限（字节；超限拒收） */
export const ARTIFACT_MAX_CHARS = 64 * 1024;

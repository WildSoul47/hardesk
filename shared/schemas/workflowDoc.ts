// 工作流文档的 Zod 入口（规则本体在 ./workflow.ts，那里不带 zod——画布只要规则，不为此把 zod 打进包里）。
// 约束同 shared/schemas/common.ts：只依赖 zod 与 shared/ 内部的相对路径。
import { z } from 'zod';
import { validateWorkflowDoc, type WorkflowDoc, type WorkflowIssue } from './workflow.js';

/** safeParse 通过=类型化文档；不通过=issues，每条带 path（指向出错的位置）与人话 message。 */
export const workflowDocSchema = z.custom<WorkflowDoc>(() => true).check((ctx) => {
  const result = validateWorkflowDoc(ctx.value);
  if (result.ok) return;
  for (const issue of result.issues) {
    ctx.issues.push({ code: 'custom', path: issuePath(issue, ctx.value), message: issue.message, input: ctx.value });
  }
});

/** 一条问题在文档里的路径：边给到出口，源头级给到出口下标，节点级按名字找下标（找不到就不带路径） */
function issuePath(issue: WorkflowIssue, raw: unknown): (string | number)[] {
  const { node, edge, outletsFrom } = issue.where;
  if (edge) return ['connections', edge.source, 'main', edge.outlet];
  if (node === undefined) return [];
  if (outletsFrom !== undefined) return ['connections', node, 'main', outletsFrom];
  const nodes = Array.isArray((raw as { nodes?: unknown })?.nodes) ? (raw as { nodes: unknown[] }).nodes : [];
  const index = nodes.findIndex(n => n && typeof n === 'object' && (n as { name?: unknown }).name === node);
  return index >= 0 ? ['nodes', index] : [];
}

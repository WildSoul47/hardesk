// Agent 卡相关的数据形状（Zod schema，前后端共用）：props、运行上限、卡上引用的 MCP 列表、产物附带的文件清单。
// 约束同 shared/schemas/common.ts：只依赖 zod 与 shared/ 内部的相对路径，不碰 Node 与浏览器 API。
import { z } from 'zod';
import { limitsProblems, type RunLimits } from './limits.js';

export type { RunLimits };

/** 卡上的运行上限（props.limits）。规则与人话在同目录的 limits.ts（那份不依赖 zod，画布上的节点校验共用同一份规则）；
 *  这里是 Zod 入口：卡声明走配置保存时用它校验。 */
export const runLimitsSchema = z.custom<RunLimits>((raw) => limitsProblems(raw).length === 0, {
  error: (issue) => limitsProblems(issue.input)[0] ?? '运行上限不合法',
});

/** 卡的 props（库里 agents.props、hardesk.json 的 agents[].props）。已知键之外的原样保留。 */
export const agentPropsSchema = z.object({
  systemPrompt: z.string().optional(),
  thinking: z.string().optional(),
  params: z.record(z.string(), z.unknown()).optional(),
  limits: runLimitsSchema.optional(),
}).passthrough();
export type AgentProps = z.infer<typeof agentPropsSchema>;

/** 卡引用的 MCP 连接 id 列表（库里 agents.mcps） */
export const stringListSchema = z.array(z.string());

/** 文件类产物附带的仓库内相对路径（库里 artifacts.files；JSON 文本列） */
export const artifactFilesSchema = z.array(z.string());

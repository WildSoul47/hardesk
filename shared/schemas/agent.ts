// Agent 卡相关的数据形状（Zod schema，前后端共用）：props、卡上引用的 MCP 列表、产物附带的文件清单。
// 约束同 shared/schemas/common.ts：只依赖 zod 与 shared/ 内部的相对路径，不碰 Node 与浏览器 API。
import { z } from 'zod';

/** 卡的 props（库里 agents.props、hardesk.json 的 agents[].props）。已知键之外的原样保留：
 *  前端卡编辑器还会写 maxCredits / maxRetries——引擎目前并不按它们限制，所以这里不把它们当成已生效的配置。 */
export const agentPropsSchema = z.object({
  systemPrompt: z.string().optional(),
  thinking: z.string().optional(),
  params: z.record(z.string(), z.unknown()).optional(),
}).passthrough();
export type AgentProps = z.infer<typeof agentPropsSchema>;

/** 卡引用的 MCP 连接 id 列表（库里 agents.mcps） */
export const stringListSchema = z.array(z.string());

/** 文件类产物附带的仓库内相对路径（库里 artifacts.files；JSON 文本列） */
export const artifactFilesSchema = z.array(z.string());

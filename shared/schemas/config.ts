// hardesk.json 的形状（批 8 入口校验 Zod 化收尾）：配置页读写、配置保存、引擎启动解析共用同一份。
// 往返必须无损——配置页是把整份读出来、改一处、原样回传，所以每一层都保留未知键。
// 未知键的类型用 z.json() 而不是 unknown：tRPC 推导输出类型时会过一遍「JSON 序列化」的类型变换，带 unknown 的对象
// 在那一关会丢掉已知键（只剩索引签名），JSON 值则原样放行——配置文件、库里的 JSON 列、请求体本来就只可能是 JSON。
// 这里只管「键是什么类型」；取值之外的语义（门禁命令、登记命令、关系、工位与卡能否解析）仍由 resolveCfg 那一链去查。
// 约束同 shared/schemas/common.ts：只依赖 zod 与 shared/ 内部的相对路径，不碰 Node 与浏览器 API。
import { z } from 'zod';
import { agentCardDeclSchema } from './agent.js';
import { modelLevelsSchema } from './thinking.js';
import type { projectCommandsSchema } from './commands.js';

/** harnesses.<执行器>.providers.<供应商>：真钥永不进这里（只有键引用 apiKeyEnv）。各键都可省——
 *  写入走模型设置页（savePiProvider 校验过），这里只管读出来的形状。 */
const providerNodeSchema = z.object({
  apiKeyEnv: z.string().optional(),
  baseURL: z.string().optional(),
  models: z.array(z.string()).optional(),
  /** 各模型的思考档位声明 { "<模型 id>": ["low","high"] }，每个模型的档位非空不重复（规则见 thinking.ts）；
   *  键须是自己的模型——这一条跨字段，由 resolveCfg 查 */
  thinking: z.record(z.string(), modelLevelsSchema).optional(),
}).catchall(z.json());

/** workflow 段：老开发线各工位绑哪张卡（缺省由 DEFAULT_WORKFLOW_SLOTS 补齐） */
const workflowSlotsSchema = z.object({
  planner: z.string().optional(),
  implementer: z.string().optional(),
  reviewer: z.string().optional(),
  scout: z.string().optional(),
  designer: z.string().optional(),
  reviewRejectCap: z.number().optional(),
  humanGates: z.array(z.string()).optional(),
}).catchall(z.json());

export const HARNESS_KEYS = ['pi', 'zcode'] as const;

export const hardeskConfigSchema = z.object({
  baseBranch: z.string().optional(),
  /** 门禁命令。没写＝按 package.json 取缺省；写了（空数组也算）＝照写。元素须非空由 resolveChecks 查 */
  checks: z.array(z.string()).nullish(),
  checkDir: z.string().optional(),
  autoMerge: z.boolean().optional(),
  sensitivePaths: z.array(z.string()).optional(),
  maxAutoDiffChars: z.number().optional(),
  designPaths: z.array(z.string()).optional(),
  agents: z.array(agentCardDeclSchema).optional(),
  workflow: workflowSlotsSchema.optional(),
  pm: z.string().optional(),
  proposer: z.string().optional(),
  gatekeeper: z.string().optional(),
  proposerMaxBacklog: z.number().optional(),
  proposerDailyCap: z.number().optional(),
  proposerFuseRounds: z.number().optional(),
  proposerFuseFails: z.number().optional(),
  harness: z.enum(HARNESS_KEYS, { error: (issue) => `字段只认 "pi" 或 "zcode"（收到 ${JSON.stringify(issue.input)}）` }).optional(),
  /** 组织关系：规则在 relations.ts 的 parseRelations（报错带关系名） */
  relations: z.array(z.json()).optional(),
  /** 登记命令：只定型不校验——parseCommands 用同一份 schema 校验，消息里自带「hardesk.json commands」的位置 */
  commands: z.custom<z.output<typeof projectCommandsSchema>>(() => true).optional(),
  harnesses: z.record(z.string(), z.object({ providers: z.record(z.string(), providerNodeSchema).optional() }).catchall(z.json())).optional(),
}).catchall(z.json());
export type HardeskConfig = z.output<typeof hardeskConfigSchema>;

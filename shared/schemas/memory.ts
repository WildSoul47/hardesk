// 记忆库（Memory Store，2026-12-21 丙档提前施工）的 tRPC 入参 schema：建库/删库、版本清单、单条版本脱敏。
// 库名沿用 Agent id 的写法（小写字母、数字、连字符）——库名是 path.join 的最后一段，校验它同时挡住路径穿越。
// 规格见 docs/agent-definition/06-project.md（记忆库）与 03 章 §6（挂载在 Agent 定义上）。
// 约束同 shared/schemas/common.ts：只依赖 zod 与 shared/ 内部的相对路径，不碰 Node 与浏览器 API。
import { z } from 'zod';
import { AGENT_ID_PATTERN } from './agentDef.js';
import { P } from './common.js';

/** 库名的写法：与 Agent id 同一条规则（小写字母、数字、连字符，以字母或数字开头，最长 64） */
export const MEMORY_STORE_PATTERN = AGENT_ID_PATTERN;
export const MEMORY_STORE_RULE = '记忆库名只能用小写字母、数字、连字符，以字母或数字开头，最长 64 个字符';

export const memoryStoreIdSchema = z.string({ error: MEMORY_STORE_RULE }).regex(MEMORY_STORE_PATTERN, { error: MEMORY_STORE_RULE });

/** 建库 / 删库：库名即 memory/<store>/ 目录名 */
export const memoryStoreInput = z.object({ ...P, store: memoryStoreIdSchema });

/** 版本清单：库必填（界面按库展开），路径可选（只看单个文件的变更史） */
export const memoryVersionsInput = z.object({ ...P, store: memoryStoreIdSchema, path: z.string().min(1).optional() });

/** 单条版本脱敏：按 memory_versions 的行 id 定位 */
export const memoryVersionRedactInput = z.object({
  ...P,
  id: z.number({ error: 'id 须为正整数' }).int({ error: 'id 须为正整数' }).positive({ error: 'id 须为正整数' }),
});

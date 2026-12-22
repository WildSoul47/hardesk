// 定时任务（Deployment，2026-12-22 丁档）的前后端共用入参 schema：tRPC 的 scheduleSave / scheduleGet /
// scheduleAction / schedulesList / schedulePreview 共用。规格见 docs/agent-definition/08-roadmap.md「定时任务」。
// 约束同 shared/schemas/common.ts：只依赖 zod 与 shared/ 内部的相对路径，不碰 Node 与浏览器 API。
import { z } from 'zod';
import { P } from './common.js';

/** cron 表达式：五段（分 时 日 月 周）；具体合法性（哪一段不合法、相邻触发间隔 ≥5 分钟）由服务层给逐段人话 */
export const scheduleCronSchema = z.string().trim().max(200, { message: 'cron 表达式最长 200 个字符' });

/** 时区：IANA 名字（Asia/Shanghai 这类）；合法性（Intl 能不能认）由服务层给逐段人话。缺省 Asia/Shanghai */
export const scheduleTimezoneSchema = z.string().trim().min(1, { message: '时区不能为空' }).max(100, { message: '时区最长 100 个字符' });

/** 保存（新建或编辑）：id 缺省＝新建；schedule 空或省略＝只能手动触发；workflow 点了流程＝触发时提一单进件 */
export const scheduleSaveInput = z.object({
  ...P,
  id: z.string().min(1, { message: 'id 不能为空' }).optional(),
  name: z.string().trim().min(1, { message: '名字不能为空' }).max(120, { message: '名字最长 120 个字符' }),
  agent: z.object({
    id: z.string().trim().min(1, { message: '要指定哪份 Agent（agent.id）' }),
    // 缺省钉最新版；给了一版就必须存在（服务层校验）
    version: z.number({ message: 'agent.version 须为正整数' }).int({ message: 'agent.version 须为正整数' }).min(1, { message: 'agent.version 须为正整数' }).optional(),
  }, { message: '要指定哪份 Agent（agent）' }),
  schedule: scheduleCronSchema.optional(),
  timezone: scheduleTimezoneSchema.optional(),
  instruction: z.string().trim()
    .min(1, { message: '初始指令不能为空——每次触发都以它启动新会话或提一单' })
    .max(20000, { message: '初始指令最长 20000 个字符' }),
  workflow: z.string().trim().max(200, { message: '流程文件名最长 200 个字符' }).optional(),
});

/** 查单个（带最近 50 条运行记录） */
export const scheduleGetInput = z.object({ ...P, id: z.string().min(1, { message: 'id 不能为空' }) });

/** 状态动作：pause 暂停（漏掉的不补跑）、resume 恢复（从现在重算下次）、archive 归档（终态）、trigger 立即手动触发一次 */
export const scheduleActionInput = z.object({
  ...P,
  id: z.string().min(1, { message: 'id 不能为空' }),
  action: z.enum(['pause', 'resume', 'archive', 'trigger'], { message: 'action 只认 pause（暂停）/ resume（恢复）/ archive（归档）/ trigger（立即触发）' }),
});

/** cron 预览（编辑对话框里「接下来 5 次」）：不合法不抛错——把人话放进 problem，前端就地显示 */
export const schedulePreviewInput = z.object({
  ...P,
  schedule: scheduleCronSchema.optional(),
  timezone: scheduleTimezoneSchema.optional(),
});

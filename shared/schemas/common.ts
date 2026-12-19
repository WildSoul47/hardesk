// 前后端共用的入参形状（批 7 起放仓库根 shared/：tRPC 的入参 schema 与批 8 的入口校验 schema 都在这里）。
// 约束：shared/ 里的代码只依赖 zod，不碰 Node 与浏览器 API——前后端两边按值 import 同一份。
import { z } from 'zod';

/** project 选择输入（所有 procedure 共带）：可选字符串；单仓缺省=default，多仓缺省=人话报错 */
export const P = { project: z.string().min(1).optional() } satisfies z.ZodRawShape;

/** 只带项目选择的查询/变更入参（缺省 {}：单仓即 default，多仓靠客户端 link 注入别名） */
export const projectOnly = z.object({ ...P }).default({});

/** 按任务短 ID 定位的变更/查询入参（decompose/events/artifacts/merge/resume/… 共用） */
export const byIdInput = z.object({ ...P, id: z.string().min(1) });

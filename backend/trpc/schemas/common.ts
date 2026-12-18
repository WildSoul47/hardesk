// 公共入参形状（批 2）：所有 procedure 共带的 project 选择输入；第三段（shared/）会整体迁到仓库根。
import { z } from 'zod';
import { P } from '../base.js';

/** 只带项目选择的查询/变更入参（缺省 {}：单仓即 default，多仓靠客户端 link 注入别名） */
export const projectOnly = z.object({ ...P }).default({});

/** 按任务短 ID 定位的变更/查询入参（decompose/events/artifacts/merge/resume/… 共用） */
export const byIdInput = z.object({ ...P, id: z.string().min(1) });

// AR 三支柱与会话入参（routers/ar.ts 用）：会话请求体原样交给 ar.ts 校验，上限 1 MiB 在 procedure 入口守
import { z } from 'zod';
import { P } from './common.js';

/** 会话草稿/动作体（input 原样交给 ar.ts 的 Zod 校验器；1 MiB 上限在 procedure 入口守） */
export const arCreateInput = z.object({ ...P, input: z.unknown() });
export const arActInput = z.object({ ...P, id: z.string().min(1), input: z.unknown() });
export const arConfigDraftInput = z.object({ ...P, config: z.unknown(), revision: z.number() });
export const arConfigCheckInput = z.object({ ...P, role: z.unknown() });
export const arConfigEnableInput = z.object({ ...P, revision: z.number() });
export const arProviderUpsertInput = z.object({ ...P, body: z.unknown() });
export const arProviderDeleteInput = z.object({ ...P, name: z.string().min(1) });
export const arProviderProbeInput = z.object({ ...P, body: z.unknown() });

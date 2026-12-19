// 事件载荷（库里 events.payload，JSON 文本列）的 Zod schema。
// 总是一个对象；键随事件种类（kind）而定，消费方按已知的键读。约束同 shared/schemas/common.ts：只依赖 zod。
import { z } from 'zod';

export const eventPayloadSchema = z.record(z.string(), z.unknown());
export type EventPayload = z.infer<typeof eventPayloadSchema>;

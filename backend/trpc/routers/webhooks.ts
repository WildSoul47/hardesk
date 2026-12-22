// tRPC Webhook 通知（2026-12-22 丁档，规格 08「Webhook 通知」）：接收地址的增删改查、投递记录、重投与测试事件。
// 全部＝manage（设置类；实例管理员）——清单/记录也不例外：地址与投递日志同属敏感设置面。
// 服务逻辑在 backend/webhooks.ts（ContractError → 同状态人话，contract() 折算）；入参 schema 在 shared/schemas/webhooks.ts。
import { t, contract, type TrpcCore } from '../base.js';
import { projectOnly } from '../../../shared/schemas/common.js';
import {
  webhookSaveInput, webhookSetStatusInput, webhookIdInput, webhookDeliveryIdInput,
} from '../../../shared/schemas/webhooks.js';
import {
  saveWebhook, listWebhooks, setWebhookStatus, deleteWebhook, rotateWebhookSecret,
  listWebhookDeliveries, redeliverDelivery, queueWebhookTest,
} from '../../webhooks.js';

export function webhooksProcedures(core: TrpcCore) {
  const { open } = core;
  return {
    /** 新建/编辑接收地址。回包里的 secret 只在本次出现（新建自动生成或显式给了密钥时），之后只给 hasSecret。 */
    webhookSave: t.procedure
      .input(webhookSaveInput)
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        return contract(() => saveWebhook(proj.db, input));
      }),
    /** 清单（含每个地址最近 5 条投递状态）。 */
    webhooksList: t.procedure
      .input(projectOnly)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        return contract(() => listWebhooks(proj.db));
      }),
    /** 启用/停用。 */
    webhookSetStatus: t.procedure
      .input(webhookSetStatusInput)
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        return contract(() => setWebhookStatus(proj.db, input.id, input.status));
      }),
    /** 删除（连带清投递记录与保险箱里的密钥）。 */
    webhookDelete: t.procedure
      .input(webhookIdInput)
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        return contract(async () => {
          await deleteWebhook(proj.db, input.id);
          return { ok: true as const };
        });
      }),
    /** 轮换签名密钥：新密钥原文只在本次回包里给一次。 */
    webhookRotateSecret: t.procedure
      .input(webhookIdInput)
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        return contract(() => rotateWebhookSecret(proj.db, input.id));
      }),
    /** 投递记录（新的在前，100 条）。 */
    webhookDeliveries: t.procedure
      .input(webhookIdInput)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        return contract(() => listWebhookDeliveries(proj.db, input.id));
      }),
    /** 重投：复制成一条新的待发再投一次（原记录不动）。 */
    webhookRedeliver: t.procedure
      .input(webhookDeliveryIdInput)
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        return contract(() => redeliverDelivery(proj.db, input.deliveryId));
      }),
    /** 发测试事件：排一条 webhook.test 给这个地址（按 id 直达，不走订阅过滤）。 */
    webhookTest: t.procedure
      .input(webhookIdInput)
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        return contract(() => queueWebhookTest(proj.db, input.id));
      }),
  };
}

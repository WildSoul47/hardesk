// tRPC 渠道连接（2026-12-22 丁档，规格 08「渠道连接」）：登记（保存/清单/启停/删除）、发测试消息、看渠道会话。
// 增删改与测试＝manage（渠道是项目设置类资源）；读＝read。机密在用户保险箱，回包里只有 hasSecrets 与
// 一次性令牌（http 新建生成的那一次）。入参 schema 在 shared/schemas/channels.ts。
import { t, contract, type TrpcCore } from '../base.js';
import { projectOnly } from '../../../shared/schemas/common.js';
import {
  channelIdInput, channelSaveInput, channelSetStatusInput, channelTestInput,
} from '../../../shared/schemas/channels.js';
import {
  channelDelete, channelSave, channelSessions, channelSetStatus, channelTest, channelsList,
} from '../../channels.js';

export function channelsProcedures(core: TrpcCore) {
  const { open } = core;
  return {
    channelSave: t.procedure
      .input(channelSaveInput)
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        return contract(() => channelSave({ db: proj.db, repoRoot: proj.cfg.repoRoot, input }));
      }),
    channelsList: t.procedure
      .input(projectOnly)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        return contract(() => channelsList(proj.db));
      }),
    channelSetStatus: t.procedure
      .input(channelSetStatusInput)
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        return contract(async () => ({ channel: await channelSetStatus(proj.db, input.id, input.status) }));
      }),
    channelDelete: t.procedure
      .input(channelIdInput)
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        return contract(() => channelDelete(proj.db, input.id));
      }),
    channelTest: t.procedure
      .input(channelTestInput)
      .mutation(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'manage', input.project);
        return contract(() => channelTest(proj.db, input.id, { conversation: input.conversation, group: input.group, text: input.text }));
      }),
    channelSessions: t.procedure
      .input(channelIdInput)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        return contract(() => channelSessions(proj.db, input.id));
      }),
  };
}

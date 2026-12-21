// tRPC 文件面（2026-12-21 丙档）：任务的文件清单（输入＋编目产物）。
// 上传/下载是二进制流，走 REST 文件合同（POST /api/files、GET /api/files/:id/content）——与工作流/Agent 库
// 同一套子应用；tRPC 只承载清单查询。读走项目域 read——文件是项目资源，成员都该看得见。
import { t, contract, type TrpcCore } from '../base.js';
import { filesListInput } from '../../../shared/schemas/files.js';
import { ContractError } from '../../contract-error.js';
import { listTaskFiles } from '../../files.js';
import { fullId } from '../../serve.js';

export function filesProcedures(core: TrpcCore) {
  const { open } = core;
  return {
    filesList: t.procedure
      .input(filesListInput)
      .query(async ({ ctx, input }) => {
        const { proj } = await open(ctx.viewer, 'read', input.project);
        return contract(async () => {
          const id = await fullId(proj.db, input.id); // 短 id 也认（与任务动作面同一惯例）；查无=404 人话
          if (!id) throw new ContractError(404, `找不到任务 ${input.id}`);
          return { files: await listTaskFiles(proj.db, id) };
        });
      }),
  };
}

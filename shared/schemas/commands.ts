// hardesk.json 的 commands 段（手搭流程的脚本节点可选的登记命令，名称全项目唯一）——Zod schema，前后端共用。
// 约束同 shared/schemas/common.ts：只依赖 zod 与 shared/ 内部的相对路径，不碰 Node 与浏览器 API。
import { z } from 'zod';

const NAME_RULE = 'hardesk.json commands[].name 须为 1–60 个字符';

/** 是否是仓库内的相对目录：不是绝对路径（/、\、盘符、UNC 都算），也不往上跳（..） */
const insideRepo = (dir: string): boolean => !/^([A-Za-z]:|[/\\])/.test(dir) && !/(^|\/)\.\.(\/|$)/.test(dir);

export const projectCommandSchema = z.object({
  name: z.string({ error: NAME_RULE }).trim().min(1, NAME_RULE).max(60, NAME_RULE),
  command: z.string().trim(),
  // cwd 没写=根目录；写了的去掉首尾空白、统一成正斜杠、去掉尾斜杠
  cwd: z.string({ error: 'hardesk.json commands 的 cwd 须为目录字符串' }).trim()
    .transform((cwd) => cwd.replace(/\\/g, '/').replace(/\/+$/, '')).optional(),
}, { error: 'hardesk.json commands 的每一项须为对象 { name, command, cwd? }' }).superRefine((command, ctx) => {
  if (!command.command) ctx.addIssue({ code: 'custom', path: ['command'], message: `hardesk.json commands「${command.name}」缺 command` });
  if (command.cwd && !insideRepo(command.cwd)) {
    ctx.addIssue({ code: 'custom', path: ['cwd'], message: `hardesk.json commands「${command.name}」的 cwd 须为仓库内的相对目录` });
  }
});

/** commands 段：缺段（undefined / null）= 空表 */
export const projectCommandsSchema = z.array(projectCommandSchema, { error: 'hardesk.json commands 须为数组：[{ name, command, cwd? }]' })
  .superRefine((commands, ctx) => {
    const seen = new Set<string>();
    for (const command of commands) {
      if (!command.name) continue; // 名字自己没过的另有指路，这里不把它报成重名
      if (seen.has(command.name)) ctx.addIssue({ code: 'custom', message: `hardesk.json commands 名称重复：「${command.name}」` });
      seen.add(command.name);
    }
  });

/** 登记的命令：name=流程里选用的名字，command=在工作区里执行的命令行，cwd=工作区内的相对目录（没写=根目录） */
export type ProjectCommand = z.infer<typeof projectCommandSchema>;

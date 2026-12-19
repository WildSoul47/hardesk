// 端口四层防线（M9）用到的几种数据形状（Zod schema，前后端共用）：
//  - L1 自登记名册（.hardesk/live-ports.json）；
//  - L3 活扫结果（netstat / /proc）与领海登记簿（docker-ports.md 的两张表）解析出来的行。
// 文本本身仍逐行解析（markdown 表、制表符分隔的扫描输出），这里只管解析出来的结果。
// 约束同 shared/schemas/common.ts：只依赖 zod 与 shared/ 内部的相对路径，不碰 Node 与浏览器 API。
import { z } from 'zod';

export const HARDESK_PORT_RANGE = [4319, 4339] as const;
export const DEFAULT_SERVE_PORT = 4319;

const port = z.number().int().positive();

/** 名册里的一条：serve / web-dev / … 自己登记的「端口 ↔ 进程」 */
export const livePortEntrySchema = z.object({
  port,
  pid: z.number().int().positive(),
  component: z.string().default(''),
  startedAt: z.string().default(''),
});
/** 名册文件只保证是个带 ports 数组的对象；条目逐条校验——烂条目丢弃，不连累整份名册 */
export const livePortsFileSchema = z.object({ ports: z.array(z.unknown()).default([]) });

/** 一个监听口及其进程身份。Linux 容器里拿不到进程信息：pid=0、process='(proc)'、cmdline='' */
export const listenerSchema = z.object({
  port,
  pid: z.number().int().nonnegative(),
  process: z.string(),
  cmdline: z.string(),
});

/** 领海登记簿目录表的一行：某项目占用的端口 */
export const portClaimSchema = z.object({
  project: z.string().min(1),
  repoPath: z.string().optional(),
  ports: z.array(port).min(1),
  note: z.string().optional(),
});

/** 领海登记簿「已知被非 docker 进程占用」表的一行。表头分隔行（| --- | --- |）不算：进程名不收一串短横 */
export const forbiddenPortSchema = z.object({
  port,
  process: z.string().min(1).refine((process) => !/^-+$/.test(process), '不是数据行'),
  note: z.string(),
});

export type LivePortEntry = z.infer<typeof livePortEntrySchema>;
export type Listener = z.infer<typeof listenerSchema>;
export type PortClaim = z.infer<typeof portClaimSchema>;
export type ForbiddenPort = z.infer<typeof forbiddenPortSchema>;

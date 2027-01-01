// Hardesk 自带工具（2027-01-01，Issue 当门）：让 Agent 能把单提进 Hardesk、能查单。
// 做成一台保留 id 的内置 MCP（shared/schemas/mcp.ts 的 SELF_MCP_ID）——走和登记表里服务器同一套 McpRun / pi 桥 /
// 逐工具放行，不另开机制；Agent 定义的工具条目写 { type: 'mcp', server: 'hardesk' } 就是引用它。
// 为什么要它：子进程拿不到数据库连接（child-env.ts 有意剥掉，是防线），Agent 没法经 CLI 或 API 提单——在这之前
// Agent 只能改仓里的文件，碰不到任务这种库内资源。
// 边界：只有 file_task 和 list_tasks——给的是「提单」和「看任务状态」，不是签字、打回、改别人的单。
// 谁能给：Agent 定义里引用了它的人（能改 Agent 定义，就是授了这个能力）；每次调用都留审计（mcp_call 证据，
// connectionId 固定是 hardesk）。提单规则与人提单同一个函数（engine.ts 的 fileCheckedTask），不会分叉。
import type { DbHandle } from './db/pg.js';
import { insertEvent, listEvents, listTasks } from './db.js';
import { validToolArgs, type McpTool } from './mcp-http.js';
import { isMcpId, openMcpRun, type McpCallEvidence, type McpRun, type McpRunTool } from './mcp.js';
import { fileCheckedTask, type FilingInput } from './engine.js';
import { ContractError } from './contract-error.js';
import { SELF_MCP_ID } from '../shared/schemas/mcp.js';

/** 自带工具的一条：模型看到的说明与入参 schema，加上在这里执行的那段 */
interface SelfToolSpec {
  name: string;
  description: string;
  inputSchema: McpTool['inputSchema'];
  run(db: DbHandle, repoRoot: string, by: string | undefined, args: Record<string, unknown>): Promise<string>;
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
/** 回给模型的来源三样：都是空的就不带这个键 */
const externalOf = (t: { external_ref?: string | null; external_url?: string | null; merge_note?: string | null }): { ref: string | null; url: string | null; merge_note: string | null } | null =>
  t.external_ref || t.external_url || t.merge_note ? { ref: t.external_ref ?? null, url: t.external_url ?? null, merge_note: t.merge_note ?? null } : null;

export const SELF_TOOLS: readonly SelfToolSpec[] = [
  {
    name: 'file_task',
    description: 'File a new task in Hardesk on an existing workflow. The acceptance criteria must be hard: verifiable, with commands, bounded. ' +
      '"external" records where the task comes from (key, link, and a line for the merge commit).',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Task title (at most 300 characters after trimming)' },
        acceptance_criteria: { type: 'string', description: 'Hard, verifiable acceptance criteria (at most 8000 characters)' },
        workflow: { type: 'string', description: 'Workflow to run the task on: the file name under workflows/ without the extension, for example "self-iteration"' },
        materials: {
          type: 'array',
          description: 'Text materials attached to the task',
          items: { type: 'object', properties: { name: { type: 'string' }, content: { type: 'string' } }, required: ['name'] },
        },
        external: {
          type: 'object',
          description: 'Where the task comes from. Hardesk stores it and does not interpret it — you fill it because you know the system you read from.',
          properties: {
            ref: { type: 'string', description: 'Opaque key you will look the task up by later (for example "github:<owner>/<repo>#12"); 1–200 characters' },
            url: { type: 'string', description: 'http(s) link shown on the task; no credentials in it' },
            merge_note: { type: 'string', description: 'A line written into the body of the merge commit — typically the keyword that makes the source system close its item (up to 500 characters)' },
          },
        },
      },
      required: ['title', 'acceptance_criteria', 'workflow'],
    },
    async run(db, repoRoot, by, args) {
      const materials = Array.isArray(args.materials) ? args.materials as FilingInput['materials'] : undefined;
      // 模型那边用 snake_case（与其它 MCP 工具一致），提单规则那边用 camelCase——这里对一下，别让哪一样悄悄丢掉
      const ext = args.external && typeof args.external === 'object' && !Array.isArray(args.external) ? args.external as Record<string, unknown> : undefined;
      // 空串当作没给（规则那边 optional 不收空串）；三样都没给就传一个空对象过去，由规则那边报「至少给一样」
      const external: FilingInput['external'] | undefined = ext ? {
        ...(text(ext.ref) ? { ref: text(ext.ref) } : {}),
        ...(text(ext.url) ? { url: text(ext.url) } : {}),
        ...(text(ext.merge_note) ? { mergeNote: text(ext.merge_note) } : {}),
      } : undefined;
      const input: FilingInput = {
        title: text(args.title), acceptanceCriteria: text(args.acceptance_criteria), workflow: text(args.workflow), materials,
        ...(external ? { external } : {}),
      };
      const task = await fileCheckedTask(db, repoRoot, input);
      // 谁提的记在新任务上：Agent 提的单没有「提单人」这个身份列，这条事件就是溯源
      if (by) await insertEvent(db, task.id, 'transition_note', { from: '', to: 'intake', note: `由 ${by} 经 file_task 提单`, filed_by: by, external_ref: task.external_ref ?? null });
      return JSON.stringify({ filed: task.id, title: task.title, workflow: task.workflow ?? null, external: externalOf(task) });
    },
  },
  {
    name: 'list_tasks',
    description: 'List the tasks of this project, filtered by external_ref, id (full id or its 8-character prefix) or status. ' +
      'Each row carries its external source, the status, the merge commit and the outcome of the last merge-gate attempt.',
    inputSchema: {
      type: 'object',
      properties: { external_ref: { type: 'string' }, id: { type: 'string' }, status: { type: 'string' } },
    },
    async run(db, _repoRoot, _by, args) {
      const ref = text(args.external_ref), id = text(args.id), status = text(args.status);
      const rows = (await listTasks(db, false)).filter(t =>
        (!ref || t.external_ref === ref) && (!status || t.status === status) &&
        (!id || t.id === id || (id.length < 36 && t.id.startsWith(id))),
      ).slice(0, 200);
      const out = [];
      for (const t of rows) {
        const merges = await listEvents(db, t.id, 'merge_finished');
        const last = merges[merges.length - 1];
        out.push({
          id: t.id, status: t.status, title: t.title, workflow: t.workflow ?? null,
          external: externalOf(t), merge_commit: t.merge_commit ?? null,
          ...(last ? { last_merge: {
            ok: last.payload.ok === true, stage: text(last.payload.stage),
            detail: typeof last.payload.detail === 'string' ? last.payload.detail.slice(0, 500) : null, at: last.created_at,
          } } : {}),
        });
      }
      return JSON.stringify(out);
    },
  },
];

export interface AgentToolsRunArgs {
  db: DbHandle;
  repoRoot: string;
  /** 谁在用这些工具（如 agent:<id>、schedule:<运行记录 id>）：提单时记在任务上 */
  by?: string;
  readPicks: () => Promise<string[]>;
  audit: (evidence: McpCallEvidence) => void | Promise<void>;
  /** 逐工具放行：与登记表服务器同一个谓词，自带工具的 serverId 是 SELF_MCP_ID */
  allow?: (serverId: string, tool: { name: string }) => boolean;
}

/** 只开自带工具那一份（测试与并装用） */
export function openSelfToolsRun(args: Pick<AgentToolsRunArgs, 'db' | 'repoRoot' | 'by' | 'audit' | 'allow'>): McpRun {
  const { db, repoRoot, by, audit } = args; // 先取出来：call 的入参也叫 args，别在里面找外层的东西
  const tools: McpRunTool[] = [];
  const specs = new Map<string, SelfToolSpec>();
  for (const spec of SELF_TOOLS) {
    if (args.allow && !args.allow(SELF_MCP_ID, { name: spec.name })) continue;
    const name = `hardesk_mcp_${tools.length + 1}`;
    specs.set(name, spec);
    tools.push({ name, label: spec.name, description: `${spec.name}: ${spec.description}`, parameters: spec.inputSchema });
  }
  return { tools, async call(name, callArgs) {
    const started = Date.now();
    const spec = specs.get(name);
    const evidence = (outcome: McpCallEvidence['outcome'], reason?: string) => audit({
      connectionId: SELF_MCP_ID, ...(spec ? { tool: spec.name } : {}), outcome, reason, durationMs: Date.now() - started,
    });
    const deny = (reason: string): never => { throw new Error(reason); };
    if (!spec) { await evidence('denied', 'not_granted'); return deny('not_granted'); }
    if (!validToolArgs(spec.inputSchema, callArgs)) { await evidence('denied', 'invalid_arguments'); return deny('invalid_arguments'); }
    try {
      const result = await spec.run(db, repoRoot, by, callArgs as Record<string, unknown>);
      await evidence('success');
      return result;
    } catch (err) {
      if (err instanceof ContractError) {
        // 提单规则没过（流程不存在、验收标准空……）：人话回给模型，让它改了入参再试——这是工具的结果，不是故障
        await evidence('failed', 'rejected');
        return `没有提单：${err.message}`;
      }
      await evidence('failed', 'self_tool_failed');
      throw err;
    }
  } };
}

/** Agent 这一轮可用的全部工具：自带的那份（条目里引用了 hardesk 才给）＋登记表里引用的服务器，并成一份 McpRun。
 *  未登记／停用的服务器不参与运行，也不拦任务（与 openMcpRun 同口径）；用前验证见 mcp.ts 的 verifyMcpBeforeRun。 */
export async function openAgentToolsRun(args: AgentToolsRunArgs): Promise<McpRun> {
  const ids = [...new Set((await args.readPicks()).filter(isMcpId))];
  const registryIds = ids.filter(id => id !== SELF_MCP_ID);
  // 顺序跟着 Agent 工具条目走（readPicks 按条目顺序给）：自带工具排它被引用的位置，登记表的服务器排在第一个被引用的位置
  const parts: McpRun[] = [];
  let registryOpened = false;
  for (const id of ids) {
    if (id === SELF_MCP_ID) parts.push(openSelfToolsRun(args));
    else if (!registryOpened) {
      parts.push(await openMcpRun(args.db, async () => registryIds, args.audit, args.allow));
      registryOpened = true;
    }
  }
  return mergeRuns(parts);
}

/** 多份 McpRun 并成一份：名字从 1 起连续编号（执行器只认 hardesk_mcp_<序号>），原名留在 label 上 */
export function mergeRuns(parts: McpRun[]): McpRun {
  const routes = new Map<string, (args: unknown) => Promise<string>>();
  const tools: McpRunTool[] = [];
  for (const part of parts) for (const tool of part.tools) {
    const name = `hardesk_mcp_${tools.length + 1}`;
    routes.set(name, callArgs => part.call(tool.name, callArgs));
    tools.push({ ...tool, name });
  }
  return { tools, call: (name, args) => {
    const route = routes.get(name);
    return route ? route(args) : Promise.reject(new Error('not_granted'));
  } };
}

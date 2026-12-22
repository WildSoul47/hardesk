// 提示词层。2026-12-21 老开发线工位退役——只剩两枚通用角色：手搭管线的 Agent 节点、选卡直接问。
// 只描述「什么」，永不规定「怎么做」的细节——怎么做是 agent 与仓库现状的事。
import { DELIVER_TAG } from './deliver.js';
import type { RunLimits } from '../../shared/schemas/limits.js';

export interface HarnessTaskSpec {
  id: string;
  title: string;
  acceptanceCriteria: string;
}

export interface HarnessProfileSpec {
  name: string;
  modelRef: string;
  systemPrompt?: string; // Agent 定义的 system（人设/职责），前置注入
  harness?: string; // Agent 级执行器（'pi' | 'dsh'）；不写＝全局缺省
  thinking?: string; // 思考档位（2026-12-13）：这个 Agent 自己选的，如 'low'；没选＝执行器的缺省
  params?: Record<string, unknown>; // 模型参数：runner 原样交给执行器（Pi 在 OpenAI 兼容接口上当 samplingParams）；执行器用不上的键由 runner 照实说明
  limits?: RunLimits; // 运行上限：预算（maxCredits）在 runner 里边跑边盯，重试（maxRetries）在 makePicker 里做
}

/** 卡主人设行：有则拼（换装生效点——同一提示词骨架不变，人设随定义变） */
function personaLine(profile: HarnessProfileSpec): string {
  return profile.systemPrompt ? `\n【人设】${profile.systemPrompt}\n` : '';
}

/** 裸指令调用的人设前置（2026-12-22 验收修正）：评测用例、定时任务这类把 query/instruction 直接交给执行器的
 *  路径，执行器没有独立的 system 通道（runHarness/startPiSession 只收 prompt）——Agent 定义的 system 必须
 *  前置进 prompt 本体，否则评的是裸模型不是这份 Agent（人设改动永远测不出差异）。没有 system 就原样返回。 */
export function withPersona(prompt: string, systemPrompt: string | undefined): string {
  const persona = systemPrompt?.trim();
  return persona ? `【人设】${persona}\n\n${prompt}` : prompt;
}

/** 选卡直接问（M12 泛化）：任意 Agent 基于给到的上下文答话，不编造，只读不施工。
 *  上下文由调用侧组装（问谁带谁的项目/任务摘要——问谁带谁的事实）。 */
export function askPrompt(question: string, context: string, profile: HarnessProfileSpec): string {
  return `你是 Hardesk 里的 Agent「${profile.name}」，用户点名直接向你提问。${personaLine(profile)}
你只有下面这份实时材料作为事实来源——材料里没有的信息就说「材料无此信息」，绝不编造。
不要使用任何工具，直接输出中文回答（先结论后依据，篇幅贴着问题走，不灌水）。

相关材料：
${context.slice(0, 8000)}

用户问题：${question}`;
}

/** 聊天会话（2026-12-21 乙档，规格 05「聊天会话」）：同一个 Agent 的多轮对话。每一轮把此前的对话（用户消息与 Agent 的
 *  最终回复，按时间）作为上下文带上，再带这一轮的问题；Agent 的人设照定义。有只读工具时可以在仓库里查，不改任何东西。 */
export interface ChatTurn { role: 'user' | 'assistant'; text: string }

export function chatPrompt(profile: HarnessProfileSpec, history: ChatTurn[], question: string): string {
  const lines = history.slice(-40).map(t => (t.role === 'user' ? `用户：${t.text}` : `${profile.name}：${t.text}`));
  const transcript = lines.length ? `以下是此前的对话（按时间顺序）：\n${lines.join('\n\n')}\n\n` : '';
  return `你是 Hardesk 里的 Agent「${profile.name}」，正在和用户对话。${personaLine(profile)}
直接回答用户，先结论后依据，篇幅贴着问题走；材料里没有的信息就说不知道，绝不编造。不要修改任何文件。
${transcript}用户这一轮说：${question}`;
}

// —— 手搭管线：Agent 节点提示（2026-12-04）——
// 节点就是 Agent：本步任务、工作方式、收到的产物、必须交付的产物都来自节点配置。

/** 交给 Agent 看的一份产物（内联正文或文件清单） */
export interface NodeInput {
  name: string;
  kind: string;
  producer?: string | null;
  version?: number;
  content?: string | null;
  files?: string[] | null;
}

/** 内联进提示的单份上限：超出截断并注明（全文留在任务台，可回看） */
export const NODE_INPUT_INLINE_MAX = 30_000;
const INPUT_KIND_LABEL: Record<string, string> = { doc: '文档', file: '文件', log: '命令输出', diff: '代码改动' };
const kindLabel = (kind: string) => INPUT_KIND_LABEL[kind] ?? kind;

export function agentNodePrompt(args: {
  task: HarnessTaskSpec;
  nodeName: string;
  instruction: string;
  tools: 'none' | 'read' | 'write'; // 工作方式：none 不带工具／read 只读／write 可改工作区（按这次实际放行的工具算）
  /** 这次没放行、需要人批准才能用的工具（permission_policy: always_ask） */
  withheldTools?: { name: string }[];
  /** 人刚批准的这一步可用的那一个工具（只这一步有效） */
  grantedTool?: string | null;
  /** 这个 Agent 的自定义工具（模型发起调用，人执行后回传结果） */
  customTools?: { name: string; description: string; input_schema: Record<string, unknown> }[];
  /** 人回传的自定义工具执行结果（自这个节点上一次交付以来） */
  toolResults?: NodeInput[];
  /** 挂进工作区的输入文件（提单材料里的真文件）——只读 */
  inputFiles?: { name: string; mountPath: string; mimeType?: string; sizeBytes?: number }[];
  systemPrompt?: string;
  outlets: string[];
  delivers: { name: string; kind: string }[];
  inputs: NodeInput[];
  rework?: { from: string; materials: NodeInput[] } | null;
  humanNotes?: NodeInput[];
  previous?: NodeInput[];
  reminder?: string | null;
}): string {
  const render = (i: NodeInput): string => {
    const head = `### 《${i.name}》（${kindLabel(i.kind)}${i.producer ? `，来自「${i.producer}」` : ''}${i.version ? `，第 ${i.version} 版` : ''}）`;
    if (i.files?.length) return `${head}\n文件：${i.files.join('、')}`;
    if (i.content == null) return `${head}\n（无正文）`;
    const body = i.content.length > NODE_INPUT_INLINE_MAX ? `${i.content.slice(0, NODE_INPUT_INLINE_MAX)}\n…（已截断，全文在 Hardesk 任务台）` : i.content;
    return `${head}\n${body}`;
  };
  const section = (title: string, body: string | undefined): string => (body && body.trim() ? `\n【${title}】\n${body.trim()}\n` : '');
  const sizeText = (n: number) => (n >= 1_048_576 ? `${(n / 1_048_576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
  const customToolsText = args.customTools?.length
    ? `${args.customTools.map(t => `- 「${t.name}」：${t.description}\n  入参 schema：${JSON.stringify(t.input_schema)}`).join('\n')}\n要调用其中一个时，改输出 {"custom_tool": "工具名", "input": {…}}（input 按 schema 给），流程会停下等人执行并把结果回传；结果回来后这一步带着结果重跑。`
    : '';
  const inputFilesText = args.inputFiles?.length
    ? `${args.inputFiles.map(f => `- 《${f.name}》${f.mimeType ? `（${f.mimeType}）` : ''}${f.sizeBytes !== undefined ? `，${sizeText(f.sizeBytes)}` : ''}：工作区里的 ${f.mountPath}`).join('\n')}\n这些是输入材料，只读——不要修改、移动或删除；需要引用就用只读工具去看。`
    : '';
  const accessLine = args.customTools?.length
    ? {
      none: '你没有能自己执行的工具（读文件、运行命令都不行），只能根据下面收到的产物作答；需要外部能力时用下面的自定义工具。',
      read: '你可以读当前工作区里的文件，但不能修改任何文件。',
      write: '你在本任务的独立工作区里工作，可以读写文件、运行命令。做完不用自己提交，引擎会替你把改动提交，并留一份「本步改动」给下游。',
    }[args.tools]
    : {
      none: '你没有任何工具，只能根据下面收到的产物作答。',
      read: '你可以读当前工作区里的文件，但不能修改任何文件。',
      write: '你在本任务的独立工作区里工作，可以读写文件、运行命令。做完不用自己提交，引擎会替你把改动提交，并留一份「本步改动」给下游。',
    }[args.tools];
  const deliverSpec = [
    `- 文档（doc）：{"name": "名称", "content": "正文"}`,
    `- 文件（file）：{"name": "名称", "files": ["工作区内的相对路径"]}${args.tools === 'write' ? '，路径必须真实存在' : ''}`,
    `- 命令输出（log）：{"name": "名称", "content": "文本"}`,
  ].join('\n');
  return `你是 Hardesk 流程里「${args.nodeName}」这一步的 Agent。上游把事情交到你这里；做完后你要明确交出产物，流程才会往下走。
${section('你的设定', args.systemPrompt)}
【任务】
标题：${args.task.title}
验收标准：${args.task.acceptanceCriteria}
${section('本步要做的事', args.instruction)}
【工作方式】
${accessLine}
${args.grantedTool ? `【本次已批准的工具】
工具「${args.grantedTool}」这一步已获批准使用（只这一步有效，下次再要用需再申请）。
` : ''}
${args.withheldTools?.length ? `【需要批准才能用的工具】
以下工具这次没有放行：${args.withheldTools.map(t => `「${t.name}」`).join('、')}。确需使用时不要硬做、也不要用别的方式绕过：改输出 {"ask_tool": "工具名", "reason": "为什么需要"}，流程会停下等人批准；批准后这一步重跑并放行那一个工具。
` : ''}
${section('自定义工具（人替你执行，结果会回传）', customToolsText)}
${section('挂进工作区的输入文件', inputFilesText)}
${section('收到的产物', args.inputs.map(render).join('\n\n'))}
${section('返工材料', args.rework ? `你被「${args.rework.from}」退回来了。先看材料，针对性修改，不要重做无关的部分。\n\n${args.rework.materials.map(render).join('\n\n')}` : undefined)}
${section('人工说明', args.humanNotes?.map(render).join('\n\n'))}
${section('自定义工具的执行结果（人回传的，接着用它往下做）', args.toolResults?.map(render).join('\n\n'))}
${section('你上一版交付的产物', args.previous?.map(render).join('\n\n'))}
${section('上一次没交齐', args.reminder ?? undefined)}
【必须交付的产物】
${args.delivers.map(d => `- ${d.name}（${kindLabel(d.kind)}）`).join('\n')}

【怎么结束这一步】
最后一条消息只输出一个代码块，语言标记写 ${DELIVER_TAG}，里面是一个 JSON 对象：
{"outlet": "出口名", "summary": "一句话说明你做了什么", "artifacts": [ … ]}
- artifacts 必须覆盖上面「必须交付的产物」里的每一项，名称一字不差。写法：
${deliverSpec}
- ${args.outlets.length > 1 ? `outlet 从这几个出口里选一个：${args.outlets.map(o => `「${o}」`).join('、')}。` : `本步只有一个出口，outlet 写「${args.outlets[0]}」。`}
- 遇到必须由人决定的事，不要硬做：改输出 {"ask": "你要问的问题"}，流程会停下等人。
- 需要用一个没放行的工具时：改输出 {"ask_tool": "工具名", "reason": "为什么需要"}，同样停下等人批准。
${args.customTools?.length ? '- 需要人替你执行一个自定义工具时：改输出 {"custom_tool": "工具名", "input": {…}}，同样停下等人；结果回传后这一步重跑。\n' : ''}代码块之外不要再写别的内容。`;
}

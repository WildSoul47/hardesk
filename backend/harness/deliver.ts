// 交付解析（手搭管线，2026-12-04）：Agent 节点「跑完」不等于「交付」。
// 它的最后一条消息必须是一个 ```hardesk-deliver 代码块（或等价的裸 JSON 对象）：
//   {"outlet": "出口名", "summary": "一句话", "artifacts": [{"name": "…", "content": "…"}, {"name": "…", "files": ["相对路径"]}]}
//   或 {"ask": "要问人的问题"}——需要人决定时不硬做，流程停下等人。
//   或 {"ask_tool": "工具名", "reason": "为什么需要"}——申请用一个没放行的工具，人批准后这一步重跑。
//   或 {"custom_tool": "工具名", "input": {…}}——发起一次自定义工具调用，人执行后把结果回传，这一步带着结果重跑。
// 本文件只负责「认出来」；交得齐不齐、文件在不在，由引擎对照节点声明核对。
// 批 8：交付对象与产物的形状在仓库根 shared/schemas/llm.ts（Zod schema）；文本里的 JSON 对象仍在这里找。
import { deliverDocSchema, deliveredArtifactSchema, type DeliveredArtifact } from '../../shared/schemas/llm.js';

export type { DeliveredArtifact };

export type DeliverOutcome =
  | { kind: 'deliver'; outlet: string | null; summary: string; artifacts: DeliveredArtifact[] }
  | { kind: 'ask'; question: string }
  | { kind: 'ask_tool'; tool: string; reason: string } // 申请使用一个没放行的工具（等人批准后这一步重跑）
  | { kind: 'custom_tool'; tool: string; input: Record<string, unknown> } // 发起一次自定义工具调用（等人执行并回传结果后这一步重跑）
  | { kind: 'missing' } // 最终消息里没有交付块
  | { kind: 'failed'; reason: string } // 执行器没跑完（超时、供应商故障等）
  | { kind: 'interrupted' } // 人打断了这一步（会话以 end_turn 收口；任务停下等人决定继续还是废弃）
  | { kind: 'blocked'; reason: string }; // 这一步根本没法开跑（引用的技能／记忆库／MCP 有问题）——引擎停下等人去修

export const DELIVER_TAG = 'hardesk-deliver';
const MEANINGFUL_KEYS = ['artifacts', 'ask', 'ask_tool', 'custom_tool'] as const;

/** 文本里最后一个含指定键的顶层 JSON 对象（括号配平＋字符串感知，不贪心）；没有=null */
export function lastJsonObjectWithKeys(text: string, keys: readonly string[]): Record<string, unknown> | null {
  let best: Record<string, unknown> | null = null;
  let depth = 0;
  let start = -1;
  let inStr = false;
  let esc = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (start === -1) {
      if (ch === '{') { start = i; depth = 1; inStr = false; esc = false; }
      continue;
    }
    if (esc) { esc = false; continue; }
    if (ch === '\\') { esc = true; continue; }
    if (ch === '"') { inStr = !inStr; continue; }
    if (inStr) continue;
    if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) {
      try {
        const j = JSON.parse(text.slice(start, i + 1));
        if (j && typeof j === 'object' && keys.some(k => k in (j as Record<string, unknown>))) best = j as Record<string, unknown>;
      } catch { /* 不是 JSON，接着找 */ }
      start = -1;
    }
  }
  return best;
}

function tryJson(text: string): Record<string, unknown> | null {
  try {
    const j = JSON.parse(text);
    return j && typeof j === 'object' && !Array.isArray(j) ? (j as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Agent 最终消息 → 交付结果。围栏块优先；没有围栏就在全文里找最后一个带 artifacts/ask 的 JSON 对象 */
export function parseDeliver(text: string): DeliverOutcome {
  const fenced = [...text.matchAll(/```[ \t]*hardesk-deliver[ \t]*\r?\n([\s\S]*?)```/g)].pop();
  const candidates: (Record<string, unknown> | null)[] = [];
  if (fenced) candidates.push(tryJson(fenced[1]) ?? lastJsonObjectWithKeys(fenced[1], MEANINGFUL_KEYS));
  candidates.push(lastJsonObjectWithKeys(text, MEANINGFUL_KEYS));
  for (const candidate of candidates) {
    if (!candidate) continue;
    // 找到的 JSON 对象先过 schema（字段类型不对的当没给），再按「先问人、后交付」判
    const doc = deliverDocSchema.parse(candidate);
    if (doc.ask?.trim()) return { kind: 'ask', question: doc.ask.trim().slice(0, 2000) };
    if (doc.ask_tool?.trim()) return { kind: 'ask_tool', tool: doc.ask_tool.trim().slice(0, 60), reason: (doc.reason ?? '').trim().slice(0, 2000) };
    // 自定义工具调用：工具名要有、input 须是对象（没给 input 当空对象——有的工具不要参数）
    if (doc.custom_tool?.trim()) return { kind: 'custom_tool', tool: doc.custom_tool.trim().slice(0, 128), input: doc.input ?? {} };
    if (doc.artifacts) {
      // 产物逐条过 schema：不是对象的、没有名称的条目丢弃
      const artifacts = doc.artifacts.flatMap((artifact) => {
        const parsed = deliveredArtifactSchema.safeParse(artifact);
        return parsed.success ? [parsed.data] : [];
      });
      return {
        kind: 'deliver',
        outlet: doc.outlet?.trim() ? doc.outlet.trim() : null,
        summary: doc.summary ? doc.summary.trim().slice(0, 1000) : '',
        artifacts,
      };
    }
  }
  return { kind: 'missing' };
}

// 交付解析（手搭管线，2026-12-04）：Agent 节点「跑完」不等于「交付」。
// 它的最后一条消息必须是一个 ```hardesk-deliver 代码块（或等价的裸 JSON 对象）：
//   {"outlet": "出口名", "summary": "一句话", "artifacts": [{"name": "…", "content": "…"}, {"name": "…", "files": ["相对路径"]}]}
//   或 {"ask": "要问人的问题"}——需要人决定时不硬做，流程停下等人。
// 本文件只负责「认出来」；交得齐不齐、文件在不在，由引擎对照节点声明核对。

export interface DeliveredArtifact {
  name: string;
  content?: string;
  files?: string[];
}

export type DeliverOutcome =
  | { kind: 'deliver'; outlet: string | null; summary: string; artifacts: DeliveredArtifact[] }
  | { kind: 'ask'; question: string }
  | { kind: 'missing' } // 最终消息里没有交付块
  | { kind: 'failed'; reason: string }; // 执行器没跑完（超时、供应商故障等）

export const DELIVER_TAG = 'hardesk-deliver';
const MEANINGFUL_KEYS = ['artifacts', 'ask'] as const;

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
  for (const j of candidates) {
    if (!j) continue;
    if (typeof j.ask === 'string' && j.ask.trim()) return { kind: 'ask', question: j.ask.trim().slice(0, 2000) };
    if (Array.isArray(j.artifacts)) {
      const artifacts = j.artifacts
        .filter((a: unknown): a is Record<string, unknown> => {
          if (!a || typeof a !== 'object') return false;
          const rec = a as Record<string, unknown>;
          return typeof rec.name === 'string' && rec.name.trim().length > 0;
        })
        .map(a => ({
          name: String(a.name).trim(),
          ...(typeof a.content === 'string' ? { content: a.content } : {}),
          ...(Array.isArray(a.files) ? { files: a.files.filter((f: unknown): f is string => typeof f === 'string') } : {}),
        }));
      return {
        kind: 'deliver',
        outlet: typeof j.outlet === 'string' && j.outlet.trim() ? j.outlet.trim() : null,
        summary: typeof j.summary === 'string' ? j.summary.trim().slice(0, 1000) : '',
        artifacts,
      };
    }
  }
  return { kind: 'missing' };
}

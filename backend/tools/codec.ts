// 工具编解码底层件（Slice 2.8 抄 hub ToolNameResolver/normalizeToolParameters，Slice 3 工具层直接消费）：
// ① 工具名 identifier____apiName——OpenAI 函数名上限 64 字符，超长 MD5 压缩；非 ASCII 组件哈希防炸
// ② schema 归一化——object 强制补 required: []（GLM/智谱端遇 null/缺失直接挂，我们是 GLM 套餐，必做）
import { createHash } from 'node:crypto';

export const TOOL_SEP = '____';
export const TOOL_NAME_MAX_LENGTH = parseInt(process.env.TOOL_NAME_MAX_LENGTH ?? '64', 10) || 64;

function hash(s: string): string {
  return createHash('md5').update(s).digest('hex').slice(0, 10);
}

/** 组件清洗：非 [A-Za-z0-9_-] 一律哈希（中文工具名/接口名不炸 OpenAI 校验） */
function cleanComponent(s: string): string {
  return /^[\w-]+$/.test(s) ? s : hash(s);
}

/** 编码：identifier____apiName；超 TOOL_NAME_MAX_LENGTH → MD5 压缩（截断可逆性换长度，hub 同款取舍） */
export function encodeToolName(identifier: string, apiName: string): string {
  const id = cleanComponent(identifier);
  const api = cleanComponent(apiName);
  const full = `${id}${TOOL_SEP}${api}`;
  if (full.length <= TOOL_NAME_MAX_LENGTH) return full;
  return `${hash(full)}_x${full.slice(0, Math.max(1, TOOL_NAME_MAX_LENGTH - 13))}`.slice(0, TOOL_NAME_MAX_LENGTH);
}

/** 还原：优先 `____` 四下划线分隔；给了 known（本轮 offered 集）时必须命中集合，未中走容错回落 */
export function decodeToolName(name: string, known?: { identifier: string; apiName: string }[]): { identifier: string; apiName: string } | null {
  const m = name.split(TOOL_SEP);
  const parsed = m.length === 2 && m[0] && m[1] ? { identifier: m[0], apiName: m[1] } : null;
  if (parsed && (!known || known.some(k => k.identifier === parsed.identifier && k.apiName === parsed.apiName))) return parsed;
  if (!known || known.length === 0) return parsed;
  // 容错：模型打错分隔符（两/三/五连/缺失）——去下划线归一后全等比对 offered 集合，唯一命中才认
  const squash = (s: string) => s.replace(/_+/g, '').toLowerCase();
  const want = squash(name);
  const candidates = known.filter(k => squash(`${k.identifier}${TOOL_SEP}${k.apiName}`) === want);
  return candidates.length === 1 ? { identifier: candidates[0].identifier, apiName: candidates[0].apiName } : null;
}

/** JSON Schema 归一化（GLM 兼容硬要求）：object 类型缺 required 强制补 []；递归进 properties */
export function normalizeToolParameters(schema: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!schema || typeof schema !== 'object') return { type: 'object', properties: {}, required: [] };
  const out: Record<string, unknown> = { ...schema };
  if (out.type === 'object') {
    out.required = Array.isArray(out.required) ? out.required : [];
    const props = out.properties;
    if (props && typeof props === 'object') {
      out.properties = Object.fromEntries(
        Object.entries(props as Record<string, unknown>).map(([k, v]) => [k, v && typeof v === 'object' && !Array.isArray(v) ? normalizeToolParameters(v as Record<string, unknown>) : v]),
      );
    }
  }
  return out;
}

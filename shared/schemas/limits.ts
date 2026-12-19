// 运行上限（limits）的规则：读成形 + 校验人话 + 从卡/节点上读出实际生效的那一份。不依赖 zod——
// 手搭管线的合同（workflow.ts）要在画布上本地跑，那一页不带 zod；卡这一侧的 Zod 入口（runLimitsSchema）
// 在同目录的 agent.ts，建在这份规则之上。约束同 shared/schemas/common.ts：不碰 Node 与浏览器 API。

/** Agent 单次运行的保险丝，两项都是可选的（不写＝不限）。
 *  maxCredits＝一次调用的用量上限，单位与成本页同口径（credits：Pi 直连 1 token＝1 credit）——跑的过程中累计，一到就终止；
 *  maxRetries＝可重试的失败之后自动重试的最多次数（不写＝不自动重试），耗尽报「重试耗尽」并停下等人。 */
export interface RunLimits { maxCredits?: number; maxRetries?: number }

/** 两项各自的规则与人话。人话不带字段名——位置由调用方按自己的地方加（卡上按卡名，schema 里按路径） */
export const LIMIT_FIELDS = {
  maxCredits: { ok: (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0, message: '须为大于 0 的整数' },
  maxRetries: { ok: (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 10, message: '须为 0–10 的整数' },
} as const;

function fieldProblems(l: Record<string, unknown>): string[] {
  const out: string[] = [];
  if (l.maxCredits !== undefined && !LIMIT_FIELDS.maxCredits.ok(l.maxCredits)) out.push(`maxCredits ${LIMIT_FIELDS.maxCredits.message}`);
  if (l.maxRetries !== undefined && !LIMIT_FIELDS.maxRetries.ok(l.maxRetries)) out.push(`maxRetries ${LIMIT_FIELDS.maxRetries.message}`);
  return out;
}

/** 校验：全部问题的人话（不带路径前缀，由调用方按自己的位置加）；空＝合法 */
export function limitsProblems(raw: unknown): string[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return ['须为对象 { maxCredits?, maxRetries? }'];
  const l = raw as Record<string, unknown>;
  const unknown = Object.keys(l).filter(k => k !== 'maxCredits' && k !== 'maxRetries');
  return [...unknown.map(k => `不认识的键：${k}（只认 maxCredits、maxRetries）`), ...fieldProblems(l)];
}

/** 读成形：对象里合法的那两项，不合法的项不取（入口校验另报人话，不带着假上限往下走）；一项都没有＝undefined（＝不限） */
export function readLimits(raw: unknown): RunLimits | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const l = raw as Record<string, unknown>;
  const out: RunLimits = {};
  if (LIMIT_FIELDS.maxCredits.ok(l.maxCredits)) out.maxCredits = l.maxCredits;
  if (LIMIT_FIELDS.maxRetries.ok(l.maxRetries)) out.maxRetries = l.maxRetries;
  return Object.keys(out).length ? out : undefined;
}

type LimitsHolder = { limits?: unknown; maxCredits?: unknown; maxRetries?: unknown };

/** 实际生效的运行上限：聚成一项的 limits 优先；卡编辑器早期写的是平铺的 maxCredits / maxRetries，照样认 */
export function limitsOf(props: LimitsHolder | null | undefined): RunLimits | undefined {
  if (!props) return undefined;
  if (props.limits !== undefined) return readLimits(props.limits);
  return readLimits({ ...(props.maxCredits !== undefined ? { maxCredits: props.maxCredits } : {}), ...(props.maxRetries !== undefined ? { maxRetries: props.maxRetries } : {}) });
}

/** 写法有没有问题（两种写法都查；写对了的那一项读不读得出见 limitsOf）：人话列表，空＝没问题 */
export function limitsProblemsOf(props: unknown): string[] {
  if (!props || typeof props !== 'object') return [];
  const p = props as LimitsHolder;
  if (p.limits !== undefined) return limitsProblems(p.limits);
  return fieldProblems(p as Record<string, unknown>);
}

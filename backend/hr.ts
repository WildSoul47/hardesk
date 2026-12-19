// Agent HR（Slice 6b）：军团架构师——设计/配置/优化其他 Agent 的元层。
// v1 模板驱动：预设角色标准配置+轻量分析+提案（人审后生效）。
// v2 数据驱动：深度交叉分析（成本×质量×打回率）→ 精细化优化建议。
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { AgentCardDecl, listAgents, insertEvent, listEvents } from './db.js';
import type { DbHandle } from './db/pg.js';
import { listWorkflowFiles } from './engine.js';
import { loadSkills } from './skills.js';

// —— 角色模板：预设 10+ 常见职能的标准配置（HR 用来填卡，人也可直接抄）———
/** 模板卡一律低思考：GLM 两个模型的第一个声明档 */
const LOW = { thinking: 'low' };

export const ROLE_TEMPLATES: Record<string, Partial<AgentCardDecl> & { slug: string; name: string; role: string; modelRef: string }> = {
  scout: { slug: 'scout', name: '侦察者', role: 'scout', modelRef: 'glm-5.3-flash', props: LOW, description: '轻档侦察：实地看仓产简报喂规划者' },
  planner: { slug: 'planner', name: '规划者', role: 'planner', modelRef: 'glm-5.3-flash', props: LOW, description: '轻档规划：拆验收标准出实施路线' },
  implementer: { slug: 'implementer', name: '实现者', role: 'implementer', modelRef: 'glm-5.4', props: LOW, description: '旗舰施工：坞位内 TDD 编码', skills: ['tdd-red-green'] },
  reviewer: { slug: 'reviewer', name: '评审者', role: 'reviewer', modelRef: 'glm-5.3-flash', props: LOW, description: '轻档评审：独立上下文核验收标准' },
  designer: { slug: 'designer', name: '设计师', role: 'designer', modelRef: 'glm-5.3-flash', props: LOW, description: '多模态设计：前端 diff 的 UI/UX 评审' },
  copywriter: { slug: 'copywriter', name: '撰稿者', role: 'implementer', modelRef: 'glm-5.4', props: LOW, description: '内容施工：文案/文档/改稿', skills: ['copywriting'] },
  editor: { slug: 'editor', name: '编审', role: 'reviewer', modelRef: 'glm-5.3-flash', props: LOW, description: '内容编审：文案质量与品牌一致性' },
  'data-analyst': { slug: 'data-analyst', name: '数据分析师', role: 'analyst', modelRef: 'glm-5.4', props: LOW, description: '数据分析：SQL 查询+可视化+洞察' },
  'seo-auditor': { slug: 'seo-auditor', name: 'SEO 审计', role: 'auditor', modelRef: 'glm-5.4', props: LOW, description: 'SEO/Geo 审计：关键词+结构+外链' },
  tester: { slug: 'tester', name: '测试工程师', role: 'tester', modelRef: 'glm-5.4', props: LOW, description: '测试设计与自动化：补测试+回归' },
  devops: { slug: 'devops', name: '运维工程师', role: 'devops', modelRef: 'glm-5.4', props: LOW, description: '部署/监控/故障排查' },
  researcher: { slug: 'researcher', name: '调研员', role: 'researcher', modelRef: 'glm-5.3-flash', props: LOW, description: '外部信息搜集与摘要' },
};

// —— 分析引擎：打包全量数据供 HR prompt 用 ———

export interface HrAnalysisMaterial {
  cards: string;
  insights: string;
  skills: string;
  workflows: string;
  recentEvents: string;
}

export async function assembleHrMaterial(db: DbHandle, repoRoot: string): Promise<HrAnalysisMaterial> {
  const cards = (await listAgents(db)).map(a =>
    `- ${a.slug}（${a.name}/${a.role}/${a.model_ref}${a.skills?.length ? `/技能:${(a.skills as any[]).map((s: any) => typeof s === 'string' ? s : s.identifier).join(',')}` : ''}）`
  ).join('\n');

  // 成本×质量台账按 工位×模型×执行器 聚合；空台账时 SUM/AVG 为 NULL（::float 让驱动给回 JS 数）
  const { operations: op, events: ev } = db.t;
  const ops = await db.d.select({
    stage: op.stage, model_ref: op.model_ref, harness: op.harness,
    n: sql<number>`count(*)::int`,
    tok: sql<number | null>`sum(${op.input_tokens} + ${op.output_tokens})::float`,
    ok_rate: sql<number | null>`avg(${op.ok})::float`,
    avg_score: sql<number | null>`avg(${op.score})::float`,
  }).from(op).groupBy(op.stage, op.model_ref, op.harness);
  const insights = ops.map(r =>
    `- ${r.stage}/${r.model_ref ?? r.harness}: ${r.n}次 ${Math.round((r.tok ?? 0) / 1000)}k tokens 通过率${r.ok_rate ? Math.round(r.ok_rate * 100) + '%' : '—'} 均分${r.avg_score?.toFixed(1) ?? '—'}`
  ).join('\n') || '（台账为空）';

  const skills = loadSkills(repoRoot).map(s => `- ${s.identifier}: ${s.name}——${s.description.slice(0, 60)}`).join('\n') || '（无技能）';
  const workflows = listWorkflowFiles(repoRoot).map(w => `- ${w.file}: ${w.name}——${w.description.slice(0, 60)}`).join('\n') || '（无管线）';

  const recent = await db.d.select({
    kind: ev.kind, p: sql<string>`substr(${ev.payload}, 1, 200)`, d: sql<string>`substr(${ev.created_at}, 1, 10)`,
  }).from(ev).where(inArray(ev.kind, ['transition_note', 'escalation'])).orderBy(desc(ev.id)).limit(10);
  const recentEvents = recent.map(e => `- [${e.d}] ${e.kind}: ${e.p}`).join('\n') || '（无事件）';

  return { cards, insights, skills, workflows, recentEvents };
}

// —— HR 提案数据结构 ———

export interface HrProposalEntry {
  action: 'create' | 'modify';
  card: Partial<AgentCardDecl> & { slug: string };
  reason: string;
}

export interface HrAnalysisResult {
  analysis: string;
  proposals: HrProposalEntry[];
}

// —— HR prompt ———

export function hrAnalysisPrompt(material: HrAnalysisMaterial): string {
  const templates = Object.entries(ROLE_TEMPLATES).map(([k, t]) =>
    `- ${k}: ${t.name}/${t.modelRef}${t.skills ? `/技能:${t.skills.join(',')}` : ''}`
  ).join('\n');
  return `你是 hardesk 军团的架构师（HR），分析军团现状并提议优化。不要使用任何工具，直接输出。严格输出 JSON：
{"analysis": "一段诊断（哪里好、哪里需要改、为什么）", "proposals": [{"action": "create"|"modify", "card": {"slug": "...", "name": "...", "role": "...", "modelRef": "...", "skills": [...], "description": "..."}, "reason": "为什么这样改"}]}

## 当前军团
${material.cards}

## 执行台账（成本×质量）
${material.insights}

## 可用技能
${material.skills}

## 工作流管线
${material.workflows}

## 角色模板（标准配置参考）
${templates}

## 最近事件
${material.recentEvents}

规则：
- proposals 为空数组=军团状态健康不需要改
- "create"=新建卡（slug 不能与现有重复）；"modify"=修改现有卡（slug 必须已存在）
- 每个提案必须给 reason（人审看的理由）
- 不要提议删除卡（人工操作）`;
}

// —— HR 提案落档与解析 ———

export async function recordHrProposal(db: DbHandle, result: HrAnalysisResult): Promise<number> {
  const payload = JSON.stringify(result);
  const ev = db.t.events;
  const [row] = await db.d.insert(ev).values({ task_id: 'legion', kind: 'hr_proposal', payload, created_at: new Date().toISOString() })
    .returning({ id: ev.id });
  return Number(row!.id);
}

/** 最近一次「处理提案」之后落档的那批提案（即尚未处理的）。status 参数历来没被用到：口径恒为「未处理」，没有调用方传过它。 */
export async function latestHrProposals(db: DbHandle, status: 'open' | 'resolved' = 'open'): Promise<(HrAnalysisResult & { eventId: number; createdAt: string })[]> {
  const ev = db.t.events;
  const lastResolve = db.d.select({ last: sql<number | null>`max(${ev.id})` }).from(ev).where(eq(ev.kind, 'hr_proposal_resolve'));
  const rows = await db.d.select({ id: ev.id, payload: ev.payload, created_at: ev.created_at }).from(ev)
    .where(and(eq(ev.kind, 'hr_proposal'), sql`${ev.id} > coalesce((${lastResolve}), 0)`))
    .orderBy(desc(ev.id)).limit(5);
  const out: (HrAnalysisResult & { eventId: number; createdAt: string })[] = [];
  for (const r of rows) {
    try { out.push({ ...(JSON.parse(r.payload) as HrAnalysisResult), eventId: r.id, createdAt: r.created_at }); } catch { /* 坏载荷跳过 */ }
  }
  return out;
}

export async function resolveHrProposal(db: DbHandle, eventId: number, action: 'approve' | 'reject'): Promise<void> {
  await insertEvent(db, 'legion', 'hr_proposal_resolve', { eventId, action, at: new Date().toISOString() });
}

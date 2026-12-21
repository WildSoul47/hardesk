import { afterAll, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ArSession } from '../ar.js';
import { createArConfigStore, libraryAgentResolver, type ArConfigStore } from '../ar-config.js';
import { saveLibraryAgent } from '../agents-library.js';
import { readProjectHarnessConfig } from '../harness/registry.js';
import { openDb, getTask, listArtifacts, listTasks } from '../db.js';
import { shutdownPool } from '../db/pg.js';
import { engineTick, realAdapter } from '../engine.js';
import { callerOf, createTestServer, rest, type RestResponse } from './serve-fixture.js';
import { memoryArConfigPort, testEnv, testPillars } from './ar-config-fixture.js';

const listen = async (server: Server) => {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
};
const close = (server: Server) => new Promise<void>(resolve => server.close(() => resolve()));
const node = (name: string, type: string, x: number, parameters = {}) => ({ op: 'node', value: { name, type, typeVersion: 1, position: [x, 0], parameters } });
afterAll(async () => { await shutdownPool(); });

it('uses real Pi with each pillar on its own instance model, publishes the reviewed answer-shaped graph, and runs a normal document task', async () => {
  const calls: { role: string; model: string; tools: number }[] = [];
  const model = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const data = JSON.parse(body);
    const prompt = JSON.stringify(data.messages);
    const role = /Hardesk AR (arbp|coe|services)\./.exec(prompt)?.[1] ?? 'workflow';
    calls.push({ role, model: data.model, tools: data.tools?.length ?? 0 });
    const diagnose = prompt.includes('模式 diagnose');
    const answer = prompt.includes('只交证据稿');
    const retry = prompt.includes('上一次回复格式无效');
    const flat = prompt.includes('nodes（可选数组），wires（可选数组）');
    // 三根依次在同一份草稿上工作：排在前面的不把线连到还不存在的节点，由看得到它的后面支柱补节点再接线。
    const result = diagnose ? { message: `只读复诊：${role}` } : role === 'arbp'
      ? (answer ? { message: '按决定只交稿；请 CoE 补证据撰稿节点并接好线。' } : null)
      : role === 'coe' ? (answer ? { message: '根据决定加入证据稿件并接好线。', nodes: [
        node('证据撰稿', 'hardesk.station.agent', 160, { instruction: '交付 SEO 证据稿，不发布。', delivers: [{ name: '证据稿', kind: 'doc' }],
          agent: { type: 'inline', name: '证据撰稿', model: { id: 'm' }, harness: 'pi', mode: 'ask', tools: [] } }).value ],
        wires: [{ from: '进件', index: 0, to: '证据撰稿' }, { from: '证据撰稿', index: 0, to: '完成' }],
      } : { message: '等待交付边界决定，附议 ARBP 的提问。', echoes: ['arbp:delivery'] })
      : role === 'services' ? { message: '不需要 CMS 权限。', changes: [node('完成', 'hardesk.station.done', 320)] } : null;
    const content = role === 'arbp' && !answer && !diagnose
      ? (flat && retry ? JSON.stringify({ message: '先定交付范围。', nodes: [node('进件', 'hardesk.station.intake', 0).value],
        questions: [{ id: 'delivery', text: '只交稿，不发布吗？', recommendation: '只交稿', impact: '加入文档交付' }] }) : '{"message":"无法解析"')
      : result ? JSON.stringify(result) : '```hardesk-deliver\n{"summary":"稿件完成","artifacts":[{"name":"证据稿","content":"按人工确认的流程交付"}]}\n```';
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify({ id: 'ar-test', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });
  const root = mkdtempSync(path.join(tmpdir(), 'hardesk-ar-pi-'));
  let app: Server | undefined;
  try {
    const baseURL = await listen(model);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
    git('init', '-b', 'master');
    git('config', 'user.email', 'ar@example.test');
    git('config', 'user.name', 'AR Test');
    // 三支柱与产出流程里的 Agent 节点都从项目自己的供应商选路（2026-12-20 项目化）：同一份模型表，各用各的模型。
    writeFileSync(path.join(root, 'hardesk.json'), JSON.stringify({ harnesses: { pi: { providers: { local: { baseURL, apiKeyEnv: 'AR_TEST_KEY', models: ['m', 'm-arbp', 'm-coe', 'm-services'] } } } } }));
    git('add', 'hardesk.json');
    git('commit', '-m', 'fixture');
    vi.stubEnv('AR_TEST_KEY', 'not-a-real-key');
    const db = await openDb(':memory:');
    // 三支柱先落进本项目的 Agent 库（真产道 saveLibraryAgent；模型各选各的，职责说明在 system 上），
    // 配置只存库引用，解析照生产一样走项目库 + agents/ 文件。
    for (const [id, model] of [['arbp', 'm-arbp'], ['coe', 'm-coe'], ['ssc', 'm-services']] as const) {
      await saveLibraryAgent({ repoRoot: root, db, patch: { id, name: `${id.toUpperCase()} 支柱`, model: { id: model }, harness: 'pi', mode: 'ask', tools: [], system: `职责（${id}）` }, actor: 'test', via: 'test' });
    }
    const pillars = testPillars();
    // 供应商探针照生产一样读项目 hardesk.json（key 恒可用由 testEnv 保证，真实调用走 runner 自己的 key 解析）
    const arConfig: ArConfigStore = createArConfigStore(memoryArConfigPort({
      draft: pillars,
      enabled: { version: 1, pillars, verifiedAt: '2026-12-09T00:00:00.000Z', verifiedBy: 'test' },
    }), root, { ...testEnv, providers: harness => readProjectHarnessConfig(root, harness).providers, resolveAgent: libraryAgentResolver(db, root) });
    const cfg = { repoRoot: root, baseBranch: 'master', checks: [] };
    const policy = { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 20000 };
    app = await createTestServer({ db, cfg, policy, arConfig: () => arConfig });
    const c = callerOf(app);
    // 旧 REST 的 post('/ar'|`/ar/:id`) → arCreate / arAct；view 保留「不成功就带 body 报错」的断言
    const create = (data: unknown) => rest(c.arCreate({ input: data as never }));
    const act = (id: string, data: unknown) => rest(c.arAct({ id, input: data as never }));
    const view = async (r: RestResponse): Promise<ArSession> => {
      const body = await r.json();
      expect(r.ok, JSON.stringify(body)).toBe(true);
      return body.session;
    };
    let s = await view(await create({ goal: '为站点建立 SEO 内容管线', name: 'seo-ar' }));
    expect(s).toMatchObject({ configVersion: 1 });
    const advance = async (action: string, extra = {}) => { s = await view(await act(s.id, { action, revision: s.revision, ...extra })); return s; };
    expect((await rest(c.fileTask({ title: '稿件', acceptanceCriteria: '证据稿', workflow: 'seo-ar' }))).status).toBe(400);
    expect((await advance('round')).status).toBe('waiting');
    expect(s.questions).toMatchObject([{ role: 'arbp', text: '只交稿，不发布吗？', raisedBy: ['arbp', 'coe'] }]);
    expect(s.doc.nodes.map(n => n.name)).toEqual(['进件', '完成']);
    await advance('answer', { answers: { [s.questions[0]!.id]: '只交证据稿' } });
    expect((await advance('round')).status).toBe('ready');
    expect(s.doc.nodes.map(n => n.name)).toContain('证据撰稿');
    expect(s.issues).toEqual([]);
    const before = s.doc;
    await advance('diagnose');
    expect(s.doc).toEqual(before);
    expect(s.diagnosis).toHaveLength(3);
    await advance('confirm');
    const confirmed = s.version;
    await advance('save', { doc: { ...s.doc, nodes: s.doc.nodes.map(n => ({ ...n, position: [n.position[0], 100] })) } });
    expect(s.confirmedVersion).toBe(confirmed);
    await advance('save', { doc: { ...s.doc, description: '人工确认前补充的说明' } });
    expect(s.confirmedVersion).toBeNull();
    expect((await act(s.id, { action: 'open', revision: s.revision })).status).toBe(409);
    expect(await listTasks(db)).toEqual([]);
    await advance('confirm');
    const workflowDir = path.join(root, 'workflows');
    const dest = path.join(workflowDir, 'seo-ar.json');
    mkdirSync(workflowDir);
    writeFileSync(dest, 'existing workflow');
    expect((await act(s.id, { action: 'open', revision: s.revision })).status).toBe(409);
    expect(readFileSync(dest, 'utf8')).toBe('existing workflow');
    rmSync(dest);
    const recovered = await c.arList();
    s = recovered.sessions.find((entry: ArSession) => entry.id === s.id)!;
    await advance('open');
    expect(s.opened).toBe('seo-ar');
    expect(await listTasks(db)).toEqual([]);
    const listed = await c.workflows();
    expect(listed.workflows).toEqual(expect.arrayContaining([expect.objectContaining({ file: 'seo-ar' })]));
    const taskRes = await rest(c.fileTask({ title: '写试验稿', acceptanceCriteria: '交付证据稿', workflow: 'seo-ar' }));
    expect(taskRes.status).toBe(200);
    const { filed } = await taskRes.json();
    await engineTick(db, realAdapter({ db, cfg }), policy, { repoRoot: root });
    expect(await getTask(db, filed)).toMatchObject({ status: 'completed', station: '完成' });
    expect(await listArtifacts(db, filed)).toEqual(expect.arrayContaining([expect.objectContaining({ name: '证据稿' })]));
    // 只有首轮返回坏 JSON 的 ARBP 重试；仍用自己的实例模型，产出流程里的节点照旧用项目模型。
    expect(calls.map(c => [c.role, c.model])).toEqual([
      ['arbp', 'm-arbp'], ['arbp', 'm-arbp'], ['coe', 'm-coe'], ['services', 'm-services'],
      ['arbp', 'm-arbp'], ['coe', 'm-coe'], ['services', 'm-services'],
      ['arbp', 'm-arbp'], ['coe', 'm-coe'], ['services', 'm-services'], ['workflow', 'm'],
    ]);
    expect(calls.every(c => c.tools === 0)).toBe(true);
  } finally {
    vi.unstubAllEnvs();
    if (app) await close(app);
    await close(model);
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);

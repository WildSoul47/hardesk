// Pi OpenAI 兼容 provider 一步落库（tRPC harnessProvidersSave）+ 未保存 provider 先测后存（harnessProbe）。
// 覆盖：管理员闸 / 入参与模型歧义校验 / 键引用 distinct+stable 与占用守卫 / 回滚（配置与 vault 两边要么都成要么都不动）/
// 本地假上游连通 / 零泄密（key 不进 hardesk.json、回包、留痕）/ 首跑仓 agents 声明补种。
// 批 5 REST 收口：原 REST 调用点经 post()/getJson() 两个辅助函数转成 createCaller（断言原样保留）；
// 跨站写入被拒属 HTTP 层，归 http-surface.test.ts。
// 铁律：vault 指到临时文件（绝不读写真凭据）、假 key 只进 127.0.0.1 假上游、零外联、零真钥。
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { asc, eq } from 'drizzle-orm';
import { openDb, syncAgentCards, listAgents, insertEvent, type DB } from '../db.js';
import { dropPg, schemaKeyOfPath, shutdownPool } from '../db/pg.js';
import { makeIdentity, type Identity, type Viewer } from '../auth.js';
import { createHardeskServer, type ServeOpts } from '../serve.js';
import { callerOf, createTestServer, rest, TEST_VIEWER } from './serve-fixture.js';
import { setKey, maskKey } from '../credentials.js';
import { providerKeyRef } from '../harness/provider-config.js';
import type { ProviderSaveBody } from '../../shared/schemas/provider.js';

// setKey 默认透传真实现；仅「vault 写失败」用例把它换成抛错（验证配置回滚）
vi.mock('../credentials.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../credentials.js')>();
  return { ...actual, setKey: vi.fn(actual.setKey) };
});
// insertEvent 同理：仅「留痕失败」用例抛错（验证配置与 vault 双回滚）
vi.mock('../db.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../db.js')>();
  return { ...actual, insertEvent: vi.fn(actual.insertEvent) };
});

const KEY = 'sk-live-SECRET-abcdefgh1234'; // 假 key：全文件各处断言它绝不出现
const KEY2 = 'sk-live-ROTATED-abcdefgh9876';
const SENTINEL = 'glm-sentinel-key'; // 全项目共用的默认 GLM 键：任何用例后都必须原样
const DEAD = 'http://127.0.0.1:9'; // discard 端口：不发请求的用例用它（探测类用例一律走本地假上游）

let vault: string;
let credPrev: string | undefined;
let realSetKey: typeof setKey;
let realInsertEvent: typeof insertEvent;
const servers: Server[] = [];
const repos: string[] = [];
const dbPaths: string[] = [];
/** 起服地址 → 调用身份（post/getJson 按 base 找回对应 server 的 createCaller） */
const booted = new Map<string, { server: Server; viewer: Viewer | null }>();

beforeAll(async () => {
  credPrev = process.env.HARDESK_CREDENTIALS;
  vault = path.join(tmpdir(), 'hardesk-providers-test-credentials.json');
  process.env.HARDESK_CREDENTIALS = vault;
  realSetKey = (await vi.importActual<typeof import('../credentials.js')>('../credentials.js')).setKey;
  realInsertEvent = (await vi.importActual<typeof import('../db.js')>('../db.js')).insertEvent;
});
afterAll(async () => {
  if (credPrev === undefined) delete process.env.HARDESK_CREDENTIALS; else process.env.HARDESK_CREDENTIALS = credPrev;
  await shutdownPool();
});
beforeEach(() => {
  rmSync(vault, { force: true });
  writeFileSync(vault, JSON.stringify({ HARDESK_GLM_KEY: SENTINEL }, null, 2)); // 每个用例从「只有共用 GLM 键」起步
  vi.mocked(setKey).mockClear();
  vi.mocked(insertEvent).mockClear();
});
afterEach(async () => {
  vi.mocked(setKey).mockImplementation(realSetKey); // 失败用例注入的实现绝不外溢到后续用例
  vi.mocked(insertEvent).mockImplementation(realInsertEvent);
  booted.clear();
  for (const s of servers.splice(0)) await new Promise<void>(r => s.close(() => r()));
  for (const p of dbPaths.splice(0)) { try { await dropPg(schemaKeyOfPath(p)); await dropPg(schemaKeyOfPath(p)); } catch { /* 清理尽力而为 */ } }
  for (const d of repos.splice(0)) { try { rmSync(d, { recursive: true, force: true }); } catch { /* Windows 锁残留容忍 */ } }
});

function tmpRepo(conf?: unknown): { repo: string; dbPath: string } {
  const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-prov-'));
  repos.push(repo);
  mkdirSync(path.join(repo, '.git'), { recursive: true }); // resolveCfg 要 git 仓
  if (conf !== undefined) writeFileSync(path.join(repo, 'hardesk.json'), typeof conf === 'string' ? conf : JSON.stringify(conf, null, 2));
  return { repo, dbPath: path.join(repo, '.hardesk', 'state.db') };
}
const confPath = (repo: string) => path.join(repo, 'hardesk.json');
const readVault = (): Record<string, string> => JSON.parse(readFileSync(vault, 'utf8'));

/** viewer 传了（含 null=未登录）就走真闸 identity（requireAccess 走真实代码：非管理员/未登录由闸本身判定，不靠桩）；
 *  不传=夹具里的实例管理员 */
async function boot(repo: string, dbPath: string, viewer?: Viewer | null): Promise<{ base: string; db: DB; repo: string; dbPath: string }> {
  const db = await openDb(dbPath); // 与 writeHardeskConfig 内 resolveCfg 同路径派生同一 PG schema（缓存同实例）
  dbPaths.push(dbPath);
  const opts: ServeOpts = {
    db, cfg: { repoRoot: repo, baseBranch: 'master', checks: [] } as never,
    policy: { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 20000 } as never, overrides: {},
  };
  const identity: Identity | undefined = viewer === undefined ? undefined : { ...makeIdentity(), viewer: async () => viewer };
  const s = identity ? await createHardeskServer({ ...opts, identity }) : await createTestServer(opts); // 缺省=实例管理员
  servers.push(s);
  await new Promise<void>(r => s.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(s.address() as { port: number }).port}`;
  booted.set(base, { server: s, viewer: viewer === undefined ? TEST_VIEWER : viewer });
  return { base, db, repo, dbPath };
}
const callerOfBase = (base: string) => {
  const b = booted.get(base);
  if (!b) throw new Error(`未起服的地址 ${base}`);
  return callerOf(b.server, b.viewer);
};

/** 原 REST 写调用的 tRPC 等价（调用点不动）：/harness/providers → harnessProvidersSave；/harness/probe → harnessProbe。
 *  返回形状照旧 { status, text, json }——status 由 tRPC 码表折出，json.error=人话。 */
async function post(base: string, route: string, body: unknown): Promise<{ status: number; text: string; json: any }> {
  const c = callerOfBase(base);
  const r = route === '/harness/providers'
    ? await rest(c.harnessProvidersSave({ body: body as ProviderSaveBody }))
    : route === '/harness/probe'
      ? await rest(c.harnessProbe(body as never))
      : (() => { throw new Error(`无此调用 ${route}`); })();
  const json = await r.json();
  return { status: r.status, text: JSON.stringify(json), json };
}
/** 原 REST 读调用的 tRPC 等价：/harness/list → harnessList；/config 仍在 REST（文件合同） */
async function getJson(base: string, route: string): Promise<any> {
  if (route === '/harness/list') return callerOfBase(base).harnessList();
  return (await fetch(`${base}/api${route}`)).json();
}

/** 本地假上游：只认精确 GET /v1/models，回 OpenAI 兼容清单（其余 404）；hits 记录每次命中的 url+authorization */
function fakeUpstream(models: string[]): { server: Server; hits: { url: string; auth: string }[] } {
  const hits: { url: string; auth: string }[] = [];
  const server = createServer((req, res) => {
    hits.push({ url: req.url ?? '', auth: String(req.headers.authorization ?? '') });
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: models.map(id => ({ id })) }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: `no route ${req.url}` } }));
  });
  return { server, hits };
}
async function listen(server: Server): Promise<number> {
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  return (server.address() as { port: number }).port;
}

async function providerEvents(db: DB): Promise<string[]> {
  const ev = db.t.events;
  return (await db.d.select({ payload: ev.payload }).from(ev).where(eq(ev.kind, 'harness_provider_updated')).orderBy(asc(ev.id))).map(r => r.payload);
}

describe('harnessProvidersSave：管理员闸', () => {
  it('非管理员 → 403；未登录 → 401——两者均零落盘、零泄密（跨站拒绝见 http-surface）', async () => {
    const { repo, dbPath } = tmpRepo({});
    const before = readFileSync(confPath(repo), 'utf8');
    const body = { name: 'relay', baseURL: DEAD, models: ['relay-model'], apiKey: KEY };
    const member = await boot(repo, dbPath, { id: 'u-member', name: '成员', email: 'member@example.test', isAdmin: false });
    const r1 = await post(member.base, '/harness/providers', body);
    expect(r1.status).toBe(403);
    expect(r1.json.error).toBe('没有此操作的权限'); // manage 闸只放 isAdmin：项目成员身份不够
    const anon = await boot(repo, dbPath, null);
    const r2 = await post(anon.base, '/harness/providers', body);
    expect(r2.status).toBe(401);
    expect(r2.json.error).toBe('请先登录');
    expect(readFileSync(confPath(repo), 'utf8')).toBe(before); // 配置一字未动
    expect(readVault()).toEqual({ HARDESK_GLM_KEY: SENTINEL }); // vault 一键未动
    expect(r1.text + r2.text).not.toContain(KEY);
  });
});

describe('harnessProbe：未保存 provider 先测后存', () => {
  it('明文 key + baseURL → connected：key 只发往随单地址；探测不落配置、不落 vault', async () => {
    const up = fakeUpstream(['relay-a', 'relay-b']);
    const port = await listen(up.server);
    try {
      const { repo, dbPath } = tmpRepo({});
      const before = readFileSync(confPath(repo), 'utf8');
      const { base } = await boot(repo, dbPath);
      const r = await post(base, '/harness/probe', { harness: 'pi', provider: 'relay', baseURL: `http://127.0.0.1:${port}`, apiKey: KEY });
      expect(r.status).toBe(200);
      expect(r.json).toEqual({ status: 'connected', models: ['relay-a', 'relay-b'] });
      expect(up.hits).toEqual([{ url: '/v1/models', auth: `Bearer ${KEY}` }]); // 裸根补 /v1；假 key 只进本地假上游
      expect(readFileSync(confPath(repo), 'utf8')).toBe(before);
      expect(readVault()).toEqual({ HARDESK_GLM_KEY: SENTINEL });
    } finally { up.server.close(); }
  });

  it('缺 apiKey / 缺 baseURL → 400 且零外发；非 pi harness 的未保存 provider 维持 400 旧契约', async () => {
    const up = fakeUpstream(['relay-a']);
    const port = await listen(up.server);
    try {
      const { repo, dbPath } = tmpRepo({});
      const { base } = await boot(repo, dbPath);
      const url = `http://127.0.0.1:${port}`;
      const noKey = await post(base, '/harness/probe', { harness: 'pi', provider: 'relay', baseURL: url });
      expect(noKey.status).toBe(400);
      expect(noKey.json.error).toContain('须同时提供 baseURL 与 apiKey');
      const noUrl = await post(base, '/harness/probe', { harness: 'pi', provider: 'relay', apiKey: KEY });
      expect(noUrl.status).toBe(400);
      expect(noUrl.json.error).toContain('须同时提供 baseURL 与 apiKey');
      const other = await post(base, '/harness/probe', { harness: 'deepseek-harness', provider: 'relay', baseURL: url, apiKey: KEY });
      expect(other.status).toBe(400);
      expect(other.json.error).toContain('无 provider');
      expect(up.hits).toHaveLength(0); // 已存 key 绝不回落外发；缺项一律不发
    } finally { up.server.close(); }
  });

  it('provider id / URL 过保存同一道校验（非法 id、/anthropic、非 http）→ 400 零外发', async () => {
    const up = fakeUpstream(['relay-a']);
    const port = await listen(up.server);
    try {
      const { repo, dbPath } = tmpRepo({});
      const { base } = await boot(repo, dbPath);
      const url = `http://127.0.0.1:${port}`;
      const badName = await post(base, '/harness/probe', { harness: 'pi', provider: 'my relay', baseURL: url, apiKey: KEY });
      expect(badName.status).toBe(400);
      expect(badName.json.error).toContain('provider name');
      const anthropic = await post(base, '/harness/probe', { harness: 'pi', provider: 'relay', baseURL: `${url}/anthropic`, apiKey: KEY });
      expect(anthropic.status).toBe(400);
      expect(anthropic.json.error).toContain('/anthropic');
      const ftp = await post(base, '/harness/probe', { harness: 'pi', provider: 'relay', baseURL: 'ftp://127.0.0.1/x', apiKey: KEY });
      expect(ftp.status).toBe(400);
      expect(ftp.json.error).toContain('http/https');
      expect(up.hits).toHaveLength(0);
    } finally { up.server.close(); }
  });
});

describe('harnessProvidersSave：落库', () => {
  it('本地假上游先测后存：配置只有键引用、key 进 vault、回包/文件/留痕零明文、共用 GLM 键不被覆盖、存后探针走已存 key', async () => {
    const up = fakeUpstream(['relay-a', 'relay-b']);
    const port = await listen(up.server);
    try {
      const { repo, dbPath } = tmpRepo({});
      const { base, db } = await boot(repo, dbPath);
      const url = `http://127.0.0.1:${port}`;
      expect((await post(base, '/harness/probe', { harness: 'pi', provider: 'relay', baseURL: url, apiKey: KEY })).json.status).toBe('connected');

      const r = await post(base, '/harness/providers', { name: 'relay', baseURL: url, models: ['relay-a'], apiKey: KEY });
      expect(r.status).toBe(200);
      const ref = providerKeyRef(db.schema, 'relay');
      expect(ref).toMatch(/^HARDESK_PI_KEY_RELAY_[0-9A-F]{8}$/); // 按项目+provider 生成
      expect(r.json).toMatchObject({
        saved: true, created: true, keyChanged: true, restartRequired: false, warnings: [],
        provider: { name: 'relay', baseURL: url, apiKeyEnv: ref, keyConfigured: true, keySource: 'file', keyMasked: maskKey(KEY), models: ['relay-a'] },
      });
      // ① hardesk.json：只有键引用，零明文
      const onDisk = JSON.parse(readFileSync(confPath(repo), 'utf8'));
      expect(onDisk.harnesses.pi.providers.relay).toEqual({ baseURL: url, models: ['relay-a'], apiKeyEnv: ref });
      expect(readFileSync(confPath(repo), 'utf8')).not.toContain(KEY);
      // ② vault：新引用=真钥；共用 GLM 键原样
      expect(readVault()).toEqual({ HARDESK_GLM_KEY: SENTINEL, [ref]: KEY });
      // ③ 回包零明文（掩码≠明文）；④ 留痕只有引用，带 actor
      expect(r.text).not.toContain(KEY);
      const evs = await providerEvents(db);
      expect(evs).toHaveLength(1);
      expect(evs[0]).not.toContain(KEY);
      expect(JSON.parse(evs[0])).toMatchObject({ actor: 'test-operator', via: 'api-harness-providers', harness: 'pi', provider: 'relay', apiKeyEnv: ref, created: true, keyChanged: true });
      // ⑤ 设置页清单可见（keyConfigured=从 vault 按引用解析得出）；⑥ 存后探针不带表单值=用已存 key
      const list = await getJson(base, '/harness/list');
      expect(list.harnesses.find((h: any) => h.name === 'pi').providers.find((p: any) => p.name === 'relay'))
        .toEqual({ name: 'relay', baseURL: url, apiKeyEnv: ref, keyConfigured: true, keySource: 'file', keyMasked: maskKey(KEY), models: ['relay-a'] });
      const again = await post(base, '/harness/probe', { harness: 'pi', provider: 'relay' });
      expect(again.json.status).toBe('connected');
      expect(up.hits.at(-1)).toEqual({ url: '/v1/models', auth: `Bearer ${KEY}` });
    } finally { up.server.close(); }
  });

  it('保留既有 provider 改动与其他配置键；重存手滑带明文 apiKey 的条目时一并清掉，旧引用的 key 不动', async () => {
    const conf = {
      baseBranch: 'main', checks: ['pnpm typecheck'], customTop: { keep: true },
      agents: [{ slug: 'planner', name: '规划', role: 'planner', modelRef: 'glm-5.3-flash' }],
      harnesses: {
        pi: { providers: {
          zhipu: { models: ['glm-5.3-flash'] }, // planner 声明的模型得真的在项目供应商里（无内置缺省）
          legacy: { apiKeyEnv: 'LEGACY_KEY', baseURL: DEAD, models: ['legacy-model'], note: 'keep-me' },
          relay: { apiKeyEnv: 'HARDESK_GLM_KEY', apiKey: 'plaintext-oops', baseURL: DEAD, models: ['relay-model'] },
        } },
        'deepseek-harness': { providers: { deepseek: { models: ['deepseek-v4-pro'] } } },
      },
    };
    const { repo, dbPath } = tmpRepo(conf);
    writeFileSync(vault, JSON.stringify({ HARDESK_GLM_KEY: SENTINEL, LEGACY_KEY: 'legacy-sentinel' }, null, 2));
    const { base, db } = await boot(repo, dbPath);
    const r = await post(base, '/harness/providers', { name: 'relay', baseURL: DEAD, models: ['relay-model'], apiKey: KEY });
    expect(r.status).toBe(200);
    expect(r.json.created).toBe(false);
    const onDisk = JSON.parse(readFileSync(confPath(repo), 'utf8'));
    expect(onDisk.harnesses.pi.providers.relay).toEqual({ baseURL: DEAD, models: ['relay-model'], apiKeyEnv: providerKeyRef(db.schema, 'relay') }); // 明文 apiKey 字段已清
    expect(onDisk.harnesses.pi.providers.zhipu).toEqual(conf.harnesses.pi.providers.zhipu); // 别人的改动原样
    expect(onDisk.harnesses.pi.providers.legacy).toEqual(conf.harnesses.pi.providers.legacy);
    expect(onDisk.harnesses['deepseek-harness']).toEqual(conf.harnesses['deepseek-harness']);
    expect(onDisk.agents).toEqual(conf.agents); // 已有声明不补种不改动
    expect(onDisk.baseBranch).toBe('main');
    expect(onDisk.checks).toEqual(['pnpm typecheck']);
    expect(onDisk.customTop).toEqual({ keep: true });
    expect(readVault()).toEqual({ HARDESK_GLM_KEY: SENTINEL, LEGACY_KEY: 'legacy-sentinel', [providerKeyRef(db.schema, 'relay')]: KEY }); // 旧引用的 key 一个没动
    expect(readFileSync(confPath(repo), 'utf8')).not.toContain('plaintext-oops');
  });

  it('模型 id trim + 去重（保序）；名称允许点号（与前端规则同款），键引用 slug 把点换下划线', async () => {
    const { repo, dbPath } = tmpRepo({});
    const { base, db } = await boot(repo, dbPath);
    const r = await post(base, '/harness/providers', { name: ' relay.v2 ', baseURL: DEAD, models: [' relay-a ', 'relay-a', 'relay-b'], apiKey: KEY });
    expect(r.status).toBe(200);
    expect(r.json.provider.models).toEqual(['relay-a', 'relay-b']);
    expect(r.json.provider.apiKeyEnv).toBe(providerKeyRef(db.schema, 'relay.v2'));
    expect(r.json.provider.apiKeyEnv).toMatch(/^HARDESK_PI_KEY_RELAY_V2_[0-9A-F]{8}$/);
    expect(JSON.parse(readFileSync(confPath(repo), 'utf8')).harnesses.pi.providers['relay.v2'].models).toEqual(['relay-a', 'relay-b']);
  });

  it('首跑仓（无 hardesk.json）：不再种默认卡——存完供应商文件里没有 agents 段、卡表空白；自己声明一张卡即可走通 PUT 全链', async () => {
    const { repo, dbPath } = tmpRepo(); // 无配置文件
    expect(existsSync(confPath(repo))).toBe(false);
    const { base, db } = await boot(repo, dbPath);
    const r = await post(base, '/harness/providers', { name: 'relay', baseURL: DEAD, models: ['relay-model'], apiKey: KEY });
    expect(r.status).toBe(200);
    const onDisk = JSON.parse(readFileSync(confPath(repo), 'utf8'));
    expect(onDisk.agents).toBeUndefined(); // 新项目空白起步：库里没卡=没有默认三卡可种（seedAgentDecls 返回 null）
    expect(await listAgents(db)).toEqual([]); // 卡表同步：一样空白
    expect(onDisk.harnesses.pi.providers.relay.apiKeyEnv).toBe(providerKeyRef(db.schema, 'relay'));
    // 军团卡编辑产道从此有的放矢：GET /api/config → 自己补一张卡（模型用刚存的供应商列表里的）→ PUT 全链校验通过
    const conf = (await getJson(base, '/config')).config;
    const put = await fetch(`${base}/api/config`, { method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...conf, agents: [{ slug: 'planner', name: '规划', role: 'planner', modelRef: 'relay-model' }] }) });
    expect(put.status).toBe(200);
    expect((await listAgents(db)).map(a => a.slug)).toEqual(['planner']); // 卡表跟着声明走
  });

  it('有文件无 agents 声明：按库里现卡原样写回（不换模型）；local 手插卡不进声明也不被动', async () => {
    const custom = { slug: 'planner', name: '自定义规划', role: 'planner', modelRef: 'custom-xyz', description: '我的规划卡', mode: 'plan' as const };
    // 补种走 writeHardeskConfig→resolveCfg 全链：库里现卡的模型必须在项目自己的供应商列表里（内置缺省厂商已删）
    const { repo, dbPath } = tmpRepo({ baseBranch: 'develop',
      harnesses: { pi: { providers: { seed: { apiKeyEnv: 'LEGACY_KEY', baseURL: DEAD, models: ['custom-xyz', 'glm-5.3-flash'] } } } } });
    const { base, db } = await boot(repo, dbPath);
    await syncAgentCards(db, [custom, { slug: 'experimental', name: '试验', role: 'reviewer', modelRef: 'glm-5.3-flash' }]);
    await db.d.update(db.t.agents).set({ source: 'local' }).where(eq(db.t.agents.slug, 'experimental'));
    const r = await post(base, '/harness/providers', { name: 'relay', baseURL: DEAD, models: ['relay-model'], apiKey: KEY });
    expect(r.status).toBe(200);
    const onDisk = JSON.parse(readFileSync(confPath(repo), 'utf8'));
    expect(onDisk.agents).toEqual([{ slug: 'planner', name: '自定义规划', role: 'planner', modelRef: 'custom-xyz', harness: 'pi', description: '我的规划卡', mode: 'plan' }]); // 现卡原样（modelRef 不被换成默认）；local 卡不进声明
    expect(onDisk.baseBranch).toBe('develop');
    expect(onDisk.harnesses.pi.providers.seed).toEqual({ apiKeyEnv: 'LEGACY_KEY', baseURL: DEAD, models: ['custom-xyz', 'glm-5.3-flash'] }); // 别人的 provider 原样
    const exp = (await listAgents(db)).find(a => a.slug === 'experimental');
    expect(exp?.source).toBe('local'); // 仍是 local（进了声明就会被改判 declared）
    expect((await listAgents(db)).find(a => a.slug === 'planner')!.model_ref).toBe('custom-xyz');
  });
});

describe('思考档位声明（2026-12-13）', () => {
  const body = { name: 'relay', baseURL: DEAD, apiKey: KEY };

  it('落库时带上 thinking 段；回包与 harnessList 都看得到', async () => {
    const { repo, dbPath } = tmpRepo({});
    const { base } = await boot(repo, dbPath);
    const r = await post(base, '/harness/providers', { ...body, models: ['relay-model', 'relay-lite'], thinking: { 'relay-model': ['low', 'high', 'max'] } });
    expect(r.status).toBe(200);
    expect(r.json.provider.thinking).toEqual({ 'relay-model': ['low', 'high', 'max'] });
    expect(JSON.parse(readFileSync(confPath(repo), 'utf8')).harnesses.pi.providers.relay.thinking).toEqual({ 'relay-model': ['low', 'high', 'max'] });
    const list = await getJson(base, '/harness/list');
    const pi = list.harnesses.find((h: { name: string }) => h.name === 'pi');
    expect(pi.providers.find((p: { name: string }) => p.name === 'relay').thinking).toEqual({ 'relay-model': ['low', 'high', 'max'] });
    // 没有内置缺省供应商了：清单里只有项目自己配的（此处 = 刚存的 relay 一家）
    expect(pi.providers.map((p: { name: string }) => p.name)).toEqual(['relay']);
  });

  it('thinking 段不合法（键不在模型表／空档位／不是档位名）→ 400 人话，零落盘', async () => {
    const { repo, dbPath } = tmpRepo({});
    const { base } = await boot(repo, dbPath);
    const before = readFileSync(confPath(repo), 'utf8');
    for (const thinking of [{ ghost: ['low'] }, { 'relay-model': [] }, { 'relay-model': ['ultra'] }]) {
      const r = await post(base, '/harness/providers', { ...body, models: ['relay-model'], thinking });
      expect(r.status).toBe(400);
      expect(r.json.error).toMatch(/ghost|至少声明一个档位|不是思考档位/);
      expect(readFileSync(confPath(repo), 'utf8')).toBe(before);
    }
  });

  it('重存没带 thinking：沿用还在模型表里的旧声明；已移出模型表的声明不跟着写', async () => {
    const { repo, dbPath } = tmpRepo({});
    const { base } = await boot(repo, dbPath);
    const first = await post(base, '/harness/providers', { ...body, models: ['relay-model', 'relay-lite'], thinking: { 'relay-model': ['low'], 'relay-lite': ['low'] } });
    expect(first.status).toBe(200);
    const again = await post(base, '/harness/providers', { name: 'relay', baseURL: DEAD, models: ['relay-model'] }); // 省略 apiKey=保持已存
    expect(again.status).toBe(200);
    expect(again.json.provider.thinking).toEqual({ 'relay-model': ['low'] });
    expect(JSON.parse(readFileSync(confPath(repo), 'utf8')).harnesses.pi.providers.relay.thinking).toEqual({ 'relay-model': ['low'] });
  });

  it('已有卡片的档位不在模型声明里：连带任何写配置的动作都被入口校验拦下（400 回滚）', async () => {
    // 卡的模型得先在项目供应商里（先过 modelRef 闸），档位越界才会轮到 thinking 闸
    const raw = JSON.stringify({
      agents: [{ slug: 'writer', name: '写手', role: 'implementer', modelRef: 'glm-5.4', props: { thinking: 'medium' } }],
      harnesses: { pi: { providers: { zhipu: { apiKeyEnv: 'HARDESK_GLM_KEY', baseURL: DEAD, models: ['glm-5.4'], thinking: { 'glm-5.4': ['low', 'high', 'max'] } } } } },
    }, null, 2);
    const { repo, dbPath } = tmpRepo(raw);
    const { base } = await boot(repo, dbPath);
    const r = await post(base, '/harness/providers', { ...body, models: ['relay-model'] });
    expect(r.status).toBe(400);
    expect(r.json.error).toContain('agents.writer.props.thinking');
    expect(readFileSync(confPath(repo), 'utf8')).toBe(raw);
  });
});

describe('键引用：distinct + stable（不覆盖任何已有 vault/env 键）', () => {
  it('纯函数：同项目同 provider 恒等；不同项目/不同 provider（含 slug 撞车）必不同；永不命中默认共用键', () => {
    expect(providerKeyRef('proj_a', 'relay')).toMatch(/^HARDESK_PI_KEY_RELAY_[0-9A-F]{8}$/);
    expect(providerKeyRef('proj_a', 'relay')).toBe(providerKeyRef('proj_a', 'relay'));
    expect(providerKeyRef('proj_a', 'relay')).not.toBe(providerKeyRef('proj_b', 'relay'));
    expect(providerKeyRef('proj_a', 'my-relay')).not.toBe(providerKeyRef('proj_a', 'my_relay'));
    expect(providerKeyRef('proj_a', 'relay')).not.toBe(providerKeyRef('proj_a', 'relay-2'));
    for (const proj of ['proj_a', 'proj_b', 'default']) for (const p of ['zhipu', 'deepseek']) {
      expect(providerKeyRef(proj, p)).not.toMatch(/^(HARDESK_GLM_KEY|DEEPSEEK_API_KEY)$/);
      expect(providerKeyRef(proj, p)).not.toBe(providerKeyRef(proj, p === 'zhipu' ? 'deepseek' : 'zhipu'));
    }
  });

  it('同项目同 provider 重存=同引用原地更新（不撒 key）；重存省略 apiKey=保持已存', async () => {
    const { repo, dbPath } = tmpRepo({});
    const { base, db } = await boot(repo, dbPath);
    expect((await post(base, '/harness/providers', { name: 'relay', baseURL: DEAD, models: ['relay-model'], apiKey: KEY })).status).toBe(200);
    const ref = providerKeyRef(db.schema, 'relay');
    const again = await post(base, '/harness/providers', { name: 'relay', baseURL: DEAD, models: ['relay-model', 'relay-model-2'], apiKey: KEY2 });
    expect(again.status).toBe(200);
    expect(again.json).toMatchObject({ created: false, keyChanged: true, provider: { apiKeyEnv: ref, keyMasked: maskKey(KEY2) } });
    expect(readVault()).toEqual({ HARDESK_GLM_KEY: SENTINEL, [ref]: KEY2 }); // 同一把 key 被更新，vault 不长新键
    const keep = await post(base, '/harness/providers', { name: 'relay', baseURL: DEAD, models: ['relay-model'] });
    expect(keep.status).toBe(200);
    expect(keep.json).toMatchObject({ keyChanged: false, provider: { apiKeyEnv: ref, keyMasked: maskKey(KEY2), models: ['relay-model'] } });
    expect(readVault()).toEqual({ HARDESK_GLM_KEY: SENTINEL, [ref]: KEY2 }); // 没带 key=沿用
    expect((await providerEvents(db)).map(p => JSON.parse(p).keyChanged)).toEqual([true, true, false]);
    const moved = await post(base, '/harness/providers', { name: 'relay', baseURL: 'https://other.example.test', models: ['relay-model'] });
    expect(moved.status).toBe(400);
    expect(readVault()).toEqual({ HARDESK_GLM_KEY: SENTINEL, [ref]: KEY2 });
  });

  it('引用已被 vault / 环境变量占用且不属于本 provider → 409 拒覆盖（配置与占用值都不动）', async () => {
    const { repo, dbPath } = tmpRepo({});
    const before = readFileSync(confPath(repo), 'utf8');
    const { base, db } = await boot(repo, dbPath);
    const refVault = providerKeyRef(db.schema, 'relay');
    const refEnv = providerKeyRef(db.schema, 'relay2');
    writeFileSync(vault, JSON.stringify({ HARDESK_GLM_KEY: SENTINEL, [refVault]: 'foreign-vault-key' }, null, 2));
    process.env[refEnv] = 'foreign-env-key';
    try {
      const r1 = await post(base, '/harness/providers', { name: 'relay', baseURL: DEAD, models: ['relay-model'], apiKey: KEY });
      expect(r1.status).toBe(409);
      expect(r1.json.error).toContain('vault');
      const r2 = await post(base, '/harness/providers', { name: 'relay2', baseURL: DEAD, models: ['relay-model'], apiKey: KEY });
      expect(r2.status).toBe(409);
      expect(r2.json.error).toContain('环境变量');
      expect(readVault()[refVault]).toBe('foreign-vault-key');
      expect(process.env[refEnv]).toBe('foreign-env-key');
      expect(readFileSync(confPath(repo), 'utf8')).toBe(before);
      expect(r1.text + r2.text).not.toContain(KEY);
    } finally { delete process.env[refEnv]; }
  });

  it('vault 坏档 → 409 拒写（不在坏档上写 key=不覆盖整库；配置与 vault 字节都不动）', async () => {
    const { repo, dbPath } = tmpRepo({});
    const before = readFileSync(confPath(repo), 'utf8');
    const { base } = await boot(repo, dbPath);
    writeFileSync(vault, '{ not json');
    const r = await post(base, '/harness/providers', { name: 'relay', baseURL: DEAD, models: ['relay-model'], apiKey: KEY });
    expect(r.status).toBe(409);
    expect(r.json.error).toContain('vault 无法解析');
    expect(readFileSync(vault, 'utf8')).toBe('{ not json');
    expect(readFileSync(confPath(repo), 'utf8')).toBe(before);
  });
});

describe('校验与回滚', () => {
  it('入参不合格 → 400 人话，逐条零落盘', async () => {
    const { repo, dbPath } = tmpRepo({});
    const before = readFileSync(confPath(repo), 'utf8');
    const { base } = await boot(repo, dbPath);
    const ok = { name: 'relay', baseURL: DEAD, models: ['relay-model'], apiKey: KEY };
    const cases: { label: string; body: unknown; has: string }[] = [
      { label: '缺 name', body: { baseURL: DEAD, models: ['relay-model'], apiKey: KEY }, has: 'name' },
      { label: '非法 name（空格）', body: { ...ok, name: 'my relay' }, has: 'provider name' },
      { label: '保留名 constructor', body: { ...ok, name: 'constructor' }, has: 'provider name' },
      { label: '缺 baseURL', body: { name: 'relay', models: ['relay-model'], apiKey: KEY }, has: 'baseURL' },
      { label: '非 URL', body: { ...ok, baseURL: 'not a url' }, has: '完整 http(s)' },
      { label: '非 http 协议', body: { ...ok, baseURL: 'ftp://x.example/v1' }, has: 'http/https' },
      { label: 'URL 内嵌账号密码', body: { ...ok, baseURL: 'https://user:pw@x.example/v1' }, has: '账号密码' },
      { label: 'URL 带查询串', body: { ...ok, baseURL: 'https://x.example/v1?x=1' }, has: '查询串' },
      { label: 'Anthropic 兼容地址', body: { ...ok, baseURL: 'https://open.bigmodel.cn/api/anthropic' }, has: '/anthropic' },
      { label: 'models 非数组', body: { ...ok, models: 'relay-model' }, has: 'models 须为数组' },
      { label: 'models 空', body: { ...ok, models: [] }, has: '不能为空' },
      { label: 'models 含非字符串', body: { ...ok, models: ['a', 1] }, has: '字符串' },
      { label: '模型 id 含空白', body: { ...ok, models: ['relay model'] }, has: '空白' },
      { label: '新 provider 缺 apiKey', body: { name: 'relay', baseURL: DEAD, models: ['relay-model'] }, has: '请填写此供应商的 API Key' },
      { label: 'apiKey 含换行', body: { ...ok, apiKey: 'sk-live\ninjected' }, has: 'apiKey 形状不合法' },
      { label: 'body 非对象', body: [], has: 'JSON 对象' },
    ];
    for (const c of cases) {
      const r = await post(base, '/harness/providers', c.body);
      expect(r.status, c.label).toBe(400);
      expect(r.json.error, c.label).toContain(c.has);
    }
    expect(readFileSync(confPath(repo), 'utf8')).toBe(before);
    expect(readVault()).toEqual({ HARDESK_GLM_KEY: SENTINEL });
  });

  it('模型歧义（Pi 按模型名选供应商）：撞项目里别的 provider / 撞刚存的 provider → 400 指名归属；无内置供应商可撞', async () => {
    const conf = { harnesses: { pi: { providers: { zhipu: { models: ['glm-5.3'] }, other: { apiKeyEnv: 'OTHER_KEY', baseURL: DEAD, models: ['other-model'] } } } } };
    const { repo, dbPath } = tmpRepo(conf);
    const before = readFileSync(confPath(repo), 'utf8');
    const { base } = await boot(repo, dbPath);
    const vsOther = await post(base, '/harness/providers', { name: 'relay', baseURL: DEAD, models: ['other-model'], apiKey: KEY });
    expect(vsOther.status).toBe(400);
    expect(vsOther.json.error).toContain('「other-model」→ other');
    const vsZhipu = await post(base, '/harness/providers', { name: 'relay', baseURL: DEAD, models: ['relay-model', 'glm-5.3'], apiKey: KEY });
    expect(vsZhipu.status).toBe(400);
    expect(vsZhipu.json.error).toContain('「glm-5.3」→ zhipu');
    expect(readFileSync(confPath(repo), 'utf8')).toBe(before);
    expect(readVault()).toEqual({ HARDESK_GLM_KEY: SENTINEL });
    // 存一个，再用同名模型存第二个 → 撞刚存的
    expect((await post(base, '/harness/providers', { name: 'relay', baseURL: DEAD, models: ['relay-model'], apiKey: KEY })).status).toBe(200);
    const vsRelay = await post(base, '/harness/providers', { name: 'relay2', baseURL: DEAD, models: ['relay-model'], apiKey: KEY });
    expect(vsRelay.status).toBe(400);
    expect(vsRelay.json.error).toContain('「relay-model」→ relay');
    // 默认供应商已删：裸仓里 glm-5.3-flash 不属于任何人，直接存成 relay 的模型=放行
    const bare = tmpRepo({});
    const b = await boot(bare.repo, bare.dbPath);
    const bareR = await post(b.base, '/harness/providers', { name: 'relay', baseURL: DEAD, models: ['glm-5.3-flash'], apiKey: KEY });
    expect(bareR.status).toBe(200);
    expect(JSON.parse(readFileSync(confPath(bare.repo), 'utf8')).harnesses.pi.providers.relay.models).toEqual(['glm-5.3-flash']);
  });

  it('writeHardeskConfig 全链校验不过（坏 agents 声明）→ 400，文件原字节回滚，vault 未写', async () => {
    const raw = JSON.stringify({ agents: [{ slug: 'pm', name: 'PM', role: 'pm', modelRef: '' }] }, null, 2); // resolveCfg 拒：modelRef 须非空
    const { repo, dbPath } = tmpRepo(raw);
    const { base, db } = await boot(repo, dbPath); // 单仓起服不走 resolveCfg：坏档照样起得来，PUT 内才炸
    const r = await post(base, '/harness/providers', { name: 'relay', baseURL: DEAD, models: ['relay-model'], apiKey: KEY });
    expect(r.status).toBe(400);
    expect(r.json.error).toContain('配置校验未过，已回滚未落盘');
    expect(r.json.error).toContain('modelRef');
    expect(readFileSync(confPath(repo), 'utf8')).toBe(raw); // 坏档原样（不认账=不替用户改文件）
    expect(readVault()).toEqual({ HARDESK_GLM_KEY: SENTINEL });
    expect(await providerEvents(db)).toHaveLength(0);
    expect(r.text).not.toContain(KEY);
  });

  it('vault 写失败 → 500，配置原字节回滚、零泄密；首建场景不留下半成品文件', async () => {
    const boom = () => { throw new Error('EACCES: permission denied'); };
    const { repo, dbPath } = tmpRepo({ customTop: 1 });
    const before = readFileSync(confPath(repo), 'utf8');
    const { base } = await boot(repo, dbPath);
    vi.mocked(setKey).mockImplementationOnce(boom);
    const r = await post(base, '/harness/providers', { name: 'relay', baseURL: DEAD, models: ['relay-model'], apiKey: KEY });
    expect(r.status).toBe(500);
    expect(r.json.error).toContain('key 写入 vault 失败，配置已回滚');
    expect(r.json.error).toContain('EACCES');
    expect(r.text).not.toContain(KEY);
    expect(readFileSync(confPath(repo), 'utf8')).toBe(before); // 配置回滚
    expect(readVault()).toEqual({ HARDESK_GLM_KEY: SENTINEL }); // key 没进去
    const virgin = tmpRepo(); // 无文件：写出的 hardesk.json 也要撤掉
    const v = await boot(virgin.repo, virgin.dbPath);
    vi.mocked(setKey).mockImplementationOnce(boom);
    const r2 = await post(v.base, '/harness/providers', { name: 'relay', baseURL: DEAD, models: ['relay-model'], apiKey: KEY });
    expect(r2.status).toBe(500);
    expect(existsSync(confPath(virgin.repo))).toBe(false);
  });

  it('留痕失败 → 500，配置与 vault 双回滚', async () => {
    // 已有 agents 声明（模型在项目供应商里，先过全链校验）：writeHardeskConfig 不留 agent 痕，首个 insertEvent 即本路由留痕
    const raw = JSON.stringify({
      agents: [{ slug: 'planner', name: '规划', role: 'planner', modelRef: 'glm-5.3-flash' }],
      harnesses: { pi: { providers: { seed: { apiKeyEnv: 'HARDESK_GLM_KEY', baseURL: DEAD, models: ['glm-5.3-flash'] } } } },
    }, null, 2);
    const { repo, dbPath } = tmpRepo(raw);
    const { base } = await boot(repo, dbPath);
    vi.mocked(insertEvent).mockImplementationOnce(() => { throw new Error('pg down'); });
    const r = await post(base, '/harness/providers', { name: 'relay', baseURL: DEAD, models: ['relay-model'], apiKey: KEY });
    expect(r.status).toBe(500);
    expect(r.json.error).toContain('留痕失败，配置已回滚');
    expect(readFileSync(confPath(repo), 'utf8')).toBe(raw);
    expect(readVault()).toEqual({ HARDESK_GLM_KEY: SENTINEL }); // 已写进去的 key 也按原字节撤回
    expect(r.text).not.toContain(KEY);
  });
});

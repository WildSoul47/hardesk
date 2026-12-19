// tRPC 入参 schema 的两种用法各验一遍：
//  - 入口真校验的（MCP 新建 / 修改）：坏入参在进 resolver 之前就被拦下，回包是「人话＋errors 数组」，与线格式同形，不泄密；
//  - 入口只取类型、由服务层用同一份 schema 校验的（建线、核实工具）：文案一字不变。
import { afterAll, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import { createTRPCProxyClient, httpBatchLink, TRPCClientError } from '@trpc/client';
import { openDb } from '../db.js';
import { shutdownPool } from '../db/pg.js';
import { createTestServer, callerOf, rest, type RestResponse } from './serve-fixture.js';
import type { AppRouter } from '../trpc/router.js';

type Client = ReturnType<typeof createTRPCProxyClient<AppRouter>>;

const servers: Server[] = [];
afterAll(async () => { for (const s of servers) s.close(); await shutdownPool(); });

const ADDRESS_RULE = 'MCP 地址须为长度不超过 2048 的 HTTP(S) URL，且不含凭据、查询参数或片段';
const ID_RULE = 'MCP ID 须为 1–64 个小写英文字母、数字、短横线或下划线，并以字母或数字开头';
const NAME_RULE = 'MCP 名称须为 1–100 个字符，不含控制字符';
const ENABLED_RULE = 'MCP enabled 须为布尔值';

async function boot() {
  const db = await openDb(':memory:');
  const server = await createTestServer({
    db, cfg: { repoRoot: '/nonexistent', baseBranch: 'master', checks: [] },
    policy: { autoMerge: false, sensitivePaths: [], maxAutoDiffChars: 20000 }, overrides: {},
  } as never);
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  return { server, base: `http://127.0.0.1:${(server.address() as { port: number }).port}/trpc` };
}

/** 走真实 HTTP 调一次，把抛出的错误整理成 { code, message, errors, dataText } */
async function overHttp(base: string, call: (client: Client) => Promise<unknown>) {
  const caught = await call(createTRPCProxyClient<AppRouter>({ links: [httpBatchLink({ url: base })] })).catch((e: unknown) => e);
  expect(caught).toBeInstanceOf(TRPCClientError);
  const err = caught as TRPCClientError<AppRouter>;
  return { code: err.data?.code as string, message: err.message, errors: err.data?.errors as string[] | undefined, dataText: JSON.stringify(err.data) };
}

/** 夹具 rest() 的回包：失败时取 { error, errors } */
async function failureOf(call: Promise<unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
  const r: RestResponse = await rest(call);
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
}

describe('入口真校验：坏入参在 tRPC 入口拦下', () => {
  it('走真实 HTTP：message 是人话、data.errors 一次列全；带账号密码的地址原样不出现在回包里', async () => {
    const { base } = await boot();
    const err = await overHttp(base, client => client.mcpCreate.mutate({ body: { id: 'probe-x', name: '探针', url: 'https://user:secret@example.test/mcp', enabled: true } }));
    expect(err.code).toBe('BAD_REQUEST');
    expect(err.message).toBe(`body.url ${ADDRESS_RULE}`);
    expect(err.errors).toEqual([`body.url ${ADDRESS_RULE}`]);
    expect(err.dataText).not.toContain('secret');
  });

  it('走真实 HTTP：几个字段一起错时逐条带位置（顺序按 schema 的字段表），message 是它们的连串', async () => {
    const { base } = await boot();
    const err = await overHttp(base, client => client.mcpCreate.mutate({ body: { id: 'Bad Id', name: '' } as never }));
    expect(err.errors).toEqual([`body.name ${NAME_RULE}`, `body.url ${ADDRESS_RULE}`, `body.enabled ${ENABLED_RULE}`, `body.id ${ID_RULE}`]);
    expect(err.message).toBe(err.errors!.join('；'));
  });

  it('合法的设置照常通过入口，轮到服务层说话', async () => {
    const { base } = await boot();
    const err = await overHttp(base, client => client.mcpUpdate.mutate({ id: 'no-such-id', body: { name: '  探针  ', url: 'http://ok.test/mcp', enabled: true } }));
    expect(err.code).toBe('NOT_FOUND'); // 入口放行 → 服务层：找不到这条连接
    expect(err.message).toBe('未找到该 MCP 连接');
  });

  it('测试夹具的 rest() 不经过 errorFormatter，回包按同一份整理走（status / error / errors 同形）', async () => {
    const { server } = await boot();
    const r = await failureOf(callerOf(server).mcpUpdate({ id: 'probe-x', body: { name: '探针', url: 'http://ok.test/mcp?q=1', enabled: true } }));
    expect(r).toEqual({ status: 400, body: { error: `body.url ${ADDRESS_RULE}`, errors: [`body.url ${ADDRESS_RULE}`] } });
  });
});

describe('入口只取类型：服务层用同一份 schema 校验，文案不变', () => {
  it('建线：坏入参还是那两句整话；核实工具：还是那一句', async () => {
    const { server } = await boot();
    const c = callerOf(server);
    expect((await failureOf(c.arCreate({ input: {} as never }))).body).toMatchObject({ error: '请填写目标和有效的流程名' });
    expect((await failureOf(c.arAct({ id: 's1', input: { action: 'save', revision: 1, doc: { name: '', nodes: [], connections: {} } } as never }))).body)
      .toMatchObject({ error: '建线操作的数据无效' });
    expect((await failureOf(c.mcpApprove({ id: 'probe-x', body: { name: 'a', fingerprint: 'b', verifiedReadOnly: false } as never }))).body)
      .toMatchObject({ error: '必须明确核实只读行为并选择发现的工具' });
  });
});

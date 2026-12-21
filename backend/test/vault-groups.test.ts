// 凭据组（Vault，丙档）测试：组 CRUD 与掩码清单（绝不含原文）、createMcpServer/updateMcpServer 的组引用校验、
// resolveMcpHeaders 对 key 条目的解析（缺省/自定义 header/scheme、scheme=''原样）、verifyMcpBeforeRun 的
// 可执行人话。HARDESK_CREDENTIALS 重定向隔离（绝不触真 ~/.hardesk）。
import { createServer } from 'node:http';
import { describe, it, expect, afterEach, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { openDb, type DB } from '../db.js';
import { shutdownPool } from '../db/pg.js';
import {
  credentialsPath, listVaultGroups, listVaultGroupsMasked, resolveKey, setKey, deleteKey, saveVaultGroup, deleteVaultGroup, VaultGroupError,
} from '../credentials.js';
import { createMcpServer, updateMcpServer, listMcpServers, resolveMcpHeaders, verifyMcpBeforeRun, probeMcpServer, McpRegistryError } from '../mcp.js';

afterAll(shutdownPool);

const tmps: string[] = [];
afterEach(() => {
  for (const t of tmps) { try { rmSync(t, { recursive: true, force: true }); } catch { /* Windows 锁残留容忍 */ } }
  tmps.length = 0;
  delete process.env.HARDESK_CREDENTIALS;
  delete process.env.VG_TEST_KEY;
});

function redirect(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'hardesk-vault-groups-'));
  tmps.push(dir);
  const file = path.join(dir, 'credentials.json');
  process.env.HARDESK_CREDENTIALS = file;
  return file;
}

/** verifyMcpBeforeRun 的失败分支取问题清单（ok=false 在这里断言并收窄类型） */
function problemsOf(result: { ok: true } | { ok: false; problems: string[] }): string[] {
  if (result.ok) throw new Error('用例失败：verifyMcpBeforeRun 应返回 ok=false');
  return result.problems;
}

describe('凭据组 CRUD 与掩码清单', () => {
  it('保存（缺省 header/scheme 与自定义/scheme 原样）→ 掩码清单不含任何原文 → 更新整组替换 → 删除', () => {
    const file = redirect();
    setKey('VG_TEST_KEY', 'vg-secret-value-123456');

    const group = saveVaultGroup({ name: '审计组', entries: [
      { kind: 'key', keyName: 'VG_TEST_KEY' },
      { kind: 'key', keyName: 'VG_TEST_KEY', header: 'X-Api-Key', scheme: '' },
      { kind: 'key', keyName: 'VG_TEST_KEY', header: 'X-Token', scheme: 'Token' },
    ] });
    expect(group.id).toMatch(/^cg-/);
    expect(group.entries).toHaveLength(3);

    const masked = listVaultGroupsMasked();
    expect(JSON.stringify(masked)).not.toContain('vg-secret-value-123456');
    expect(masked).toHaveLength(1);
    expect(masked[0]).toMatchObject({ id: group.id, name: '审计组' });
    const entries = masked[0]!.entries;
    expect(entries[0]).toEqual({ id: expect.any(String), kind: 'key', keyName: 'VG_TEST_KEY', header: 'Authorization', scheme: 'Bearer' });
    expect(entries[1]).toMatchObject({ header: 'X-Api-Key', scheme: '' });
    expect(entries[2]).toMatchObject({ header: 'X-Token', scheme: 'Token' });

    // 整组替换（同 id 更新）：旧条目不残留
    const updated = saveVaultGroup({ id: group.id, name: '审计组改', entries: [{ kind: 'key', keyName: 'VG_TEST_KEY', header: 'X-Key' }] });
    expect(updated.name).toBe('审计组改');
    expect(updated.entries).toHaveLength(1);
    expect(listVaultGroupsMasked()[0]!.entries[0]).toMatchObject({ header: 'X-Key', scheme: 'Bearer' });
    // 完整视图也只是引用（keyName/header/scheme）——key 原文只在扁平 key 映射里，两种视图都不回
    expect(JSON.stringify(listVaultGroups())).toContain('VG_TEST_KEY');
    expect(JSON.stringify(listVaultGroups())).not.toContain('vg-secret-value-123456');

    deleteVaultGroup(group.id);
    expect(listVaultGroupsMasked()).toEqual([]);
    expect(resolveKey('VG_TEST_KEY')).toBe('vg-secret-value-123456'); // 删组不动 key 本体
    expect(file.length).toBeGreaterThan(0);
  });

  it('校验：未知 key、未知 OAuth 引用、超 20 条、空名、删不存在的组', () => {
    redirect();
    setKey('VG_TEST_KEY', 'ok');
    expect(() => saveVaultGroup({ name: '缺 key', entries: [{ kind: 'key', keyName: 'VG_NOT_THERE' }] }))
      .toThrow(VaultGroupError);
    expect(() => saveVaultGroup({ name: '悬空 oauth', entries: [{ kind: 'oauth', id: 'oe-missing' }] }))
      .toThrow(/OAuth 授权条目不存在/);
    const many = Array.from({ length: 21 }, () => ({ kind: 'key' as const, keyName: 'VG_TEST_KEY' }));
    expect(() => saveVaultGroup({ name: '超载', entries: many })).toThrow(/最多 20 条/);
    expect(() => saveVaultGroup({ name: '   ', entries: [] })).toThrow(VaultGroupError);
    expect(() => deleteVaultGroup('cg-nothing')).toThrow(/未找到该凭据组/);
  });
});

describe('登记表的 auth 列与凭据解析', () => {
  it('createMcpServer/updateMcpServer 校验组存在；清单暴露 auth；resolveMcpHeaders 解析 key 条目', async () => {
    redirect();
    setKey('VG_TEST_KEY', 'vg-bearer-value');
    const db: DB = await openDb(':memory:');
    const id = 'vg-test-server';
    const group = saveVaultGroup({ name: '解析组', entries: [{ kind: 'key', keyName: 'VG_TEST_KEY' }] });
    try {
      await expect(createMcpServer(db, { id, name: 'VG', url: 'https://vg.invalid/mcp', enabled: true, auth: { type: 'group', group: 'cg-unknown' } }))
        .rejects.toMatchObject({ status: 400 });

      const made = await createMcpServer(db, { id, name: 'VG', url: 'https://vg.invalid/mcp', enabled: true, auth: { type: 'group', group: group.id } });
      expect(made.auth).toEqual({ type: 'group', group: group.id });
      expect((await listMcpServers(db)).find(s => s.id === id)?.auth).toEqual({ type: 'group', group: group.id });

      const headers = await resolveMcpHeaders(db, id);
      expect(headers).toEqual({ ok: true, headers: { Authorization: 'Bearer vg-bearer-value' } });

      // auth=none：空头
      const plain = await updateMcpServer(db, id, { name: 'VG', url: 'https://vg.invalid/mcp', enabled: true, auth: { type: 'none' } });
      expect(plain.auth).toEqual({ type: 'none' });
      expect(await resolveMcpHeaders(db, id)).toEqual({ ok: true, headers: {} });
      // 入参不带 auth（老客户端）＝缺省 none，不会静默把组抹掉再带回来
      expect((await updateMcpServer(db, id, { name: 'VG', url: 'https://vg.invalid/mcp', enabled: true })).auth).toEqual({ type: 'none' });

      // 未登记 / 组被删：可执行人话
      expect(await resolveMcpHeaders(db, 'vg-nope')).toMatchObject({ ok: false, problem: /未登记/ });
      await updateMcpServer(db, id, { name: 'VG', url: 'https://vg.invalid/mcp', enabled: true, auth: { type: 'group', group: group.id } });
      deleteVaultGroup(group.id);
      expect(await resolveMcpHeaders(db, id)).toMatchObject({ ok: false, problem: /凭据组已被删除/ });
    } finally {
      await db.d.delete(db.t.mcp_server).where(eq(db.t.mcp_server.id, id));
    }
  });
});

describe('verifyMcpBeforeRun（用前验证）与 probeMcpServer', () => {
  it('空清单/停用不拦；key 没配、组被删、服务器不可达都给可执行人话（不含任何原文）', async () => {
    redirect();
    setKey('VG_TEST_KEY', 'vg-probe-value');
    const db: DB = await openDb(':memory:');
    const id = 'vg-verify-server';
    // 一台开了就关的端口：探测必败
    const dead = createServer(() => {});
    await new Promise<void>(resolve => dead.listen(0, '127.0.0.1', resolve));
    const port = (dead.address() as { port: number }).port;
    await new Promise<void>(resolve => dead.close(() => resolve()));
    const deadUrl = `http://127.0.0.1:${port}/mcp`;

    expect(await verifyMcpBeforeRun(db, [])).toEqual({ ok: true });
    expect(await verifyMcpBeforeRun(db, ['不合法的 id!'])).toEqual({ ok: true });

    const group = saveVaultGroup({ name: '验证组', entries: [{ kind: 'key', keyName: 'VG_TEST_KEY' }] });
    try {
      const enabled = await createMcpServer(db, { id, name: '可达性', url: deadUrl, enabled: true, auth: { type: 'group', group: group.id } });
      expect(enabled.enabled).toBe(true);
      // 不可达：探测失败的人话
      expect(problemsOf(await verifyMcpBeforeRun(db, [id])).join('\n')).toContain('连通性探测失败');

      // 停用的登记不参与运行也不拦任务（与 openMcpRun 同口径）
      await updateMcpServer(db, id, { name: '可达性', url: deadUrl, enabled: false, auth: { type: 'group', group: group.id } });
      expect(await verifyMcpBeforeRun(db, [id])).toEqual({ ok: true });

      // 恢复启用：key 还在→探测仍失败；删组→人话指路
      await updateMcpServer(db, id, { name: '可达性', url: deadUrl, enabled: true, auth: { type: 'group', group: group.id } });
      deleteVaultGroup(group.id);
      const dead2Text = problemsOf(await verifyMcpBeforeRun(db, [id])).join('\n');
      expect(dead2Text).toContain('凭据组已被删除');
      expect(dead2Text).not.toContain('vg-probe-value');

      // probeMcpServer 对坏端点也不炸
      expect(await probeMcpServer(deadUrl, {})).toMatchObject({ ok: false, problem: /连通性探测失败/ });
    } finally {
      await db.d.delete(db.t.mcp_server).where(eq(db.t.mcp_server.id, id));
    }
  });

  it('引用组里的 key 没配置：人话点名 key 与组，不拦别的', async () => {
    redirect();
    setKey('VG_MISSING_KEY', '临时值');
    const db: DB = await openDb(':memory:');
    const id = 'vg-missing-key';
    const group = saveVaultGroup({ name: '缺 key 组', entries: [{ kind: 'key', keyName: 'VG_MISSING_KEY' }] });
    try {
      await createMcpServer(db, { id, name: '缺 key', url: 'https://vg-missing.invalid/mcp', enabled: true, auth: { type: 'group', group: group.id } });
      deleteKey('VG_MISSING_KEY');
      const text = problemsOf(await verifyMcpBeforeRun(db, [id])).join('\n');
      expect(text).toContain('VG_MISSING_KEY');
      expect(text).toContain('缺 key 组');
    } finally {
      await db.d.delete(db.t.mcp_server).where(eq(db.t.mcp_server.id, id));
    }
  });
});

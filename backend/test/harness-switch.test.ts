// 执行器切换操作面（M11b）测试：settings 运行时覆盖语义（写/清/非法值）/ zcode 预检拒绝 /
// resolveCfg 覆盖优先级 / serve 三路由往返。
import { describe, it, expect, vi, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// zcode 就绪探测按测试意图 mock（默认「就绪」；拒绝路径的用例里再改成不就绪）
vi.mock('../harness/zcode.js', async importOriginal => {
  const orig = await importOriginal<typeof import('../harness/zcode.js')>();
  return { ...orig, resolveZcodeEntrySafe: vi.fn(() => '/fake/zcode.cjs'), resolveZcodeBuiltinProviderConfig: vi.fn(() => '/fake/builtin.json'), resolveZcodePersonalProviderConfig: vi.fn(() => '/fake/personal.json') };
});

import { openDb, harnessStatus, harnessUse, harnessClear, getSetting } from '../db.js';
import { shutdownPool } from '../db/pg.js';

afterAll(async () => { await shutdownPool(); });

function tmpDb() {
  return openDb(':memory:');
}

describe('harnessUse/Status/Clear（settings 运行时覆盖）', () => {
  it('use 写覆盖，status 报有效值与来源；clear 回基线', async () => {
    const db = await tmpDb();
    let st = await harnessStatus(db, 'zcode');
    expect(st.effective).toBe('zcode');
    expect(st.override).toBeNull();
    expect(st.source).toBe('配置文件');

    await harnessUse(db, 'pi');
    st = await harnessStatus(db, 'zcode');
    expect(st.override).toBe('pi');
    expect(st.effective).toBe('pi');
    expect(st.source).toBe('运行时覆盖');
    expect(st.file).toBe('zcode'); // 基线不动
    expect(await getSetting(db, 'harnessOverride')).toBe('pi');

    await harnessClear(db);
    st = await harnessStatus(db, 'zcode');
    expect(st.override).toBeNull();
    expect(st.effective).toBe('zcode');
  });

  it('非法 kind 抛人话；zcode 未就绪拒绝切换（入口/provider 分别拦截）', async () => {
    const db = await tmpDb();
    await expect(harnessUse(db, 'claude' as never)).rejects.toThrow(/只认 pi 或 zcode/);

    // 本测试可能跑在 zcode 会话内（env 自带 ZCODE_* 会压过 mock）——先清干净
    const saved = { ...process.env };
    for (const k of Object.keys(process.env)) if (k.startsWith('ZCODE_')) delete process.env[k];
    try {
      const zcode = await import('../harness/zcode.js');
      (zcode.resolveZcodeEntrySafe as ReturnType<typeof vi.fn>).mockReturnValueOnce(undefined);
      await expect(harnessUse(db, 'zcode')).rejects.toThrow(/zcode 未就绪，拒绝切换.*入口/);
      (zcode.resolveZcodePersonalProviderConfig as ReturnType<typeof vi.fn>).mockReturnValueOnce(undefined);
      await expect(harnessUse(db, 'zcode')).rejects.toThrow(/zcode 未就绪，拒绝切换.*provider/);
    } finally {
      process.env = saved;
    }
    expect(await getSetting(db, 'harnessOverride')).toBeUndefined(); // 拒绝时不留半态
  });
});

describe('resolveCfg 覆盖优先级（settings > hardesk.json）', () => {
  it('文件写 zcode + settings 覆盖 pi → resolveCfg 返回 pi；清覆盖回 zcode', async () => {
    const { resolveCfg } = await import('../config.js');
    const repo = mkdtempSync(path.join(tmpdir(), 'hardesk-hsw-'));
    mkdirSync(path.join(repo, '.git'), { recursive: true });
    writeFileSync(path.join(repo, 'hardesk.json'), JSON.stringify({ harness: 'zcode' }));
    expect((await resolveCfg(repo)).harness).toBe('zcode');
    const db = await openDb(path.join(repo, '.hardesk', 'state.db')); // 与 resolveCfg 同路径派生同一 PG schema
    await harnessUse(db, 'pi');
    expect((await resolveCfg(repo)).harness).toBe('pi'); // 覆盖优先
    await harnessClear(db);
    expect((await resolveCfg(repo)).harness).toBe('zcode'); // 回基线
    await db.close();
  });
});

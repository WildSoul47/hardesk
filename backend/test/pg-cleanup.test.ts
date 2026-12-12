// 测试库记账规则（2026-12-13）：测试进程里建的项目 schema 收尾时要删，否则每跑一遍全量
// 就在数据库里留下几十个 schema＋角色（当时清出 627 个）。生产实例绝不能被记账。
import { describe, it, expect, afterEach, vi } from 'vitest';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { testOwnsProject } from '../db/pg.js';

afterEach(() => vi.unstubAllEnvs());

describe('哪些项目算测试进程自己的临时库', () => {
  it('随机库永远算；不在 Vitest 里时，任何路径都不算（生产实例不可能被删）', () => {
    vi.stubEnv('VITEST', '');
    expect(testOwnsProject(':memory:')).toBe(true);
    expect(testOwnsProject(path.join(tmpdir(), 'hardesk-x', '.hardesk', 'state.db'))).toBe(false);
    expect(testOwnsProject('acl_smoke_abc123')).toBe(false);
    expect(testOwnsProject('C:\\Users\\me\\Projects\\hardesk\\.hardesk\\state.db')).toBe(false);
  });

  it('在 Vitest 里：临时目录下的路径、裸名字都算', () => {
    expect(process.env.VITEST).toBeTruthy();
    expect(testOwnsProject(path.join(tmpdir(), 'hardesk-card-edit-abc123', '.hardesk', 'state.db'))).toBe(true);
    expect(testOwnsProject('acl_smoke_abc123')).toBe(true);
    expect(testOwnsProject('legacy_shared_abc123')).toBe(true);
  });

  it('在 Vitest 里：临时目录之外的真实仓库路径不算', () => {
    const real = path.resolve(tmpdir(), '..', 'projects', 'hardesk', '.hardesk', 'state.db');
    expect(real.startsWith(path.resolve(tmpdir()))).toBe(false); // 前提：它确实在临时目录外
    expect(testOwnsProject(real)).toBe(false);
  });

  it('只认临时目录本身，不认碰巧同前缀的兄弟目录', () => {
    const sibling = path.resolve(tmpdir()) + '-backup';
    expect(testOwnsProject(path.join(sibling, '.hardesk', 'state.db'))).toBe(false);
  });
});

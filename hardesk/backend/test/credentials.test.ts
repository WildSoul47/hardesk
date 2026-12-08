// 凭据 vault（Slice 7b，用户级）测试：set/resolve/delete/keySource/maskKey 往返、vault(file) 优先于 env、
// HARDESK_CREDENTIALS 重定向隔离（绝不触真 ~/.hardesk）。
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import path from 'node:path';
import { credentialsPath, resolveKey, setKey, deleteKey, maskKey, keySource } from '../credentials.js';

const tmps: string[] = [];
afterEach(() => {
  for (const t of tmps) { try { rmSync(t, { recursive: true, force: true }); } catch { /* Windows 锁残留容忍 */ } }
  tmps.length = 0;
  delete process.env.HARDESK_CREDENTIALS;
  delete process.env.HARDESK_VAULT_TEST_KEY;
});

function redirect(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'hardesk-cred-'));
  tmps.push(dir);
  const file = path.join(dir, 'credentials.json');
  process.env.HARDESK_CREDENTIALS = file;
  return file;
}

describe('凭据 vault（用户级）', () => {
  it('credentialsPath：默认落 ~/.hardesk/credentials.json；HARDESK_CREDENTIALS 可重定向（测试隔离）', () => {
    delete process.env.HARDESK_CREDENTIALS;
    expect(credentialsPath()).toBe(path.join(homedir(), '.hardesk', 'credentials.json'));
    const file = redirect();
    expect(credentialsPath()).toBe(file);
  });

  it('setKey/resolveKey/keySource 往返：vault(file) 压过环境变量', () => {
    const file = redirect();
    process.env.HARDESK_VAULT_TEST_KEY = 'from-env';
    expect(keySource('HARDESK_VAULT_TEST_KEY')).toBe('env');
    expect(resolveKey('HARDESK_VAULT_TEST_KEY')).toBe('from-env');
    setKey('HARDESK_VAULT_TEST_KEY', 'from-vault');
    expect(keySource('HARDESK_VAULT_TEST_KEY')).toBe('file');
    expect(resolveKey('HARDESK_VAULT_TEST_KEY')).toBe('from-vault'); // file 优先
    expect(readFileSync(file, 'utf8')).toContain('from-vault'); // 真钥明文落 vault，人可看可改
  });

  it('deleteKey：删后回落 env 兜底；vault 不存在时是 no-op 不建空文件', () => {
    redirect();
    process.env.HARDESK_VAULT_TEST_KEY = 'from-env';
    setKey('HARDESK_VAULT_TEST_KEY', 'from-vault');
    deleteKey('HARDESK_VAULT_TEST_KEY');
    expect(keySource('HARDESK_VAULT_TEST_KEY')).toBe('env');
    expect(resolveKey('HARDESK_VAULT_TEST_KEY')).toBe('from-env');
    // no-op 分支：指向不存在的 vault 删 key → 不新建空文件
    const file = redirect();
    deleteKey('HARDESK_VAULT_TEST_KEY');
    expect(existsSync(file)).toBe(false);
  });

  it('maskKey：≤8 位全掩；长键首尾各露 4 位', () => {
    expect(maskKey('short')).toBe('****');
    expect(maskKey('12345678')).toBe('****');
    expect(maskKey('sk-1234567890abcdef')).toBe('sk-1****cdef');
  });
});

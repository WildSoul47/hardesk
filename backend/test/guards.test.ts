// 守卫（批 5 REST 收口）：把终态写成会失败的测试，防回潮——
//  ① 前端 src：REST 取数封装 j() 归零；@/lib/api 只许引 ApiError / toApiError；直接 fetch 只剩登录登出
//     （Better Auth 端点）；代码里不再出现 /api/ 路径字面量（登录登出除外）——页面请求只打 /trpc；
//  ② 后端：/api 路由只在 serve.ts 注册，且只有保留的 7 条（认证代理 1 + 文件合同 6）；
//  ③ compose 冒烟：数据调用走 tRPC，就绪探测不再打已删的 REST 身份端点。
// 只扫代码不扫注释（注释里引用旧路径是史料，不算违约）。第二段（数据层重写）的「零手写 SQL」守卫也加在本文件。
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const rel = (file: string) => path.relative(root, file).split(path.sep).join('/');

function walk(dir: string, exts: string[], out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, exts, out);
    else if (exts.some(ext => name.endsWith(ext))) out.push(full);
  }
  return out;
}
/** 去掉文档注释（/** … *\/）与整行注释——只留代码给规则匹配。不剥裸块注释：路由字符串 '/api/auth/*' 里的 /* 会被
 *  当成注释开头、把后面整段代码吞掉（守卫自己就漏判过一次）。行尾注释也不动：跟在代码后面，截断字符串反而会漏判。 */
function code(file: string): string {
  return readFileSync(file, 'utf8').replace(/\/\*\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');
}

const frontendSrc = path.join(root, 'frontend', 'src');
const frontendFiles = walk(frontendSrc, ['.ts', '.tsx']);

describe('守卫①：前端只走 tRPC（登录登出除外）', () => {
  it('j() 调用为零', () => {
    expect(frontendFiles.filter(file => /\bj\s*\(/.test(code(file))).map(rel)).toEqual([]);
  });

  it('@/lib/api 只许引 ApiError / toApiError', () => {
    const offenders: string[] = [];
    for (const file of frontendFiles) {
      for (const m of code(file).matchAll(/import\s+(type\s+)?\{([^}]*)\}\s+from\s+['"]@\/lib\/api['"]/g)) {
        const names = m[2]!.split(',').map(s => s.trim().replace(/^type\s+/, '')).filter(Boolean);
        if (!names.every(n => n === 'ApiError' || n === 'toApiError')) offenders.push(`${rel(file)}: ${names.join(', ')}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('直接 fetch 只剩登录登出（lib/identity.ts → /api/auth/*）', () => {
    const fetchers = frontendFiles.filter(file => /\bfetch\s*\(/.test(code(file))).map(rel);
    expect(fetchers).toEqual(['frontend/src/lib/identity.ts']);
    const paths = [...code(path.join(frontendSrc, 'lib', 'identity.ts')).matchAll(/['"`](\/api\/[^'"`]*)['"`]/g)].map(m => m[1]);
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.every(p => p.startsWith('/api/auth/')), paths.join(', ')).toBe(true);
  });

  it('代码里不再出现 /api/ 路径字面量（登录登出除外）', () => {
    const offenders: string[] = [];
    for (const file of frontendFiles) {
      if (rel(file) === 'frontend/src/lib/identity.ts') continue;
      for (const m of code(file).matchAll(/['"`](\/api\/[^'"`\s]*)/g)) offenders.push(`${rel(file)}: ${m[1]}`);
    }
    expect(offenders).toEqual([]);
  });
});

describe('守卫②：后端的 /api 路由只在 serve.ts，且只有保留的 7 条', () => {
  const backendFiles = walk(path.join(root, 'backend'), ['.ts']).filter(file => {
    const r = rel(file);
    return !r.startsWith('backend/test/') && !r.startsWith('backend/trpc/');
  });

  it('除 serve.ts 外没有任何文件注册 /api 路由', () => {
    const found: string[] = [];
    for (const file of backendFiles) {
      for (const m of code(file).matchAll(/\.(?:get|post|put|delete|patch|all|route|use|on)\(\s*(['"`])(\/api(?:\/[^'"`]*)?)\1/g)) {
        found.push(`${rel(file)} ${m[2]}`);
      }
    }
    // 认证代理 1 条 + 文件合同子应用的两个挂载点（单仓 /api、聚合 /api/p/<项目名>）
    expect(found.sort()).toEqual(['backend/serve.ts /api', 'backend/serve.ts /api/auth/*', 'backend/serve.ts /api/p/${name}']);
  });

  it('文件合同子应用只有 6 条：工作流 4 + hardesk.json 2', () => {
    const serve = code(path.join(root, 'backend', 'serve.ts'));
    const routes = [...serve.matchAll(/\bh\.(get|post|put|delete|patch)\(\s*'([^']+)'/g)].map(m => `${m[1]} ${m[2]}`);
    expect(routes.sort()).toEqual([
      'get /config', 'get /workflow', 'get /workflows', 'post /workflow/validate', 'put /config', 'put /workflow',
    ]);
  });
});

describe('守卫③：compose 冒烟走 tRPC', () => {
  it('就绪探测打的是匿名的 tRPC 身份查询；/api/ 只剩登录端点', () => {
    const smoke = code(path.join(root, 'scripts', 'compose-smoke.mjs'));
    expect(smoke).toContain("request('/trpc/identityMe', { anonymous: true })");
    const paths = [...smoke.matchAll(/['"`](\/api\/[^'"`\s]*)/g)].map(m => m[1]);
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.every(p => p.startsWith('/api/auth/')), paths.join(', ')).toBe(true);
  });
});

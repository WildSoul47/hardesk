// 守卫（批 5 REST 收口）：把终态写成会失败的测试，防回潮——
//  ① 前端 src：REST 取数封装 j() 归零；@/lib/api 只许引 ApiError / toApiError；直接 fetch 只剩登录登出
//     （Better Auth 端点）；代码里不再出现 /api/ 路径字面量（登录登出除外）——页面请求只打 /trpc；
//  ② 后端：/api 路由只在 serve.ts 注册，且只有保留的 10 条（认证代理 1 + 文件合同 9：工作流 4、hardesk.json 2、
//     Agent 库 3 域 5 条、文件 3 条——2026-12-21 丙档起）；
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

  it('直接 fetch 只剩登录登出（lib/identity.ts → /api/auth/*）、文件上传/下载（组件 → /api/files）与会话事件（lib/session-events.ts → /api/sessions）', () => {
    // 2026-12-21 丙档：真文件的上传（multipart 流）与产物下载（blob）是二进制流，不进 tRPC——组件直打文件合同
    // 2026-12-21 乙档：会话的实时流是 SSE、发事件是整批原子的 REST 合同，页面只经 lib/session-events.ts 这一个口
    const allowed = [
      'frontend/src/components/artifact-download.tsx',
      'frontend/src/components/intake-materials.tsx',
      'frontend/src/lib/identity.ts',
      'frontend/src/lib/session-events.ts',
    ];
    const fetchers = frontendFiles.filter(file => /\bfetch\s*\(|new\s+XMLHttpRequest\b|new\s+EventSource\b/.test(code(file))).map(rel);
    expect(fetchers.sort()).toEqual(allowed);
    const paths = [...code(path.join(frontendSrc, 'lib', 'identity.ts')).matchAll(/['"`](\/api\/[^'"`]*)['"`]/g)].map(m => m[1]);
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.every(p => p.startsWith('/api/auth/')), paths.join(', ')).toBe(true);
    const sessionPaths = [...code(path.join(frontendSrc, 'lib', 'session-events.ts')).matchAll(/['"`](\/api\/[^'"`\s]*)/g)].map(m => m[1]);
    expect(sessionPaths.every(p => p === '/api/sessions' || p.startsWith('/api/p/')), sessionPaths.join(', ')).toBe(true);
  });

  it('代码里不再出现 /api/ 路径字面量（登录登出、文件合同客户端与会话事件客户端除外）', () => {
    const offenders: string[] = [];
    for (const file of frontendFiles) {
      if (rel(file) === 'frontend/src/lib/identity.ts') continue;
      if (rel(file) === 'frontend/src/components/intake-materials.tsx') continue;
      if (rel(file) === 'frontend/src/components/artifact-download.tsx') continue;
      if (rel(file) === 'frontend/src/lib/session-events.ts') continue;
      // 2026-12-22 丁档：渠道分区展示入站地址给外部平台配置用（不是页面请求——该文件没有 fetch），与会话事件客户端同性质
      if (rel(file) === 'frontend/src/components/settings/channels-section.tsx') continue;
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
    // 认证代理 1 条 + 文件合同子应用的两个挂载点（单仓 /api、聚合 /api/p/<项目名>）+ MCP OAuth 回调 1 条
    // （2026-12-21 丙档：MCP 服务器带 OAuth 凭据——回调端点直挂 /api/mcp-oauth，不经项目子应用）
    // + 会话三个接口的两个挂载点（2026-12-21 乙档：列历史、发事件、SSE 实时流——流走不了 tRPC；单仓 /api/sessions、聚合 /api/p/<项目名>/sessions）
    // + 渠道入站回调的两个挂载点（2026-12-22 丁档：聊天渠道的平台回调不走登录，靠各渠道自己的签名／令牌；单仓 /api/channels、聚合 /api/p/<项目名>/channels）
    expect(found.sort()).toEqual([
      'backend/serve.ts /api', 'backend/serve.ts /api/auth/*', 'backend/serve.ts /api/channels', 'backend/serve.ts /api/mcp-oauth', 'backend/serve.ts /api/p/${name}',
      'backend/serve.ts /api/p/${name}/channels', 'backend/serve.ts /api/p/${name}/sessions',
      'backend/serve.ts /api/sessions',
    ]);
  });

  it('文件合同子应用只有 14 条：工作流 4 + hardesk.json 2 + Agent 库 5 + 文件 3', () => {
    const serve = code(path.join(root, 'backend', 'serve.ts'));
    const routes = [...serve.matchAll(/\bh\.(get|post|put|delete|patch)\(\s*'([^']+)'/g)].map(m => `${m[1]} ${m[2]}`);
    expect(routes.sort()).toEqual([
      'get /agents', 'get /agents/:id', 'get /agents/:id/versions', 'get /config', 'get /files/:id', 'get /files/:id/content', 'get /workflow', 'get /workflows',
      'post /agents/:id/archive', 'post /files', 'post /workflow/validate', 'put /agents/:id', 'put /config', 'put /workflow',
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

describe('守卫④：后端零手写 SQL（数据层重写）', () => {
  // 可以继续用 postgres.js 的只有两类：连接引导层，和「测的就是连接、ACL、建表语句本身」的测试。
  // 其余一律走 Drizzle 查询构造器——聚合、jsonb、advisory 锁、行锁用 sql 片段嵌在构造器调用里。
  const exempt = new Set([
    'backend/db/pg.ts', // 连接引导层：建库、建角色、ACL、引导锁、开库守卫
    'backend/test/pg-smoke.test.ts', // 项目 ACL、历史角色迁移、池重启、稳态开库不与登录抢锁
    'backend/test/pg-leak.test.ts', // checkout 泄漏仪表
    'backend/test/schema-parity.test.ts', // 在一次性库里逐个删对象，验证建表语句与开库守卫
    'backend/test/merge-lock.test.ts', // 语句/排队有界超时、故障注入的 DDL
    'backend/test/tickTimeout.test.ts', // reserve() 占住 max:1 池的唯一连接，模拟排队超时
    'backend/test/project-scope.test.ts', // 查系统目录，验证启动后三张实例级旧表确已删除（建表语句本身）
  ]);
  const rules: [string, RegExp][] = [
    ['引 postgres 包', /\bfrom\s+['"]postgres['"]|\brequire\(\s*['"]postgres['"]\s*\)/],
    ['取原始客户端', /\bgetIdentitySql\b|\bwithReserve\b/],
    ['在 .sql 上跑 SQL 模板或 checkout', /\.sql\s*`|\.sql\s*\.\s*(?:reserve|begin|unsafe)\s*\(/],
  ];

  it('除上述文件外没有任何 postgres.js 用法', () => {
    const offenders: string[] = [];
    for (const file of walk(path.join(root, 'backend'), ['.ts'])) {
      if (exempt.has(rel(file))) continue;
      const text = code(file);
      for (const [name, re] of rules) if (re.test(text)) offenders.push(`${rel(file)}：${name}`);
    }
    expect(offenders).toEqual([]);
  });

  it('豁免清单里的文件都还在（防止路径改名后守卫空转）', () => {
    const present = new Set(walk(path.join(root, 'backend'), ['.ts']).map(rel));
    expect([...exempt].filter(file => !present.has(file))).toEqual([]);
  });
});

describe('守卫⑤：仓库根 shared/ 只依赖 zod', () => {
  // shared/ 是前后端按值共用的 Zod schema：一旦引了 Node 或浏览器 API，另一边就跑不了；引了 backend/ 的东西，
  // 前端的 program 又进不去（两套编译规则）。所以 import 只许是 zod 和 shared/ 内部的相对路径。
  it('shared/ 里的 import 只有 zod 与同目录的相对路径', () => {
    const offenders: string[] = [];
    for (const file of walk(path.join(root, 'shared'), ['.ts'])) {
      const text = code(file);
      const specs = [
        ...[...text.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)].map(m => m[1]!),
        ...[...text.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)].map(m => m[1]!),
        ...[...text.matchAll(/\bimport\s+['"]([^'"]+)['"]/g)].map(m => m[1]!),
      ];
      for (const spec of specs) if (spec !== 'zod' && !spec.startsWith('./')) offenders.push(`${rel(file)}：${spec}`);
    }
    expect(offenders).toEqual([]);
    expect(walk(path.join(root, 'shared'), ['.ts']).length).toBeGreaterThan(0); // 目录空了守卫等于没写
  });
});

describe('守卫⑥：前端不再手抄服务端的形状', () => {
  // 名单里的名字描述的都是「服务端回包 / 请求体 / 配置文件」的形状——只能从 tRPC（Inputs / Outputs）或 shared 的 schema 推导，
  // 要么从已经推导好的地方（lib/config）转出。手抄一份等着漂移是批 8 之前的老路。新发现手抄就往名单里加。
  const derived = ['HardeskConfig', 'ArCreate', 'ArAction'];
  const allowed = [/Outputs\[/, /Inputs\[/, /z\.(?:infer|output|input)</, /NonNullable</, /from\s+['"]@\/lib\/config['"]/];

  it('名单里的类型只能推导，不能手写 interface，右值也不能是手写的形状', () => {
    const offenders: string[] = [];
    for (const file of frontendFiles) {
      const src = code(file);
      for (const name of derived) {
        for (const m of src.matchAll(new RegExp(`\\binterface\\s+${name}\\b`, 'g'))) offenders.push(`${rel(file)}: interface ${name}`);
        for (const m of src.matchAll(new RegExp(`\\btype\\s+${name}\\b[^;]*;`, 'g'))) {
          if (!allowed.some(re => re.test(m[0]))) offenders.push(`${rel(file)}: ${m[0].trim()}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('名单里的名字在前端确实有定义（改名后守卫不空转）', () => {
    const src = frontendFiles.map(code).join('\n');
    for (const name of derived) expect(src, name).toMatch(new RegExp(`\\btype\\s+${name}\\b`));
  });
});

describe('守卫⑦：界面文案的插值只用单花括号', () => {
  // 本项目 i18next 的插值写法是 {name}。2026-12-21 真 浏览器验收抓到过写成 {{name}} 的：界面上原样显示占位符，
  // 类型检查与构建都放行。写成守卫：两份文案里再出现双花括号即败。
  const localeFiles = ['zh-cn', 'en-us'].flatMap(lang => walk(path.join(root, 'frontend', 'src', 'locales', 'langs', lang), ['.ts']));

  it('两份文案文件里没有 {{…}}', () => {
    const offenders = localeFiles
      .filter(file => /\{\{[^}]*\}\}/.test(readFileSync(file, 'utf8')))
      .map(file => `${rel(file)}: ${readFileSync(file, 'utf8').match(/\{\{[^}]*\}\}/)![0]}`);
    expect(offenders).toEqual([]);
  });

  it('守卫不空转：两份文案都扫到了（各不少于十个文件），且确实有用到 {x} 插值的键', () => {
    expect(localeFiles.length).toBeGreaterThanOrEqual(20);
    expect(localeFiles.some(file => /:\s*'[^']*\{[a-zA-Z]+\}[^']*'/.test(readFileSync(file, 'utf8')))).toBe(true);
  });
});

/** 一行里的字符串与 // 注释抹成空白（只认不跨行的 '…' "…" `…`）：查「starter 当值传递」时，
 *  属性名、报错文案里提到的名字、行尾注释里提到的名字都不算引用。 */
function blankStringsAndComments(line: string): string {
  let out = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === '/' && line[i + 1] === '/') break;
    if (ch === "'" || ch === '"' || ch === '`') {
      const end = line.indexOf(ch, i + 1);
      const stop = end === -1 ? line.length : end + 1;
      out += ' '.repeat(stop - i);
      i = stop - 1;
      continue;
    }
    out += ch;
  }
  return out;
}

describe('守卫⑧：后端拉子进程一律无头（windowsHide）', () => {
  // 2026-12-23：Hardesk 自己没有控制台时（后台启动、桌面壳拉起），不带 windowsHide 的子进程各开一个可见的控制台窗口——
  // Pi、git、pnpm 每起一次弹一个窗。带上之后整棵进程树挂在一个没有窗口的控制台上（Windows 实测：含经 bash 再拉起的孙进程）。
  // 两条规则：① 每一处调用都带 windowsHide: true；② starter 不许当值传递（注入缺省、bind、别名）——那是①扫不到的调用。
  // ②是同日补的：watchdog 的缺省拉起写成 `opts.spawnFn ?? (spawn as DetachedSpawn)`，①放行，实际漏了一处自愈重启时的常驻窗口。
  const starters = ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork'];
  const importRe = /import\s*\{([^}]*)\}\s*from\s*['"](?:node:)?child_process['"]/g;
  const promisifyRe = /(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*promisify\((\w+)\)/g;
  const backendFiles = walk(path.join(root, 'backend'), ['.ts']).filter(file => !/\/test\/|\.test\.ts$/.test(rel(file)));
  const offences: string[] = [];
  const passedAround: string[] = [];
  let calls = 0;
  for (const file of backendFiles) {
    const src = code(file);
    const names = new Set<string>();
    for (const m of src.matchAll(importRe)) {
      for (const item of m[1]!.split(',')) {
        const name = item.trim().replace(/^type\s+/, '').split(/\s+as\s+/).pop()!.trim();
        if (starters.includes(name)) names.add(name);
      }
    }
    // 去掉 import、promisify(execFile)、字符串与注释之后，starter 这个名字再出现就不是调用了
    const rest = src.replace(importRe, '').replace(/promisify\(\s*\w+\s*\)/g, '').split('\n').map(blankStringsAndComments).join('\n');
    for (const name of names) {
      // 属性名不算（spawn: { pid } 是留尸元数据的字段）
      for (const m of rest.matchAll(new RegExp(`(?<![\\w$.])${name}\\b(?!\\s*\\()(?!\\s*\\??:)`, 'g'))) {
        passedAround.push(`${rel(file)}: ${m[0]} 被当成值传递——别名调用绕开了 windowsHide 检查，改成直接调用并带上 windowsHide: true`);
      }
    }
    // promisify(execFile) 这类别名（worktree.ts 的 exec）同样要查
    for (const m of src.matchAll(promisifyRe)) if (names.has(m[2]!)) names.add(m[1]!);
    for (const name of names) {
      for (const m of src.matchAll(new RegExp(`(?<![\\w$.])${name}\\s*\\(`, 'g'))) {
        calls++;
        const open = m.index! + m[0].length - 1;
        let depth = 0;
        let i = open;
        for (; i < src.length; i++) {
          if (src[i] === '(') depth++;
          else if (src[i] === ')' && --depth === 0) break;
        }
        if (!/windowsHide\s*:\s*true/.test(src.slice(open, i + 1))) offences.push(`${rel(file)}: ${name}(…) 没带 windowsHide: true`);
      }
    }
  }

  it('后端每一处拉子进程都带 windowsHide: true', () => {
    expect(offences).toEqual([]);
  });

  it('starter 不当值传递（注入缺省、bind、别名都是绕开上一条的路）', () => {
    expect(passedAround).toEqual([]);
  });

  it('守卫不空转：扫到的调用点不少于九处', () => {
    expect(calls).toBeGreaterThanOrEqual(9);
  });
});

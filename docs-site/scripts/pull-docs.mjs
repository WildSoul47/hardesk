// 构建前把引擎仓 docs/ 里的中文文档接进 Docusaurus。落点都不入库（见 .gitignore），是构建产物——
// 全文只有 docs/agent-definition/ 和 docs/zhipu-managed-agents.md 这一份源，不可能漂。
//
// 两条 Docusaurus 的规矩决定了这里的做法：
//   1) 站点默认语言是英文，非默认语言的文档必须放在 i18n/<语言>/docusaurus-plugin-content-docs/current/ 下，
//      配置里的 path 指不过去——所以中文要拷一份语言包；
//   2) 翻译语言包只能逐个覆盖默认语言里已有的文档：默认语言里没有的，语言包里放了也不会被加载——
//      所以英文这边要给每篇中文文档留一个占位页（标明暂无英文版、不进侧栏），中文版才会被加载。
//
// 只做拷贝和几样机械改写，内容的意思一字不动：
//   1) 重新归位：README 落成语言包根上的 index.md（也就是 /docs/zh-cn/ 这个入口页），十章进 agent-definition/，
//      对照文档进 rationale/
//   2) 文档之间的相对链接按新位置重算；逃出文档目录的（../../GLOSSARY.md 这类）改成引擎仓 master 上的 GitHub 地址
//   3) 从首个 H1 取标题写进 front matter，并删掉正文里那一行（保证一页只有一个 h1），带上 sidebar_position
//
//   node scripts/pull-docs.mjs   （pnpm dev / pnpm build 会先跑它）
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const site = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repo = path.resolve(site, '..');
const SRC_DIR = path.join(repo, 'docs', 'agent-definition');
const SRC_RATIONALE = path.join(repo, 'docs', 'zhipu-managed-agents.md');
// 中文语言包
const ZH = path.join(site, 'i18n', 'zh-cn', 'docusaurus-plugin-content-docs', 'current');
// 英文（默认语言）那边的占位页
const EN = path.join(site, 'docs');
const ENGINE = 'https://github.com/WildSoul47/hardesk/blob/master';
const CHAPTERS = 'docs/agent-definition/';
const RATIONALE = 'docs/zhipu-managed-agents.md';

if (!existsSync(SRC_DIR) || !existsSync(SRC_RATIONALE)) {
  console.error(`找不到源文档：${SRC_DIR} 或 ${SRC_RATIONALE}`);
  process.exit(1);
}

// 源文件（相对仓根）→ 语言包里的落点（相对语言包根）；不在拷贝范围内的返回 null
function layout(repoPath) {
  if (repoPath === `${CHAPTERS}README.md`) return 'index.md';
  if (repoPath.startsWith(CHAPTERS)) return repoPath.slice('docs/'.length);
  if (repoPath === RATIONALE) return 'rationale/zhipu-managed-agents.md';
  return null;
}

// Markdown 链接一律重算；只放过带协议的绝对网址（http:、mailto: 这些）
function rewriteLinks(md, repoFile) {
  return md.replace(/\]\(([^)\s]+?)((?:#[^)\s]*)?)\)/g, (whole, target, hash) => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return whole;
    // 对照文档里有智谱文档的站内绝对链接（/api-reference/…）：补成它的域名，免得被当成本站的页面
    if (target.startsWith('/')) return `](https://docs.bigmodel.cn${target}${hash || ''})`;
    const linked = path.posix.normalize(path.posix.join(path.posix.dirname(repoFile), target));
    const dest = layout(linked);
    if (dest) {
      const rel = path.posix.relative(path.posix.dirname(layout(repoFile)), dest);
      return `](${rel.startsWith('.') ? rel : `./${rel}`}${hash || ''})`;
    }
    return `](${ENGINE}/${linked}${hash || ''})`;
  });
}

function titleOf(md) {
  const m = md.match(/^# (.+)$/m);
  if (!m) throw new Error('文档找不到首个 H1，取不出标题');
  return m[1].trim();
}

function write(file, content) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function toChinese(md, repoFile, extra) {
  // 去掉正文首行的 H1（标题改由 front matter 出）
  const body = md.replace(/^# [^\n]*\n(?:\n)?/, '');
  const title = titleOf(md);
  const lines = ['---', `title: ${JSON.stringify(title)}`];
  if (extra.label) lines.push(`sidebar_label: ${JSON.stringify(extra.label)}`);
  if (extra.position !== undefined) lines.push(`sidebar_position: ${extra.position}`);
  if (extra.slug) lines.push(`slug: ${extra.slug}`);
  return `${lines.join('\n')}\n---\n\n${rewriteLinks(body, repoFile)}`;
}

// 英文占位页：不进侧栏、不被收录；正文不写指向中文版的链接（跨语言的静态链接会让英文版构建判成坏链接）
function toEnglishStub(title) {
  return [
    '---',
    `title: ${JSON.stringify(`${title}（暂无英文版）`)}`,
    'unlisted: true',
    '---',
    '',
    'This page is only available in Simplified Chinese for now. Use the language menu in the top bar to switch; the Chinese page lives at the same address under `/docs/zh-cn/`.',
    '',
  ].join('\n');
}

for (const dir of [ZH, path.join(EN, 'agent-definition'), path.join(EN, 'rationale')]) {
  rmSync(dir, { recursive: true, force: true });
}

// 侧栏分组的名字、次序、能不能折叠。Docusaurus 只从默认语言的目录读这份分组信息，所以两边都写
const categories = {
  'agent-definition': { label: 'Agent 定义：术语与规格', position: 1, collapsible: true, collapsed: false },
  rationale: { label: '设计依据', position: 2, collapsible: true, collapsed: true },
};
for (const [dir, json] of Object.entries(categories)) {
  const content = `${JSON.stringify(json, null, 2)}\n`;
  write(path.join(ZH, dir, '_category_.json'), content);
  write(path.join(EN, dir, '_category_.json'), content);
}

let count = 0;
const files = readdirSync(SRC_DIR)
  .filter((f) => f.endsWith('.md'))
  .sort()
  .map((name) => [`${CHAPTERS}${name}`, path.join(SRC_DIR, name)]);
files.push([RATIONALE, SRC_RATIONALE]);

for (const [repoFile, absolute] of files) {
  const md = readFileSync(absolute, 'utf8');
  const dest = layout(repoFile);
  const title = titleOf(md);
  const name = path.posix.basename(repoFile);
  if (name === 'README.md') {
    // 英文自己的入口页 docs/index.md 是手写的，中文入口页只进语言包
    write(path.join(ZH, dest), toChinese(md, repoFile, {slug: '/', label: '总入口', position: 0}));
  } else {
    const number = Number(/^(\d+)-/.exec(name)?.[1]);
    const position = name.startsWith('zhipu-') ? 1 : number || undefined;
    write(path.join(ZH, dest), toChinese(md, repoFile, {position}));
    write(path.join(EN, dest), toEnglishStub(title));
  }
  count++;
}

console.log(`pulled ${count} docs → ${path.relative(site, ZH)}${path.sep} (+ English stubs under docs/)`);

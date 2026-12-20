// 构建前把引擎仓 docs/ 里的中文文档接进 Docusaurus。落点不入库（见 .gitignore），是构建产物——
// 中文全文只有 docs/agent-definition/ 和 docs/zhipu-managed-agents.md 这一份源，不可能漂。
// 英文是站点的默认语言，正文是入库的源文件（docs/index.md、docs/agent-definition/、docs/rationale/），这个脚本不碰。
//
// 一条 Docusaurus 的规矩决定了这里的做法：非默认语言的文档必须放在 i18n/<语言>/docusaurus-plugin-content-docs/current/ 下，
// 配置里的 path 指不过去——所以中文要拷一份语言包。语言包按文件路径逐个对应默认语言里的同名文档，
// 所以这里的落点要和英文那边的文件一一对应（入口页都是 index.md，章文件同名，对照文档都在 rationale/ 下）。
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

rmSync(ZH, { recursive: true, force: true });

// 侧栏分组不在这里处理：Docusaurus 只从默认语言的目录读分组信息（_category_.json），所以英文分组名写在
// docs/ 下的 _category_.json，中文分组名写在 sidebars.zh-cn.ts 里。

let count = 0;
const files = readdirSync(SRC_DIR)
  .filter((f) => f.endsWith('.md'))
  .sort()
  .map((name) => [`${CHAPTERS}${name}`, path.join(SRC_DIR, name)]);
files.push([RATIONALE, SRC_RATIONALE]);

for (const [repoFile, absolute] of files) {
  const md = readFileSync(absolute, 'utf8');
  const dest = layout(repoFile);
  const name = path.posix.basename(repoFile);
  if (name === 'README.md') {
    // 中文入口页只进语言包（英文自己的入口页 docs/index.md 是入库的源文件）
    write(path.join(ZH, dest), toChinese(md, repoFile, {slug: '/', label: '总入口', position: 0}));
  } else {
    const number = Number(/^(\d+)-/.exec(name)?.[1]);
    const position = name.startsWith('zhipu-') ? 1 : number || undefined;
    write(path.join(ZH, dest), toChinese(md, repoFile, {position}));
  }
  count++;
}

console.log(`pulled ${count} Chinese docs → ${path.relative(site, ZH)}${path.sep}`);

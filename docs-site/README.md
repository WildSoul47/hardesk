# docs-site — hardesk 文档站

[Docusaurus](https://docusaurus.io) 3 搭的文档站，内容来自仓库自己的 `docs/`。还没有上线：本地跑起来看，或者构建出静态文件。

## 常用命令

```bash
cd docs-site
pnpm install     # 第一次
pnpm dev         # 本地开发，默认 http://localhost:3000/docs/
pnpm build       # 构建到 build/（先跑 scripts/pull-docs.mjs）
pnpm serve       # 本地预览构建结果，默认 http://localhost:3000/docs/
```

`pnpm dev` 和 `pnpm build` 都会先跑一遍 `scripts/pull-docs.mjs`。

## 内容从哪来

全文只有 `docs/` 里这一份源，站点不另存内容：

| 站上看到的内容 | 源头（都在仓库里） |
| --- | --- |
| 中文《Agent 定义：术语与规格》十章和入口页 | `docs/agent-definition/` |
| 中文「设计依据」（与智谱 Managed Agents 的对照） | `docs/zhipu-managed-agents.md` |
| 英文入口页 | 本目录手写的 `docs/index.md` |

改内容改 `docs/` 里的源文件，不要改生成物。

## 两种语言怎么摆

英文是默认语言，占 `/docs/`；中文是第二语言，占 `/docs/zh-cn/`。两条 Docusaurus 的规矩决定了 `scripts/pull-docs.mjs` 的做法：

1. 非默认语言的文档必须放在 `i18n/<语言>/docusaurus-plugin-content-docs/current/` 下，配置里的 `path` 指不过去。所以构建前把中文文档拷一份语言包。
2. 翻译语言包只能逐个覆盖默认语言里已有的文档：默认语言里没有的，语言包里放了也不会被加载。所以英文这边给每篇中文文档留一个占位页（`docs/agent-definition/`、`docs/rationale/` 下，标了暂无英文版、不进侧栏），中文版才会被加载。

这两样都是构建产物，写在 `.gitignore` 里不入库。

脚本拷贝时只做几样机械改写，不改意思：文档之间的相对链接按新位置重算；逃出文档目录的链接（`../../GLOSSARY.md` 这类）改成仓库 `master` 上的 GitHub 地址；从首个 H1 取标题写进 front matter，并删掉正文里那一行。

## 写文档时要留意

- 源文件同时被 GitHub 和站上的 MDX 读。正文里的尖括号和花括号要放进反引号：`<节点名>` 不包起来，GitHub 会把它当成标签吞掉，站上会直接编译失败。
- 章节文件名开头的序号（`01-`、`02-`）决定侧栏顺序，网址里不带序号：`01-overview.md` 的地址是 `/docs/zh-cn/agent-definition/overview/`。
- 提示块现在是普通引用块加粗「注意」；以后要改成带图标的提示块时，两边一起改。

## 外观

版式对标智谱开放平台那种文档站：白底，留白靠间距和字号层级撑起来；左侧目录 14px、右侧页内目录 13px；标题和正文用同一套无衬线字体（Inter 加系统中文字体），等宽字体只留给代码；正文一栏收在 47 个汉字宽，行距 1.75。配色仍是官网（`hardesk-site` 的 `src/styles.css`）的「中性工作台」：白底、炭黑字、灰色细线，强调色就是炭黑本身；深色模式换成炭灰底、浅灰字。全部写在 `src/css/custom.css`，色值集中在文件开头的两个 `:root` 块里（`--hd-*`），别处只引用变量。

改样式时要记得的几条框架行为：

- 这份 CSS 不在 `@layer` 里，所以里面的规则一律盖过 Docusaurus／Infima 自带的样式；想沿用框架缺省值的属性就别写进来。
- 框架有些组件类名带哈希后缀（`breadcrumbsContainer_xxxx`、`menu_xxxx`），用 `[class*='breadcrumbsContainer']` 这类属性选择器去认。别写 `[class^='menu_']`：`menu__link` 这些类名同样以它开头，会一起被选中。
- 面包屑框架给的是「首页 › 分组 › 本页」三个药丸。这里只留前两项，当成标题上方的一行小字（本页标题紧跟着就是 H1）；入口页只有两项，整行不显示。
- 流程图（Mermaid）按原始大小画、不随正文列宽缩小，放不下时在图的容器里横向滚动，没滚到头的那一侧有一道浅阴影提示，放得下时两侧都不画；宽屏下图向右多占 4rem。Mermaid 自带的两套主题颜色和这里对不上（深色那套是藏青底加靛蓝描边），已用 `--mermaid-*` 变量改成色板里的炭灰。

站点挂在 `/docs/` 下（`baseUrl`），部署地址定了再改 `docusaurus.config.ts` 里的 `url`。

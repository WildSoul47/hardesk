import {themes as prismThemes} from 'prism-react-renderer';
import type {Config} from '@docusaurus/types';
import type * as Preset from '@docusaurus/preset-classic';

// This runs in Node.js - Don't use client-side code here (browser APIs, JSX...)

// 顶栏「官网」和页脚要按当前语言指到对应语言的官网页面：Docusaurus 逐语言构建时会设这个环境变量
const locale = process.env.DOCUSAURUS_CURRENT_LOCALE ?? 'en';
const isZh = locale === 'zh-cn';

const SITE = {
  origin: 'https://www.hardesk.com',
  repo: 'https://github.com/WildSoul47/hardesk',
  issues: 'https://github.com/WildSoul47/hardesk/issues',
  license: 'https://github.com/WildSoul47/hardesk/blob/master/LICENSE',
  // 官网的英文用户文档（快速开始、概念、自部署、架构、常见问题）
  userDocs: 'https://www.hardesk.com/docs/',
} as const;

const config: Config = {
  title: 'hardesk docs',
  tagline: 'Agent definition, design rationale and product documentation',
  favicon: 'img/favicon.svg',

  // Future flags, see https://docusaurus.io/docs/api/docusaurus-config#future
  future: {
    v4: true, // Improve compatibility with the upcoming Docusaurus v4
  },

  // 文档站还没有上线，部署地址定了再改这两行（url 只影响 canonical、og、sitemap 里的绝对地址）
  url: SITE.origin,
  baseUrl: '/docs/',

  onBrokenLinks: 'throw',
  onBrokenAnchors: 'throw',
  onDuplicateRoutes: 'throw',

  // 英文是默认语言（占 /docs/），中文是第二语言（占 /docs/zh-cn/）
  i18n: {
    defaultLocale: 'en',
    locales: ['en', 'zh-cn'],
    localeConfigs: {
      en: {label: 'English'},
      'zh-cn': {label: '简体中文', htmlLang: 'zh-CN', direction: 'ltr'},
    },
  },

  presets: [
    [
      'classic',
      {
        docs: {
          // 站点已经挂在 /docs/ 下，文档直接从站点根出：/docs/ 是英文入口页，/docs/zh-cn/… 是中文各页
          routeBasePath: '/',
          // 两种语言各用各的侧栏文件，都跟着各自的目录生成，分组名跟着语言走
          sidebarPath: isZh ? './sidebars.zh-cn.ts' : './sidebars.ts',
        },
        blog: false,
        theme: {
          customCss: './src/css/custom.css',
        },
      } satisfies Preset.Options,
    ],
  ],

  themes: ['@docusaurus/theme-mermaid'],
  markdown: {
    mermaid: true,
    hooks: {
      onBrokenMarkdownLinks: 'throw',
    },
  },

  // sitemap 插件 classic 预设里已经带了一个（出 /docs/sitemap.xml），不必再加

  themeConfig: {
    colorMode: {
      respectPrefersColorScheme: true,
    },
    navbar: {
      logo: {
        alt: 'hardesk',
        src: 'img/logo.svg',
        srcDark: 'img/logo-dark.svg',
        height: 26,
      },
      items: [
        // 两份文档的入口，两种语言各用自己的文案。文档 id 不带文件名开头的序号（01-overview.md → overview）
        {
          type: 'doc',
          docId: 'agent-definition/overview',
          label: isZh ? 'Agent 定义' : 'Agent definition',
          position: 'left',
        } as const,
        {
          type: 'doc',
          docId: 'rationale/zhipu-managed-agents',
          label: isZh ? '设计依据' : 'Design rationale',
          position: 'left',
        } as const,
        {type: 'localeDropdown', position: 'right'},
        {
          label: isZh ? '官网' : 'Website',
          href: isZh ? `${SITE.origin}/zh-cn/` : `${SITE.origin}/`,
          position: 'right',
        },
        {
          label: 'GitHub',
          href: SITE.repo,
          position: 'right',
        },
      ],
    },
    footer: {
      style: 'light',
      // 页脚只放当前语言里存在的页面和外部网址：Docusaurus 逐语言构建，静态页面里指向另一种语言的链接
      // 会被当成坏链接让构建失败；跨语言切换走右上角的语言菜单。
      links: isZh
        ? [
            {
              title: '文档',
              items: [
                {label: 'Agent 定义：术语与规格', to: '/docs/zh-cn/'},
                {label: '设计依据（与智谱的对照）', to: '/docs/zh-cn/rationale/zhipu-managed-agents'},
              ],
            },
            {
              title: '项目',
              items: [
                {label: '官网', href: `${SITE.origin}/zh-cn/`},
                {label: 'GitHub', href: SITE.repo},
                {label: '问题反馈', href: SITE.issues},
                {label: '许可证 AGPL-3.0', href: SITE.license},
              ],
            },
          ]
        : [
            {
              title: 'Documentation',
              items: [
                {label: 'Agent definition: terms and spec', to: '/docs/'},
                {label: 'Design rationale', to: '/docs/rationale/zhipu-managed-agents'},
                {label: 'User guide (English, on hardesk.com)', href: SITE.userDocs},
              ],
            },
            {
              title: 'Project',
              items: [
                {label: 'Website', href: `${SITE.origin}/`},
                {label: 'GitHub', href: SITE.repo},
                {label: 'Issues', href: SITE.issues},
                {label: 'License (AGPL-3.0)', href: SITE.license},
              ],
            },
          ],
      copyright: `Copyright © ${new Date().getFullYear()} hardesk contributors · AGPL-3.0`,
    },
    docs: {
      sidebar: {
        hideable: false,
        autoCollapseCategories: false,
      },
    },
    // 流程图：浅色用中性色、深色用 Mermaid 的深色主题，字体跟正文一致——默认的蓝紫色和黑白的牌子不搭
    mermaid: {
      theme: {light: 'neutral', dark: 'dark'},
      options: {
        // 不按正文列宽整体缩放：按原始大小画，放不下时在图框里横向滚动（否则连线上的字会小到看不清）
        flowchart: {useMaxWidth: false},
        state: {useMaxWidth: false},
        themeVariables: {
          fontFamily:
            '"Inter Variable", -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
        },
      },
    },
    prism: {
      theme: prismThemes.github,
      darkTheme: prismThemes.dracula,
    },
  } satisfies Preset.ThemeConfig,
};

export default config;

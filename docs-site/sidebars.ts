import type {SidebarsConfig} from '@docusaurus/plugin-content-docs';

// This runs in Node.js - Don't use client-side code here (browser APIs, JSX...)

// 英文（默认语言）的侧栏：只有手写的入口页。docs/ 下其余文件是 scripts/pull-docs.mjs 生成的占位页，
// 用来让中文版被加载，都标了不列入，不进这里。
const sidebars: SidebarsConfig = {
  docsSidebar: [{type: 'doc', id: 'index', label: 'hardesk docs'}],
};

export default sidebars;

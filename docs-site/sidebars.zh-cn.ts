import type {SidebarsConfig} from '@docusaurus/plugin-content-docs';

// This runs in Node.js - Don't use client-side code here (browser APIs, JSX...)

// 中文（第二语言）的侧栏（docusaurus.config.ts 按当前语言选用本文件）。
// 这里把分组写死，因为 Docusaurus 只从默认语言的目录读分组信息（_category_.json）：
// 英文的分组名写在 docs/ 下的 _category_.json，中文的分组名只能在这里给。
// 文档 id 不带文件名开头的序号（01-overview.md → agent-definition/overview）。新增、删除、改名文档时和英文侧一起改。
const sidebars: SidebarsConfig = {
  docsSidebar: [
    'index',
    {
      type: 'category',
      label: 'Agent 定义：术语与规格',
      collapsible: true,
      collapsed: false,
      items: [
        'agent-definition/overview',
        'agent-definition/agent',
        'agent-definition/model-harness-mode-tools',
        'agent-definition/workflow',
        'agent-definition/runtime',
        'agent-definition/project',
        'agent-definition/glossary',
        'agent-definition/roadmap',
        'agent-definition/walkthrough',
        'agent-definition/faq',
      ],
    },
    {
      type: 'category',
      label: '设计依据',
      collapsible: true,
      collapsed: true,
      items: ['rationale/zhipu-managed-agents'],
    },
  ],
};

export default sidebars;

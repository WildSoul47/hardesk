---
slug: /
title: hardesk docs
description: Design documentation for hardesk — the agent definition and the reasoning behind it. Currently written in Simplified Chinese.
---

import BrowserOnly from '@docusaurus/BrowserOnly';

The design documentation on this site is currently written in **Simplified Chinese**. It covers two things: what an agent is in hardesk — the fields, versioning, the workflow layer, sessions and the project layer — and why every decision was made the way it was. An English translation is planned but not available yet.

{/* 入口卡指向中文版的页面。Docusaurus 逐语言构建，英文版的静态页面里出现中文版的路由会被判成坏链接、
    让构建失败，所以这两张卡等页面在浏览器里加载后再画；不执行脚本时靠上面的语言菜单切换。 */}
<BrowserOnly>
  {() => (
    <div className="en-entry-cards">
      <a className="en-entry-card" href="/docs/zh-cn/">
        <strong>Agent 定义：术语与规格</strong>
        <span>What an agent is: fields, versioning, the workflow layer, sessions, the project layer, a guided walkthrough and an FAQ. Ten chapters.</span>
      </a>
      <a className="en-entry-card" href="/docs/zh-cn/rationale/zhipu-managed-agents">
        <strong>设计依据</strong>
        <span>How the definition compares with Zhipu Managed Agents, side by side, and the reasoning behind each decision.</span>
      </a>
    </div>
  )}
</BrowserOnly>

Use the language menu in the top bar to switch to 简体中文; every page is reachable from the sidebar there.

For the user guide in English — quickstart, concepts, self-hosting, architecture and FAQ — see [hardesk.com/docs](https://www.hardesk.com/docs/).

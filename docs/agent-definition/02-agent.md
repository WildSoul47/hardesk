# 02 Agent：定义、字段、版本与引用

> 状态：**设计定案；第 1 步（删默认厂商、资源挪进项目）2026-12-20 施工，甲档 2026-12-21 施工，乙档、丙档 2026-12-21 施工，丁档 2026-12-22 施工**。本章内容已全部落地；界面操作步骤见 [09](09-walkthrough.md)。
>
> 本章管 Agent 定义本身：它是什么、有哪十三个字段、怎么入库、版本与生命周期、节点上怎么引用。字段内部的细则（模型、执行器、行为档、工具、技能、记忆挂载、运行上限）归 [03 章](03-model-harness-mode-tools.md)；节点上的流程接线（本步任务、收发产物、出口、连线）归 [04 章](04-workflow.md)，本章只链接不展开。

## 一、定义

与智谱相同：**Agent 是一份可复用、带版本的配置**，定义了这个 Agent 的角色与能力——把模型、系统提示词、工具、MCP、技能（Skills）打包在一起。Hardesk 在同一个包里再加四样：执行器（`harness`）、行为档（`mode`）、记忆挂载（`memory`）、运行上限（`limits`）。

「你是谁」和「这次要做什么」分开：

- 系统提示词（`system`）定义「你是谁、怎么做事」，跟着 Agent 走。
- 「这次要做什么」不写在 Agent 里：写在节点上——本步任务（`instruction`，Hardesk 独有），对应智谱里会话（Session）的首条用户消息。见 [04 章](04-workflow.md)。
- Agent 不是一次运行。一次 Agent 的实际运行叫**会话（Session）**，见 [05 章](05-runtime.md)。

## 二、内联、入库、引用

Agent 默认**内联**在节点里；要复用时「存为 Agent」入库；入库后别的节点可以引用它。三种形态已随甲档实现（2026-12-21）：Agent 库在项目根 `agents/<id>.json`，每个版本都在项目数据库里留一份完整快照（`agent_versions`）。

| 形态 | 是什么 | 存哪 | 身份 |
|---|---|---|---|
| 内联（默认） | 配置直接写在节点里 | 跟着流程文件走，不单独存 | 匿名，`name` 缺省取节点名 |
| 入库 | 「存为 Agent」：起名字、带版本 | 项目根 `agents/<id>.json` | `id` ＋ 显示名 `name` |
| 引用 | 节点指向库里某份定义，可就地覆盖个别字段 | 不另存，指向 `agents/<id>.json` | 用 `id` |

内联和入库只是存法不同，同一段配置的含义一样；入库额外给了身份和版本。**文件是真相**：每次内容真变了版本 +1（没变不出新版本），旧版本的完整快照记进项目数据库；归档是数据库里的一个标记（库文件还在）。

## 三、字段表（十三项）

| 字段 | 含义 | 取值 | 与智谱的异同 |
|---|---|---|---|
| `id` | 稳定身份，引用用它 | 字符串，就是文件名（`agents/<id>.json`），由人起、可读 | 异：智谱由平台生成 |
| `name` | 显示名，随便改 | 字符串，存为 Agent 时必填 | 同智谱必填（智谱限 1–256 字符）；匿名内联缺省取节点名；不另设 slug |
| `description` | 用途说明 | 字符串 | 同智谱 |
| `metadata` | 任意键值对，自己标记 | 键值对 | 同智谱；更新按键合并 |
| `model` | 模型和它的参数 | `{id, effort, params}`；`id` 是开放字符串 | 形状同智谱（`{id, effort, speed}`）：多 `params`（Hardesk 独有）、不单列 `speed`（要传走 `params`）；智谱仅 GLM 系列，Hardesk 不限厂商 |
| `harness` | 执行器 | `pi`｜`dsh`（deepseek-harness） | Hardesk 独有（智谱平台托管执行，无此字段） |
| `mode` | 行为档，主旋钮 | `auto`｜`plan`｜`ask`｜`implement` | Hardesk 独有；工具预设跟着它走（见 03） |
| `tools` | 三类工具条目，都在这一个数组 | 内置（带预设，通常由 `mode` 推出）、MCP（引用项目登记）、自定义 | 结构同智谱三分；异：不单设 `mcp_servers` 字段，MCP 服务器在项目层登记（见 [06 章](06-project.md)）；自定义条目已随丙档施工（见 03） |
| `system` | 系统提示词：「你是谁、怎么做事」 | 字符串 | 同智谱（Hardesk 现叫 `systemPrompt`，换名不换义） |
| `skills` | 技能挂载 | `[{id, version?, mode?}]` | 智谱 `{type, skill_id, version}`；Hardesk 并成 `{id, version?, mode?}`，多一个绑定方式 `mode`（Hardesk 独有） |
| `memory` | 记忆库（Memory Store）挂载声明：挂哪些库、只读还是可写（Hardesk 独有的字段位置） | `[{store, access, instructions?}]`，`access`：`read_only`｜`read_write` | 异：智谱把挂载放在创建会话的资源里，Hardesk 放在 Agent 定义上；库本身在项目层建（见 [06 章](06-project.md)） |
| `limits` | 运行上限：用量与重试 | `{maxCredits?, maxRetries?}`，两者都可省 | Hardesk 独有；智谱无（会话 `budget` 恒 null） |
| `version` | 版本号 | 整数，从 1 起 | 同智谱：内容真变了才 +1 |

`model.effort` 叫**推理强度（effort，界面标签「推理强度（effort）」）**。`model`、`harness`、`mode`、`tools`、`skills`、`memory`、`limits` 各堆的细则见 [03 章](03-model-harness-mode-tools.md)。

## 四、完整样例

```jsonc
{
  "id": "kernel-engineer",          // 稳定，引用用（＝文件名 agents/kernel-engineer.json）
  "name": "内核工程师",              // 显示名，随便改
  "description": "…",
  "metadata": { },

  "model":   { "id": "glm-5.4", "effort": "low", "params": { } },
  "harness": "pi",
  "mode":    "auto",                                          // auto｜plan｜ask｜implement

  "tools": [                                                  // 三类工具都在这一个数组里
    { "type": "builtin", "access": "write",                   // 预设，通常由 mode 推出；只在要改缺省时写
      "configs": [ { "name": "bash", "permission_policy": { "type": "always_ask" } } ] },
    { "type": "mcp", "server": "audit" }
  ],

  "system":  "你是 Linux 内核工程师……",
  "skills":  [ { "id": "linux-driver", "version": "latest" } ],
  "memory":  [ { "store": "kernel-notes", "access": "read_write" } ],

  "limits":  { "maxCredits": 200000, "maxRetries": 2 },       // 一次调用的用量上限、自动重跑次数；都可省
  "version": 3
}
```

## 五、版本与生命周期

已实现（2026-12-21）。与智谱相同，差异注明：

- **存储**：带版本的 Agent 存项目根 `agents/<id>.json`；旧版本的完整快照记进数据库（`agent_versions`），用来钉版本和日后评测对比（评测已随丁档施工，见 [08 章](08-roadmap.md)）。**文件是真相**：不走保存通道、直接改库文件的，加载时按一次内容变更记成新版本。
- **版本**：`version` 从 1 起；**内容真变了才 +1**，提交结果与当前版本完全一致时不出新版本（同智谱「无变化检测」）。保存带 `expectedVersion` 防覆盖。
- **更新**：省略的字段不动；标量整体替换；数组整体替换；`metadata` 按键合并。更新带当前 `version` 可防覆盖——期间被别人改过就拒绝（智谱同名语义返回 409）。
- **版本历史**：可列出，每个条目都是该版本的完整配置快照（同智谱）。
- **归档**：归档是数据库里的一个标记，库文件保留。归档后只读，新会话不能再引用，已有会话继续跑；操作幂等。旧卡上的 `status`（active／retired）并入归档。
- **归档拦截**：被引用的 Agent 归档了，引用它的节点标红、提单被拦。
- **匿名内联**：不单独存、没有版本，跟着流程文件走。

## 六、节点里引用 Agent 的三种写法

节点的 `agent` 字段三种写法。`inline` 是 Hardesk 独有的第三种写法；另外两种的标识符与智谱相同。三种写法已随甲档实现（2026-12-21），画布的 Agent 节点浮层在三种写法之间切换。

### 1. 内联（`inline`，Hardesk 独有）

```jsonc
{ "agent": { "type": "inline", "name": "内核", "model": { "id": "glm-5.4", "effort": "low" }, "harness": "pi", "mode": "auto", "tools": [ … ], "system": "…" } }
```

本节点自己带一份完整定义：匿名，不进库、没有版本。

> **注意**：`inline` 的匿名 Agent 没有版本、也不进库——想钉版本或被别的节点复用，就「存为 Agent」入库。

### 2. 引用（`agent`）

```jsonc
{ "agent": { "type": "agent", "id": "kernel-engineer", "version": 3 } }
```

用库里的一份定义。写 `version` 钉住那一版；**不写 `version` 等于跟随最新版本**（同智谱「ID 字符串＝固定最新版本」的语义）。

> **提示**：跟随最新意味着库里一出版本更新，这条流程下次提单解析到的就是新版；要把行为固定住，就把 `version` 写死。

### 3. 引用并覆盖（`agent_with_overrides`）

```jsonc
{ "agent": { "type": "agent_with_overrides", "id": "kernel-engineer", "model": { "id": "glm-5.4", "effort": "high" } } }
```

在不改库的前提下，给**本节点**换几个字段。规则同智谱：**写出来的字段整体替换（不是深合并）**，没写的跟随库里的；只作用于本节点。能覆盖哪些字段：智谱限五样（`model`、`system`、`tools`、`mcp_servers`、`skills`）；Hardesk 定的是 **Agent 的任何字段都能覆盖**，`id` 和 `version` 除外——它们指明用的是谁、哪一版。

> **注意**：覆盖是整体替换、不是深合并——写了 `model` 就把 `model` 整只换掉，库里的其余键不保留；没写的字段才跟随库里。

```mermaid
flowchart LR
    I["inline 内联"] -.->|"匿名不进库"| F["提单冻结成任务快照"]
    A["agent 引用"] --> L["库里的 agents／〈id〉.json 与版本快照"]
    O["agent_with_overrides 引用并覆盖"] --> L
    L -->|"钉版本或跟随最新"| F
```

图：三种写法到任务快照——引用与覆盖经库里的定义和版本快照解析，内联匿名直达；提单那一刻统一冻结。

两条运行规则：

- **冻结快照**：提单那一刻，流程里每个 Agent 节点解析好的 Agent 定义（库引用＋节点覆盖、钉住的版本）和每份技能解析到的版本，冻结进任务；之后改库、归档、升技能，都不影响在跑的任务（随乙档施工，2026-12-21）。
- **归档拦截**：被引用的 Agent 归档了，节点标红、提单被拦。

## 七、去掉的和不再单列的

| 项 | 处置 | 为什么 |
|---|---|---|
| `role` | 去掉 | 它原来只往提示词里写一句「你的档案」、在 HR 清单里当标签，没有代码按它判断；`name` ＋ `description` 够了 |
| `access` | 不再单列 | 并入行为档与工具预设：预设跟 `mode` 走，逐工具可改、可设审批（见 03） |

---

总入口见 [README](README.md)；与智谱逐项的异同总表见 [07 章](07-glossary.md)；每个取舍的理由见[对照文档](../zhipu-managed-agents.md)；施工分档见 [08 章](08-roadmap.md)。

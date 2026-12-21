# 智谱 Managed Agents：Agent 定义的理解与对照

> 记录于 2026-12-18～19。来源：智谱 AI 开放文档「Managed Agents (Beta)」[docs.bigmodel.cn/cn/managed-agents/overview](https://docs.bigmodel.cn/cn/managed-agents/overview)，逐页读了 25 页（清单见文末）。读到的版本是 Beta，推荐协议头 `zai-version: 2026-05-26` + `zai-beta: managed-agents-2026-09-22`，概述页最后修改于 2026-12-07。**注意：这套文档当天就在改**——2026-12-19 上午与下午两次读到的渠道清单、定时任务时区、上传文件能否下载三处已经不同，下面以当天下午的重读为准；引用任何数字前先回官网核对。
>
> 起因：2026-12-18 用户说「你看智谱，是这么定义一个 AGENT 的……我觉得这个很符合我的理解」；次日提出「我希望我们的定义全面切换成智谱的这套标准」。
>
> 第一到九节是文档事实（转述；数字与规则以原文为准，Beta 期间可能变）。第十节的裁决和第十一、十二节的安排，是 2026-12-19 烤问（Q1–Q28）里用户逐项确认的，没有还开着的项；乙、丙、丁三档各自的细节在开工前另烤。

## 一、一句话

智谱把「一个 Agent 是什么」定义成**一份可复用、带版本的配置**：模型、系统提示词、工具、MCP 服务器、Skills 打包在一起，定义 Agent 的角色与能力。Agent 不是一次运行——一次运行叫 Session，由「一个 Agent × 一个 Environment」现场组合出来，所有交互走事件。

原页对「系统提示词」和「用户消息」的区分是整套定义的支点：前者定义「你是谁、怎么做事」，后者描述「这次要做什么」。

## 二、四个概念

| 概念 | 是什么 | 复用性 |
|---|---|---|
| **Agent** | 模型、系统提示词、工具、MCP 服务器和 Skills 的组合定义 | 可复用、带版本；创建一次，之后按 ID 引用 |
| **Environment** | 声明式的运行环境：预装的软件包、出网策略，决定会话沙箱长什么样。「是沙箱的蓝图，不是一台正在跑的机器」 | 可复用；创建一次，多个会话与定时任务共用 |
| **Session** | 在某个 Environment 里运行的一个 Agent 实例，执行具体任务并产出结果 | 一次实际运行；可持续数小时、跨多轮 |
| **Events** | 应用与 Agent 之间交换的消息：用户输入、Agent 回复、工具调用与结果、状态更新 | 「唯一通信通道」；在服务端持久化成事件历史 |

三条关系：

- Agent 与 Environment 是**定义**，Session 是**运行**。
- 创建 Session 时，Agent 配置（钉住的版本 ⊕ 会话级覆盖）与 Environment 配置都被**固化成快照**；之后改定义只影响之后新建的会话。
- 工具在该会话的沙箱里执行；应用只通过事件与会话交互，不直接碰沙箱。

与模型 API 的差别（原页对照表）：Agent 循环、上下文、代码与文件的执行环境、密钥、落库加密、跨会话状态、用量统计，这七样由平台托管；调用方仍然定义角色与能力、工具边界、自定义工具，并可在执行中干预。

控制台的信息架构（用户截图）按同一思路分两段：

- **Agent 运行**：快速开始、Agent 定义、会话、评测与自迭代、定时任务、渠道连接
- **资源配置**：环境、凭据库、技能、记忆库、文件、Webhooks、MCP 隧道

## 三、Agent 定义的字段

| 字段 | 说明 |
|---|---|
| `name` | 必填，人类可读名称，1–256 字符 |
| `model` | 必填。模型 ID 字符串，或对象 `{"id": "glm-5.3", "effort": "max"}`；对象还可带 `speed`（当前只有 `standard`）。推理强度档位见下 |
| `system` | 系统提示词，定义行为与人设 |
| `tools` | Agent 可用的工具。三种条目：内置工具集 `agent_toolset_20260601`、MCP 工具集 `mcp_toolset`、自定义工具 `custom`。**省略等于空数组，内置工具不会自动启用** |
| `mcp_servers` | MCP 服务器声明：`{type: "url", name, url}`。这一步不带任何鉴权 token |
| `skills` | `{type: zai\|custom, skill_id, version}`，按需渐进加载的领域知识；最多 20 个 |
| `multiagent` | 可选的顶层字段：`{type: "coordinator", agents: [...]}`，成员可以是已有 Agent、主 Agent 的副本（`self`）、一次性顾问（`advisor`）。见第六节 |
| `description` | 用途说明 |
| `metadata` | 任意键值对，供调用方自己标记 |

平台补上的字段：`id`、`type: "agent"`、`version`、`created_at`、`updated_at`、`archived_at`。

**推理强度**：glm-5.3 与 glm-5.3-flash 都是 `low / high / max` 三档，默认分别是 `max` 与 `high`。定义页写「当前仅支持这两款模型」，FAQ 里另外提到 glm-5.3-flashx（同样三档、支持读图）。

### 版本与生命周期

- `version` 从 1 起，**配置真的变了才 +1**；提交内容与当前版本一致时不产生新版本。
- 更新语义：省略的字段不动；标量（model、system、name、description）整体替换；数组（tools、mcp_servers、skills）**整体替换**，传空即清空；`metadata` 按键合并。`tools` 里含 `mcp_toolset` 时，必须和 `mcp_servers` 在同一次请求里一起换，保证引用一致。
- 更新时带当前 `version`：期间被别人改过就返回 409，避免覆盖。交互式调用建议带；CI 做声明式同步可以不带。
- 列出版本：每个条目都是该版本的完整配置快照。
- **归档**：变只读，新会话不能再引用，已有会话继续跑；操作幂等。

### 会话级覆盖

创建 Session 时，`agent` 字段有三种写法：

1. ID 字符串——等于钉住最新版本；
2. `{type: "agent", id, version}`——钉住指定版本；
3. `{type: "agent_with_overrides", id, ...}`——在不改 Agent 的前提下，给**这一个会话**覆盖 `model`、`system`、`tools`、`mcp_servers`、`skills`。

覆盖规则：每个字段整体替换（不是深合并）；只作用于本会话；会话创建后即冻结。

## 四、工具与权限

### 内置工具集

`agent_toolset_20260601` 含九个工具：`bash`、`read`、`write`、`edit`、`grep`、`find`、`ls`、`web_search`、`web_fetch`。加入工具集后默认全部启用。

### 逐工具配置与继承

工具集条目上有 `default_config` 和 `configs` 两层，字段相同：

```jsonc
{
  "type": "agent_toolset_20260601",
  "default_config": { "enabled": true, "permission_policy": { "type": "always_allow" } },
  "configs": [
    { "name": "bash",  "permission_policy": { "type": "always_ask" } },
    { "name": "write", "permission_policy": { "type": "always_ask" } },
    { "name": "edit",  "permission_policy": { "type": "always_ask" } }
  ]
}
```

继承规则：`configs[].enabled` 省略时取 `default_config.enabled`（默认 `true`）；`configs[].permission_policy` 省略时取 `default_config.permission_policy`（默认 `always_allow`）。要把「全部关闭」当起点只开几个，就把 `default_config.enabled` 设为 `false` 再逐个打开。单个 Agent 最多 128 个工具条目。

### 权限策略

| 策略 | 行为 |
|---|---|
| `always_allow` | 自动执行 |
| `always_ask` | 会话暂停，等人批准 |

- 只管**平台侧执行的工具**（内置工具集、MCP 工具集）；自定义工具由应用自己执行、自己把关。
- 策略管的是「已启用的工具何时执行」；要把工具彻底拿掉用 `enabled: false`。
- 没有「记住这次决定」「只问一次」这类中间形态。
- 审批流程：发 `agent.tool_use` → 会话进入 `idle`，停止原因 `requires_action`，`event_ids` 列出待批的调用 → 逐个回 `user.tool_confirmation`（`allow` 或 `deny`，拒绝可带 `deny_message`）→ 全部处理后会话回到 `running`。被拒的工具不执行，Agent 收到一条带原因的「调用被拒绝」结果，继续干活。
- 无人值守的定时任务里用 `always_ask`，触发后会一直停在 `requires_action`。

同一份工具配置有三个入口，字段与默认值完全相同：创建 Agent、更新 Agent、创建会话时覆盖。

### 自定义工具

`{type: "custom", name, description, input_schema}`。模型自己不执行任何东西——它发出结构化请求，你的应用执行后把结果送回对话（`agent.custom_tool_use` → `user.custom_tool_result`）。约束：`name` 1–128 字符、不得以 `mcp__` 开头、同一 Agent 内不重名；`description` 1–4096 字符；`input_schema` 必须是 `type: "object"` 且含 `properties`。

依赖客户端实时在线；定时任务里没人回结果会停在 `requires_action`。文档给的四条实践：描述写到极细；相关操作合成一个带 `action` 参数的工具；工具名带资源前缀；返回值只留高信号字段。

### MCP

- 两步分开：**创建 Agent 时**声明服务器（名称 + URL，不含密钥）；**创建会话时**通过 `vault_ids` 提供鉴权。
- 每个声明的服务器，在 `tools` 里要有对应的 `{type: "mcp_toolset", mcp_server_name}`，名字一致。一个 Agent 最多 20 个 MCP 服务器。
- `mcp_toolset` 同样支持 `default_config` / `configs`，`configs[].name` 用服务器上报的原始工具名。可以「默认全关、只放行审查过的几个」，让服务方新增的工具默认不生效。
- MCP 工具集默认策略也是 `always_allow`。
- 创建会话不预检连通性：连不上，会话照样启动，同时发带 `mcp_server_name` 的 `session.error`。

## 五、Skills 与凭据库

### Skills

- Skill 把领域工作流程、模板和脚本打包给 Agent。Agent 先读名称与描述，再按任务读正文，不必每次把整套方法塞进 system prompt。
- 两种来源：内置（`type: zai`，平台目录）和自定义（`type: custom`，上传 `SKILL.md` 和配套文件）。SKILL.md 的 frontmatter 写 `name` 和非空 `description`。单版本不超过 20 MB、最多 200 个文件。
- 挂到 Agent 上是 `{type, skill_id, version}`；`version` 可省略、`latest`，或钉住具体版本。运行目录 `/workspace/skills/<目录名>/`。
- `latest` 何时固定：新协议在**创建 Session 时**解析成具体版本，之后不变；定时任务每次触发时解析。显式钉版本适合复现与生产验收。
- Skill 非空时必须同时声明内置工具集（要靠文件工具读）。Session 中途不能换 Skills。
- 控制台里有技能市场：安装或上传 → 回到 Agent 定义里添加引用。安装不等于启用。

### 凭据库（Vault）

- Vault 是凭据的集合，注册一次，创建会话时按 `vault_ids` 引用（最多 20 个，顺序即匹配优先级）。
- 五种凭据类型：`static_bearer`、`mcp_oauth`（支持自动刷新）、`bearer`、`oauth`、`environment_variable`。
- **密钥只写不读**：token、secret 在任何响应里都不回显；Agent 与沙箱拿不到原文；MCP 与 HTTPS 出站由平台侧注入，不进提示词、不进进程环境。
- `environment_variable` 类型必须声明出网范围（`unrestricted`，或 `limited` + 至多 16 个 `allowed_hosts`）。
- 可单独探测 MCP OAuth 是否还有效（`mcp_oauth_validate`），不必等会话里才发现；凭据可轮换，身份键不可变。

这套分离的结果：密钥不进可复用的 Agent 定义，同时每个会话可以用各自的凭据。

## 六、运行：会话、事件、线程、多 Agent

### 会话（Session）

创建的最小请求只有 `agent` 和 `environment_id`。可选：`title`、`metadata`（最多 16 个键值）、`initial_events`（最多 50 条初始输入；非空则创建后自动开始执行）、`resources`（文件 ≤500、记忆库 ≤8、GitHub 仓库）、`vault_ids`。

- 状态：`idle` / `running` / `rescheduling`（平台在重新调度沙箱）/ `terminated`。Session 状态由所有线程聚合。
- `budget` 字段**当前恒为 null**——原页注明「平台暂不支持会话级消费上限」；用量看 `usage`。
- 启动顺序：先开事件流，再发第一条消息（流只推连接之后的事件）。
- 会话中可更新：`title`、`metadata` 随时；`agent.tools`、`agent.mcp_servers` 只在 `idle` 时。`model`、`system`、`skills`、`vault_ids`、`environment_id` 创建后冻结。
- 沙箱目录：`/mnt/session/outputs` 始终跨轮保留并自动编目成可下载文件；`/workspace` 要开 checkpoint 才跨轮保留，且 checkpoint 只留磁盘、不留进程和内存。

### 事件（Events）

| 方向 | 事件 |
|---|---|
| 客户端 → 平台 | `user.message`（text / image / document 内容块）、`user.interrupt`、`user.custom_tool_result`、`user.tool_confirmation`、`user.define_outcome` |
| 平台 → 客户端 | `agent.message`、`agent.thinking`、`agent.tool_use` / `agent.tool_result`、`agent.mcp_tool_use` / `agent.mcp_tool_result`、`agent.custom_tool_use`、`session.status_running`、`session.status_idle`、`session.thread_status_*`、`session.updated` / `deleted` / `error` / `usage`、`span.model_request_start` / `end`、`span.outcome_evaluation_*` |

- **停止原因**（`session.status_idle` 的 `stop_reason.type`）：`end_turn`（本轮结束，中断也用它收口）/ `requires_action`（等人回工具结果或批准）/ `retries_exhausted` / `refusal`。原页反复强调：空闲不等于任务成功，要结合消息、错误与产物判断。
- 三个接口：发事件（一批 1–10 条，整批原子校验，一条非法整批零写入）、列历史（分页，可按类型与时间过滤）、SSE 实时流（**只推连接建立之后的事件，不回放**；每 15 秒一个 ping）。
- 断线恢复：重连新流并缓存 → 从最后一个 `processed_at` 用 `gte` 补拉历史 → 按 `id` 去重。
- 增量预览：订阅 `event_deltas` 后先收到 `event_start` / `event_delta` 预览帧（不入历史），完整事件随后照常下发，以完整事件为准。
- **打断**：`user.interrupt` 主动停止当前模型响应，并向运行中的命令发停止信号（约 3 秒宽限后强杀）。可指定只停某个线程。
- **中途引导**：执行途中可追加用户消息，符合条件时在工具返回后、下一次模型请求前进入当前轮。
- `idle(requires_action)` 期间只接受回传与审批事件；此时发 `user.message` 会被整批拒绝——要转向得先 `interrupt`。
- 可选落库加密：创建时加 `x-events-encrypted: true`，业务内容按客户密钥加密落库；控制与遥测事件保持明文。原页说明这是降低落库暴露面的静态加密，不是端到端零知识。
- 用量两个粒度：单次模型请求（`span.model_request_end.model_usage`）与会话累计（`session.usage`）。

### 线程（Thread）

Thread 是 Session 内一个 Agent 的执行上下文。普通单 Agent 会话也有主线程；委派后新增子线程。状态 `running` / `idle` / `rescheduling` / `terminated`。会话级事件流是主线程的浓缩视图，子线程的完整活动走线程自己的接口。子线程等审批只暂停它自己。

### 多 Agent

- 在主 Agent 上配 `multiagent`：成员是已有 Agent（保存时钉版本）、`self`（主 Agent 副本，保留自己的历史，不能再委派）、`advisor`（一次性咨询，平台注入无参 `advisor` 工具，不给客户端写 handler）。
- 主线程自动获得 `list_agents`、`send_to_agent`；投递是异步的，返回 `thread_id`。子线程看不到主线程的完整对话；同一会话共享文件系统、资源挂载与 Vault，成员按自己的模型、提示词、工具、MCP、Skills 运行。
- 限制：**只允许一层委派**；最多引用 20 个 Agent；未归档普通线程（含主线程）上限 25。原页写明「当前没有 Session budget 或多层嵌套编排」。

## 七、资源：环境、记忆库、文件、GitHub 仓库

### 环境（Environment）

```jsonc
{
  "name": "data-analysis-env",
  "config": {
    "type": "cloud",                                   // 或 self_hosted
    "packages": { "apt": [...], "cargo": [...], "gem": [...], "go": [...], "npm": [...], "pip": [...] },
    "networking": { "type": "unrestricted" }           // 或 limited
  }
}
```

- 包按 apt → cargo → gem → go → npm → pip 的顺序安装；每个包管理器最多 200 项；不允许自定义源。
- 网络二选一：`unrestricted`（可访问公网，出站端口仍只限 80/443）；`limited`（只放行 `allowed_hosts`，至多 256 项，支持 `*.example.com`；包管理器与 MCP 出网各自单独放行，默认都不放）。受限环境声明了 packages 却没放行包管理器，直接 400。
- 创建只是保存蓝图；首次使用时才准备依赖，失败可能回退到基础环境并发 `session.error`。
- `self_hosted` 类型：企业在自己机器上跑一个 worker，领取任务、本地执行工具、回传结果；平台继续跑模型、保存会话记录。需联系开通。

### 记忆库（Memory Store）

- 「会话是短暂的——沙箱与对话历史随会话结束而封存；Memory Store 是持久的」——可挂到任意多个会话。
- 创建会话时挂为资源：`access: read_only | read_write`，可带 `instructions`（告诉 Agent 这个库的用途与写入规范）。
- 记忆以**文件**形式出现在沙箱 `/mnt/memory/<名称>-<ID 尾缀>/` 下，Agent 用普通文件工具读写，不需要额外协议。
- 每次写入都产生一条**不可变的版本记录**，标注操作类型（created / modified / deleted）与执行主体（会话内的 Agent，或 API 调用者）。可按内容哈希做前置条件，避免覆盖别人刚写的内容。
- **脱敏**：对单个版本抹除内容与路径，保留审计轨迹——删除条目并不会抹掉历史版本里的内容。
- 实践：用路径组织语义（`/preferences/`、`/facts/`、`/decisions/`）；共享知识库只给需要沉淀的会话 `read_write`。

### 文件

两类用法同一个对象：**输入**（上传后挂载到 `/mnt/session/uploads`，对 Agent 只读）与**产物**（Agent 写到 `/mnt/session/outputs`，平台自动编目，可列出下载）。写在 `/workspace` 的中间文件不会被编目。单文件默认上限 500 MB。上传的输入文件 `downloadable` 为 `false`，不能经接口下载；只有编目后的会话产物可下载（2026-12-19 下午重读）。

### GitHub 仓库

声明为会话资源后，Agent 可在沙箱里读代码、改工作树、在凭据授权范围内做 git 操作。仓库内 `.claude/skills` 会被按需发现。与 GitHub MCP 是两种接法：前者给工作树，后者给远程工具。

## 八、质量与自动化

### 验收目标（Outcome）

任务提交时写清交付要求，让平台在交付前**独立检查**。

```jsonc
{ "type": "user.define_outcome",
  "description": "给执行者：输入、口径、文件名、交付位置",
  "rubric": { "type": "text", "content": "给独立评估者的可检查标准" },
  "max_iterations": 3 }            // 1–20，计数单位是评估次数
```

- 执行 Agent 按 `description` 做出交付物；独立评估者把 `rubric` 与工作区里的实际文件逐项对照。
- 评估结论：`needs_revision`（有缺口，缺项送回执行 Agent 修订）/ `satisfied` / `max_iterations_reached` / `failed` / `interrupted`。
- 同一会话同一时刻只能有一个活跃目标。评估者无法联网核验外部网页，外部基准要先准备成可读材料。
- 自托管环境暂不支持 Outcome。

### 评测与自迭代

- 三件事：**评测**（固定 Agent 版本 + 评测集 + 评分标准 → 得分、通过率、各维度评分、逐条结果，不改 Agent）；**自迭代**（评基线 → 分析低分数据 → 生成候选修改 → 回测 → 看差异 → 确认应用，应用后更新原 Agent 版本）；**交互式编辑与对比评测**。
- 评测集：上传文件、粘贴 JSON、AI 生成，或从 Session 导入；每条必含 `query`，可选 `expectedAnswer`、`expectedToolTrace`。
- 评分标准要写成可检查的规则；修改会生成新版本。
- 优化范围：System Prompt、全部 Skills 或指定 Skills。三种策略：稳妥修复、定向优化、深度优化。
- 原页提醒：AI 评分是辅助证据，关键用例仍需人工检查；系统异常单列，不计入评分。

### 定时任务（Deployment）

`{name, agent, environment_id, schedule, initial_events, resources, vault_ids}`。每次触发**新建一个会话**执行；每次触发产生一条运行记录（触发上下文、创建的会话、错误、实际用的 Agent 版本）。省略 `schedule` 就是只能手动触发。cron 为 5 段、相邻触发默认间隔 ≥5 分钟、国内任务默认使用 Asia/Shanghai（2026-12-19 下午重读的措辞）。可暂停、恢复、归档；暂停期间漏掉的触发不补跑。跨次运行的连续性靠挂载可写的记忆库。

### Webhook 通知

资源的重要变化推到你的 HTTPS 接收服务（会话空闲、定时任务没能启动、OAuth 凭据刷新失败等），共 33 种事件，覆盖 Session、Agent、Deployment、Vault、Environment、记忆库。签名遵循 Standard Webhooks。通知不含完整资源，收到后要回查；可能重复、乱序或丢失，「不作为持久化变更日志」。逐步输出要走会话事件流，不走 Webhook。

### 渠道连接（Channel）

把已有 Agent 接入聊天渠道（2026-12-19 下午重读：飞书、企业微信、钉钉、个人微信四家）。渠道使用固定的 Agent 版本、Environment 和资源配置，不接受临时覆盖。当前不支持自定义工具与审批接续——遇到 `requires_action` 那条消息就失败，无人值守的渠道要用能自动完成的工具。

### MCP 隧道

云端调用、内网执行：Agent 访问平台给的入口，企业内网的隧道客户端通过出站连接领取请求、在内网执行后回传。企业不用开放公网入站端口。两把 Key 分开交：Connector Key 存进 Vault，Runtime Key 留在企业。

## 九、这套设计的长处与短处

**长处**

1. **定义、放置、运行、交互四分**，各自可独立版本化和复用；快照语义让每次运行可复现。
2. **安全模型自洽**：密钥永不进定义（Vault 只写不读、平台侧注入）；工具默认不给；逐工具开关与审批，带继承。
3. **把「是谁」和「这次做什么」分开**：Agent 只管角色与能力，任务在会话的消息里。
4. **运行协议成熟**：事件唯一通道、持久化加实时流、断线补拉、显式的停止原因、整批原子校验、打断与中途引导的边界都写清了。
5. **为无人值守想清楚了**：定时任务钉版本、凭据走 Vault、明说自定义工具与 `always_ask` 在无人时会卡住。
6. **质量回路是内建的**：验收目标（独立评估者 + 有界修订）和评测自迭代都依赖「Agent 是带版本的可评测对象」。
7. 文档对自己的边界很诚实（`budget` 恒 null、checkpoint 不是持久存储、空闲不等于成功、沙箱可能回退）。

**短处**

1. **线级是厂商私有的**：模型只有 GLM；工具集 ID 带日期；beta 头；沙箱路径都是它自家的。其中 MCP、SKILL.md、Standard Webhooks 三块本身是公开规范，Agent / Environment / Session / Events 这层资源模型是它自家的设计，不是行业标准。
2. **Beta 且在动**：四个月里两个协议版本（2026-05-26 → 2026-09-22），文档列了 13 项差异；渠道 API 还钉在旧 beta 头上。
3. **编排很薄**：只有一层委派，没有多层嵌套，没有预算。会话结束时只有停止原因，「下一步走哪条分支」要调用方自己看消息和产物判断。
4. 自定义工具必须有客户端在线，不能无人值守。
5. 计费按开放平台 API 实际用量，**不能用 Coding Plan 套餐额度**（FAQ）。

## 十、与 Hardesk 现状的逐项对照（含裁决）

裁决口径（2026-12-19 用户定）：**取并集**——智谱的维度优先，一眼是智谱更清晰更全面的直接抄；Hardesk 自己好的、自主的部分保留；两边冲突的逐项问过再定。标「待确认」的两行还开着。

Hardesk 现在有**三处 Agent 定义**——前两处是同一个产品的两套答案，第三处是 AR 三支柱：

- **Agent 卡**（`backend/db.ts` 的 `AgentCardDecl`）：slug、name、role、modelRef、description、harness、props（systemPrompt、thinking、params）、mcps、skills、mode（auto / plan / ask / implement）、status。只在老开发线用，存在「Agent 设置」页（`GLOSSARY.md`）。
- **Agent 节点**（`backend/workflow.ts` 的 `AgentNodeSpec`）：modelRef、thinking、systemPrompt、skills、mcps、instruction、access（none / read / write）、receives、materials、delivers。手搭流程用；配置写在节点上，「要复用就复制节点」。
- **AR 三支柱**（`backend/ar-config.ts`）：每根是执行器＋模型＋思考档位＋提示词。

**Agent 定义本身**

| 项目 | Hardesk 现在 | 智谱 | 裁决 |
|---|---|---|---|
| 身份 | 卡有 slug；节点没有身份 | `id`＋`version`，配置变了才 +1，可归档 | 抄：默认内联，可存为带版本的 Agent，可引用并覆盖；`id` 稳定、`name` 是显示名，不另设 slug |
| `name` | 卡有；节点用节点名 | 必填 | 抄；匿名时缺省取节点名 |
| `description`／`metadata` | 卡有 description；无 metadata | 都有 | 抄 |
| `role` | 有；只进提示词和 HR 清单，没有代码按它判断 | 无 | 去掉（用户提出，查实后同意） |
| 模型 | `modelRef`＋`thinking` 平铺 | `model:{id, effort, speed}` | 抄形状：`model:{id, effort, params}`；`id` 是开放字符串；`speed` 不单列 |
| `params` | 卡的 `props.params`；没有执行器读它 | 无 | 归进 `model.params`，取超集、不按执行器裁剪 |
| 系统提示词 | `systemPrompt` | `system` | 抄名 |
| `harness` | 有（pi／zcode／dsh） | 无 | 留 Hardesk |
| `mode` | 有：提示词加一行＋绑工位的闸，不改工具 | 无 | 留，当主旋钮：工具预设跟着它走 |
| 内置工具 | `access` 三档 | 逐工具 `enabled`／`permission_policy` | 并集：预设跟 `mode`，逐工具可改、可设审批；`access` 不再单列；新节点不写＝不带工具 |
| 自定义工具 | 无（脚本节点是另一步） | `custom`：模型发起、宿主执行 | 抄，丙档 |
| MCP | 全局登记，`mcps` 选 id | `mcp_servers` 声明＋`mcp_toolset` | 留登记制；逐工具开关与审批抄智谱；可在 Agent 的工具区直接「添加 MCP」，当场登记并选中（照 n8n 在节点里新建凭据） |
| 技能 | `{identifier, mode}` | `{type, skill_id, version}` | 并集 `{id, version?, mode?}` |
| 技能怎么到模型手里 | 引擎把技能正文注入提示词 | 挂成目录靠文件工具读 | 留 Hardesk，不抄「有技能必须开内置工具」 |
| 记忆 | 卡按 slug 一份文件；节点没有 | 记忆库资源：挂载、版本、审计、脱敏 | 抄：记忆库在设置里建，Agent 上配挂载 |
| 预算／重试 | 没有 Agent 级的 | 也没有（`budget` 恒 null） | 新增 `limits`，乙档 |
| 多 Agent | 画布连线 | 一层委派 | 不采纳 |
| 本步任务、收发产物、出口 | 节点字段，命名产物契约 | 无 | 留 Hardesk（流程接线） |
| 引用与覆盖 | 无 | 钉版本；按字段整体覆盖 | 抄 |
| 更新规则、生命周期 | 整份文件覆盖；`status`：active／retired | 无变化不出新版本、带版本号防覆盖、归档 | 抄，用于 Agent 库的更新接口；retired 并入归档 |
| AR 三支柱 | 单独一处配置 | — | 并进同一套定义 |

**运行**

| 项目 | Hardesk 现在 | 智谱 | 裁决 |
|---|---|---|---|
| 运行环境 | 没起名字，固定在本机项目仓库里跑 | Environment：声明的蓝图 | 现在立名字和引用，首版只有「本地」一种 |
| 会话（Session） | 节点执行、聊天、建线各有各的叫法 | 创建即冻结快照；四个状态 | 抄快照与状态语义（乙档）；名字也跟智谱，统一叫会话 |
| 停止原因 | 任务级「停下等人」九种 | 执行级四种：本轮结束／等人处理／重试耗尽／拒答 | 抄：执行级对齐智谱，任务级九种照旧 |
| 交互通道 | 任务事件表＋交付块 | 事件唯一通道、可回放 | 增补回放（乙档）；交付块留 |
| 打断／中途引导 | 「继续」时带人工说明 | 可打断；执行中可追加消息 | 抄（乙档） |
| 线程 | 无 | 主线程＋子线程 | 不采纳 |
| MCP 连不上 | 保存时校验已登记并启用；连通性不预检 | 不预检，运行时报错继续 | 两边一致：都不预检连通性；登记校验保留 |

**资源**

| 项目 | Hardesk 现在 | 智谱 | 裁决 |
|---|---|---|---|
| 凭据 | 用户级凭据库，配置里只有钥匙引用 | 成组引用、只写不读、OAuth 自动刷新、用前验证 | 留＋抄后三样（丙档） |
| 文件 | 产物三类＋提单材料 | 上传目录只读、产物目录自动编目 | 增补上传（丙档） |
| 仓库 | 本来就在项目仓库里跑 | `github_repository` 资源 | 已有等价，不做 |
| 联网搜索 | 没有，走 MCP | 内置工具 | 不内置：要选搜索供应商，走 MCP 登记 |

**质量与自动化**

| 项目 | Hardesk 现在 | 智谱 | 裁决 |
|---|---|---|---|
| 验收 | 任务单上的验收标准文字；评审打分；自检／复验闸 | 验收目标：说明＋评分标准＋修订上限＋独立评估者 | 增补（丁档，做时细化） |
| 评测 | 评审打分；调优回路设计过 | 评测集＋评分标准＋版本对比 | 增补（丁档） |
| 定时 | 引擎循环轮询进件 | cron，每次触发新执行 | 增补（丁档） |
| Webhook | 无 | 33 种事件 | 增补（丁档） |
| 聊天渠道 | 无 | 飞书 | 增补（丁档最后） |
| 界面分区 | Agent 设置＋平台设置 | Agent 运行／资源配置 | 已对齐；新资源进平台设置 |

## 十一、定案（2026-12-19 烤问 Q1–Q28，用户逐项确认）

### 四条原则

1. **取并集**：智谱的维度优先，由实现方裁决；一眼是智谱更清晰更全面的直接抄；有疑问才问；每个定义双边对比后再裁。
2. **不默认厂商**：供应商、模型、地址全部来自用户配置；不抄任何厂商专属标识（内置工具集用 Hardesk 自己的名字，模型 ID 是开放字符串）。
3. **完备，但不要乱**：不留散落的单个参数，相关参数聚在它所属的那一项里（思考强度在 `model` 里）；排布取智谱的，不取 Hardesk 现有的。
4. **配置取超集，不取子集**：一个字段能填什么，不按当前执行器或供应商支不支持来裁剪，各家认不认由用户自己配。

### Agent 定义的结构

```jsonc
// Agent 定义：十三项，每项是一堆
{
  "id": "kernel-engineer",          // 稳定，引用用（＝文件名 agents/kernel-engineer.json）
  "name": "内核工程师",              // 显示名，随便改
  "description": "…",
  "metadata": { },

  "model":   { "id": "glm-5.4", "effort": "low", "params": { } },   // 模型和它的参数都在这
  "harness": "pi",
  "mode":    "auto",                                                // auto｜plan｜ask｜implement

  "tools": [                                                        // 三类工具都在这一个数组里
    { "type": "builtin", "access": "write",                         // 预设，通常由 mode 推出；只在要改缺省时写
      "configs": [ { "name": "bash", "permission_policy": "always_ask" } ] },
    { "type": "mcp", "server": "audit" }
  ],

  "system":  "你是 Linux 内核工程师……",
  "skills":  [ { "id": "linux-driver", "version": "latest" } ],
  "memory":  [ { "store": "kernel-notes", "access": "read_write" } ],

  "limits":  { },                                                   // 预算、重试，乙档
  "version": 3
}
```

```jsonc
// 节点：Agent ＋ 四样流程接线
{
  "agent":       { "type": "agent", "id": "kernel-engineer", "version": 3 },
  "instruction": "在 kernel/ 下完成驱动适配",
  "receives":    [ "启动验收规格" ],
  "delivers":    [ { "name": "内核接口说明", "kind": "doc" } ],
  "outputs":     [ "flow:通过", "reject:打回" ]
}
```

节点里的 `agent` 有三种写法：本节点自己写一份（匿名，行为同现在）；引用库里的某个版本；引用并覆盖——按字段整体替换，没改的字段跟随库里的。

### 已定事项（表里看不出的部分）

- **身份与版本**：`id` 稳定、引用用它、就是文件名；`name` 是显示名，随便改；不另设 slug。带版本的 Agent 存项目根 `agents/<名字>.json`，内容真变了 `version` 才 +1，旧版本的完整快照记进数据库。匿名的内联 Agent 不单独存，跟着流程文件走。
- **引用与覆盖**：默认跟随最新版本，可钉住某一版；提单那一刻冻结成快照，之后库里怎么改都不影响在跑的任务；被引用的 Agent 归档了，节点标红、提单被拦。
- **工具**：`mode` 当主旋钮，工具预设跟着它走——只出方案、只问答对应只读，施工、自主对应可改；逐工具的开关与审批在 `tools` 里。新节点不写就是不带工具；存量节点迁移时把预设显式写进去，行为不变。
- **记忆**：记忆库在设置里建，Agent 上配「挂哪些、只读还是可写、写什么」；现有的卡记忆迁成记忆库。
- **运行环境**：现在立名字和引用，首版只有「本地」一种；引用放流程级设置。
- **AR 三支柱**：并进同一套定义，各自成为库里一份带版本的 Agent，AR 配置改为引用它们；「草稿 → 逐根验证 → 启用」的流程不动。
- **模型供应商**：去掉两处内置默认之后，新项目从空白表单自己填（用户原话「自己填最好。未来再做模板」）；一个供应商都没配时明确提示去配，不给静默兜底。
- **`model.params`**：字段永远在、不按执行器裁剪；传不了的执行器在界面上标一句「当前执行器不透传模型参数」，只提示不拦（这条标注是我的建议，用户已认可）。
- **分档**：甲（Agent 定义本身）→ 乙（运行协议：快照冻结、停止原因、打断、中途追加指令、事件回放、预算与重试）→ 丙（资源：记忆库、凭据成组引用、文件上传、自定义工具）→ 丁（验收目标、评测与自迭代、定时任务、Webhook、聊天渠道）。
- **不采纳**：一层动态委派、线程、云沙箱环境蓝图、MCP 内网隧道、GLM 专属标识；联网搜索不内置，走 MCP 登记。
- **术语**：与智谱官方文档保持一致——它有的名词沿用词和义。一次 Agent 的实际运行叫「会话（Session）」，Hardesk 现有的节点执行、聊天、AR 建线都归到这个定义下（我原先为避开撞名想叫「Agent 执行」，用户 2026-12-19 要求名词与智谱一致后改回）。`model.effort` 叫「推理强度」，界面上现在叫「思考强度」。完整的名词定义见 `agent-definition/`。

### 我直接定的细节（用户可否决）

- `model.speed` 不单列；卡的 `status` 并入归档。
- 技能由引擎注入提示词，不抄「有技能必须开内置工具」；MCP 保存时校验已登记并启用，连通性同样不预检。
- 交付块协议（`hardesk-deliver`）与画布 DAG 保留。
- 存量一次性迁移，不长期兼容两种形状。

### 全局层的范围（Q23，用户同意：收窄、不取消）

判据三问，以后来了一样新东西也按这个问：

1. 换一个 Agent、换一条流程，它还成立吗？不成立——归 Agent 定义或 workflow。
2. 成立，而且运行时会变、要多方共用——归全局的资源库。
3. 成立，但它描述的是「这个项目怎么跑」——归全局的项目配置。

全局层不放任何 Agent 的定义，也不当闸（登记只表示「已有哪些」）；每一样都能在 Agent 的编辑界面里顺手新建并选中。

| 东西 | 现在 | 归哪层 | 为什么 |
|---|---|---|---|
| 钥匙 | 用户级凭据库 | 全局·资源库 | 不能进定义（已定）；轮换只改一处 |
| 模型供应商、思考档位声明 | `hardesk.json` 的 `harnesses`；AR 另有一份实例级的 | 全局·资源库 | 多个 Agent 共用；两处并存，收成一处（Q26，作用域还开着） |
| MCP 服务器 | 实例级登记表 | 全局·资源库 | Q20 |
| 技能 | 项目根 `SKILLS/` | 全局·资源库 | 一个技能是一整个文件夹，要带版本 |
| 记忆库、知识沉淀 | 卡的记忆文件；知识页 | 全局·资源库 | 运行时写回，不能写进定义 |
| 运行环境 | 无 | 全局·资源库（只有「本地」一项） | Q12 |
| 门禁、自动合并策略（`checks`、`autoMerge`、`sensitivePaths`、`maxAutoDiffChars`、`baseBranch`） | `hardesk.json` | 全局·项目配置 | 合并闸在用，不是任何 Agent 的属性 |
| 登记命令 | `hardesk.json` 的 `commands` | 全局·项目配置 | 脚本节点在用 |
| Agent 卡、`pm`、`workflow.designer` | `hardesk.json` 的 `agents` 等 | Agent 定义／流程接线 | 「这个 Agent 是谁」「谁站哪个工位」 |
| AR 三支柱的执行器、模型、思考档位、提示词 | 实例级表 | Agent 定义 | Q19 |
| 预算、重试 | 无 | Agent 的 `limits` | Q10 |
| 本步任务、收发产物、出口、连线、闸、人工节点、脚本节点选的命令 | 流程文件 | workflow | 「这一步在这条流程里的位置」，换条流程就不成立 |
| 回退上限 `loopCap`、运行环境的引用 | 流程的 `settings` | workflow | 同上 |
| 自动循环的四个熔断值、`proposer`／`gatekeeper` | `hardesk.json` | workflow（自动循环是一条内置流程） | 它们是那条流程的上限；乙档 |
| 任务、执行记录、事件、产物、任务单、提案、升级单 | 数据库 | 数据，不是配置 | 跑出来的 |
| 登录、成员、角色、邀请、多项目与端口 | 实例级表 | 人与实例，不在此次讨论内 | — |
| HR 的角色模板 | 代码里写死 | 不是配置 | 模板里写死了 `glm-5.3-flash`／`glm-5.4`，属于要去掉的默认厂商；模板本身以后再说 |
| 九类关系 | `hardesk.json` 的 `relations` | 连线层的组织面：存成项目里的文件，和 `agents/`、`workflows/` 并列，不进全局设置（Q24） | 它是 Agent 之间的关系，和具体流程无关 |

### 同一轮新定的三条（Q24–Q26，用户原话「默认厂商干掉吧」「供应商收成一处」「Q24 是」）

- **默认厂商干掉**：范围是三处——`backend/harness/registry.ts` 的内置智谱供应商、`backend/harness/pi.ts` 的缺省 `zai-coding-cn`、`backend/hr.ts` 角色模板里写死的 `glm-5.3-flash`／`glm-5.4`。不留静默兜底，新项目从空白表单自己填。
- **供应商收成一处**：AR 的实例级供应商表和项目 `hardesk.json` 的 `harnesses` 并成一个库。作用域怎么定还开着（见下）。
- **九类关系留在连线层的组织面**：它是 Agent 之间的关系，和具体流程无关；存成项目里的文件，和 `agents/`、`workflows/` 并列，不进全局设置。

### 作用域：只留项目级（Q27，用户提出，我同意；起步方式待定）

用户原话：「其实只有项目集，没有实例级吧？我每个 workflow 都在具体项目里」「一个实例算开销，没意义……拿各个定义的项目外加一个默认工作区项目，加一下就好了」「总公司成本也是按照每个具体业务项目成本和产出来看的」。

结论：**没有实例级配置**，资源和配置都归项目；上文说的「全局层」其实就是项目层。今天实例级的表共 11 张，其中登录与成员 8 张留下，MCP 登记 1 张、AR 配置 2 张挪进项目。

跟着变的三处：

- AR 的「实例只配一套、各项目共用」（2026-12-08 定）改成每个项目自己一份。
- 术语表「MCP 全局设置＝Hardesk 实例统一管理」改成项目级。
- 供应商两处并存自动消失，只剩项目 `hardesk.json` 那一处。

不在项目里、但不算实例级配置的两样：

- **钥匙**：用户级保险箱，项目配置里只有引用。
- **登录账号**：人属于部署，不属于项目；成员关系才属于项目。

成本口径：会话记开销 → 任务 → 流程 → 项目；Hardesk 自己的花销进默认工作区项目；要看整个实例就把各项目加起来。

### 新项目怎么起步（Q28，用户定）

- **先做 A：空白起步。** 供应商、MCP 自己填。AR 三根支柱是产品内置的三份定义，只带方法（职责和提示词），不带模型；第一次在某项目里建线时落到该项目的 `agents/`，模型在本项目里选、在本项目里验证。默认工作区项目是装好即在的一个普通项目，放不属于任何业务项目的活（比如 Hardesk 自己的自迭代线），也是成本的兜底桶。
- **终态是 B，后行：** 默认工作区项目当模板源，新项目从它复制一份起步（供应商、MCP、技能、三根支柱的模型选择），之后各改各的。

### 还开着的

没有。乙、丙、丁三档各自的细节在开工前另烤。

## 十二、施工安排

- **现在不动工**：另一个会话正在同一个工作区做「Zod 唯一真相」重构，等它做完、用户发话后开始。
- **顺序**：删默认厂商（单独小计划、单独提交）→ 甲档 Agent 定义（画布部分 2026-12-21 改为直接开发，不另交原型）→ AR 三支柱并入 → 乙 → 丙 → 丁。乙、丙、丁各自开工前再烤各自的细节。
- **已知代价**：那个重构的批 7、批 8 会先按旧形状把 Agent 相关 schema 写一遍，这里开工后改一遍。
- **删默认厂商的范围（三处）**：`backend/harness/registry.ts` 的内置智谱供应商和 `backend/harness/pi.ts` 的缺省 `zai-coding-cn`，两处都已在 `origin/master` 上；`backend/hr.ts` 角色模板里写死的 `glm-5.3-flash`／`glm-5.4`。依赖前两处的测试三处（`harness-providers` 18 处、`serve` 2 处、`thinking` 1 处）。
- **顺带并进第一批的**：删掉 AR 的实例级供应商表，供应商只剩项目 `hardesk.json` 那一处；MCP 登记和 AR 配置从实例级挪进项目；九类关系从 `hardesk.json` 挪到项目里自己的文件，和 `agents/`、`workflows/` 并列。
- **术语表要改的**：「MCP 全局设置＝Hardesk 实例统一管理」改成项目级；「Agent 卡」「Agent 节点」两条并成一条 Agent 定义，节点那条只剩流程接线；新增记忆库。
- **后行的**：默认工作区项目当模板源（Q28 的 B）；供应商模板（Q22）；HR 角色模板。

## 附：读过的页面（25）

开始使用：[概述](https://docs.bigmodel.cn/cn/managed-agents/overview)

定义 Agent：[定义 Agent](https://docs.bigmodel.cn/cn/managed-agents/agent-setup) · [工具](https://docs.bigmodel.cn/cn/managed-agents/tools) · [连接 MCP](https://docs.bigmodel.cn/cn/managed-agents/mcp) · [MCP 内网隧道](https://docs.bigmodel.cn/cn/managed-agents/mcp-tunnels) · [工具权限](https://docs.bigmodel.cn/cn/managed-agents/permission-policies) · [Agent Skills](https://docs.bigmodel.cn/cn/managed-agents/skills) · [Multi Agent](https://docs.bigmodel.cn/cn/managed-agents/multiagent)

配置运行环境：[配置运行环境](https://docs.bigmodel.cn/cn/managed-agents/cloud-environment) · [自部署沙箱](https://docs.bigmodel.cn/cn/managed-agents/self-hosted)

运行会话：[创建会话](https://docs.bigmodel.cn/cn/managed-agents/create-session) · [管理会话](https://docs.bigmodel.cn/cn/managed-agents/session-operations) · [会话线程](https://docs.bigmodel.cn/cn/managed-agents/threads) · [事件与流式输出](https://docs.bigmodel.cn/cn/managed-agents/events) · [为任务定义验收目标](https://docs.bigmodel.cn/cn/managed-agents/outcomes) · [凭据管理](https://docs.bigmodel.cn/cn/managed-agents/vaults)

上下文与记忆：[文件](https://docs.bigmodel.cn/cn/managed-agents/files) · [记忆](https://docs.bigmodel.cn/cn/managed-agents/memory-stores) · [访问 GitHub 仓库](https://docs.bigmodel.cn/cn/managed-agents/github-repository)

评测与自动化：[评测与自迭代](https://docs.bigmodel.cn/cn/managed-agents/evaluation) · [定时任务](https://docs.bigmodel.cn/cn/managed-agents/deployments) · [Webhook 通知](https://docs.bigmodel.cn/cn/managed-agents/webhooks) · [接入聊天渠道](https://docs.bigmodel.cn/cn/managed-agents/channels)

参考：[协议版本与兼容](https://docs.bigmodel.cn/cn/managed-agents/protocol-versions) · [常见问题](https://docs.bigmodel.cn/cn/managed-agents/faq)

没读的：两篇快速入门、Z Agent Builder Skill、控制台会话调试、预装沙箱环境、API 参考、四篇最佳实践（智能客服、法律助理、Cyber 安全助理、数据分析专家）。

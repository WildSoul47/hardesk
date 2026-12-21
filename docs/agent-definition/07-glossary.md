# 名词对照与索引

> 设计定案；第 1 步（删默认厂商、资源挪进项目）已于 2026-12-20 施工，甲档（Agent 定义与版本库、节点引用的三种写法、画布「＋」加下一节点；老开发线退役）已于 2026-12-21 施工，乙、丙、丁尚未施工（2026-12-19 与用户逐项烤问定）。施工前以本套为设计前提；现状术语见根目录 [GLOSSARY.md](../../GLOSSARY.md)。
>
> 本章管两件事：Hardesk 与智谱 Managed Agents 的逐项名词对照，和全套文档名词的索引；不管名词的完整定义（在对应各章）和每个取舍的理由（见[对照文档](../zhipu-managed-agents.md)第十、十一节）。

## 一、Hardesk 与智谱逐项对照

结论四种：**相同**（词义相同）；**相同但取值或形状有别**（表中写作「结构相同」「已有等价」「自有命名」等）；**Hardesk 独有**；**不采纳**。「未施工，乙／丙／丁档」指按 [08](08-roadmap.md) 的分档排期，细节开工前另烤。智谱栏以官方文档为准（2026-12-18～19 读到的 Beta 版）。

### Agent 定义本身

| 名词 | 智谱官方文档 | Hardesk | 说明 |
|---|---|---|---|
| Agent（定义） | 有 | 相同 | 词义相同：可复用、带版本的配置 |
| Agent 定义（控制台页面名） | 有 | 相同 | 智谱控制台「Agent 运行」下的页面名，沿用 |
| id | 有，平台生成 | 相同，由人起的可读标识，就是文件名 | 稳定、引用用它；不另设 slug |
| name、description、metadata | 有 | 相同 | name 是显示名，随便改；匿名节点缺省取节点名 |
| model.id | 有 | 相同 | 开放字符串，不是哪一家的专用值 |
| model.effort（推理强度） | 有 | 相同 | 界面上原称「思考强度」 |
| model.speed | 有 | 不设 | 不单列、不设假字段；要传的模型参数归 model.params |
| model.params | 无 | Hardesk 独有 | 取超集，不按执行器裁剪；传不了只提示不拦 |
| system（系统提示词） | 有 | 相同 | 定义行为与人设 |
| harness（执行器） | 无 | Hardesk 独有 | pi／dsh（deepseek-harness） |
| mode（行为档） | 无 | Hardesk 独有 | auto｜plan｜ask｜implement，当主旋钮，工具预设跟着它走 |
| tools（工具） | 有 | 结构相同 | 三类条目同放一个数组；新节点不写＝不带工具 |
| 内置工具集 | 有，标识带日期 | 有，Hardesk 自有命名 | 不抄带日期的标识 |
| MCP 工具集、mcp_servers | 有 | tools 里一条引用 | MCP 走项目登记；保存时预检，不抄「运行时才报」 |
| 自定义工具 | 有 | 相同（未施工，丙档） | 模型发起、宿主执行 |
| enabled、permission_policy、always_allow、always_ask | 有 | 相同 | 两档自动执行／等人批准，没有中间形态 |
| skills（技能） | 有 | 相同，多一个绑定方式 | 多的是 mode；引擎注入提示词，不抄「有技能必须开内置工具」；不做技能市场 |
| 记忆挂载、记忆库（Memory Store） | 有 | 相同（未施工，丙档） | 库在项目设置里建，Agent 上配挂载；老卡记忆不迁移 |
| limits（运行上限） | 无，budget 恒为 null | Hardesk 独有 | 预算、重试；未施工，乙档 |
| version、归档 | 有 | 相同 | 配置真变了才 +1；retired 并入归档 |
| 引用写法 agent、agent_with_overrides | 有 | 相同 | 另加 Hardesk 独有的 inline（匿名内联）；提单那一刻冻结成快照 |
| multiagent（coordinator、self、advisor） | 有 | 不采纳 | 用画布连线 |

### 运行

| 名词 | 智谱官方文档 | Hardesk | 说明 |
|---|---|---|---|
| 运行环境（Environment） | 有 | 同名，首版只有「本地」 | 声明的蓝图；库归项目层，引用放流程级设置 |
| 会话（Session） | 有 | 相同 | Hardesk 的节点会话、聊天会话、建线会话都归这个定义；快照冻结与四状态未施工，乙档 |
| 事件（Events）、停止原因、打断 | 有 | 相同（未施工，乙档） | 执行级停止原因四种对齐智谱；任务级「停下等人」另保留；交付块留 |
| 线程（Thread） | 有 | 不采纳 | 会话内主线程／子线程不做 |

### 资源

| 名词 | 智谱官方文档 | Hardesk | 说明 |
|---|---|---|---|
| 凭据库（Vault） | 有 | 相同 | 钥匙用户级，配置里只有引用，只写不读；成组引用、OAuth 自动刷新、用前验证未施工，丙档 |
| 文件（Files） | 有 | 相同（未施工，丙档） | 在现有产物之上增补上传 |
| 联网搜索（web_search） | 有，内置工具集成员 | 不内置 | 要选搜索供应商，走 MCP 登记 |

### 质量与自动化

| 名词 | 智谱官方文档 | Hardesk | 说明 |
|---|---|---|---|
| 验收目标（Outcome） | 有 | 相同（未施工，丁档） | 说明＋评分标准＋修订上限＋独立评估者 |
| 评测集、评分标准、评测与自迭代 | 有 | 相同（未施工，丁档） | 在评审打分之外增补 |
| 定时任务（Deployment） | 有 | 相同（未施工，丁档） | 每次触发新建一个会话 |
| Webhook 通知 | 有 | 相同（未施工，丁档） | 33 种事件推到 HTTPS 接收端 |
| 渠道连接（Channel） | 有 | 相同（未施工，丁档） | 智谱已列飞书、企业微信、钉钉、个人微信四家 |

### 不采纳与不适用

| 名词 | 智谱官方文档 | Hardesk | 说明 |
|---|---|---|---|
| MCP 内网隧道 | 有 | 不采纳 | 本地执行用不上 |
| 自部署沙箱 | 有 | 已有等价 | 本来就在项目仓库里跑 |
| GitHub 仓库资源 | 有 | 已有等价 | 同上，不做 |
| 协议版本（zai-version、zai-beta） | 有 | 不适用 | 没有对外 API |

### Hardesk 独有

智谱官方文档里没有、Hardesk 自己的名词。连线层的见 [04](04-workflow.md)，运行侧的见 [05](05-runtime.md)，项目层的见 [06](06-project.md)。

| 名词 | 智谱官方文档 | Hardesk | 说明 |
|---|---|---|---|
| 流程 | 无 | Hardesk 独有 | 画布上的一条流程（DAG），存项目里 |
| 节点 | 无 | Hardesk 独有 | 流程上的一步：Agent 定义＋本步任务、接收、交付、出口四样接线 |
| 连线 | 无 | Hardesk 独有 | 节点之间的连接及类型；画布 DAG 保留 |
| 出口 | 无 | Hardesk 独有 | 结果交给下一步的端口；多个时由 Agent 交付时选 |
| 产物 | 无 | Hardesk 独有 | 节点交付的东西，三类，按任务、名称、版本留存 |
| 交付 | 无 | Hardesk 独有 | 节点结束一步的方式：交齐声明的产物并选出口；交付块协议 hardesk-deliver 保留 |
| 本步任务 | 无 | Hardesk 独有 | 这一步要做什么，写在节点上（instruction） |
| 接收 | 无 | Hardesk 独有 | 节点接收的上游产物清单 |
| 材料 | 无 | Hardesk 独有 | 提单时附带的东西（文本），各成一份产物；节点的 `materials` 列出它需要哪几份，缺了就停下等人。和「返工材料」不是一回事 |
| 脚本节点 | 无 | Hardesk 独有 | 运行一条登记命令的节点，有通过、失败两个出口 |
| 人工节点 | 无 | Hardesk 独有 | 停住等人签字的节点，通过／打回两个出口 |
| 闸 | 无 | Hardesk 独有 | 把关步骤：自检、复验、合并三种（拆解闸已随甲档退役） |
| 回退上限 | 无 | Hardesk 独有 | 同一出口连续退回同一节点的次数上限（缺省 3） |
| 停下等人 | 无 | Hardesk 独有 | 任务级的等人状态，九种原因，照旧保留 |
| 九类关系 | 无 | Hardesk 独有 | Agent 之间的关系（hardesk.json 的 relations 挪出），存项目根 `relations.json`；端点是库 Agent id 加 `human`、`merge` 两个特殊节点，文件不在就是没有关系（不合成默认关系） |
| AR 三支柱 | 无 | Hardesk 独有 | 每个项目自己一份（存项目自己的数据库表，过渡；第 3 步并成库里带版本的 Agent）；只带方法（职责和提示词），不带模型 |
| 任务 | 无 | Hardesk 独有 | 一条流程的一次运行，提单产生；成本从会话记到任务、再到流程、项目 |
| 任务单 | 无 | Hardesk 独有 | 提单产生的单据；提单那一刻 Agent 配置冻结成快照 |
| 进件 | 无 | Hardesk 独有 | 任务的入口（提单），也是流程的入口节点 |
| 项目 | 无 | Hardesk 独有 | 资源和配置都归项目，没有实例级；成本按项目加总 |
| 默认工作区项目 | 无 | Hardesk 独有 | 装好即在的普通项目，放不属于任何业务项目的活，成本兜底桶 |
| 模型供应商 | 无 | Hardesk 独有 | 收成一处：项目 hardesk.json（`harnesses.<harness>.providers`）；没有默认厂商，新项目空白表单自己填，不给静默兜底 |
| MCP 登记 | 无 | Hardesk 独有 | 登记制归项目层，每个项目自己的数据库表（原「MCP 全局设置」已改成项目级）；登记流程用项目级「管理」；Agent 工具区可当场登记并选中 |
| 登记命令 | 无 | Hardesk 独有 | hardesk.json 的 commands，脚本节点按名称选用 |
| 门禁 | 无 | Hardesk 独有 | hardesk.json 的 checks、sensitivePaths 等，合并闸在用 |
| 自动合并 | 无 | Hardesk 独有 | hardesk.json 的 autoMerge、maxAutoDiffChars、baseBranch |
| 项目配置 | 无 | Hardesk 独有 | hardesk.json：门禁、自动合并、登记命令等「这个项目怎么跑」的项 |

## 二、名词索引

名词在哪个章定义，只链到章文件：

| 名词 | 定义在哪一章 |
|---|---|
| 四条原则、判据三问 | [01 总览](01-overview.md) |
| Agent、Agent 定义、id、name、description、metadata、system | [02 Agent](02-agent.md) |
| version、归档、引用写法（agent、agent_with_overrides、inline） | [02](02-agent.md) |
| model（id、effort、params、speed） | [03 模型、执行器、行为档、工具、技能、记忆、上限](03-model-harness-mode-tools.md) |
| harness（执行器）、mode（行为档） | [03](03-model-harness-mode-tools.md) |
| tools、内置工具集、MCP 工具集、mcp_servers | [03](03-model-harness-mode-tools.md) |
| enabled、permission_policy、always_allow、always_ask（权限策略） | [03](03-model-harness-mode-tools.md) |
| skills（技能）、记忆挂载 | [03](03-model-harness-mode-tools.md) |
| limits（运行上限） | [03](03-model-harness-mode-tools.md) |
| 流程、节点（脚本节点、人工节点）、连线、出口、产物、接收、材料、交付、本步任务、闸、回退上限、九类关系、AR 三支柱 | [04 连线层](04-workflow.md) |
| 会话（Session）、事件（Events）、停止原因、打断、停下等人、任务、任务单、进件 | [05 运行](05-runtime.md) |
| 项目、默认工作区项目、项目配置、模型供应商、MCP 登记、登记命令、门禁、自动合并 | [06 项目层](06-project.md) |
| 凭据库（Vault）、技能库、记忆库（Memory Store）、运行环境（Environment） | [06](06-project.md) |
| 验收目标（Outcome）、评测集、评分标准、评测与自迭代、定时任务（Deployment）、Webhook 通知、渠道连接（Channel）、文件（Files）、自定义工具 | [08 分档与后续](08-roadmap.md) |
| 不采纳与不适用：multiagent、线程（Thread）、MCP 内网隧道、自部署沙箱、GitHub 仓库资源、协议版本、联网搜索 | [08](08-roadmap.md) |

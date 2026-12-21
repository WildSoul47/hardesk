# workflows/SCHEMA.md —— 工作流文件合同书（AI Agent 必读）

> 本文件是 **workflows/*.json 的写入合同**。AI 编排官/任何 Agent 生成工作流前照此校验；`PUT /api/workflow` 按同一规则验收（不过=400 人话拒收不落盘）。人也可读：这是画布的单一真相源。

## 顶层结构

```json
{
  "name": "dev",                     // 必填，工作流名（文件名=slug，如 dev.json）
  "description": "…",                // 可选，一句话说明
  "nodes":   [ … ],                  // 必填，节点数组（≥1）
  "connections": { … },              // 必填，连接表（可为空对象 {}）
  "settings": { … }                  // 可选，杂项
}
```

## 节点（nodes[] 每项）

| 字段 | 必填 | 规则 |
|---|---|---|
| `name` | ✅ | **全文档唯一**（中文可）；connections 以它为键 |
| `type` | ✅ | 必须在下方合法类型表内 |
| `typeVersion` | ✅ | 整数，当前一律 `1` |
| `position` | ✅ | `[x, y]` 两个数字；画布像素，y 向下；坐标即真相（拖拽后保存会改写） |
| `parameters` | ✅ | 对象（无参数写 `{}`）；station 挂卡用 `{"card": "<slug>"}`；多出口声明 `"outputs": ["flow:通过","reject:打回"]`（每项 `"<kind>:<中文名字>"`，见下方「出口类型」）；note 用 `content/width/height/color`；**Agent／脚本／人工节点见下方「手搭管线三类节点」** |

## 连接表（connections）

**三层嵌套**：`connections[源节点名][输出类型][输出下标] = [ {node, type, index} ]`

- 输出类型当前只有 `"main"`
- **多出口 = main 数组下标**：`"工程评审": {"main": [ [走0出口…], [走1出口…] ]}` —— 每个出口的类型由源节点 `parameters.outputs` 声明（如 `["flow:通过","reject:打回"]`，见下方「出口类型」）
- 每条 `{node, type, index}`：`node`=目标节点名（必须存在）、`type`="main"、`index`=目标入口下标（当前一律 0）
- 不写 = 不连；单出口节点只给 `[[…]]` 一层
- **出口 ≥1 必须声明 outputs**：用到下标 ≥1 的出边时，源节点 `parameters.outputs` 必须显式声明且长度盖得住最大下标（下标=语义，不声明不认）
- **一个出口最多连一根线**：引擎只走一个出口的第一根线（扇出未支持）；要分流就多声明一个出口
- **边禁指向进件**：进件是唯一入口（entryStation 恰 1 个无入边 intake），任何边指向 `hardesk.station.intake` 直接拒
- **禁自环**：源=目标的边直接拒（冲突恢复走整合工位中转，不绕自环）
- **不禁止环**：绕回前面的节点是合法写法（照 n8n）——合并闸→整合工位→合并闸 这类回路照常通过
- **合并闸出口语义锁**：`hardesk.gate.merge` 的出口 0=合并完成；若连接，只能指向 `hardesk.station.done`，不会再启动 Agent。出口 ≥1=冲突恢复边，**必须指向 `hardesk.station.integrator`**（整合工位产出冲突判定书；意图打架升级人审，不静默并集）

## 出口类型（边的类型 ≡ 源出口的类型）

`parameters.outputs` 每项写成 `"<kind>:<中文名字>"`（名字可省）。**边上不另加类型字段**——一根连线是什么类型，只看它从源节点的哪个出口出来。

| kind | 名称 | 现在能用吗 | 规则 |
|---|---|---|---|
| `flow` | 传递 | ✅ | 通用。未声明 outputs 的节点，出口 0 恒为传递 |
| `reject` | 驳回 | ✅ | 老开发线只许是 `reviewer` / `designer` 的**出口 1**（引擎按下标 1 走驳回，声明必须与之一致）；Agent／脚本／人工节点上可以出现（Agent 由交付时选出口，脚本固定「通过／失败」，人工固定「通过／打回」）；且必须真的往回走——沿非驳回的边，目标要能走回源 |
| `approve` | 审批 | ✅ | 只能指向 `hardesk.gate.decompose`（人审闸）或 `hardesk.human` |
| `trigger` | 触发 | ✅ | 只属于进件，**免声明**；进件不得声明 outputs |
| `escalate` | 上抛 | ⛔ 引擎还没接线 | 声明了直接拒，等后续批次放开 |
| `delegate` | 拆解 | ⛔ 引擎还没接线 | 同上 |

- 旧的裸标签（`pass`、`design_reject`、`conflict`）**不再接受**，校验器会报错并教你怎么写（`"pass"` → `"flow:通过"`；`"conflict"` → `"flow:冲突恢复"`）。`"reject"` 单独写等于没起名字的驳回类型，合法。
- 画布上放行什么、引擎就认什么（照 n8n：连得出来的线都得能跑）。

## 合法类型表

| type | 含义 | 渲染 |
|---|---|---|
| `hardesk.station.intake` | 进件口 | 工位卡（无卡可挂） |
| `hardesk.station.pm` / `planner` / `scout` / `implementer` / `reviewer` / `designer` / `integrator` | 工位（可挂军团卡） | 工位卡+挂卡徽章 |
| `hardesk.station.done` / `escalated` | 完成/毙单退回 | 工位卡（终点语义） |
| `hardesk.gate.decompose` / `selfcheck` / `rerun` / `merge` | 闸（decompose 人审闸；selfcheck/rerun 执行闸；merge 合并闸） | 闸形卡（橙/灰） |
| `hardesk.human` | 人工（真正停住，等人签字；没接进流程时不执行） | 人形节点 |
| `hardesk.station.agent` | **Agent 节点**（一个节点一个独立的 Agent，手搭流程用） | 工位卡 |
| `hardesk.gate.script` | **脚本节点**（跑一条项目登记的命令，通过／失败出口） | 闸形卡 |
| `hardesk.note.sticky` | 便签（注释，永不参与连接/执行） | 彩色便签 |

## 手搭管线三类节点（2026-12-04）

手搭的流程用这三种节点，加进件和完成就能搭。老开发线的专用节点（规划／施工／评审等）照旧可用，新流程不用它们。

**Agent 节点**（`hardesk.station.agent`）——节点站一个 Agent（2026-12-21 按 Agent 定义规格改写）：模型、提示词、技能、MCP、运行上限都归 Agent 定义，不再平铺在节点上。`parameters.agent` 写「这个位置站谁」，三种写法之一；「这次要做什么」仍写在节点上：

```jsonc
{
  "name": "内核", "type": "hardesk.station.agent", "typeVersion": 1, "position": [820, 0],
  "parameters": {
    "agent": {                                      // ①内联：本节点自带一份完整定义，匿名、不进库、没有版本
      "type": "inline",
      "name": "内核工程师",                          // 可省：显示名，缺省取节点名
      "model": { "id": "gpt-6.2-sol", "effort": "low" }, // 模型（须已在模型设置里绑定供应商）；effort 可省：思考强度，须是该模型声明的档位，省略＝执行器缺省
      "harness": "pi",                              // 执行器：pi | dsh
      "mode": "implement",                          // 行为档：auto|implement 读写、plan|ask 只读——同时是内置工具预设的主旋钮
      "tools": [{ "type": "builtin" }],             // 带 {"type":"builtin"}＝带上内置工具集（预设由行为档推出，configs 只在要改缺省时写）；[]＝不带工具；可再含 {"type":"mcp","server":"audit"}（项目登记的 MCP id）
      "system": "你是 Linux 内核工程师……",           // 可省：这个 Agent 自己的设定
      "skills": [{ "id": "Linux 驱动" }],            // 可省：技能库里的 id；version 省略＝跟随最新，mode 省略＝钉住
      "limits": { "maxCredits": 200000, "maxRetries": 2 } // 可省：运行上限——一次调用的用量上限（credits，与「使用统计」同口径）与可重试失败的自动重试次数
    },
    "instruction": "在 kernel/ 下完成驱动适配",      // 本步要做的事（必填）
    "receives": ["启动验收规格"],                    // 要接收的上游产物名（须有别的节点声明）
    "delivers": [                                   // 必须交付的产物（至少一项；名称全流程唯一）
      { "name": "内核接口说明", "kind": "doc" },     // doc 文档｜file 仓库文件引用｜log 命令输出
      { "name": "内核改动", "kind": "file" }
    ],
    "outputs": ["flow:通过", "reject:打回"]         // 出口；只有一个时可不声明（缺省一个传递出口）
  }
}
```

引用库里的 Agent 用另两种写法（换掉上面的 `agent` 对象，其余参数照旧）：

```jsonc
"agent": { "type": "agent", "id": "kernel-engineer" }              // ②引用：库里 agents/<id>.json 的一份；version 省略＝跟随最新
"agent": { "type": "agent_with_overrides", "id": "kernel-engineer", "system": "本节点换掉的设定" }
                                                                   // ③引用并覆盖：写出来的字段整体替换（不是深合并），没写的跟随库里那份；只作用于本节点
```

Agent 的最后一条消息必须是一个交付块，流程才会往下走：

    ```hardesk-deliver
    {"outlet": "通过", "summary": "一句话", "artifacts": [{"name": "内核接口说明", "content": "正文"}, {"name": "内核改动", "files": ["kernel/x.c"]}]}
    ```

- 交不齐（缺产物、出口名不对、文件路径不存在）自动提醒一次；还没有就停下等人。需要人决定时改输出 `{"ask": "问题"}`，同样停下等人。
- 行为档是 auto／implement 且带了内置工具集（`{"type":"builtin"}`）的节点完成后引擎替它提交改动，并自动多交一份「本步改动（<节点名>）」（`diff` 类，下游可以选它）。plan／ask 的只读、不带工具集的不交；引用库里的 Agent 能不能写按库里那份算（保存时的项目级检查会纠正下游对接）。
- 沿驳回出口被退回的节点，自动收到对方的失败日志或人工意见，不用在 `receives` 里选。
- 引用的 Agent 必须在库里且未归档（钉了 `version` 还须有那一版）：运行时解析不到，任务停下等人（`flow_broken`，原因「<节点>」的 Agent 用不了）。内联的定义不合规格同样拦在保存前（模型、执行器、行为档缺一不可）。
- MCP 与内置工具集现在可以并存保存；运行现状是带了内置工具时 MCP 不挂上，事件里留一条 `node_result` 说明。不带工具的节点照旧挂得上。
- `limits` 是这个 Agent 单次运行的保险丝，两项都可省。`maxCredits`：一次调用的用量上限，单位与「使用统计」同口径（Pi 直连 1 token＝1 credit）——跑的过程中累计，一到就终止，任务停下等人，原因里写明已用多少、上限多少；重试的每一次各算各的。`maxRetries`：执行器没跑完时自动重跑的最多次数，省略＝不自动重试；只对重试有用的失败生效（超时、模型调用失败、输出无法解析），预算耗尽、配置错误、Key 被拒或余额不足一次都不重试；次数用完报「重试耗尽」并停下等人。军团卡上同一项写在 `props.limits`，库里那份写在 `agents/<id>.json` 的 `limits`。

**脚本节点**（`hardesk.gate.script`）：`{"command": "内核构建检查", "outputs": ["flow:通过", "reject:失败"]}`。`command` 是项目登记的命令名（`hardesk.json` 的 `commands`：`[{ "name", "command", "cwd?" }]`）；运行后自动交付日志「<节点名> 日志」（可用 `logName` 改名），失败时日志随驳回带给对方。

**人工节点**（`hardesk.human`）：`{"outputs": ["flow:通过", "reject:打回"], "views": ["启动验收规格"], "noteName": "验收意见"}`。任务到这里真正停住；项目审批人在任务台点通过或打回（打回必填意见），意见作为产物沿打回出口带给对方。`views` 是签收时在任务台里显示的产物。

**三类节点共用的规则**：

- 产物交接强制显式：`receives`／`views` 只能选别的节点声明过的名称；不带内置工具集的 Agent 不能接收 `file` 类产物（内联的合同层就拦，引用库里的按库里那份在保存时的项目级检查拦）。要接收的产物没人交时，任务停下等人。
- 回退上限：同一个出口连续退回同一个节点达到 `settings.loopCap`（缺省 3）次，任务停下等人；任何人工决定之后重新计数。
- 人工决定之后点「继续」：停在 Agent／脚本等节点上的任务留在原节点，说明作为《人工说明》交给它；老开发线的任务照旧回施工节点。
- **出口不许悬空**（2026-12-04 浏览器验收后补）：接进流程的节点，声明的每个出口都要连出去——脚本、人工的两个出口必连，Agent 的每个出口必连。以前只在校验里放行，任务跑到那一步才停下报「出口没有连到任何节点」。
- **Agent 按出口名选路**：多个出口时 Agent 在交付块里写出口的名字；没起名的出口按类型取缺省名（传递＝「完成」、驳回＝「打回」）。所以 Agent 节点的出口名不能重复，重名的后一个永远选不到（校验会拦）。
- **流程里有合并闸时**：合并后复验跑项目登记的门禁命令（`hardesk.json` 的 `checks`）。没登记就取 `package.json` 里真有的 `typecheck`／`test`；不是 Node 项目的仓（没有 `package.json`）不跑，显式写 `"checks": []` 也不跑。以前缺省硬套 `pnpm typecheck` + `pnpm test`，非 Node 仓库的流程永远合不进主干。

## 校验清单（后端逐条执行）

1. JSON 可解析；顶层 `name/nodes/connections` 必填
2. nodes ≥1；每节点五字段齐全；`type` 在表内；`position` 恰两数字
3. **name 全局唯一**（重复=拒）
4. **连接引用完整**：connections 的每个源键、每个目标 `node` 都必须是存在的节点 name
5. 输出下标 ≥0；连续性不强制（空位=该出口未接）；**出口 ≥1 必须 parameters.outputs 声明且长度盖住下标**
6. note.sticky 不得出现在 connections 两端；**边禁指向进件；禁自环；合并闸出口 ≥1 必须指整合工位**
7. **出口类型**：`outputs` 每项须是 `"<kind>:<中文名字>"` 且 kind 在放行范围；驳回只许是评审/设计评审的出口 1，或出现在 Agent/脚本/人工节点上，且必须走得回源；审批只能指向拆解闸或人审节点；进件不得声明 outputs；**一个出口最多一个目标**
8. **手搭管线三类节点**（见上节）：Agent 节点须有本步任务、`parameters.agent`（内联／引用／引用并覆盖三种写法之一；内联须选模型、执行器、行为档）、至少一项交付物，旧的平铺字段（`modelRef`/`thinking`/`harness`/`systemPrompt`/`skills`/`mcps`/`access`/`limits`）不再接受；**交付物名称全流程唯一**；`receives`／`views` 引用的名称必须有别的节点声明（不带内置工具集的 Agent 不能收文件类）；脚本节点须选命令并声明「通过／失败」两个出口；人工节点接进流程后须声明「通过／打回」两个出口；**Agent 节点的出口名不能重复；接进流程的节点出口不许悬空**（没接进流程的节点不管）

校验**一次报全部问题**（不是遇到第一个就停）。每条都是「路径＋人话」，以 `nodes[k]（名字）…` 或 `connections["源"].main[i][j]…` 开头。

## 完整样例（可通过校验的最小骨架）

```json
{ "name": "demo", "nodes": [
    { "name": "进件", "type": "hardesk.station.intake", "typeVersion": 1, "position": [0,0], "parameters": {} },
    { "name": "施工", "type": "hardesk.station.implementer", "typeVersion": 1, "position": [240,0], "parameters": { "card": "implementer" } },
    { "name": "便签", "type": "hardesk.note.sticky", "typeVersion": 1, "position": [0,200], "parameters": { "content": "最小骨架", "width": 200, "height": 100, "color": 1 } } ],
  "connections": { "进件": { "main": [ [ { "node": "施工", "type": "main", "index": 0 } ] ] } } }
```

## 已入库工作流（workflows/ 清单）

| 文件 | 线别 | 管线 |
|---|---|---|
| `dev.json` | 开发线（缺省） | 全闸主线：进件→侦察→PM→拆解闸→规划→施工→自检→工程评审→设计评审→复验→合并→完成；合并闸 main[1]=冲突恢复→整合工位→回合并闸重合 |
| `copy.json` | 内容线·已入库 | 文案/文档/SEO 轻管线：无设计闸、无拆解闸，PM 直审直进——进件→侦察→PM 初审→规划→撰稿→自检→编审（reject 回撰稿）→复验→合并→完成 |

PM 按 issue 内容判定路由（文档/文案/改稿类选 copy；代码类选 dev）；清单与文件对账以 `GET /api/workflows` 为准。

## 读入口与写入口

> **两条通道，同一份逻辑**（2026-12-19 REST 收口）：下面四条（读文档、列清单、保存、只校验）是 REST 上留下的**文件合同**，给人与 Agent 直接读写文件用；页面与 tRPC 客户端走同名的 tRPC procedure（`workflow` / `workflows` / `putWorkflow` / `validateWorkflow`）。两个面的入参 schema 与处理逻辑是同一份（`backend/workflow-files.ts`），校验结果与人话逐字相同——tRPC 面的状态码落在 `error.data.httpStatus`，`errors` 在 `error.data.errors`，未就绪的原因在 `error.data.reason`。其余数据面（看板、任务动作、设置……）只有 tRPC 一条通道。

`GET /api/workflow[?name=<文件名>]`（缺省 dev）→ 校验读取，返回整份文档，另附两项联表派生、**不随文档保存**的数据：节点上的 `resolvedCard`（挂卡信息）与顶层的 `edgeKinds`——每个节点的出口类型表，形如 `{ "工程评审": { "0": { "kind": "flow", "label": "通过" }, "1": { "kind": "reject", "label": "打回" } } }`，未声明的节点给默认出口（进件=`trigger`，其余=`flow`）。前端只读这张表，不自己解析 outputs。多项目模式下路径带项目命名空间：`/api/p/<项目名>/workflow`。

**不合法的文件也要能打开来修**（2026-12-04 浏览器验收后补）：文件过不了校验、但「画得出来」（JSON 对象、节点成形、连线没有悬空引用）时，`GET` 照样返回 200——文档补上缺省的坐标与参数，另附 `issues`（全部问题的逐条人话＋路径）；`GET /api/workflows` 也把它列出来并标 `broken: true`。画布据此把问题标在节点上，改好再 `PUT`。画不出来的文件照旧 400、不进清单。坏流程不能提单（引擎不认），PM 选线的那份清单也不含它。

`PUT /api/workflow`（body=完整文档）→ 校验 → 原子落盘到请求指定的目标文件（文件名=doc.name，Slice 3a 起多管线按名落盘，缺省 dev）。校验失败=400 `{ error: 全部人话连成一串, errors: [逐条人话+路径] }`，文件不动。

**新建流程的门槛**（2026-12-09；2026-12-20 起按项目判；`PUT /api/workflow`、tRPC `putWorkflow` 与 tRPC `arCreate` 新建建线会话同源）：目标文件还不存在=新建，先判本项目里的 AR 三支柱是否就绪（每个项目自己一份，存项目自己的数据库表，每根支柱各用自己的模型，逐根验证通过才启用，见 tRPC `arConfig`）。未就绪=409 `{ error, code: 'ar_not_ready', reason: 'ar_not_ready', problems }`（`code` 是旧名，`reason` 与 tRPC 的 `error.data.reason` 同名），指出哪根支柱缺什么，文件不动。这道门槛只管新建：已有流程的查看、编辑、运行不受影响，已有草稿也照常能保存、确认和开放。

`POST /api/workflow/validate`（body=完整文档）→ **只校验不落盘**：通过 200 `{ok:true}`，不通过 400 `{ error, errors }`（与 PUT 同一套校验、同款回包）。画布即时校验与 Agent 起草管线「先验后写」共用——一次拿到全部问题，改一轮就能过。

**保存时的项目级检查**（2026-12-04；`PUT /api/workflow` 与 tRPC `putWorkflow` 落盘前的最后一道，即时校验不跑）：Agent 节点的模型必须已绑定唯一供应商、技能必须存在、MCP 必须已在项目自己的登记表里登记并启用；脚本节点的命令必须已在 `hardesk.json` 的 `commands` 里登记。不过=400，同款 `errors`。

**任务的进出处**（2026-12-04；2026-12-19 起只有 tRPC）：`fileTask` 可带 `workflow` 点名走哪条流程（缺省=老开发线，由 PM 分流或走 dev）；`signoff`（`{id, action: approve|reject, note?}`，审批权）给停在人工节点上的任务签收；`artifacts`（`{id}`）列产物（不带正文），`artifact`（`{id}`）取正文。指定了流程的任务，流程文件缺失或不合法时停下等人，不回退老开发线。

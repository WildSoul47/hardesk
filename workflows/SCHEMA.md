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
- **多出口 = main 数组下标**：`"评审": {"main": [ [走0出口…], [走1出口…] ]}` —— 每个出口的类型由源节点 `parameters.outputs` 声明（如 `["flow:通过","reject:打回"]`，见下方「出口类型」）
- 每条 `{node, type, index}`：`node`=目标节点名（必须存在）、`type`="main"、`index`=目标入口下标（当前一律 0）
- 不写 = 不连；单出口节点只给 `[[…]]` 一层
- **出口 ≥1 必须声明 outputs**：用到下标 ≥1 的出边时，源节点 `parameters.outputs` 必须显式声明且长度盖得住最大下标（下标=语义，不声明不认）
- **一个出口最多连一根线**：引擎只走一个出口的第一根线（扇出未支持）；要分流就多声明一个出口
- **边禁指向进件**：进件是唯一入口（entryStation 恰 1 个无入边 intake），任何边指向 `hardesk.station.intake` 直接拒
- **禁自环**：源=目标的边直接拒
- **不禁止环**：绕回前面的节点是合法写法（照 n8n）——合并闸→收尾节点→完成 这类回路照常通过
- **合并闸出口与终点解耦**（2026-12-21）：`hardesk.gate.merge` 的出口 0 指向哪就走到哪——指向 `done` 就收官（终态 merged）；指向别的节点（如知识沉淀 Agent）就保持 merged 状态把剩余节点跑完，走到 done 才结束。出口 ≥1=冲突恢复边，指向哪就交给哪个节点（通常是消化合并冲突的 Agent 节点；冲突材料落在 `merge_conflict` 事件里）

## 出口类型（边的类型 ≡ 源出口的类型）

`parameters.outputs` 每项写成 `"<kind>:<中文名字>"`（名字可省）。**边上不另加类型字段**——一根连线是什么类型，只看它从源节点的哪个出口出来。

| kind | 名称 | 现在能用吗 | 规则 |
|---|---|---|---|
| `flow` | 传递 | ✅ | 通用。未声明 outputs 的节点，出口 0 恒为传递 |
| `reject` | 驳回 | ✅ | 只许出现在 Agent／脚本／人工节点上（Agent 由交付时选出口，脚本固定「通过／失败」，人工固定「通过／打回」）；且必须真的往回走——沿非驳回的边，目标要能走回源 |
| `approve` | 审批 | ✅ | 只能指向 `hardesk.human`（签字只发生在人工节点） |
| `trigger` | 触发 | ✅ | 只属于进件，**免声明**；进件不得声明 outputs |
| `escalate` | 上抛 | ⛔ 引擎还没接线 | 声明了直接拒，等后续批次放开 |
| `delegate` | 拆解 | ⛔ 引擎还没接线 | 同上 |

- 旧的裸标签（`pass`、`design_reject`、`conflict`）**不再接受**，校验器会报错并教你怎么写（`"pass"` → `"flow:通过"`；`"conflict"` → `"flow:冲突恢复"`）。`"reject"` 单独写等于没起名字的驳回类型，合法。
- 画布上放行什么、引擎就认什么（照 n8n：连得出来的线都得能跑）。

## 合法类型表

| type | 含义 | 渲染 |
|---|---|---|
| `hardesk.station.intake` | 进件口 | 工位卡 |
| `hardesk.station.done` | 完成（不经合并的终点） | 工位卡（终点语义） |
| `hardesk.station.escalated` | 升级位（等人处置；「继续」沿它的传递出口走） | 工位卡（终点语义） |
| `hardesk.gate.selfcheck` / `rerun` / `merge` | 闸（selfcheck 自检、rerun 复跑——各 2 次失败帽；merge 合并闸） | 闸形卡 |
> 2026-12-21 老开发线退役：`hardesk.station.pm` / `planner` / `scout` / `implementer` / `reviewer` / `designer` / `integrator` 与 `hardesk.gate.decompose` **不再是合法类型**，声明了直接拒。通用流程=进件 + Agent／脚本／人工节点 + 闸（自检/复跑/合并）+ 完成。
| `hardesk.human` | 人工（真正停住，等人签字；没接进流程时不执行） | 人形节点 |
| `hardesk.station.agent` | **Agent 节点**（一个节点一个独立的 Agent，手搭流程用） | 工位卡 |
| `hardesk.gate.script` | **脚本节点**（跑一条项目登记的命令，通过／失败出口） | 闸形卡 |
| `hardesk.gate.outcome` | **验收目标闸**（独立评估者对照工作区文件逐项检查任务带的验收目标；通过／打回出口，2026-12-22 丁档） | 闸形卡 |
| `hardesk.note.sticky` | 便签（注释，永不参与连接/执行） | 彩色便签 |

## 手搭管线三类节点（2026-12-04）

手搭的流程用这三种节点，加进件和完成就能搭（老开发线的专用节点已退役，见类型表）。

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

**验收目标闸**（`hardesk.gate.outcome`，2026-12-22 丁档）：`{"outputs": ["flow:通过", "reject:打回"]}`（两个出口必连：通过往下游走，打回连到要返工的执行节点）。节点本身不带配置——验收目标在**提单时**给：`description`（交付要求，≤4000 字）、`rubric`（评分标准，≤8000 字）、`max_iterations`（修订上限，1–20，缺省 3，计数单位是评估次数）、评估者（库里一份未归档的 Agent，提单时选；可钉版本，缺省跟随最新——提单那一刻连定义整份冻结进任务，之后改库、归档都不影响）。流程里没有这一闸时提单带验收目标会被 400 拦下（「验收目标无处检查」）。

任务走到这里：评估者以**强制只读**（行为档钉成 ask，只带读类内置工具）对照工作区里的实际文件逐项检查评分标准，交一份《验收结论（<节点名>）》（doc，正文是一个 JSON 对象：`{"verdict":"satisfied|needs_revision","summary":"…","checks":[{"item","passed","evidence"}],"gaps":["缺什么、在哪个文件、要求是什么"]}`）。每评一次是一个节点会话：目标经 `user.define_outcome` 事件下发（平台代发、插入即算已处理），进度走 `span.outcome_evaluation_start/end` 事件；评估档案落 `outcome_evaluations`（tRPC `outcomeGet` 可查，含那份《验收结论》的产物 id）。路由按结论定：达标走通过出口；有缺口且额度没用完走打回出口，《验收结论》作为返工材料带给执行节点；额度用完仍未达标停下等人（停因 `outcome_unmet`，最后一行结论改记 `max_iterations_reached`，已有文件保留人工处置——点「继续」＝再评一次）；评估没跑成（执行器失败、提问、交不齐、结论解析不出）或被人打断也停下等人（停因 `outcome_failed`，结论记 `failed`／`interrupted`，**不占额度**，点「继续」后这一闸重跑、第几次不变）。任务没带验收目标时走到这里直接通过（评估者都不会被叫起）。

**三类节点共用的规则**：

- 产物交接强制显式：`receives`／`views` 只能选别的节点声明过的名称；不带内置工具集的 Agent 不能接收 `file` 类产物（内联的合同层就拦，引用库里的按库里那份在保存时的项目级检查拦）。要接收的产物没人交时，任务停下等人。
- 回退上限：同一个出口连续退回同一个节点达到 `settings.loopCap`（缺省 3）次，任务停下等人；任何人工决定之后重新计数。
- 人工决定之后点「继续」：停在通用节点上的任务留在原节点，说明作为《人工说明》交给它；闸留在原地重跑；升级位沿传递出口走。
- **出口不许悬空**（2026-12-04 浏览器验收后补）：接进流程的节点，声明的每个出口都要连出去——脚本、人工的两个出口必连，Agent 的每个出口必连。以前只在校验里放行，任务跑到那一步才停下报「出口没有连到任何节点」。
- **Agent 按出口名选路**：多个出口时 Agent 在交付块里写出口的名字；没起名的出口按类型取缺省名（传递＝「完成」、驳回＝「打回」）。所以 Agent 节点的出口名不能重复，重名的后一个永远选不到（校验会拦）。
- **流程里有合并闸时**：合并后复验跑项目登记的门禁命令（`hardesk.json` 的 `checks`）。没登记就取 `package.json` 里真有的 `typecheck`／`test`；不是 Node 项目的仓（没有 `package.json`）不跑，显式写 `"checks": []` 也不跑。以前缺省硬套 `pnpm typecheck` + `pnpm test`，非 Node 仓库的流程永远合不进主干。

## 校验清单（后端逐条执行）

1. JSON 可解析；顶层 `name/nodes/connections` 必填
2. nodes ≥1；每节点五字段齐全；`type` 在表内；`position` 恰两数字
3. **name 全局唯一**（重复=拒）
4. **连接引用完整**：connections 的每个源键、每个目标 `node` 都必须是存在的节点 name
5. 输出下标 ≥0；连续性不强制（空位=该出口未接）；**出口 ≥1 必须 parameters.outputs 声明且长度盖住下标**
6. note.sticky 不得出现在 connections 两端；**边禁指向进件；禁自环**
7. **出口类型**：`outputs` 每项须是 `"<kind>:<中文名字>"` 且 kind 在放行范围；驳回只许出现在 Agent/脚本/人工节点上，且必须走得回源；审批只能指向人工节点；进件不得声明 outputs；**一个出口最多一个目标**
8. **手搭管线三类节点**（见上节）：Agent 节点须有本步任务、`parameters.agent`（内联／引用／引用并覆盖三种写法之一；内联须选模型、执行器、行为档）、至少一项交付物，旧的平铺字段（`modelRef`/`thinking`/`harness`/`systemPrompt`/`skills`/`mcps`/`access`/`limits`）不再接受，早期平铺的 `maxCredits`/`maxRetries` 同样拦下（运行时只读 Agent 定义上的 `limits`，写在节点参数上不生效）；**交付物名称全流程唯一**；`receives`／`views` 引用的名称必须有别的节点声明（不带内置工具集的 Agent 不能收文件类）；脚本节点须选命令并声明「通过／失败」两个出口；人工节点接进流程后须声明「通过／打回」两个出口；**Agent 节点的出口名不能重复；接进流程的节点出口不许悬空**（没接进流程的节点不管）

校验**一次报全部问题**（不是遇到第一个就停）。每条都是「路径＋人话」，以 `nodes[k]（名字）…` 或 `connections["源"].main[i][j]…` 开头。

## 完整样例（可通过校验的最小骨架）

```json
{ "name": "demo", "nodes": [
    { "name": "进件", "type": "hardesk.station.intake", "typeVersion": 1, "position": [0,0], "parameters": {} },
    { "name": "施工", "type": "hardesk.station.agent", "typeVersion": 1, "position": [240,0],
      "parameters": { "agent": { "type": "inline", "model": { "id": "<项目供应商里的模型>" }, "harness": "pi", "mode": "implement", "tools": [{ "type": "builtin" }] },
        "instruction": "做这一步", "delivers": [{ "name": "成果", "kind": "doc" }] } },
    { "name": "便签", "type": "hardesk.note.sticky", "typeVersion": 1, "position": [0,200], "parameters": { "content": "最小骨架", "width": 200, "height": 100, "color": 1 } } ],
  "connections": { "进件": { "main": [ [ { "node": "施工", "type": "main", "index": 0 } ] ] } }
}
```

## 已入库工作流（workflows/ 清单）

清单以 `GET /api/workflows` 为准（`workflows/` 目录里有什么就列什么；提单必须点名清单里的一条，缺省 dev 的旧路径已退役）。

## 读入口与写入口

> **两条通道，同一份逻辑**（2026-12-19 REST 收口）：下面四条（读文档、列清单、保存、只校验）是 REST 上留下的**文件合同**，给人与 Agent 直接读写文件用；页面与 tRPC 客户端走同名的 tRPC procedure（`workflow` / `workflows` / `putWorkflow` / `validateWorkflow`）。两个面的入参 schema 与处理逻辑是同一份（`backend/workflow-files.ts`），校验结果与人话逐字相同——tRPC 面的状态码落在 `error.data.httpStatus`，`errors` 在 `error.data.errors`，未就绪的原因在 `error.data.reason`。其余数据面（看板、任务动作、设置……）只有 tRPC 一条通道。

`GET /api/workflow?name=<文件名>` → 校验读取，返回整份文档，另附**不随文档保存**的派生数据：顶层的 `edgeKinds`——每个节点的出口类型表，形如 `{ "评审": { "0": { "kind": "flow", "label": "通过" }, "1": { "kind": "reject", "label": "打回" } } }`，未声明的节点给默认出口（进件=`trigger`，其余=`flow`）。前端只读这张表，不自己解析 outputs。多项目模式下路径带项目命名空间：`/api/p/<项目名>/workflow`。

**不合法的文件也要能打开来修**（2026-12-04 浏览器验收后补）：文件过不了校验、但「画得出来」（JSON 对象、节点成形、连线没有悬空引用）时，`GET` 照样返回 200——文档补上缺省的坐标与参数，另附 `issues`（全部问题的逐条人话＋路径）；`GET /api/workflows` 也把它列出来并标 `broken: true`。画布据此把问题标在节点上，改好再 `PUT`。画不出来的文件照旧 400、不进清单。坏流程不能提单（引擎不认），PM 选线的那份清单也不含它。

`PUT /api/workflow`（body=完整文档）→ 校验 → 原子落盘到请求指定的目标文件（文件名=doc.name，Slice 3a 起多管线按名落盘，缺省 dev）。校验失败=400 `{ error: 全部人话连成一串, errors: [逐条人话+路径] }`，文件不动。

**新建流程的门槛**（2026-12-09；2026-12-20 起按项目判；`PUT /api/workflow`、tRPC `putWorkflow` 与 tRPC `arCreate` 新建建线会话同源）：目标文件还不存在=新建，先判本项目里的 AR 三支柱是否就绪（每个项目自己一份，存项目自己的数据库表，每根支柱各用自己的模型，逐根验证通过才启用，见 tRPC `arConfig`）。未就绪=409 `{ error, code: 'ar_not_ready', reason: 'ar_not_ready', problems }`（`code` 是旧名，`reason` 与 tRPC 的 `error.data.reason` 同名），指出哪根支柱缺什么，文件不动。这道门槛只管新建：已有流程的查看、编辑、运行不受影响，已有草稿也照常能保存、确认和开放。

`POST /api/workflow/validate`（body=完整文档）→ **只校验不落盘**：通过 200 `{ok:true}`，不通过 400 `{ error, errors }`（与 PUT 同一套校验、同款回包）。画布即时校验与 Agent 起草管线「先验后写」共用——一次拿到全部问题，改一轮就能过。

**保存时的项目级检查**（2026-12-04；`PUT /api/workflow` 与 tRPC `putWorkflow` 落盘前的最后一道，即时校验不跑）：Agent 节点的模型必须已绑定唯一供应商、技能必须存在、MCP 必须已在项目自己的登记表里登记并启用；脚本节点的命令必须已在 `hardesk.json` 的 `commands` 里登记。不过=400，同款 `errors`。

**任务的进出处**（2026-12-19 起只有 tRPC；2026-12-21 流程必选）：`fileTask` **必带 `workflow`** 点名走哪条流程（清单里的一个文件名；没有缺省线）；`signoff`（`{id, action: approve|reject, note?}`，审批权）给停在人工节点上的任务签收；`artifacts`（`{id}`）列产物（不带正文），`artifact`（`{id}`）取正文。任务点名的流程文件缺失或不合法时停下等人（`flow_broken`），不悄悄改道。

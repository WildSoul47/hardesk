# 09 走一遍

> 状态：**设计定案；第 1 步（删默认厂商、资源挪进项目）已于 2026-12-20 施工，甲档（Agent 定义与版本库、节点引用的三种写法、画布「＋」加下一节点；老开发线退役）已于 2026-12-21 施工；乙、丙、丁尚未施工**（2026-12-19 与用户逐项烤问定）。施工前以本套为设计前提；现状术语见根目录 [`GLOSSARY.md`](../../GLOSSARY.md)。
>
> 本章用一条小流程把前面的名词串起来，是**设计层面的完整示例**——每步写「做什么 → 文件长什么样 → 保存时会校验什么」。界面上的点击步骤等产品做出来后补；字段含义不在这里展开，各步指回对应的章。

## 场景

一条三步内容线：**进件 → 撰稿 → 编审 → 人工签收 → 完成**；编审和人工签收的打回出口都回到撰稿。要配的东西：模型供应商（Hardesk 独有）、一条技能、一条记忆库（未施工，丙档）、一份入库的撰稿 Agent、一个内联的编审 Agent、一条流程文件。流程、节点、出口、产物这些连线层（Hardesk 独有）的名词，下文不再逐个标注。

## 第 0 步：项目里有什么

一切资源和配置都归项目，一个仓库一个项目（[06](06-project.md)）。建好项目，仓库里是这几样：

```text
内容项目/
├─ agents/
│  └─ writer.json      ← 第 3 步：入库的撰稿 Agent（agents/<id>.json，id＝文件名）
├─ workflows/
│  └─ content.json     ← 第 4 步：流程文件。文件是真相：画布画的就是它
├─ SKILLS/
│  └─ 写作规范/
│     └─ SKILL.md      ← 第 2 步：技能，一个技能一个文件夹
├─ relations.json      ← 九类关系的组织面文件，与 agents/、workflows/ 并列（已随第 1 步落地；文件不在就是没有关系，不合成默认关系）
└─ hardesk.json        ← 项目配置：供应商、登记命令、门禁、自动合并策略
```

`hardesk.json` 的相关片段（登记命令与门禁是 Hardesk 独有的项目配置，[06](06-project.md)）：

```jsonc
{
  // 模型供应商（Hardesk 独有）：项目里只此一处，写在 harnesses.<harness>.providers
  //（AR 实例级那份已删，默认厂商也没有）。
  "providers": [
    { "name": "智谱开放平台", "baseURL": "https://open.bigmodel.cn/api/paas/v4",
      "models": ["glm-5.4", "glm-5.3-flash"], "apiKeyEnv": "ZHIPU_API_KEY" }  // 钥匙引用＝用户级保险箱，无原文
  ],
  "commands":  [ { "name": "字数下限检查", "command": "node scripts/word-count.js" } ],  // 登记命令，脚本节点按名选用
  "checks":    [ "node scripts/word-count.js" ],   // 门禁命令：合并闸用的命令串（这条线没有合并闸，项目配置先备着）
  "autoMerge": true                         // 自动合并策略；敏感路径、改动上限、基准分支也在这，见 06 章
}
```

推理强度（effort，界面上原称思考强度）的档位也随模型在供应商里声明，沿用现在的做法（[03](03-model-harness-mode-tools.md)）。

## 第 1 步：配模型供应商

**做什么**：项目设置里给项目填一张空白表单——名字、API 地址、模型列表、钥匙引用。没有默认厂商：新项目从空白表单自己填，一个供应商都没配时界面明确提示去配，不给静默兜底（[06](06-project.md)）。

**保存时会校验什么**：同一个模型名只能绑一个供应商——之后任何 Agent 的 `model.id` 都要能落到某供应商模型列表里的唯一一项，否则过不了（[03](03-model-harness-mode-tools.md)）。

## 第 2 步：准备技能和记忆库

**技能**：写 `SKILLS/写作规范/SKILL.md`，头部两行（引用时 `id` 用文件夹名，[03](03-model-harness-mode-tools.md)）：

```text
---
name: 写作规范
description: 内容线的行文、结构与事实核查规范。
---
```

技能由引擎注入提示词，不要求「有技能必须开内置工具」（[03](03-model-harness-mode-tools.md)）。

**记忆库**（Memory Store）：在项目设置里建一条「内容线风格」。未施工，丙档；建好后 Agent 上配挂载——挂哪些、只读还是可写（[03](03-model-harness-mode-tools.md)、[06](06-project.md)）。第 3 步的撰稿 Agent 会挂它可写。

## 第 3 步：存一份 Agent

**做什么**：把撰稿位「存为 Agent」：起名字、带版本，落成项目根 `agents/writer.json`（[02](02-agent.md)：入库给身份和版本，别的节点就能引用它）。

**文件长什么样**——十三个字段齐全：

```jsonc
{
  "id": "writer",                                    // ＝文件名 agents/writer.json，引用用它
  "name": "撰稿",
  "description": "内容线的撰稿位：按任务单与材料成稿。",
  "metadata": { },

  "model":   { "id": "glm-5.4", "effort": "low", "params": { } },  // 推理强度 low，档位由供应商声明
  "harness": "pi",                                   // 执行器（Hardesk 独有）
  "mode":    "implement",                            // 行为档（Hardesk 独有）：可改工具预设

  "tools":   [ { "type": "builtin" } ],              // 预设由 mode 推出；要改缺省才细写
  "system":  "你是内容线的撰稿位：读任务单与材料，按写作规范成稿……",
  "skills":  [ { "id": "写作规范", "mode": "pinned" } ],           // 钉住＝正文全文进系统提示词
  "memory":  [ { "store": "内容线风格", "access": "read_write" } ], // 未施工，丙档

  "limits":  { },                                    // 预算、重试，未施工，乙档
  "version": 1
}
```

字段含义不解释：身份、版本与生命周期见 [02](02-agent.md)，七堆细则见 [03](03-model-harness-mode-tools.md)。

**保存时会校验什么**：`model.id` 能绑到供应商模型列表的唯一一项；`version` 从 1 起，内容真变了才 +1（[02](02-agent.md)）。

## 第 4 步：画流程

**做什么**：画布上搭 `workflows/content.json`：进件、撰稿、编审、人工签收、完成五个节点，两根打回线都回撰稿。

**文件长什么样**：

```jsonc
{
  "name": "content",
  "description": "三步内容线：撰稿 → 编审 → 人工签收；两处打回都回撰稿。",
  "nodes": [
    { "name": "进件", "type": "hardesk.station.intake", "typeVersion": 1, "position": [0, 0], "parameters": {} },
    { "name": "撰稿", "type": "hardesk.station.agent", "typeVersion": 1, "position": [240, 0],
      "parameters": {
        "agent":       { "type": "agent", "id": "writer" },           // 引用库里的 writer；不写 version＝跟随最新
        "instruction": "读任务单与材料，按《写作规范》成稿",             // 本步任务（Hardesk 独有）：这次做什么
        "receives":    [ "任务单" ],                                   // 任务一创建就自带的产物，由进件交付，第一环就能收
        "materials":   [ "选题 brief" ],                              // 需要的提单材料；提单时没附就停在「输入缺失」
        "delivers":    [ { "name": "初稿", "kind": "doc" } ],
        "outputs":     [ "flow:通过" ]                                 // 第一环不声明打回，见下方说明
      } },

    { "name": "编审", "type": "hardesk.station.agent", "typeVersion": 1, "position": [480, 0],
      "parameters": {
        "agent": {                                                    // 内联匿名 Agent：Hardesk 独有的第三种写法
          "type": "inline", "name": "编审",
          "model":   { "id": "glm-5.4", "effort": "high", "params": {} },
          "harness": "pi",
          "mode":    "plan",                                          // 只出方案：只读工具预设
          "tools":   [ { "type": "builtin" } ],
          "system":  "你是内容线的编审：对照验收标准与写作规范逐条审稿……",
          "skills":  [ { "id": "写作规范" } ]
        },
        "instruction": "按验收标准逐条审初稿，写评审意见",
        "receives":    [ "初稿" ],                                    // 只能选别的节点声明过的产物名
        "delivers":    [ { "name": "评审意见", "kind": "doc" } ],
        "outputs":     [ "flow:通过", "reject:打回" ]                  // 多出口：交付块里写出口名选路
      } },

    { "name": "人工签收", "type": "hardesk.human", "typeVersion": 1, "position": [720, 0],
      "parameters": {
        "outputs": [ "flow:通过", "reject:打回" ],                     // 接进流程的人工节点：两出口必声明必连
        "views":   [ "初稿", "评审意见" ]                              // 签收时在任务台里显示的产物
      } },

    { "name": "完成", "type": "hardesk.station.done", "typeVersion": 1, "position": [960, 0], "parameters": {} }
  ],
  "connections": {
    "进件":     { "main": [ [ { "node": "撰稿", "type": "main", "index": 0 } ] ] },
    "撰稿":     { "main": [ [ { "node": "编审", "type": "main", "index": 0 } ] ] },
    "编审":     { "main": [ [ { "node": "人工签收", "type": "main", "index": 0 } ],      // main[0]＝出口「通过」
                            [ { "node": "撰稿", "type": "main", "index": 0 } ] ] },  // main[1]＝出口「打回」
    "人工签收": { "main": [ [ { "node": "完成", "type": "main", "index": 0 } ],
                            [ { "node": "撰稿", "type": "main", "index": 0 } ] ] }
  },
  "settings": { "environment": "本地", "loopCap": 3 }   // 环境引用写在流程设置（首版只有「本地」，键名待核）；loopCap 缺省 3
}
```

两点说明：① 撰稿只声明一个出口——打回出口必须真的往回走，而撰稿前面只有进件、任何边都不许指回进件，第一环的打回没有合法去处；要改稿由编审或人工签收的打回送回来。② 节点 `parameters` 里的 `agent` 写法已随甲档实现（内联、引用、引用并覆盖三种写法见 [02](02-agent.md)）；现行合同 [`../../workflows/SCHEMA.md`](../../workflows/SCHEMA.md) 已按本套改写，旧的平铺字段（`modelRef`／`thinking`）不再接受。

**保存时会校验什么**（照 [`../../workflows/SCHEMA.md`](../../workflows/SCHEMA.md)，过不了不落盘）：

1. 每个节点五字段齐全（`name`／`type`／`typeVersion`／`position`／`parameters`），`name` 全文档唯一。
2. 连线表里的源节点名、目标节点名都得存在；边禁指向进件、禁自环。
3. Agent 节点须有本步任务、Agent、至少一项交付物；交付物名称全流程唯一（「初稿」「评审意见」不重名）。
4. 接进流程的节点，声明的每个出口都要连出去（编审和人工签收的「通过」「打回」各有去处）；驳回必须真的往回走——沿非驳回的边，目标要能走回源。
5. `receives`／`views` 只能选别的节点声明过的产物名；`materials` 自由填提单材料的名称，提单时没附就停在「输入缺失」；出口名不能重复。
6. 项目级检查：撰稿引用的 `glm-5.4` 要能绑到供应商的唯一一项，技能「写作规范」要在技能库里。

## 第 5 步：提单

**做什么**：任务单只有三样——标题（「12 月刊：Agent 术语速查」）、验收标准（文字口径）、走 content 这条流程（提单必须点名流程，没有缺省线）；另附一份材料《选题 brief》。提单产生任务（Task，Hardesk 独有）（[05](05-runtime.md)）；材料每份各成一份产物（[04](04-workflow.md)）。

**提单那一刻冻结了什么**（未施工，乙档）：两个节点的 Agent 配置解析并冻结成快照——撰稿解析到 `writer` 当时的最新版（第 1 版），编审的内联定义原样照抄。之后改 `agents/writer.json` 不影响这个在跑的任务，只影响以后提的单（[02](02-agent.md)、[05](05-runtime.md)）。

## 第 6 步：跑起来（设计示意；会话状态、事件、快照均未施工，乙档）

任务沿连线依次激活节点。每个 Agent 节点被激活一次就是一个**会话（Session）**；人工节点不产生 Agent 会话（[05](05-runtime.md)）。这一遍编审只打回一次，没碰到回退上限（同一个出口连续退回同一个节点缺省 3 次，[04](04-workflow.md)）。

| 第几步 | 谁在跑 | 是会话的事还是任务的事 | 留下什么 |
|---|---|---|---|
| 1 撰稿·第一次激活 | `writer` 的节点会话 | 会话的事：跑模型循环、写稿、交付 | 初稿（第 1 版）；事件历史与用量记在这条会话上 |
| 2 编审·第一次 | 编审内联 Agent 的会话 | 会话的事：交付块里选了「打回」；沿打回线退回撰稿是任务的事 | 评审意见（第 1 版）；返工材料自动带回撰稿，不用在接收清单里选 |
| 3 撰稿·第二次激活 | 再开一条会话，用的还是提单时冻结的快照 | 会话的事 | 初稿（第 2 版，同名产物版本 +1） |
| 4 编审·第二次 | 编审的第二条会话 | 会话的事：这次选「通过」 | 评审意见（第 2 版） |
| 5 人工签收 | 没有会话在跑 | 任务的事：任务停在「人工签收」，项目审批人在任务台点通过或打回（打回必填意见，意见作为产物带给撰稿） | 签收记录；点打回则意见沿打回线回撰稿 |
| 6 完成 | 引擎沿连线走到完成节点 | 任务的事 | 任务完成 |

撰稿第一条会话的事件序列（事件名以 [05](05-runtime.md) 为准）：

| 顺序 | 事件 | 这一步发生什么 |
|---|---|---|
| 1 | `session.status_running` | 进入执行 |
| 2 | `user.message` | 首条＝本步任务＋收到的任务单和材料 |
| 3 | `agent.thinking` | 思考过程 |
| 4 | `agent.tool_use` → `agent.tool_result` | 内置工具的调用与结果（读材料、写稿） |
| 5 | `agent.message` | 最后一条带交付块：出口「通过」＋一句话摘要＋初稿正文 |
| 6 | `session.status_idle` | 回到空闲，停止原因 `end_turn`（只出现在这条事件里） |

空闲不等于任务成功：`end_turn` 只说明这轮停了；任务往下走，是因为交付块交齐了产物并选了出口（[04](04-workflow.md)）。

## 第 7 步：看开销

- 每个会话记自己的用量：会话累计用量由 `session.usage` 事件推送、也可从会话详情读；单次模型请求的用量在 `span.model_request_end`（[05](05-runtime.md)）。
- 逐级汇总：会话 → 任务 → 流程 → 项目。这个任务的开销＝它名下 4 条会话相加；content 这条流程、整个项目同理往上加（[05](05-runtime.md)）。
- 数一数：这一遍一共 4 条会话——撰稿两次、编审两次；人工签收不经会话，不产生用量。

## 常见错法

| 错法 | 实际规则 | 在哪 |
|---|---|---|
| 节点没写工具却以为会有 | 新 Agent 不写 `tools` 就是不带工具，内置工具不会自动启用；要带就写 `{ "type": "builtin" }`，预设跟行为档走 | [03](03-model-harness-mode-tools.md) |
| 引用了已归档的 Agent | 归档后新会话不能引用：节点标红、提单被拦；已在跑的会话继续跑 | [02](02-agent.md) |
| 接收了没人交付的产物 | `receives`／`views` 只能选别的节点声明过的产物名；要收的没人交，任务停下等人 | [04](04-workflow.md) |
| 声明的出口没连出去 | 出口不许悬空。撰稿要是多声明一个「打回」，它前面只有进件、边又禁指回进件，这个出口没有合法去处，保存过不了 | [04](04-workflow.md)、[SCHEMA](../../workflows/SCHEMA.md) |
| 出口名重复 | 多个出口靠交付块里的出口名选路，重名的后一个永远选不到，校验直接拦 | [SCHEMA](../../workflows/SCHEMA.md) |
| 把「跑完」当「交付」 | 交齐声明的全部产物并在交付块里选了出口才叫交付；跑完不算，交不齐停下等人 | [04](04-workflow.md) |

这一遍出现的名词 → 定义在哪：

| 名词 | 章 |
|---|---|
| 会话（Session）、事件（Events）、停止原因、用量、快照冻结、任务（Hardesk 独有）、提单 | [05 运行](05-runtime.md) |
| Agent 十三个字段、版本、引用三种写法、归档 | [02 Agent](02-agent.md) |
| 执行器、行为档、工具、技能、记忆挂载、推理强度 | [03 细则](03-model-harness-mode-tools.md) |
| 流程、节点、本步任务、出口、连线 | [04 连线层](04-workflow.md) |
| 产物、交付、接收、材料、返工材料、交付块、人工节点、回退上限 | [04 连线层](04-workflow.md) |
| 模型供应商、技能库、记忆库、登记命令、门禁 | [06 项目层](06-project.md) |

---

总入口见 [README](README.md)；名词逐项对照与索引见 [07](07-glossary.md)；未施工内容的分档见 [08](08-roadmap.md)。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/logo-dark.svg">
    <img src="docs/images/logo.svg" width="201" alt="hardesk">
  </picture>
</p>
<h1 align="center">hardesk</h1>
<p align="center"><b>给每个 issue 一支真干活的军团。</b></p>

<p align="center">
  <a href="https://hardesk.com/zh-cn/"><b>官网</b></a> •
  <a href="https://hardesk.com/docs/"><b>文档</b></a> •
  <a href="https://github.com/WildSoul47/hardesk/issues"><b>Issues</b></a> •
  <a href="./README.md">English</a>
</p>

<img src="docs/images/flow-canvas.png" alt="工作流画布上的一条管线，从进件到完成" width="100%">

[hardesk](https://hardesk.com/zh-cn/) 是一个自托管的开源 Agent 执行引擎：任务从内置看板进来，你在画布上画的流程调度 Agent、脚本、人工节点与自检／合并／验收目标闸，完成真实的 git 改动。

> hardesk 还是早期 Alpha，迭代很快。建议和问题欢迎提 [Issues](https://github.com/WildSoul47/hardesk/issues)。

## 快速上手（Docker Compose）

这是面向本机可信环境的早期公开 Alpha。请只运行你信任的仓库和工作流：引擎会运行项目命令和 Agent 工具，worktree 不是安全沙箱。在源码仓的根目录用 Docker Compose v2 执行下列命令，命名卷里会初始化一个新样例项目，不需要其他仓库。

首次部署只生成一次独立的数据库密码，并保留本地 `.env`。密码须适合放入 URL（下面生成纯十六进制）。不要提交 `.env`，也不要在复用数据库卷时重新生成。如果已有 `.env`，只增改这一变量，不要覆盖文件；已有部署请先看升级说明。

```bash
# 仅在 .env 不存在时执行一次（需要 Node.js；也可用 openssl rand -hex 32 生成）。
node -e 'require("node:fs").writeFileSync(".env", "HARDESK_DB_PASSWORD=" + require("node:crypto").randomBytes(32).toString("hex") + "\n", {flag:"wx", mode:0o600})'
docker compose -p hardesk -f docker/deploy.yml build engine
docker compose -p hardesk -f docker/deploy.yml up -d --wait engine-pg
docker compose -p hardesk -f docker/deploy.yml run --rm --no-deps engine \
  sh -ec 'mkdir /workspace/main; cp -R /engine/examples/first-workflow/. /workspace/main/; git -C /workspace/main init -b master; git -C /workspace/main add workflows; git -C /workspace/main commit -m "Add first workflow"'
docker compose -p hardesk -f docker/deploy.yml run --rm --no-deps engine \
  node --import tsx backend/cli.ts auth bootstrap --repo /workspace/main
docker compose -p hardesk -f docker/deploy.yml up -d engine
```

样例初始化和交互创建管理员只做一次。请保持同一个 Compose 项目名：数据库、目标仓和凭据都保存在它的命名卷里。`docker compose -p hardesk -f docker/deploy.yml down` 会停掉整套服务但不删数据；除非你想清空，否则不要加 `-v`。

打开 `http://localhost:4319` 登录，在项目设置里配置模型供应商：名字、API 地址、模型列表和你自己的 API Key。产品不内置任何厂商——没配供应商时，产品会明确提示去项目设置里配。到「工作流画布」打开 `hello`，把 Agent 节点的模型换成你已配置的模型并保存（`glm-5.3-flash` 只是示例）。在「聊天」选择 `hello` 提单，验收标准填「交付一份简短的 Markdown 问候文档」，然后在「看板」打开已完成任务查看 `Greeting` 产物。它不会写项目仓或对外发布。

新建流程前，先给项目配好 AR 三支柱：从项目设置里已配置的供应商为三根支柱（ARBP、CoE、SSC）各选一个模型，然后点「验证并启用」。三根都通过后才能新建流程。

- **说出目标。** 三根支柱依次向你提问，在同一张草图画布上一起搭出一条管线：ARBP 先搭业务流程，CoE 补 Agent 和交接，SSC 核对这个实例真正能跑的条件。你回答问题、确认设计，再把流程开放给任务使用。
- **手动搭建。** 从只有「进件 → 完成」的空流程开始，在画布上加节点。

AR 辅助建线在本版是实验功能。

也可改用自己的可信 Git 仓：把初始化样例的命令替换成在一次性容器内执行 `git clone <你的项目仓地址> /workspace/main`。目标仓须已有提交；使用非 `master` 分支时，请先在目标仓 `hardesk.json` 中设置 `baseBranch`。

工作台与执行循环一起启动。如果工作台还能打开但执行循环异常退出，先看 `docker compose -p hardesk -f docker/deploy.yml logs engine`，处理原因后重启 `engine`。镜像自带 Git 和 Agent 执行器，目标项目的检查命令可能需要额外工具。工作台端口只绑定本机，这份 Compose 配置不发布 PostgreSQL 端口。不要把此 Alpha 暴露给公网或不可信的任务提交者。

**升级已有数据库：** 先停止所有旧版 Hardesk 工作台与 Worker，备份 PostgreSQL 和命名卷。新版本首次启动时会收紧并轮换可确认归属的旧项目登录凭据，不会删除项目 schema。PostgreSQL 只在初始化数据卷时读取 `POSTGRES_PASSWORD`；仅修改 `.env` 不会轮换现有管理员口令。请在引擎停机时经受信任的 PostgreSQL 管理流程轮换口令、关闭旧连接，再把对应的 URL 安全口令写入 `.env` 的 `HARDESK_DB_PASSWORD`。重建引擎容器即可，不要删除数据库卷。

<details>
<summary>在本机运行工作台和引擎</summary>

在源码仓的根目录下，需要 Node 24、pnpm 和运行中的 PostgreSQL（地址与本地默认值不同时设置 `HARDESK_DATABASE_URL`）：

```bash
pnpm install
pnpm --dir frontend install
pnpm --dir frontend build
pnpm hardesk auth bootstrap --repo <你的 git 仓路径>  # 首个管理员，每个实例一次
pnpm hardesk start --web --repo <你的 git 仓路径> --interval 10000
```

打开 `start` 打印的地址。在项目设置里添加 Pi 兼容供应商（名字、API 地址、模型列表、Key），测试连接；新项目空白起步，没有预置供应商，Agent 库也是空的，模型的 ID 在工作流的 Agent 节点上选。从「聊天」提单，在「看板」跟进；检查通过后，项目审批人可以签字。从「成员」邀请一位同事，用另一个账号体验审批。目标仓须在配置的基线分支上有提交，并有能跑的项目检查（默认：`master`、`pnpm typecheck` 和 `pnpm test`）。`Ctrl+C` 会同时停掉工作台和它的执行循环；只跑 `serve` 则只提供工作台。
</details>

## 功能

- **管线原生，不是聊天原生。** 工作流是一个 n8n 同构的 JSON 文件，节点加连线：它是单一真相源，可以在画布上改，Agent 也能写。
- **每个节点就是一个 Agent。** Agent 节点自带模型、提示词和技能；脚本节点运行项目登记过的一条命令；人工节点让任务停下，等人签字。
- **显式交接。** 节点之间传递有名的产物。缺了必须的产物，任务会停下并点名缺哪一份，不会瞎猜。
- **和 AR 一起设计管线（实验功能）。** 说出目标、回答问题，ARBP、CoE、SSC 在同一张画布上一起搭出一条管线。你随时可以手动调整。
- **真仓真合并。** 每个任务有自己的 worktree；合并用 `--no-ff`，可评审、可回退。
- **人审闸，而非人盯梢。** 自检与合并闸、签字、熔断开关。流程为决定而停，不为等指令而停。
- **内置成本台账。** 按 Agent、按模型记录 token 和 credit，每次合并花了多少一目了然。
- **本地账号。** 邀请成员，按项目授予签字权，审批人接触不到系统设置和供应商凭据。账号存在你自己的 Postgres 里，没有外部身份提供商。
- **会话与事件。** 每次 Agent 运行都是一条会话，事件逐条落库、可回放；任务台实时显示这一步的会话，可以中途追加指令，也可以打断。（看板 → 任务 → 「这一步的会话」；聊天页同样跑在会话上。）
- **记忆库。** 每个项目的持久记忆是纯 markdown 文件夹，逐文件留不可变版本、可脱敏；Agent 按只读／可写挂载。（设置 → 记忆库。）
- **凭据组与用前验证。** MCP 凭据收在保险箱的命名凭据组里；引用了 MCP 的节点开跑前先验证凭据与连通，OAuth 到期自动刷新。（设置 → 凭据组／MCP 服务器。）
- **真文件。** 提单可附加文件，只读挂进任务工作区；Agent 交付的 file 类产物由平台编目、可下载。（提单 → 「附加文件」。）
- **自定义工具。** Agent 需要宿主跑一段什么时，它在交付块里发请求；你执行后在任务台回传结果，节点带着结果重跑。（任务台 → 「回传工具结果」。）
- **验收目标。** 提单可带交付要求、评分标准、修订上限和评估者；独立只读评估者对照工作区逐项检查，有缺口自动打回重做。（提单 → 「验收目标」；流程里要有验收目标闸。）
- **评测与自迭代。** 建评测集，在钉版 Agent 上起运行，对比两次运行看退化与修复，自迭代改系统提示词——人确认才应用。（Agent 页 → 「评测」。）
- **定时任务。** 把 Agent 绑上 cron 与初始指令；也可以点名一条流程，每次触发自动提一单。（设置 → 定时任务。）
- **Webhook 通知。** 任务、会话、Agent、定时任务、记忆库的变化按 Standard Webhooks 签名推到你的 HTTPS 接收服务。（设置 → Webhook 通知。）
- **渠道连接。** 把钉版 Agent 接进聊天渠道——通用 HTTP、飞书、企业微信、钉钉；会话按聊天范围隔离。（设置 → 渠道连接。）

## 截图

<img src="docs/images/board.png" alt="看板上有进行中、等待中和已合并的任务" width="100%">

*截图是带演示数据的工作台。*

## 架构

```
┌─ frontend/  React 19 · TanStack Router/Query · tRPC 类型端到端 · shadcn (Base UI) · Tailwind v4
├─ backend/   Hono · tRPC 数据面 + REST 仅 7 条（认证、文件合同）· Zod
│   ├─ engine DAG 执行器 · 状态机 · 闸 · worktree · 合并/回退
│   ├─ intake 本地看板 + CLI 任务（不依赖特定 tracker）
│   ├─ auth   Better Auth 本地账号、邀请、项目级签字
│   └─ db     PostgreSQL，一项目一 schema（drizzle + 原生 SQL，按角色限定权限）
├─ workflows/ n8n 同构的 JSON 管线（Agent 可写的单一真相源）
└─ SKILLS/    Anthropic 格式的技能库（固定 / 自动 / 停用）
```

- **技术栈**：TypeScript · Hono · tRPC · PostgreSQL + Drizzle · React 19 · Vite · Tailwind v4 · shadcn/ui (Base UI) · @xyflow/react
- **不绑定供应商**：供应商注册表就是普通配置（地址、模型，外加一个指向仓外所存 Key 的引用），任何 OpenAI 或 Anthropic 兼容的接口都能用。

[GLOSSARY.md](./GLOSSARY.md) 定义产品术语；[workflows/SCHEMA.md](./workflows/SCHEMA.md) 是工作流文件的合同。

## 文档（英文）

- [快速上手](https://hardesk.com/docs/)
- [概念](https://hardesk.com/docs/concepts/)
- [自托管](https://hardesk.com/docs/self-host/)
- [架构](https://hardesk.com/docs/architecture/)
- [常见问题](https://hardesk.com/docs/faq/)

## 状态

早期 Alpha，目前主要由一个人在用。邀请和项目级审批还没有在完整的团队部署里验证过。请只在可信的机器上运行可信的仓库。

## Issue

所有活都从 Issue 进：没有 Issue，就没有活。

- **提。** 维护者用 *Task for Hardesk* 模板：说清要做什么，并写下**硬的验收标准**——可验证、带命令、划边界。任何人都可以用 bug 报告模板；维护者会把确认的报告转成任务。
- **标签。** 只有带 `hardesk` 标签的 Issue 才会被接。标签就是放行，只有维护者能加；没贴标签的 Issue 不会启动任何事。
- **跑。** 进件 Agent 每 15 分钟查一轮，把带标签的 Issue 提成任务，并在 Issue 下留言写任务号。标签跟着状态走：`hardesk-filed`、`hardesk-merged`、`hardesk-failed`、`hardesk-needs-acceptance`。
- **关。** 合并提交带 `Closes <owner>/<repo>#<n>`，改动推到默认分支时 GitHub 自己关掉 Issue。不会自动推送。
- **再来一次。** 想让一个 Issue 重跑，把它的状态标签摘掉，下一轮会重新提单。

## 参与

发现的 bug 和不顺手的地方请提 [Issues](https://github.com/WildSoul47/hardesk/issues)，也欢迎提 PR。

## 许可证

[AGPL-3.0](./LICENSE)

# hardesk — An Agent Execution Engine

**Give every issue a legion that actually ships.**

hardesk is an open-source, self-hosted agent execution engine. Tasks come in through its own board and CLI, and a pipeline of LLM agents plans, implements, reviews and merges real work in your git repositories — with human gates exactly where you want them. Identity is local to the deployment (accounts, invitations, per-project approval); no external tracker or SaaS is required.

```
Issue (board/CLI) ──▶ PM (triage & decompose) ──▶ Planner ──▶ Implementer (git worktree, TDD)
                                                       │
                     human sign-off ◀── Reviewer ◀── three quality gates (self / review / rerun)
```

## Why hardesk

- **Pipeline-native, not chat-native.** A DAG of agent stations (n8n-style JSON workflow = single source of truth, agent-writable) instead of an endless chat loop.
- **Real git, real merges.** Every task gets its own worktree; merges land with `--no-ff`, reviewable and revertable.
- **Human gates, not human babysitting.** Decompose drafts, sign-off merges, kill-switches — the legion pauses for decisions, not for instructions.
- **Per-agent harness & model.** Each agent card picks its own runtime (e.g. [pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) for agentic coding, [dsh](https://www.npmjs.com/package/@deepseek-ai/dsh) for single-shot writing) and model.
- **Cost telemetry built-in.** Per-station × per-model token & credit ledger — you see exactly what every merge cost.
- **Local accounts.** Invite members and grant sign-off per project, without giving approvers access to system settings or provider credentials. Accounts live in your own Postgres — there is no external identity provider.

## Quickstart (Docker)

This is an early public Alpha for a trusted, local deployment. Run only repositories and workflows you trust: the engine runs project commands and agent tools, and worktrees are not security sandboxes. Use Docker with Compose v2 from the checkout's `hardesk/` directory. The commands below create a fresh example project inside the workspace volume; they require no other repository.

On a fresh deployment, generate a unique database password once and keep the local `.env` file. The password must be URL-safe (the example generates hex). Do not commit the file or regenerate it while reusing the database volume. If an `.env` already exists, add or set the variable there without overwriting the file. For existing deployments, see the upgrade note below.

```bash
# Once, only if .env is absent (requires Node.js; alternatively use openssl rand -hex 32).
node -e 'require("node:fs").writeFileSync(".env", "HARDESK_DB_PASSWORD=" + require("node:crypto").randomBytes(32).toString("hex") + "\n", {flag:"wx", mode:0o600})'
docker compose -p hardesk -f docker/deploy.yml build engine
docker compose -p hardesk -f docker/deploy.yml up -d --wait engine-pg
docker compose -p hardesk -f docker/deploy.yml run --rm --no-deps engine \
  sh -ec 'mkdir /workspace/main; cp -R /engine/examples/first-workflow/. /workspace/main/; git -C /workspace/main init -b master; git -C /workspace/main add workflows; git -C /workspace/main commit -m "Add first workflow"'
docker compose -p hardesk -f docker/deploy.yml run --rm --no-deps engine \
  node --import tsx backend/cli.ts auth bootstrap --repo /workspace/main
docker compose -p hardesk -f docker/deploy.yml up -d engine
```

The example initialization and interactive administrator setup are for the first deployment only. Keep the same Compose project name: the database, repository, and credentials live in its named volumes. `docker compose -p hardesk -f docker/deploy.yml down` stops the stack without deleting them; don't add `-v` unless you intend to erase them.

Open `http://localhost:4319`, sign in, and configure a Pi-compatible provider with your own API key under **Settings → Models**. In **Workflow Canvas**, open `hello`, select your configured model in its Agent node (`glm-5.3-flash` is just the example), and save. In **Chat**, file a task on `hello` with the acceptance criterion “Deliver a short greeting as a Markdown document”. On **Board**, open the completed task to see the `Greeting` artifact. This example does not write to the repository or publish externally. AR-assisted workflow design is experimental in this Alpha.

Before you create a new workflow, Hardesk asks you to set up the three AR pillars once for the whole instance: add an OpenAI-compatible provider for them, pick a model for each pillar, then choose **Verify and enable**. New workflows (AR-built or manual) unlock only after all three pass; existing workflows keep working in the meantime.

To use your own trusted Git repository instead, replace the sample initialization command with `git clone <your-project-url> /workspace/main` in the one-off container. The repository needs a commit; set `baseBranch` in its `hardesk.json` before cloning if it uses a branch other than `master`.

The workbench and worker start together. If the worker exits while the workbench stays up, check `docker compose -p hardesk -f docker/deploy.yml logs engine` and restart `engine` after addressing the error. Git and the agent runtimes come with the image; commands for the target project may need additional tooling. The workbench host port is loopback-only, and this Compose profile does not publish PostgreSQL. Do not expose this Alpha to the public internet or untrusted workload authors.

**Upgrading an existing database:** Stop all prior Hardesk web and worker processes before starting the new version. Back up PostgreSQL and the named volumes. On the first start, confirmed legacy project logins are restricted and rotated without dropping project schemas. PostgreSQL only reads `POSTGRES_PASSWORD` when the database volume is initialized; changing `.env` does not rotate the administrator password in an existing database. Rotate that login through your privileged PostgreSQL maintenance procedure while the engine is stopped, discard old connections, then set the matching URL-safe `HARDESK_DB_PASSWORD` in `.env`. Recreate the engine, not the database volume.

<details>
<summary>Run the workbench and engine on your machine</summary>

From `hardesk/`, with Node 24, pnpm, and PostgreSQL running (set `HARDESK_DATABASE_URL` if it differs from the local default):

```bash
pnpm install
pnpm --dir frontend install
pnpm --dir frontend build
pnpm hardesk auth bootstrap --repo <path-to-your-git-repo>  # first administrator, once per instance
pnpm hardesk start --web --repo <path-to-your-git-repo> --interval 10000
```

Use the URL printed by `start`. In **Settings → Models**, add a Pi-compatible provider, test the connection, select its model ID and save. In **Legion**, assign that Pi model to the planning, implementation and review cards. File a task from **Chat** and follow it on **Board**; a project approver can sign once the checks pass. Invite a teammate from **Members** to exercise approval under a separate account. Use a repo with a commit on its configured base branch and runnable project checks (defaults: `master`, `pnpm typecheck` and `pnpm test`). `Ctrl+C` stops the workbench and its worker; `serve` alone still only serves the workbench.
</details>

## Architecture (one screen)

```
┌─ frontend/  React 19 · TanStack Router/Query · tRPC typed end-to-end · shadcn (Base UI) · Tailwind v4
├─ backend/   Hono (42 REST routes) + tRPC (40 procedures) + Zod
│   ├─ engine DAG executor · state machine · gates · worktrees · merge/revert
│   ├─ intake local board + CLI tasks (a legacy Plane adapter is retired; the core is tracker-agnostic)
│   ├─ auth   Better Auth local accounts, invitations, and per-project sign-off
│   └─ db     PostgreSQL, one schema per project (drizzle + raw SQL, role-scoped)
├─ workflows/ n8n-shaped JSON pipelines (agent-writable single source of truth)
└─ SKILLS/    Anthropic-format skill library (pinned / auto / disabled)
```

- **Stack**: TypeScript · Hono · tRPC · PostgreSQL + Drizzle · React 19 · Vite · Tailwind v4 · shadcn/ui (Base UI) · @xyflow/react
- **No vendor lock**: provider registry is plain config (baseURL + key + models) — any OpenAI/Anthropic-compatible endpoint works.

## Status

Early Alpha, primarily exercised by a single operator. Invitations and per-project approvals have not yet been validated in a full team deployment. Report rough edges in Issues.

## Contributing / License

[AGPL-3.0](./LICENSE) · 中文说明见下。

---

# hardesk — Agent 执行引擎

**给每个 issue 一支真干活的军团。**

hardesk 是一个自托管的开源 Agent 执行引擎：任务从本地看板/CLI 进来，一队 LLM Agent 沿着 DAG 管线规划、施工、评审、合并真实的 git 改动——人只在你想要的地方设闸（拆解确认 / 签字合并 / 熔断），其余交给军团。身份是本地的（账号 + 邀请 + 项目级审批），不依赖外部 tracker。

核心特性：管线原生（n8n 同构 JSON 工作流=Agent 可写单一真相）/ 真仓真合并（每任务独立 worktree）/ 人审闸而非人盯梢 / 每卡自带 harness 与模型 / 工位×模型成本台账 / 本地账号与项目级审批。

## 快速上手（Docker Compose）

这是面向本机可信环境的早期公开 Alpha。请只运行你信任的仓库和工作流：引擎会运行项目命令和 Agent 工具，worktree 不是安全沙箱。在源码仓的 `hardesk/` 目录中用 Docker Compose v2 执行下列命令，命名卷里会初始化一个新样例项目，不需要其他仓库。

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

样例初始化和交互创建管理员只做一次。打开 `http://localhost:4319` 登录，在「设置 → 模型」配置 Pi 兼容供应商和你自己的 API Key。到「管线画布」打开 `hello`，把 Agent 节点的模型换成你已配置的模型并保存（`glm-5.3-flash` 只是示例）。在「聊天」选择 `hello` 提单，验收标准填「交付一份简短的 Markdown 问候文档」，然后在「看板」打开已完成任务查看 `Greeting` 产物。它不会写项目仓或对外发布。AR 辅助建线在本版是实验功能。

首次新建流程前，Hardesk 会让你为整个实例配置一次 AR 三支柱：给它们添加一个 OpenAI 兼容供应商、为每根支柱选模型，然后点「验证并启用」。三根都通过后才解锁新建流程（AR 建线或手动搭建）；已有流程在此期间照常可用。

也可改用自己的可信 Git 仓：把初始化样例的命令替换成在一次性容器内执行 `git clone <你的项目仓地址> /workspace/main`。目标仓须已有提交；使用非 `master` 分支时，请先在目标仓 `hardesk.json` 中设置 `baseBranch`。镜像自带 Git 和 Agent 执行器，目标项目的检查命令可能需要额外工具。

工作台与执行循环一起启动。如果工作台还能打开但执行循环异常退出，先看 `docker compose -p hardesk -f docker/deploy.yml logs engine`，处理原因后重启 `engine`。同一项目名下，数据库、目标仓和凭据保存在命名卷中；`down` 不删数据，不要误加 `-v`。工作台端口只绑定本机，这份 Compose 配置不发布 PostgreSQL 端口。不要把此 Alpha 暴露给公网或不可信的任务提交者。

**升级已有数据库：** 先停止所有旧版 Hardesk 工作台与 Worker，备份 PostgreSQL 和命名卷。新版本首次启动时会收紧并轮换可确认归属的旧项目登录凭据，不会删除项目 schema。PostgreSQL 只在初始化数据卷时读取 `POSTGRES_PASSWORD`；仅修改 `.env` 不会轮换现有管理员口令。请在引擎停机时经受信任的 PostgreSQL 管理流程轮换口令、关闭旧连接，再把对应的 URL 安全口令写入 `.env` 的 `HARDESK_DB_PASSWORD`。重建引擎容器即可，不要删除数据库卷。

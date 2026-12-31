<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/logo-dark.svg">
    <img src="docs/images/logo.svg" width="201" alt="hardesk">
  </picture>
</p>
<h1 align="center">hardesk</h1>
<p align="center"><b>Give every issue a legion that actually ships.</b></p>

<p align="center">
  <a href="https://hardesk.com/"><b>Website</b></a> •
  <a href="https://hardesk.com/docs/"><b>Docs</b></a> •
  <a href="https://github.com/WildSoul47/hardesk/issues"><b>Issues</b></a> •
  <a href="./README.zh-CN.md">简体中文</a>
</p>

<img src="docs/images/flow-canvas.png" alt="The Flow Canvas with a pipeline from intake to done" width="100%">

Meet [hardesk](https://hardesk.com/), an open-source, self-hosted agent execution engine. Tasks go in on the built-in board, and the workflow you draw on the canvas runs agents, script and human nodes, and self-check / merge / outcome gates to do real git work.

> hardesk is an early Alpha and changes often. Suggestions and bug reports are welcome in [Issues](https://github.com/WildSoul47/hardesk/issues).

## Quickstart (Docker)

This is an early public Alpha for a trusted, local deployment. Run only repositories and workflows you trust: the engine runs project commands and agent tools, and worktrees are not security sandboxes. Use Docker with Compose v2 from the root of the checkout. The commands below create a fresh example project inside the workspace volume; they require no other repository.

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

Open `http://localhost:4319`, sign in, and configure a model provider in the project settings: name, API URL, model list, and your own API key. Nothing is built in — when no provider is configured, the product says so and points you to the project settings. In **Flow Canvas**, open `hello`, select your configured model in its Agent node (`glm-5.3-flash` is just the example), and save. In **Chat**, file a task on `hello` with the acceptance criterion “Deliver a short greeting as a Markdown document”. On **Board**, open the completed task to see the `Greeting` artifact. This example does not write to the repository or publish externally.

Before you can create a new workflow, set up the AR pillars for the project: pick a model for each of the three pillars (ARBP, CoE and SSC) from a provider configured in the project settings, then choose **Verify and enable**. After all three pass, **New workflow** unlocks.

- **State a goal.** The three pillars take turns asking you questions and drafting one pipeline on a shared canvas: ARBP lays out the business flow, CoE adds agents and hand-offs, SSC checks what this instance can actually run. You answer, confirm the design and open the workflow for tasks.
- **Build manually.** Start from an empty “Intake → Done” workflow and add nodes on the canvas.

AR-assisted design is experimental in this Alpha.

To use your own trusted Git repository instead, replace the sample initialization command with `git clone <your-project-url> /workspace/main` in the one-off container. The repository needs a commit; set `baseBranch` in its `hardesk.json` before cloning if it uses a branch other than `master`.

The workbench and worker start together. If the worker exits while the workbench stays up, check `docker compose -p hardesk -f docker/deploy.yml logs engine` and restart `engine` after addressing the error. Git and the agent runtimes come with the image; commands for the target project may need additional tooling. The workbench host port is loopback-only, and this Compose profile does not publish PostgreSQL. Do not expose this Alpha to the public internet or untrusted workload authors.

**Upgrading an existing database:** Stop all prior Hardesk web and worker processes before starting the new version. Back up PostgreSQL and the named volumes. On the first start, confirmed legacy project logins are restricted and rotated without dropping project schemas. PostgreSQL only reads `POSTGRES_PASSWORD` when the database volume is initialized; changing `.env` does not rotate the administrator password in an existing database. Rotate that login through your privileged PostgreSQL maintenance procedure while the engine is stopped, discard old connections, then set the matching URL-safe `HARDESK_DB_PASSWORD` in `.env`. Recreate the engine, not the database volume.

<details>
<summary>Run the workbench and engine on your machine</summary>

From the root of the checkout, with Node 24, pnpm, and PostgreSQL running (set `HARDESK_DATABASE_URL` if it differs from the local default):

```bash
pnpm install
pnpm --dir frontend install
pnpm --dir frontend build
pnpm hardesk auth bootstrap --repo <path-to-your-git-repo>  # first administrator, once per instance
pnpm hardesk start --web --repo <path-to-your-git-repo> --interval 10000
```

Use the URL printed by `start`. In the project settings, add a Pi-compatible provider — name, API URL, model list, and key — and test the connection; a new project starts blank, with no provider and an empty agent library, so pick its model ID on your workflow's Agent nodes. File a task from **Chat** and follow it on **Board**; a project approver can sign once the checks pass. Invite a teammate from **Members** to exercise approval under a separate account. Use a repo with a commit on its configured base branch and runnable project checks (defaults: `master`, `pnpm typecheck` and `pnpm test`). `Ctrl+C` stops the workbench and its worker; `serve` alone still only serves the workbench.
</details>

## Features

- **Pipeline-native, not chat-native.** A workflow is an n8n-shaped JSON file, nodes plus connections: the single source of truth, editable on the canvas and writable by agents.
- **Every node is one agent.** An Agent node carries its own model, prompt and skills; a script node runs a command the project registered; a human node stops the task until someone signs off.
- **Explicit hand-offs.** Nodes pass named artifacts. When a required artifact is missing, the task stops and says which one, instead of guessing.
- **Design a pipeline with AR (experimental).** State the goal and answer questions; ARBP, CoE and SSC draft one pipeline together on a shared canvas. Adjust it by hand at any time.
- **Real git, real merges.** Every task gets its own worktree; merges land with `--no-ff`, reviewable and revertable.
- **Human gates, not human babysitting.** Self-check and merge gates, sign-offs, kill-switches. The workflow pauses for decisions, not for instructions.
- **Cost telemetry built-in.** A per-agent, per-model token and credit ledger shows what every merge cost.
- **Local accounts.** Invite members and grant sign-off per project, without giving approvers access to system settings or provider credentials. Accounts live in your own Postgres; there is no external identity provider.
- **Sessions and events.** Every agent run is a session with a persisted, replayable event stream; the task console shows the running step's session live, and you can steer it with mid-run instructions or interrupt it. (Board → task → "This step's session"; the chat page runs on sessions too.)
- **Memory stores.** Per-project long-term memory as plain markdown folders with immutable, redactable per-file versions; agents mount stores read-only or read-write. (Settings → Memory.)
- **Credential groups with pre-flight checks.** MCP credentials live in named groups inside the vault; nodes referencing MCP get credentials and connectivity verified before each run, with OAuth tokens refreshed automatically. (Settings → Credential groups / MCP Servers (this project).)
- **Real files.** Attach files when filing a task — they mount read-only into the task workspace — and `file` artifacts the agents deliver are cataloged and downloadable. (File a task → "Attach a file".)
- **Custom tools.** When an agent needs the host to run something, it asks in its delivery block; you run it and return the result, and the node reruns with it. (Task console → "Send tool result".)
- **Outcomes.** File a task with delivery requirements, a rubric, a revision cap and an evaluator agent; an independent read-only evaluator checks the workspace item by item and sends gaps back for another pass. (File a task → "Outcome goal"; the workflow needs an Outcome gate.)
- **Evaluation and self-improvement.** Build evaluation sets, run them against a pinned agent version, compare two runs for regressions and fixes, and iterate on the system prompt — a human confirms before anything is applied. (Agents page → "Evaluate".)
- **Scheduled tasks.** Bind an agent to a cron with initial instructions — or name a workflow, and every trigger files a task automatically. (Settings → Schedules.)
- **Webhook notifications.** Task, session, agent, schedule and memory-store changes pushed to your HTTPS endpoint, signed per Standard Webhooks. (Settings → Webhooks.)
- **Channel connections.** Connect a pinned agent to chat channels — generic HTTP, Feishu, WeCom, DingTalk; sessions are isolated per chat scope. (Settings → Channels.)

## Screenshots

<img src="docs/images/board.png" alt="The Board with tasks in progress, waiting and merged" width="100%">

*Screenshots show the workbench with demo data.*

## Architecture

```
┌─ frontend/  React 19 · TanStack Router/Query · tRPC typed end-to-end · shadcn (Base UI) · Tailwind v4
├─ backend/   Hono · tRPC data plane + 7 REST routes (auth, file contracts) · Zod
│   ├─ engine DAG executor · state machine · gates · worktrees · merge/revert
│   ├─ intake local board + CLI tasks (tracker-agnostic)
│   ├─ auth   Better Auth local accounts, invitations, and per-project sign-off
│   └─ db     PostgreSQL, one schema per project (drizzle + raw SQL, role-scoped)
├─ workflows/ n8n-shaped JSON pipelines (agent-writable single source of truth)
└─ SKILLS/    Anthropic-format skill library (pinned / auto / disabled)
```

- **Stack**: TypeScript · Hono · tRPC · PostgreSQL + Drizzle · React 19 · Vite · Tailwind v4 · shadcn/ui (Base UI) · @xyflow/react
- **No vendor lock**: the provider registry is plain config (base URL, models, and a reference to a key stored outside the repository). Any OpenAI- or Anthropic-compatible endpoint works.

[GLOSSARY.md](./GLOSSARY.md) defines the product terms; [workflows/SCHEMA.md](./workflows/SCHEMA.md) is the workflow file contract.

## Documentation

- [Quickstart](https://hardesk.com/docs/)
- [Concepts](https://hardesk.com/docs/concepts/)
- [Self-hosting](https://hardesk.com/docs/self-host/)
- [Architecture](https://hardesk.com/docs/architecture/)
- [FAQ](https://hardesk.com/docs/faq/)

## Status

Early Alpha, primarily exercised by a single operator. Invitations and per-project approvals have not yet been validated in a full team deployment. Run it on a trusted machine with trusted repositories only.

## Issues

Issues are the front door for all work on Hardesk. Nothing is worked on until it is an issue.

- **File.** Maintainers use the *Task for Hardesk* template: say what to do, and write **acceptance criteria** that are hard — verifiable, with commands, bounded. Anyone can use the bug report template; a maintainer turns confirmed reports into tasks.
- **Label.** An issue is picked up only when it carries the `hardesk` label. The label is the go signal, and only maintainers can add it; an unlabeled issue never starts anything.
- **Run.** An intake agent checks every 15 minutes, files each labeled issue as a task, and comments on the issue with the task id. Labels follow the state: `hardesk-filed`, `hardesk-merged`, `hardesk-failed`, `hardesk-needs-acceptance`.
- **Close.** The merge commit carries `Closes <owner>/<repo>#<n>`, so GitHub closes the issue when the change reaches the default branch. Nothing is pushed automatically.
- **Again.** To have another go at an issue, remove its state label; the next round files a new task.

## Contributing

Report bugs and rough edges in [Issues](https://github.com/WildSoul47/hardesk/issues); pull requests are welcome.

## License

[AGPL-3.0](./LICENSE)

---
title: "08 Roadmap: four tiers, how the new terms landed, the not-adopted list and the implementation order"
sidebar_label: 08 Roadmap
sidebar_position: 8
---

> **Status:** **Design finalized; step 1 (default vendor removed, resources moved into the project) shipped on 2026-12-20, tier A on 2026-12-21, tiers B and C on 2026-12-21, and tier D on 2026-12-22.** Everything in this chapter has landed; for click-by-click UI steps see [09](09-walkthrough.md), and for current-state terminology see the root [GLOSSARY.md](https://github.com/WildSoul47/hardesk/blob/master/GLOSSARY.md).
>
> This chapter covers four things: the four tiers (all shipped), how the terms introduced by tiers B–D landed, the not-adopted list, and the implementation order. It does not restate the details of what was finalized earlier — those live in chapters 01–07; this chapter only links to them.

## 1. The four tiers

The order below is the implementation order, top to bottom. Step 1 (removing the default vendor and moving resources into the project) shipped ahead of the tiers on 2026-12-20, tier A on 2026-12-21, tiers B and C on 2026-12-21, and tier D on 2026-12-22 — **all four tiers have shipped** (see section 4).

| Tier | What it includes | Where the details live | Status |
|---|---|---|---|
| **Tier A — The agent definition itself** | Merge into a single definition; versioned agents; per-tool switches and approval; pinned skill versions; remove the default provider; keep providers at the project level only; move MCP registration and AR configuration into the project; move the nine relationship types into the project file | [02](02-agent.md), [03](03-model-harness-mode-tools.md), [04](04-workflow.md), [06](06-project.md) | **Shipped (2026-12-21)** |
| **Tier B — The runtime protocol** | Sessions: three forms, four states; snapshots frozen the moment a task is filed; stop reasons; interrupts; appending instructions mid-run; events and the three endpoints (send events, list history, live stream); limits | [05](05-runtime.md), [03](03-model-harness-mode-tools.md) | **Shipped (2026-12-21)** |
| **Tier C — Resources** | Memory stores; credential group references (with validation before use and automatic OAuth refresh); file upload; custom tools | [06](06-project.md), [03](03-model-harness-mode-tools.md), section 2 of this chapter | **Shipped (2026-12-21)** |
| **Tier D — Quality and automation** | Outcomes; evaluation and self-improvement; scheduled runs (Deployment); webhook notifications; channels | Section 2 of this chapter | **Shipped (2026-12-22)** |

One dependency: tier D's outcome and its evaluation and self-improvement both depend on "the agent is a versioned, evaluable object", so tier A comes first and tier D after.

## 2. How the terms introduced by tiers B–D landed

The wording and meaning of the terms still follow Zhipu's Managed Agents [official documentation](https://docs.bigmodel.cn/cn/managed-agents/overview). Each entry states: what it is → key fields / key properties → how Hardesk implemented it.

### Files — tier C, shipped 2026-12-21

What it is: one resource object covering two kinds of use, **input** and **artifact**. An input is material uploaded with the task and mounted in for the agent to read; it is read-only to the agent. An artifact is a result the agent writes out, cataloged automatically by the platform, and downloadable. Both are the same object.

| | Input | Artifact |
|---|---|---|
| How it is produced | The user uploads it while filing the task; it travels with the material | The agent delivers a `file` artifact; the platform catalogs it |
| To the agent | Read-only | Writable |
| How it is retrieved | The user already holds the source file (**uploaded inputs can never be downloaded**) | Downloaded as an artifact |

Key properties and caps: a single file is capped at 500 MB, and one session can carry at most 500 files.

How Hardesk implemented it: uploads go through the REST endpoint `POST /api/files`; the task-filing form has an "Attach a file" control, and attached files are mounted into the task workspace under `inputs/` (read-only, present for the whole task, never entering the task branch); `file` artifacts the agent delivers are cataloged by the platform and downloadable in the UI; the named-artifact contract stays (chapter 04, section 6: artifacts are kept by task, name, and version). Zhipu's sandbox paths (`/mnt/session/uploads`, `/mnt/session/outputs`) are vendor-specific identifiers and are not adopted.

### Custom tool — tier C, shipped 2026-12-21

What it is: a tool where the model issues a structured call request, the host application executes it, and the result goes back into the conversation; it depends on the client being online in real time — in Hardesk the host is the task console.

How Hardesk implemented it: the agent outputs `{"custom_tool": "name", "input": {...}}` in its delivery block; the task stops for a human with "Tool result pending"; a person runs the tool and sends the result from the task console's "Send tool result" panel (or through the session event API, the `user.custom_tool_result` event); the result lands as a "Tool result · `<tool name>`" artifact, and the node reruns with it. Field definitions are in [03](03-model-harness-mode-tools.md); not repeated here.

### Outcome — tier D, shipped 2026-12-22

What it is: the delivery requirements are written out when the task is submitted, and an **independent evaluator** checks them item by item against the actual files in the workspace before delivery; if there are gaps and the revision budget is not used up, the missing items go back to the executing agent for another pass.

| Field | For whom | Content |
|---|---|---|
| `description` | The executor | Inputs, criteria, file names, delivery location (≤ 4000 characters) |
| `rubric` | The evaluator | Scoring rubric (≤ 8000 characters) |
| `max_iterations` | — | Revision cap: 1–20, default 3, counted in evaluations |
| Evaluator | The evaluator | An unarchived agent from the library, picked at filing time; it can be pinned to a version, defaulting to following the latest — the full definition is frozen into the task the moment it is filed |

There are five evaluation results (the task console's "Outcome goal" panel shows them in these words):

| Result | Meaning |
|---|---|
| Needs revision (`needs_revision`) | This evaluation found gaps and the cap is not used up: the missing items go back to the executing node along the send-back outlet, with the verdict report traveling as rework material |
| Satisfied (`satisfied`) | Meets the standard; delivery proceeds through the approve outlet |
| Attempts exhausted (`max_iterations_reached`) | The revision cap ran out without meeting the standard: the task stops for a human (hold reason "goal unmet, cap exhausted"), delivered files are kept for a human to handle; pressing Continue re-evaluates once |
| Failed (`failed`) | The evaluation itself did not complete: the task stops for a human (hold reason "evaluation failed"), **it does not count against the cap**; after fixing the cause, Continue re-evaluates |
| Interrupted (`interrupted`) | The evaluation was interrupted by a person: the task stops for a human, no cap consumed; Continue re-evaluates |

Key properties: the workflow must contain an **outcome gate** (`hardesk.gate.outcome`; its approve and send-back outlets must both be connected); the evaluator works under **enforced read-only** (mode pinned to ask, carrying only read-type built-in tools) and checks item by item against the actual files in the workspace — **it never verifies over the internet**; external baselines must be prepared in advance as readable material. Each evaluation is one node session. The outcome travels to the evaluator's session over the `user.define_outcome` event (sent by the platform), and progress travels over the `span.outcome_evaluation_*` events. Evaluation records and past verdicts are visible in the task console. A task filed without an outcome passes straight through the gate (the evaluator is never woken up).

How Hardesk implemented it: it coexists with the existing mechanisms — the acceptance-criteria text on the task sheet stays mandatory (for humans to read), and the outcome is an optional addition (for the evaluator to check item by item); the existing self-check and rerun gates are unchanged. If the workflow has no outcome gate, filing a task with an outcome is rejected ("outcome has nowhere to be checked").

### Evaluation and self-improvement — tier D, shipped 2026-12-22

What it is: a set of quality tools behind the "Evaluate" entry on the Agents page (the "Evaluation & self-iteration" panel), with four approaches:

| Approach | What it does | Effect on the agent |
|---|---|---|
| Evaluation (a run) | Runs against a fixed agent version (or an unsaved candidate / draft), an evaluation set, and scoring rules, **read-only**; each case's result = deterministic checks plus an optional AI judge; summarizes score, pass rate, and per-dimension results | Does not change the agent |
| Comparison | Puts two runs of the same evaluation set side by side: regressions (passed before → fails now) and fixes (failed before → passes now), not the average score alone; if the set or the rules changed, the test conditions changed and the server blocks the comparison | Does not change the agent |
| Self-improvement | Evaluate the baseline → analyze failed / low-scoring cases → generate candidate changes (**this version optimizes the System Prompt only**) → re-test → review regressions and fixes → **a human confirms before anything is applied** (applying = saving it as a new version of the agent) | After a confirmed apply, a new agent version exists |
| Draft | Edit the system prompt in natural language; it never enters the agent library, and can be taken to evaluation or applied | Stays out of the library; applying is what lands it |

Key fields: every entry in an evaluation set must contain `query` (sent to the agent verbatim during the run), and may optionally contain the expected answer `expectedAnswer` (the reply counts as passing only if it contains it after trimming whitespace) and the expected tool trace `expectedToolTrace` (the sequence must match exactly); scoring rules are written as checkable rules (no empty phrases like "answers accurately, high quality"), and saving a change generates a new version.

Key properties: it depends on "the agent is a versioned, evaluable object" (tier A). A before-and-after comparison must fix the evaluation set, the scoring rules, and the run resources, otherwise changes in test conditions get misread as changes in capability. The AI judge is a pinned snapshot of an agent from the library; its scoring is supporting evidence, and key cases still get a manual check. Starting runs and editing evaluation sets requires instance-admin permission.

How Hardesk implemented it: the entry point is the "Evaluate" entry on the Agents page, with five tabs — Sets, Runs, Compare, Iterate, Draft. The evaluated subject can be a library version or the candidate definition stored by a draft / candidate run. The existing review scoring and tuning loop stay in place.

### Scheduled runs (Deployment) — tier D, shipped 2026-12-22

What it is: an agent is bound to a cron schedule and initial instructions; each trigger creates a new session to run. Hardesk adds one step of its own: the schedule can also name a workflow — a trigger files a task and the engine runs it along that workflow. Every trigger leaves a run record.

| Field | Content |
|---|---|
| `name` | A name |
| `agent` | A reference to a pinned agent version — pinned when saved, so updating the agent does not affect schedules already saved |
| `schedule` | A five-field cron (minute hour day month weekday); when omitted, the schedule can only be triggered manually; adjacent triggers are at least 5 minutes apart |
| Time zone | Defaults to Asia/Shanghai |
| Initial instructions | Each trigger starts with this set of instructions |
| Workflow (Hardesk-only) | Names a workflow: a trigger files a task, and the engine runs it along that workflow |

Key properties: a schedule can be paused, resumed, and archived; triggers missed while paused are not re-run, and manual triggering stays available. Every trigger leaves a run record (how it was triggered, the session or task created, the agent version actually used, errors). The scheduler lives in the engine process on its own timer, apart from the engine tick — a guard check that runs for minutes inside the merge gate does not delay a due trigger, and a scheduled run does not hold up the engine tick. A run record marked successful only means the session or task was created — not that the business outcome was achieved. Continuity across runs relies on mounting a writable memory store.

How Hardesk implemented it: the "Schedules" section in settings. Approval-type tools and custom tools are withheld from unattended runs (anything that would stop for a human is not given). Unattended runs execute at the main repository root with the agent's own tools, and changed files in writable memory stores are versioned and committed when the run wraps up.

### Webhook notifications — tier D, shipped 2026-12-22

What it is: important changes to resources are pushed to the user's HTTPS receiving service; signatures follow Standard Webhooks (a public specification).

Key properties: notifications carry only the resource id and a summary; on receipt, query the current state by id. They may be duplicated, out of order, or lost — do not treat them as a durable change log. Incremental output travels over the session event stream ([05](05-runtime.md)), not over webhooks.

The event list is drawn from Hardesk's own resources: task filed / waiting for a human / completed / merged / abandoned, session back to idle, agent saved / archived, scheduled run triggered / finished, memory store written, and a test event.

Delivery behavior:

| Delivery | Behavior |
|---|---|
| Delivered | Any 2xx response from the receiving service counts as delivered; the response body is not read |
| Retry | At most 3 attempts per event (including the first), with gaps of roughly 5–10 seconds and then 20–40 seconds between retries |
| Timeout and backlog | At most 15 seconds of waiting per attempt; pending notifications older than 20 minutes are dropped |

How Hardesk implemented it: the "Webhooks" section in settings. Only HTTPS endpoints are accepted (loopback addresses may use http for local testing). The signing secret (`whsec_` prefix) lives in the user-level vault and is shown only once, at creation and rotation. The UI can send a test event and shows the delivery log.

### Channels — tier D, shipped 2026-12-22

What it is: an existing agent is connected to a chat channel; the user sends messages directly in the channel, and the platform creates or reuses a session and sends the final reply back to the original chat.

Key properties: a pinned agent version is used; publishing a new version does not affect channels already connected, and switching requires explicitly rebinding. Sessions are isolated by chat scope — direct chats by person, group chats by group; consecutive messages in the same scope reuse the current session. Deleting a channel does not delete existing sessions. Mid-run confirmations that need a human (approvals, custom tools, questions) are not supported — that message fails; an unattended channel needs tools that can complete on their own. Channel runs execute at the main repository root.

How Hardesk implemented it: the "Channels" section in settings, with four adapters — generic HTTP (fully testable), Feishu, WeCom, and DingTalk (signature and message-sending verified against stub servers). Personal WeChat is out of scope.

## 3. The not-adopted list

| Not adopted | Why |
|---|---|
| One-level dynamic delegation (Multi Agent) | Canvas connections already cover this and are stronger: orchestration belongs to the workflow layer, not stuffed into the agent definition |
| Threads | No execution contexts inside a session anymore; parallelism and delegation are expressed by workflow connections, and the event stream is the complete view of a session |
| Cloud sandbox environment blueprints (preinstalled packages, egress policies) | Hardesk runs in a local project repository, and the first version of the environment has only "local". If cloud or remote execution is ever built, it will be defined then, following Zhipu's shape |
| MCP intranet tunnel | Local execution can already reach the intranet; no use for it |
| Zhipu-specific identifiers (models limited to GLM, toolset identifiers carrying dates, beta request headers, sandbox paths) | All vendor-private. Hardesk's model IDs are open strings, and the built-in toolset uses its own names |
| Web search and web page reading as built-in tools | That would require picking a search provider; it goes through MCP registration instead |
| A skill marketplace | Skills are folders in the project skill library ([06](06-project.md)); maintaining them yourself is enough — no marketplace distribution needed |

## 4. The implementation order

The order (details settled with the project owner in a question-by-question review on 2026-12-19): **all six steps are done**.

1. **Remove the default vendor, and move resources into the project** — **done, 2026-12-20**. Every place that hard-coded a default vendor or default models was removed (more than the three places originally named):
   - The built-in Zhipu and DeepSeek providers in the harness registry;
   - The legacy pi runner together with its default `zai-coding-cn` (dead code, deleted outright);
   - The hard-coded models in the twelve HR role templates (the templates now carry method only — duties and prompts);
   - The automatically seeded default agent cards (a new project starts blank: no cards, no providers);
   - The engine's `glm-5.4` fallbacks for stations;
   - The zcode model map.

   When a project has no provider configured, the product says so explicitly and points to the project settings; when a model is not in any provider's model list, the error names the fix. The zcode harness was deleted along with them (unreachable dead code); harness values are `pi` / `dsh` (deepseek-harness) only, and the `harnessOverride` switch is gone. Model providers live in one place, the project's `hardesk.json` (`harnesses.<harness>.providers`); the AR pillars' separate instance-level provider registry was deleted, and pillar models resolve from the project's providers like every other card. The AR three-pillar configuration is per project, stored in the project's own database table (an interim home; step 3 merges the pillars into the versioned agent library, `agents/<id>.json`; the state machine is kept: draft → check → enable, revisions guard against overwriting, a check is bound to the content hash; the permission is the project-level "manage"). MCP registration is per project, in the project's own database table; the procedures are project-level "manage", and agents and workflows validate against the project's own registry. The nine relationship types moved to `relations.json` at the project root (next to `agents/` and `workflows/`; an absent file means no relations — no default synthesis). At startup the three instance-level tables are dropped (`hardesk_ar_provider`, `hardesk_ar_config`, `hardesk_mcp_server`).

   After upgrading, only two things needed redoing: reconfigure the three pillars per project and re-register MCP servers per project. Nothing else.

2. **Tier A**: the agent definition itself. The canvas part is developed directly in the product, with no separate prototype (settled by the project owner on 2026-12-21). In the same tier, the legacy development line's hard-coded implementation is cut — the fixed station order, slot binding, the inline state machine, the decompose logic — and each of its jobs becomes an agent in the library, with the orchestration moved into workflows (as [01](01-overview.md), "Who does the work", says). — **Shipped, 2026-12-21**:
   - **What shipped**: one agent definition with the thirteen fields ([02](02-agent.md), [03](03-model-harness-mode-tools.md)); the agent library at the project root `agents/<id>.json`, with a full snapshot of every version in the project database — content change bumps the version, unchanged content creates no new version, `expectedVersion` guards against overwriting, archiving is a database flag, and the file is the truth (a file edited outside the save path is recorded as a new version when loaded); the node's `agent` field with its three forms (inline / `agent{id, version?}` / `agent_with_overrides`); the agent library page at `/agents` (list, create, edit in nine field groups, version history, archive, add-MCP inline); the canvas agent node overlay switching between the three forms with "save as agent"; and the canvas "+" on a free output outlet, which adds the next node and connects it in one step.
   - **Execution**: the tool preset derived from the mode is in effect (`auto` / `implement` write, `plan` / `ask` read-only, no `tools` = no tools); the four items — per-tool switches and approval, `model.params` passthrough, skill `version`, and memory mounts — are wired through to execution (a tool set to `always_ask` is withheld for that run; the agent can request it in its delivery block and the task stops for a human with "tool approval"); MCP tools and the built-in toolset can be saved together, and at run time a node carrying the built-in toolset does not attach MCP (a limitation stated in the UI). Harness values are `pi` / `dsh`. The task-run ledger (operations) records the agent id, and the insights page groups by agent.
   - **What was removed**: the seven station nodes (`hardesk.station.pm` / `planner` / `scout` / `implementer` / `reviewer` / `designer` / `integrator`) and the decompose gate (`hardesk.gate.decompose`); the slot binding in `hardesk.json` (`workflow`, `pm`, `proposer`, `gatekeeper`, proposer caps, `designPaths`, `agents[]` cards); the no-graph state track and the default `dev` workflow (a task must name a workflow); PM triage handling; the decompose / novel / subtask containers; the proposer / gatekeeper loop and its fuses; the P1 / P2 escalation ladder (troubles now stop for a human; the `escalated` node remains as a terminal waiting for one); the post-review human-gate switch; the knowledge hook inside the merge gate; the HR page / analysis / proposals; the legacy card drawer and the proposer page. Three gates remain — self-check, rerun, merge; after a successful merge (automatic or human-signed) the flow follows outlet 0 to whatever node is there — done ends the task (status `merged`), any other node keeps running with status `merged` until done, and conflict recovery follows outlet ≥ 1; a failing rerun gate now stops for a human after two attempts, same as self-check. The `delegate` and `escalate` outlet kinds remain unwired. Relations (`relations.json`) endpoints are now library agent ids plus the special nodes `human` and `merge`; an absent file means no relations (no default synthesis). "Ask a card" became "ask an agent" (pick a library agent). The Hardesk repo's own project configuration no longer has agents or workflows (a blank start); the agent library starts empty (default agents come later, see the end of this chapter).
3. **Merge in the three AR pillars** — **done, 2026-12-21**. Each of the three pillars is now its own versioned agent in the library, and the AR configuration references them.
4. **Tier B** — **done, 2026-12-21**: sessions (node / chat / line-building forms; idle / running / rescheduling / terminated states); snapshots frozen the moment a task is filed (library references plus node overrides and pinned versions — later library edits, archives and skill bumps leave running tasks untouched); stop reasons; interrupts and appending instructions mid-run; events with the three endpoints (send events, list history, SSE live stream) and catch-up after disconnection; execution of the `limits` (`maxCredits`, `maxRetries`). See [05](05-runtime.md).
5. **Tier C** — **done, 2026-12-21**: memory stores (created in settings, immutable per-file versions, redaction); credential groups and validation before use (automatic OAuth refresh); file upload; custom tools. See [06](06-project.md) and section 2 of this chapter.
6. **Tier D** — **done, 2026-12-22**: the outcome gate (`hardesk.gate.outcome`); evaluation and self-improvement; scheduled runs; webhook notifications; channels. See section 2 of this chapter.

A principle settled on 2026-12-20: **existing projects are not migrated; old things are removed outright**. Every later step followed it — no migration code, no long-term compatibility with two shapes. The root [GLOSSARY.md](https://github.com/WildSoul47/hardesk/blob/master/GLOSSARY.md) and the workflow file contract [workflows/SCHEMA.md](https://github.com/WildSoul47/hardesk/blob/master/workflows/SCHEMA.md) have been brought in line with this set as each tier shipped.

Four things come later (not scheduled into the six steps above): the default workspace project serves as the template source, and a new project starts from a copy of it; provider templates; HR role templates; a few default agents (the agent library starts blank first; the default agents can take Zhipu as a reference — settled by the project owner on 2026-12-21).

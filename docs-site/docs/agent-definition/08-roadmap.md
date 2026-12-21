---
title: "08 Roadmap: four tiers, terms for unimplemented parts, the not-adopted list and the implementation order"
sidebar_label: 08 Roadmap
sidebar_position: 8
---

> **Status:** **Design finalized; step 1 (default vendor removed, resources moved into the project) shipped on 2026-12-20, and tier A (the agent definition and its versioned library, the three reference forms in a node, the canvas "+" that adds the next node; the legacy development line retired) shipped on 2026-12-21; tiers B–D are not implemented yet** (settled item by item with the project owner in a question-by-question review on 2026-12-19). Before implementation, this set is the design baseline; for current-state terminology, see the root [GLOSSARY.md](https://github.com/WildSoul47/hardesk/blob/master/GLOSSARY.md).
>
> This chapter covers four things: the four tiers, the terms for unimplemented parts, the not-adopted list, and the implementation order. It does not cover the details of what is already finalized — those live in chapters 01–07; this chapter only links to them.

## 1. The four tiers

The order below is the implementation order, top to bottom. Step 1 (removing the default vendor and moving resources into the project) shipped ahead of the tiers on 2026-12-20, and tier A shipped on 2026-12-21 (see section 4); tiers B, C, and D are not implemented yet.

| Tier | What it includes | Where the details live | Status |
|---|---|---|---|
| **Tier A — The agent definition itself** | Merge into a single definition; versioned agents; per-tool switches and approval; pinned skill versions; remove the default provider; keep providers at the project level only; move MCP registration and AR configuration into the project; move the nine relationship types into the project file | [02](02-agent.md), [03](03-model-harness-mode-tools.md), [04](04-workflow.md), [06](06-project.md) | **Shipped (2026-12-21)** |
| **Tier B — The runtime protocol** | Creating a session freezes a snapshot; stop reasons; interrupts; appending instructions mid-run; event replay; limits | [05](05-runtime.md), [03](03-model-harness-mode-tools.md) | Not implemented yet |
| **Tier C — Resources** | Memory store; credential group references (with validation before use and automatic OAuth refresh); file upload; custom tools | [06](06-project.md), [03](03-model-harness-mode-tools.md), section 2 of this chapter | Not implemented yet |
| **Tier D — Quality and automation** | Outcome; evaluation and self-improvement; scheduled runs (Deployment); webhook notifications; channels | Section 2 of this chapter | Not implemented yet |

One dependency: tier D's outcome and its evaluation and self-improvement both depend on "the agent is a versioned, evaluable object", so tier A comes first and tier D after.

## 2. Terms for unimplemented parts

For the terms below, the wording and meaning follow Zhipu's Managed Agents [official documentation](https://docs.bigmodel.cn/cn/managed-agents/overview). Each entry states: what it is → key fields / key properties → known differences when Hardesk implements it. The numbers and limits come from Zhipu's original text (Beta); re-verify them at implementation time.

### Files — tier C, not implemented yet

What it is: one resource object covering two kinds of use, **input** and **artifact**. An input is material uploaded and then mounted into a session for the agent to read; it is read-only to the agent. An artifact is a result the agent writes out, cataloged automatically by the platform, and downloadable. Both are the same object.

| | Input | Artifact |
|---|---|---|
| How it is produced | The user uploads it, then it is mounted into a session | The agent writes it to the agreed output directory; it is cataloged automatically |
| To the agent | Read-only | Writable |
| How it is retrieved | The user already holds the source file | Listed by session, then downloaded |

Key fields (Zhipu's File object):

| Field | Content |
|---|---|
| `filename` / `mime_type` / `size_bytes` | File name (1–255 characters), MIME type (defaults to `application/octet-stream` when omitted), size |
| `downloadable` | `false` for inputs; only cataloged artifacts are `true` and downloadable |
| `scope` | Session-scoped artifacts carry their owning session; organization-level uploaded inputs do not |
| `mount_path` | Mount path; when omitted, it defaults to mounting under the uploads directory — the create-session response is authoritative |

Key properties: an uploaded input file cannot be downloaded (`downloadable: false`); only artifacts are downloadable. The default cap per file is 500 MB; a session can mount at most 500 file resources. Zhipu's sandbox paths (`/mnt/session/uploads`, `/mnt/session/outputs`) are vendor-specific identifiers and are not adopted.

Hardesk difference: the named-artifact contract (Hardesk-only; [chapter 04](04-workflow.md), section 6: artifacts are kept by task, name, and version) stays. Artifacts are still registered as named artifacts per that contract. File upload adds the "real files" — materials filed with a task are mounted for the session to read, and artifacts land as downloadable files. The local directory and the caps will be decided before tier C implementation starts.

### Custom tool — tier C, not implemented yet

A tool where the model issues a structured call request, the host application executes it, and the result goes back into the conversation; it depends on the client being online in real time. Defined in [03](03-model-harness-mode-tools.md); not repeated here.

### Outcome — tier D, not implemented yet

What it is: the delivery requirements are written out when the task is submitted, and an **independent evaluator** checks them item by item against the actual files in the workspace before delivery; if there are gaps and the revision budget is not used up, the missing items go back to the executing agent for another pass.

| Field | For whom | Content |
|---|---|---|
| `description` | The executor | Inputs, criteria, file names, delivery location |
| `rubric` | The evaluator | Scoring rubric: text, or a file reference (read into a snapshot when the definition is received) |
| `max_iterations` | — | Revision cap: 1–20, default 3, counted in evaluations |

There are five evaluation results:

| Result | Meaning |
|---|---|
| Needs revision (`needs_revision`) | This evaluation found gaps; the missing items go back to the executing agent |
| Satisfied (`satisfied`) | Meets the standard; ready to deliver |
| Attempts exhausted (`max_iterations_reached`) | The revision budget ran out without meeting the standard; keep the existing files for a human to handle |
| Failed (`failed`) | An execution stage or the evaluation failed; read the reason and handle it |
| Interrupted (`interrupted`) | The outcome was interrupted; check the files already generated |

Key properties: the outcome is issued through the `user.define_outcome` event (either together with the session's initial events, or sent after the session is created); evaluation progress travels over the `span.outcome_evaluation_*` events, and each evaluation round also has a corresponding webhook notification when it ends; a session has only one active outcome at any moment; the evaluator does not verify over the internet — external baselines must be prepared in advance as readable material.

Hardesk difference: what exists today is acceptance-criteria text on the task sheet, review scoring, and the self-check and re-verification gates. How the outcome hooks into that will be decided separately before tier D implementation starts.

### Evaluation and self-improvement — tier D, not implemented yet

What it is: a set of quality tools in the console, with three approaches:

| Approach | What it does | Effect on the agent |
|---|---|---|
| Evaluation | Runs against a fixed agent version, evaluation set, and scoring rubric, producing scores, pass rates, per-dimension scores, and item-by-item results | Does not change the agent |
| Self-improvement | Evaluate the baseline → analyze low scores → generate candidate changes → re-test → review the differences → confirm and apply | Produces candidate versions; after you confirm and apply, the original agent version is updated |
| Interactive editing and comparison evaluation | Edit a draft in natural language and compare before and after | Saves the draft as a new runnable version first, then compares |

Key fields: every entry in an evaluation set must contain `query`, and may optionally contain the expected answer `expectedAnswer` and the expected tool trace `expectedToolTrace`; scoring rubrics are written as checkable rules (no empty phrases like "answers accurately, high quality"), and saving a change generates a new version.

Key properties: it depends on "the agent is a versioned, evaluable object" (tier A). A before-and-after comparison must fix the evaluation set, the scoring rubric, and the run resources, otherwise changes in test conditions get misread as changes in capability. Self-improvement optimizes the System Prompt or Skills (all of them, or a specified subset). A candidate re-test is judged on two things — whether previously passing cases regressed, and whether key failures were fixed — not on the average score alone; AI scoring is supporting evidence, and key cases still get a manual check.

Hardesk difference: what exists today is review scoring and a deliberately designed tuning loop. How to hook this in will be decided before tier D implementation starts.

### Scheduled runs (Deployment) — tier D, not implemented yet

What it is: an agent is bound to a cron schedule and initial instructions; each trigger creates a new session to run, and each trigger leaves a run record (trigger context, the session created, errors, the agent version actually used).

Key fields (Zhipu's Deployment):

| Field | Content |
|---|---|
| `name` | A non-empty name |
| `agent` | A reference to a fixed agent version; updating the agent does not affect scheduled runs already saved |
| Environment | Only the reference is stored; each trigger freezes the then-current configuration into the new session |
| `schedule` | A cron schedule; when omitted, the deployment can only be triggered manually (manual-only) |
| Initial instructions | Each trigger starts the new session with this set of events |
| Resource and credential references | Files, memory stores, repositories; MCP / environment variable credentials |

Key properties: no schedule means manual-only triggering; a deployment can be paused, resumed, and archived; triggers missed while paused are not re-run, and manual triggering stays available. Cron has five fields; adjacent triggers default to a gap of ≥5 minutes; the timezone defaults to Asia/Shanghai in China. Continuity across runs relies on mounting a writable memory store. A run record marked successful only means the session was created — not that the business outcome was achieved.

Hardesk difference: when running unattended, custom tools and "approve first, every time" (Hardesk's own naming; Zhipu's `always_ask`) will sit waiting for a human — being triggered does not mean the business outcome was achieved. Hardesk today has the engine polling intake in a loop; how scheduled runs will coexist with that will be decided before tier D implementation starts.

### Webhook notifications — tier D, not implemented yet

What it is: important changes to resources are pushed to the user's HTTPS receiving service; signatures follow Standard Webhooks (a public specification).

Key properties: notifications do not carry the full resource; on receipt, query the current state by resource ID. They may be duplicated, out of order, or lost — do not treat them as a durable change log. Incremental output travels over the session event stream ([05](05-runtime.md)), not over webhooks. Zhipu currently has 33 event types, covering Session, Agent, Deployment, Vault, Environment, and memory stores. Delivery behavior (Zhipu's current values):

| Delivery | Behavior |
|---|---|
| Delivered | Any 2xx response from the receiving service counts as delivered; the response body is not read |
| Retry | At most 3 attempts per event (including the first), with gaps of roughly 5–10 seconds and then 20–40 seconds between retries |
| Timeout and backlog | At most 15 seconds of waiting per attempt; pending notifications older than 20 minutes are dropped |

Hardesk difference: nothing today. The event list will be based on Hardesk's own resources and drawn up before tier D implementation starts.

### Channels — tier D, not implemented yet

What it is: an existing agent is connected to a chat channel; the user sends messages directly in the channel, and the platform creates or reuses a session and sends the final reply back to the original chat.

Key properties: a fixed agent version is used; publishing a new version does not affect channels already connected, and switching requires explicitly rebinding. Sessions are isolated by chat scope — direct chats by person, group chats by group; consecutive messages in the same group usually reuse the current session; deleting a channel does not delete existing sessions. Mid-run confirmations that need a human are not supported yet — if the session is waiting for a human, that message fails; an unattended channel needs tools that can complete on their own. Zhipu currently connects Feishu, WeCom, DingTalk, and personal WeChat.

Hardesk difference: nothing today. Which channel to connect first is undecided; it is scheduled last within tier D.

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

The order (each tier gets its own question-by-question review of the details before it starts; tier A has already had it as part of the decisions (Q1–Q28) and is done; tiers B, C, and D are still pending):

1. **Remove the default vendor, and move resources into the project** — **done, 2026-12-20**. Every place that hard-coded a default vendor or default models was removed (more than the three places originally named):
   - The built-in Zhipu and DeepSeek providers in the harness registry;
   - The legacy pi runner together with its default `zai-coding-cn` (dead code, deleted outright);
   - The hard-coded models in the twelve HR role templates (the templates now carry method only — duties and prompts);
   - The automatically seeded default agent cards (a new project starts blank: no cards, no providers);
   - The engine's `glm-5.4` fallbacks for stations;
   - The zcode model map.

   When a project has no provider configured, the product says so explicitly and points to the project settings; when a model is not in any provider's model list, the error names the fix. The zcode harness was deleted along with them (unreachable dead code); harness values are `pi` / `dsh` (deepseek-harness) only, and the `harnessOverride` switch is gone. Model providers live in one place, the project's `hardesk.json` (`harnesses.<harness>.providers`); the AR pillars' separate instance-level provider registry was deleted, and pillar models resolve from the project's providers like every other card. The AR three-pillar configuration is per project, stored in the project's own database table (an interim home; step 3 merges the pillars into the versioned agent library, `agents/<id>.json`; the state machine is kept: draft → check → enable, revisions guard against overwriting, a check is bound to the content hash; the permission is the project-level "manage"). MCP registration is per project, in the project's own database table; the procedures are project-level "manage", and agents and workflows validate against the project's own registry. The nine relationship types moved to `relations.json` at the project root (next to `agents/` and `workflows/`; as of tier A an absent file means no relations — no default synthesis). At startup the three instance-level tables are dropped (`hardesk_ar_provider`, `hardesk_ar_config`, `hardesk_mcp_server`).

   After upgrading, only two things need redoing: reconfigure the three pillars per project and re-register MCP servers per project. Nothing else.

2. **Tier A**: the agent definition itself. The canvas part is developed directly in the product, with no separate prototype (settled by the project owner on 2026-12-21). In the same tier, the legacy development line's hard-coded implementation is cut — the fixed station order, slot binding, the inline state machine, the decompose logic — and each of its jobs becomes an agent in the library, with the orchestration moved into workflows (as [01](01-overview.md), "Who does the work", says). Four things — per-tool approval, memory mounts, versioned skills, passing model parameters through — get their fields, UI, and save-time validation in full; at run time the tool presets derived from the mode keep working as today, and the rest is honestly labeled "not wired up yet" in the UI without blocking the save (settled by the project owner on 2026-12-21). — **Shipped, 2026-12-21**:
   - **What shipped**: one agent definition with the thirteen fields ([02](02-agent.md), [03](03-model-harness-mode-tools.md)); the agent library at the project root `agents/<id>.json`, with a full snapshot of every version in the project database — content change bumps the version, unchanged content creates no new version, `expectedVersion` guards against overwriting, archiving is a database flag, and the file is the truth (a file edited outside the save path is recorded as a new version when loaded); the node's `agent` field with its three forms (inline / `agent{id, version?}` / `agent_with_overrides`); the agent library page at `/agents` (list, create, edit in nine field groups, version history, archive, add-MCP inline); the canvas agent node overlay switching between the three forms with "save as agent"; and the canvas "+" on a free output outlet, which adds the next node and connects it in one step.
   - **What actually executes**: only the tool preset derived from the mode (`auto` / `implement` write, `plan` / `ask` read-only, no `tools` = no tools); per-tool switches and approval, `model.params` passthrough, skill `version`, and memory mounts exist as fields, UI, and save validation only, labeled "not wired yet" in the UI; MCP tools attach only when the agent has no built-in toolset (a limitation stated in the UI). Harness values are `pi` / `dsh`. The task-run ledger (operations) records the agent id, and the insights page groups by agent.
   - **What was removed**: the seven station nodes (`hardesk.station.pm` / `planner` / `scout` / `implementer` / `reviewer` / `designer` / `integrator`) and the decompose gate (`hardesk.gate.decompose`); the slot binding in `hardesk.json` (`workflow`, `pm`, `proposer`, `gatekeeper`, proposer caps, `designPaths`, `agents[]` cards); the no-graph state track and the default `dev` workflow (a task must name a workflow); PM triage handling; the decompose / novel / subtask containers; the proposer / gatekeeper loop and its fuses; the P1 / P2 escalation ladder (troubles now stop for a human; the `escalated` node remains as a terminal waiting for one); the post-review human-gate switch; the knowledge hook inside the merge gate; the HR page / analysis / proposals; the legacy card drawer and the proposer page. Three gates remain — self-check, rerun, merge; after a successful merge (automatic or human-signed) the flow follows outlet 0 to whatever node is there — done ends the task (status `merged`), any other node keeps running with status `merged` until done, and conflict recovery follows outlet ≥ 1; a failing rerun gate now stops for a human after two attempts, same as self-check. The `delegate` and `escalate` outlet kinds remain unwired. Relations (`relations.json`) endpoints are now library agent ids plus the special nodes `human` and `merge`; an absent file means no relations (no default synthesis). "Ask a card" became "ask an agent" (pick a library agent). The Hardesk repo's own project configuration no longer has agents or workflows (a blank start); the agent library starts empty (default agents come later, see the end of this chapter).
   - **What stays for later**: merging the three AR pillars into the library (step 3); tier B's runtime protocol (session snapshot freezing, stop reasons, interrupts, budget / limits semantics); tier C resources (memory stores, custom tools, files, grouped credentials); tier D (outcomes, evaluation, scheduled tasks / deployments, webhooks, channels).
3. **Merge in the three AR pillars**: each of the three pillars becomes its own versioned agent in the library, and the AR configuration changes to reference them.
4. **Tier B**: the runtime protocol.
5. **Tier C**: resources.
6. **Tier D**: quality and automation.

A principle settled on 2026-12-20: **existing projects are not migrated; old things are removed outright**. Every later step follows it — no migration code, no long-term compatibility with two shapes. During implementation, bring the root [GLOSSARY.md](https://github.com/WildSoul47/hardesk/blob/master/GLOSSARY.md) and the workflow file contract [workflows/SCHEMA.md](https://github.com/WildSoul47/hardesk/blob/master/workflows/SCHEMA.md) in line with this set.

Four things come later (not scheduled into the six steps above): the default workspace project serves as the template source, and a new project starts from a copy of it; provider templates; HR role templates; a few default agents (the agent library starts blank first; the default agents can take Zhipu as a reference — settled by the project owner on 2026-12-21).

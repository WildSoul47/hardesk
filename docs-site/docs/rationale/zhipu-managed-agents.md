---
title: "Zhipu Managed Agents: understanding the agent definition, side by side"
sidebar_label: Zhipu Managed Agents, side by side
sidebar_position: 1
---

*The project owner's words quoted below were originally spoken in Chinese; the English here is a translation.*

> Recorded 2026-12-18 to 2026-12-19. Source: Zhipu AI's open documentation "Managed Agents (Beta)" at [docs.bigmodel.cn/cn/managed-agents/overview](https://docs.bigmodel.cn/cn/managed-agents/overview), read page by page — 25 pages in total (list at the end of this page). The version read was Beta, with recommended protocol headers `zai-version: 2026-05-26` + `zai-beta: managed-agents-2026-09-22`; the overview page was last modified on 2026-12-07. **Note: this documentation set was changing on the very day it was read** — the channel list, the scheduled-run time zone, and whether uploaded files can be downloaded all read differently between the morning and afternoon readings on 2026-12-19; the afternoon re-read below is authoritative. Check the official site before quoting any figure.
>
> How this started: on 2026-12-18 the project owner said, "Look at Zhipu — this is how they define an AGENT... I think this matches my understanding very well"; the next day the project owner added, "I want our definition to switch wholesale to this Zhipu standard."
>
> Sections 1 through 9 are documentation facts (paraphrased; figures and rules follow the original text and may change during Beta). The decisions in section 10 and the arrangements in sections 11 and 12 were confirmed item by item by the project owner in the 2026-12-19 question-by-question review (Q1–Q28); no items remain open. The details of tiers B, C, and D each get their own question-by-question review before implementation.

## 1. In one sentence

Zhipu defines "what an agent is" as **a reusable, versioned piece of configuration**: model, system prompt, tools, MCP servers, and Skills packaged together to define the agent's role and capabilities. An agent is not a single run — a single run is called a Session, assembled on the spot from "one Agent × one Environment", and all interaction goes through events.

The original page's distinction between the "system prompt" and the "user message" is the pivot of the whole definition: the former defines "who you are and how you work"; the latter describes "what to do this time".

## 2. Four concepts

| Concept | What it is | Reusability |
|---|---|---|
| **Agent** | A combined definition of model, system prompt, tools, MCP servers, and Skills | Reusable and versioned; created once, then referenced by ID |
| **Environment** | A declarative runtime environment: preinstalled packages and network egress policy determine what the session sandbox looks like. "A blueprint of the sandbox, not a machine that is running" | Reusable; created once, shared by multiple sessions and scheduled runs |
| **Session** | An instance of an agent running inside some Environment, executing a concrete task and producing results | One actual run; can last hours and span multiple turns |
| **Events** | The messages exchanged between the application and the agent: user input, agent replies, tool calls and results, status updates | "The only communication channel"; persisted on the server as an event history |

Three relationships:

- The Agent and the Environment are **definitions**; the Session is a **run**.
- When a Session is created, the agent configuration (pinned version ⊕ session-level overrides) and the Environment configuration are both **frozen into a snapshot**; later changes to a definition only affect sessions created afterward.
- Tools execute inside that session's sandbox; the application interacts with the session only through events and never touches the sandbox directly.

The difference from a model API (the original page's comparison table): the agent loop, context, the execution environment for code and files, keys, encryption at rest, state across sessions, and usage statistics — these seven are hosted by the platform. The caller still defines the role and capabilities, the tool boundary, and custom tools, and can intervene mid-execution.

The console's information architecture (project owner's screenshot) splits into two sections along the same lines:

- **Agent runs**: quick start, agent definition, sessions, evaluation and self-improvement, scheduled runs, channels
- **Resource configuration**: environments, vault, skills, memory stores, files, webhooks, MCP tunnels

## 3. Fields of the agent definition

| Field | Description |
|---|---|
| `name` | Required. A human-readable name, 1–256 characters |
| `model` | Required. A model ID string, or an object `{"id": "glm-5.3", "effort": "max"}`; the object can also carry `speed` (currently only `standard`). Reasoning effort levels: see below |
| `system` | The system prompt; defines behavior and persona |
| `tools` | The tools available to the agent. Three kinds of entry: the built-in toolset `agent_toolset_20260601`, the MCP toolset `mcp_toolset`, and the custom tool `custom`. **Omitting the field equals an empty array; built-in tools are not enabled automatically** |
| `mcp_servers` | MCP server declarations: `{type: "url", name, url}`. This step carries no authentication token |
| `skills` | `{type: zai\|custom, skill_id, version}`: domain knowledge loaded progressively on demand; at most 20 |
| `multiagent` | Optional top-level field: `{type: "coordinator", agents: [...]}`; members can be existing agents, copies of the main agent (`self`), or one-shot advisors (`advisor`). See section 6 |
| `description` | What the agent is for |
| `metadata` | Arbitrary key-value pairs for the caller's own tagging |

Fields the platform adds: `id`, `type: "agent"`, `version`, `created_at`, `updated_at`, `archived_at`.

**Reasoning effort**: both glm-5.3 and glm-5.3-flash have three levels, `low / high / max`, defaulting to `max` and `high` respectively. The definition page says "currently only these two models are supported"; the FAQ separately mentions glm-5.3-flashx (same three levels, image reading supported).

### Versions and lifecycle

- `version` starts at 1 and **increments only when the configuration actually changes**; a submission identical to the current version produces no new version.
- Update semantics: omitted fields stay untouched; scalars (model, system, name, description) are replaced wholesale; arrays (tools, mcp_servers, skills) are **replaced wholesale** — passing an empty array clears them; `metadata` merges by key. When `tools` contains `mcp_toolset`, it must be swapped together with `mcp_servers` in the same request, so the references stay consistent.
- Pass the current `version` when updating: if someone else changed it in the meantime you get a 409, preventing overwrites. Recommended for interactive calls; a CI doing declarative sync may omit it.
- Listing versions: every entry is a complete configuration snapshot of that version.
- **Archive**: becomes read-only, new sessions can no longer reference it, existing sessions keep running; the operation is idempotent.

### Session-level overrides

When creating a Session, the `agent` field takes three forms:

1. An ID string — equivalent to pinning the latest version;
2. `{type: "agent", id, version}` — pins a specific version;
3. `{type: "agent_with_overrides", id, ...}` — without changing the agent, overrides `model`, `system`, `tools`, `mcp_servers`, `skills` for **this one session**.

Override rules: each field is replaced wholesale (not deep-merged); it affects only this session; it is frozen once the session is created.

## 4. Tools and permissions

### The built-in toolset

`agent_toolset_20260601` contains nine tools: `bash`, `read`, `write`, `edit`, `grep`, `find`, `ls`, `web_search`, `web_fetch`. Once the toolset is included, all nine are enabled by default.

### Per-tool configuration and inheritance

The toolset entry has two layers, `default_config` and `configs`, with identical fields:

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

Inheritance rules: when `configs[].enabled` is omitted it takes `default_config.enabled` (default `true`); when `configs[].permission_policy` is omitted it takes `default_config.permission_policy` (default `always_allow`). To start from "everything off" and switch on only a few, set `default_config.enabled` to `false` and turn tools on one by one. A single agent has at most 128 tool entries.

### Permission policies

| Policy | Behavior |
|---|---|
| `always_allow` | Runs automatically |
| `always_ask` | The session pauses, waiting for a human to approve |

- They cover only **tools executed on the platform side** (built-in toolset, MCP toolset); custom tools are executed and gated by your own application.
- A policy governs "when an enabled tool executes"; to remove a tool entirely, use `enabled: false`.
- There is no middle ground such as "remember this decision" or "ask only once".
- The approval flow: the platform sends `agent.tool_use` → the session enters `idle` with stop reason `requires_action`, and `event_ids` lists the calls awaiting approval → you reply with `user.tool_confirmation` one by one (`allow` or `deny`; a denial can carry `deny_message`) → once all are handled the session returns to `running`. A denied tool does not execute; the agent receives a "call denied" result carrying the reason and keeps working.
- Using `always_ask` in an unattended scheduled run: once triggered, it stalls in `requires_action` indefinitely.

The same tool configuration has three entry points, with identical fields and defaults: creating an agent, updating an agent, and overriding at session creation.

### Custom tools

`{type: "custom", name, description, input_schema}`. The model executes nothing itself — it emits a structured request, your application executes it, and the result goes back into the conversation (`agent.custom_tool_use` → `user.custom_tool_result`). Constraints: `name` is 1–128 characters, must not start with `mcp__`, and must be unique within one agent; `description` is 1–4096 characters; `input_schema` must be `type: "object"` and contain `properties`.

Custom tools depend on the client being live; in a scheduled run with nobody to return a result, it stalls in `requires_action`. The docs' four practices: write the description in extreme detail; merge related operations into one tool with an `action` parameter; prefix tool names with the resource; keep only high-signal fields in return values.

### MCP

- Two separate steps: at **agent creation** you declare the servers (name + URL, no keys); at **session creation** you provide authentication via `vault_ids`.
- Every declared server needs a matching `{type: "mcp_toolset", mcp_server_name}` in `tools`, with the name identical. One agent has at most 20 MCP servers.
- `mcp_toolset` also supports `default_config` / `configs`, where `configs[].name` uses the raw tool name reported by the server. You can run "all off by default, allow only the reviewed few", so tools the provider adds later have no effect by default.
- The MCP toolset's default policy is also `always_allow`.
- Session creation does not pre-check connectivity: if a server is unreachable, the session still starts, and a `session.error` carrying `mcp_server_name` is emitted at the same time.

## 5. Skills and the vault

### Skills

- A Skill packages domain workflows, templates, and scripts for the agent. The agent reads the name and description first, then reads the body as the task requires — no need to cram the entire methodology into the system prompt every time.
- Two sources: built-in (`type: zai`, the platform catalog) and custom (`type: custom`, you upload `SKILL.md` and accompanying files). SKILL.md's frontmatter carries `name` and a non-empty `description`. One version is at most 20 MB and 200 files.
- Attaching to an agent: `{type, skill_id, version}`; `version` may be omitted, `latest`, or a pinned specific version. Runtime directory `/workspace/skills/<directory-name>/`.
- When `latest` locks in: under the new protocol it resolves to a concrete version **at Session creation** and stays fixed afterward; scheduled runs resolve it at each trigger. Explicitly pinning a version suits reproducibility and production acceptance.
- When skills are non-empty, the built-in toolset must be declared too (skills are read via the file tools). Skills cannot be swapped mid-Session.
- The console has a skill marketplace: install or upload → go back into the agent definition and add the reference. Installing is not the same as enabling.

### The vault

- A Vault is a collection of credentials, registered once and referenced at session creation via `vault_ids` (at most 20; the order is the matching priority).
- Five credential types: `static_bearer`, `mcp_oauth` (supports automatic refresh), `bearer`, `oauth`, `environment_variable`.
- **Keys are write-only**: tokens and secrets are never echoed back in any response; the agent and the sandbox cannot get the plaintext; injection for MCP and HTTPS outbound calls happens platform-side — never into prompts, never into the process environment.
- The `environment_variable` type must declare its egress scope (`unrestricted`, or `limited` plus at most 16 `allowed_hosts`).
- You can probe separately whether an MCP OAuth credential is still valid (`mcp_oauth_validate`) instead of discovering it mid-session; credentials can rotate; the identity key cannot change.

The result of this separation: keys never enter the reusable agent definition, while each session can use its own credentials.

## 6. Running: sessions, events, threads, multi-agent

### Sessions

The minimum creation request carries only `agent` and `environment_id`. Optional: `title`, `metadata` (at most 16 key-value pairs), `initial_events` (at most 50 initial inputs; if non-empty, execution starts automatically after creation), `resources` (files ≤500, memory stores ≤8, GitHub repositories), `vault_ids`.

- States: `idle` / `running` / `rescheduling` (the platform is rescheduling the sandbox) / `terminated`. The Session state aggregates across all threads.
- The `budget` field **is currently always null** — the original page notes "the platform does not yet support session-level spending caps"; for usage look at `usage`.
- Startup order: open the event stream first, then send the first message (the stream only pushes events from after the connection).
- Updatable during a session: `title` and `metadata` at any time; `agent.tools` and `agent.mcp_servers` only while `idle`. `model`, `system`, `skills`, `vault_ids`, `environment_id` are frozen after creation.
- Sandbox directories: `/mnt/session/outputs` is always kept across turns and automatically cataloged as downloadable files; `/workspace` survives across turns only with checkpoints enabled, and a checkpoint keeps the disk only — not processes or memory.

### Events

| Direction | Events |
|---|---|
| Client → platform | `user.message` (text / image / document content blocks), `user.interrupt`, `user.custom_tool_result`, `user.tool_confirmation`, `user.define_outcome` |
| Platform → client | `agent.message`, `agent.thinking`, `agent.tool_use` / `agent.tool_result`, `agent.mcp_tool_use` / `agent.mcp_tool_result`, `agent.custom_tool_use`, `session.status_running`, `session.status_idle`, `session.thread_status_*`, `session.updated` / `deleted` / `error` / `usage`, `span.model_request_start` / `end`, `span.outcome_evaluation_*` |

- **Stop reasons** (`stop_reason.type` on `session.status_idle`): `end_turn` (the turn ended; interrupts also use it to wrap up) / `requires_action` (waiting for a human to return a tool result or approve) / `retries_exhausted` / `refusal`. The original page stresses repeatedly: idle does not mean the task succeeded — judge from the messages, errors, and artifacts.
- Three endpoints: send events (1–10 per batch; the whole batch is validated atomically — one invalid event means zero writes for the whole batch), list history (paginated, filterable by type and time), and the SSE live stream (**only pushes events created after the connection is established, no replay**; a ping every 15 seconds).
- Reconnect recovery: reconnect a new stream and buffer it → backfill history from the last `processed_at` using `gte` → deduplicate by `id`.
- Incremental previews: after subscribing to `event_deltas` you first receive `event_start` / `event_delta` preview frames (not recorded in history); the full events then arrive as usual, and the full events are authoritative.
- **Interrupt**: `user.interrupt` actively stops the current model response and sends a stop signal to running commands (force-killed after a grace period of about 3 seconds). You can target a single thread only.
- **Mid-run steering**: user messages can be appended during execution; when conditions are met, they enter the current turn after a tool returns and before the next model request.
- During `idle(requires_action)`, only returned results and approval events are accepted; a `user.message` sent then is rejected as a whole batch — to change course, `interrupt` first.
- Optional encryption at rest: pass `x-events-encrypted: true` at creation and business content is persisted encrypted under the customer's key; control and telemetry events stay plaintext. The original page notes this is static encryption that shrinks the at-rest exposure surface, not end-to-end zero knowledge.
- Usage at two granularities: per model request (`span.model_request_end.model_usage`) and per-session cumulative (`session.usage`).

### Threads

A Thread is one agent's execution context inside a Session. An ordinary single-agent session also has a main thread; delegating adds child threads. States: `running` / `idle` / `rescheduling` / `terminated`. The session-level event stream is a condensed view of the main thread; a child thread's full activity goes through the thread's own endpoints. A child thread waiting for approval pauses only itself.

### Multi-agent

- Configure `multiagent` on the main agent: members are existing agents (version pinned at save time), `self` (a copy of the main agent that keeps its own history and cannot delegate again), or `advisor` (a one-shot consultation; the platform injects a parameterless `advisor` tool, so the client writes no handler).
- The main thread automatically gets `list_agents` and `send_to_agent`; delivery is asynchronous and returns `thread_id`. Child threads cannot see the main thread's full conversation; within the same session the filesystem, resource mounts, and Vault are shared, and each member runs with its own model, prompt, tools, MCP, and Skills.
- Limits: **only one level of delegation**; at most 20 referenced agents; at most 25 non-archived ordinary threads (main thread included). The original page states plainly: "no Session budget or multi-level nested orchestration for now".

## 7. Resources: environments, memory stores, files, GitHub repositories

### Environments

```jsonc
{
  "name": "data-analysis-env",
  "config": {
    "type": "cloud",                                   // or self_hosted
    "packages": { "apt": [...], "cargo": [...], "gem": [...], "go": [...], "npm": [...], "pip": [...] },
    "networking": { "type": "unrestricted" }           // or limited
  }
}
```

- Packages install in the order apt → cargo → gem → go → npm → pip; at most 200 entries per package manager; custom sources are not allowed.
- Networking is one of two choices: `unrestricted` (the public internet is reachable, though outbound ports remain limited to 80/443); `limited` (only `allowed_hosts` are allowed, at most 256 entries, supporting `*.example.com`; package-manager and MCP egress are allowlisted separately, both off by default). A restricted environment that declares packages without allowlisting the package managers gets a 400 straight away.
- Creation only saves the blueprint; dependencies are provisioned on first use, and on failure it may fall back to the base environment and emit `session.error`.
- The `self_hosted` type: the enterprise runs a worker on its own machines that picks up tasks, executes tools locally, and returns results; the platform keeps running the model and storing session records. Contact Zhipu to enable it.

### Memory stores

- "Sessions are ephemeral — the sandbox and conversation history are sealed away when a session ends; the Memory Store is persistent" — and it can mount to any number of sessions.
- Mounted as a resource at session creation: `access: read_only | read_write`, optionally with `instructions` (telling the agent what this store is for and how to write to it).
- Memories appear as **files** under `/mnt/memory/<name>-<ID suffix>/` in the sandbox; the agent reads and writes them with ordinary file tools — no extra protocol.
- Every write produces an **immutable version record** tagging the operation type (created / modified / deleted) and the actor (the in-session agent, or the API caller). Content hashes can serve as preconditions, so you avoid overwriting what someone else just wrote.
- **Redaction**: erases a single version's content and path while keeping the audit trail — deleting an entry does not erase the content in historical versions.
- Practice: use paths to organize semantics (`/preferences/`, `/facts/`, `/decisions/`); give `read_write` on a shared knowledge store only to the sessions that need to persist knowledge.

### Files

One object, two uses: **inputs** (mounted at `/mnt/session/uploads` after upload, read-only for the agent) and **artifacts** (the agent writes to `/mnt/session/outputs`; the platform catalogs them automatically, and they can be listed and downloaded). Intermediate files written to `/workspace` are not cataloged. The default per-file limit is 500 MB. Uploaded input files have `downloadable` set to `false` and cannot be downloaded via the API; only cataloged session artifacts are downloadable (per the 2026-12-19 afternoon re-read).

### GitHub repositories

Once declared as a session resource, the agent can read code, change the working tree, and perform git operations within the credential's authorized scope inside the sandbox. A `.claude/skills` directory inside the repository is discovered on demand. This and the GitHub MCP are two different ways to wire in: the former gives the working tree; the latter gives remote tools.

## 8. Quality and automation

### Outcomes

State the delivery requirements clearly when the task is submitted, and the platform **checks them independently** before delivery.

```jsonc
{ "type": "user.define_outcome",
  "description": "For the executor: inputs, the definitions to apply, file names, delivery location",
  "rubric": { "type": "text", "content": "Checkable criteria for the independent evaluator" },
  "max_iterations": 3 }            // 1–20, counted in evaluations
```

- The executing agent produces the deliverable according to `description`; the independent evaluator checks `rubric` item by item against the actual files in the workspace.
- Evaluation results: `needs_revision` (gaps exist; the missing items go back to the executing agent for revision) / `satisfied` / `max_iterations_reached` / `failed` / `interrupted`.
- Only one active outcome per session at a time. The evaluator cannot go online to verify external web pages; external baselines must be prepared in advance as readable materials.
- Self-hosted environments do not support Outcomes yet.

### Evaluation and self-improvement

- Three things: **evaluation** (pin the agent version + evaluation set + scoring rubric → scores, pass rates, per-dimension scores, item-by-item results; the agent is not changed); **self-improvement** (evaluate the baseline → analyze low-scoring data → generate candidate changes → backtest → review the diffs → confirm and apply, which updates the original agent version); **interactive editing with comparative evaluation**.
- Evaluation sets: upload a file, paste JSON, generate with AI, or import from a Session; every item must contain `query`, optionally `expectedAnswer`, `expectedToolTrace`.
- Write the scoring rubric as checkable rules; edits produce a new version.
- Optimization scope: the System Prompt, all Skills, or specific Skills. Three strategies: safe fixes, targeted optimization, deep optimization.
- The original page cautions: AI scoring is supporting evidence; critical cases still need human review; system errors are listed separately and not counted in the score.

### Scheduled runs

`{name, agent, environment_id, schedule, initial_events, resources, vault_ids}`. Each trigger **creates a new session** to execute; each trigger produces one run record (trigger context, the session created, errors, the agent version actually used). Omitting `schedule` means manual triggering only. Cron expressions have 5 fields, the default gap between adjacent triggers is ≥5 minutes, and tasks in mainland China default to Asia/Shanghai (wording from the 2026-12-19 afternoon re-read). Can be paused, resumed, archived; triggers missed while paused are not re-run. Continuity across runs comes from mounting a writable memory store.

### Webhook notifications

Important changes to resources are pushed to your HTTPS receiving service (a session went idle, a scheduled run failed to start, an OAuth credential refresh failed, and so on) — 33 event types, covering Session, Agent, Deployment, Vault, Environment, and memory stores. Signatures follow Standard Webhooks. Notifications do not carry the full resource; query it again after receiving one. They may arrive duplicated, out of order, or not at all — "not to be treated as a persistent change log". Streaming output goes through the session event stream, not webhooks.

### Channels

Connect an existing agent to chat channels (per the 2026-12-19 afternoon re-read: four providers — Feishu, WeCom, DingTalk, and personal WeChat). A channel uses a fixed agent version, Environment, and resource configuration; ad-hoc overrides are not accepted. Custom tools and approval continuation are not supported yet — the moment a `requires_action` message appears, it fails; an unattended channel needs tools that complete automatically.

### MCP tunnels

Cloud calls, intranet execution: the agent hits an entry point provided by the platform; a tunnel client inside the enterprise intranet picks up requests over an outbound connection, executes them locally, and returns the results. The enterprise never opens public inbound ports. The two keys are handed over separately: the Connector Key goes into the Vault; the Runtime Key stays with the enterprise.

## 9. Strengths and weaknesses of this design

**Strengths**

1. **Definition, placement, running, and interaction are split four ways**, each independently versionable and reusable; snapshot semantics make every run reproducible.
2. **The security model is self-consistent**: keys never enter the definition (the Vault is write-only, injection happens platform-side); no tools are granted by default; per-tool switches and approval, with inheritance.
3. **It separates "who" from "what this time"**: the agent only owns role and capabilities; the task lives in the session's messages.
4. **The run protocol is mature**: events as the only channel, persistence plus a live stream, reconnect backfill, explicit stop reasons, whole-batch atomic validation, and clearly drawn boundaries for interrupt and mid-run steering.
5. **Unattended operation was thought through**: scheduled runs pin versions, credentials come via the Vault, and the docs say plainly that custom tools and `always_ask` stall with no human around.
6. **The quality loop is built in**: outcomes (independent evaluator + bounded revision) and evaluation/self-improvement both rest on "an agent is a versioned, evaluable object".
7. The docs are honest about their own boundaries (`budget` always null, checkpoints are not persistent storage, idle does not mean success, the sandbox can fall back).

**Weaknesses**

1. **The whole line is vendor-proprietary**: models are GLM only; the toolset ID carries a date; beta headers; the sandbox paths are all its own. Of these, MCP, SKILL.md, and Standard Webhooks are public specifications in themselves; the resource-model layer of Agent / Environment / Session / Events is its own design, not an industry standard.
2. **Beta and moving**: two protocol versions in four months (2026-05-26 → 2026-09-22), with 13 differences listed in the docs; the channel API is still pinned to the old beta header.
3. **Orchestration is thin**: one delegation level, no multi-level nesting, no budget. When a session ends you only get a stop reason; deciding "which branch to take next" is left to the caller reading the messages and artifacts.
4. Custom tools require a live client and cannot run unattended.
5. Billing follows actual usage on the open-platform API; **Coding Plan quota cannot be used** (FAQ).

## 10. Item-by-item comparison with Hardesk today (with decisions)

The decision rule (set by the project owner on 2026-12-19): **take the union** — Zhipu's dimensions take priority; wherever Zhipu is clearly clearer and more comprehensive at a glance, copy directly; keep the parts of Hardesk that are good and independent; where the two sides conflict, ask item by item before deciding. The two rows marked "to be confirmed" remain open.

Hardesk currently has **three places where an agent is defined** — the first two are two answers to the same question inside one product; the third is the three AR pillars:

- **Agent card** (`AgentCardDecl` in `backend/db.ts`): slug, name, role, modelRef, description, harness, props (systemPrompt, thinking, params), mcps, skills, mode (auto / plan / ask / implement), status. Used only by the old development line; stored on the "Agent settings" page (`GLOSSARY.md`).
- **Agent node** (`AgentNodeSpec` in `backend/workflow.ts`): modelRef, thinking, systemPrompt, skills, mcps, instruction, access (none / read / write), receives, materials, delivers. Used by hand-built workflows; configuration lives on the node — "to reuse, copy the node".
- **The three AR pillars** (`backend/ar-config.ts`): each pillar is harness + model + thinking effort + prompt.

**The agent definition itself**

| Item | Hardesk today | Zhipu | Decision |
|---|---|---|---|
| Identity | The card has a slug; the node has no identity | `id` + `version`, +1 only when the configuration changes, can be archived | Copy: inline by default, can be saved as a versioned agent, can be referenced with overrides; `id` is stable, `name` is the display name, and no separate slug is introduced |
| `name` | The card has it; the node uses the node name | Required | Copy; when anonymous, defaults to the node name |
| `description` / `metadata` | The card has description; no metadata | Both exist | Copy |
| `role` | Exists; only feeds prompts and the HR roster, and no code branches on it | Absent | Remove (raised by the project owner, agreed after verifying) |
| Model | `modelRef` + `thinking` laid flat | `model:{id, effort, speed}` | Copy the shape: `model:{id, effort, params}`; `id` is an open string; `speed` is not split out |
| `params` | The card's `props.params`; no harness reads it | Absent | Folded into `model.params`, as a superset, not trimmed per harness |
| System prompt | `systemPrompt` | `system` | Copy the name |
| `harness` | Exists (pi / zcode / dsh) | Absent | Keep as Hardesk-only |
| `mode` | Exists: one added prompt line + a gate bound to the station; tools unchanged | Absent | Keep, as the main knob: tool presets follow it |
| Built-in tools | Three `access` levels | Per-tool `enabled` / `permission_policy` | Union: presets follow `mode`, per-tool values can be changed and set to approval; `access` is no longer a separate field; a new node written without tools carries none |
| Custom tools | None (a script node is a separate step) | `custom`: initiated by the model, executed by the host | Copy, tier C |
| MCP | Global registration; `mcps` picks ids | `mcp_servers` declarations + `mcp_toolset` | Keep the registration model; copy Zhipu's per-tool switches and approval; the agent's tools section gets a direct "add MCP" that registers and selects on the spot (modeled on n8n creating a credential inside a node) |
| Skills | `{identifier, mode}` | `{type, skill_id, version}` | Union `{id, version?, mode?}` |
| How skills reach the model | The engine injects skill bodies into the prompt | Mounted as a directory, read via file tools | Keep as Hardesk-only; do not copy "skills require the built-in toolset" |
| Memory | The card has one file per slug; the node has none | Memory store resource: mounts, versions, audit, redaction | Copy: memory stores are created in settings; mounts are configured on the agent |
| Budget / retries | None at the agent level | None either (`budget` is always null) | Add `limits`, tier B |
| Multi-agent | Canvas connections | One delegation level | Not adopted |
| Task for this step, receiving and delivering artifacts, outlets | Node fields, a named-artifact contract | Absent | Keep as Hardesk-only (workflow wiring) |
| Reference and overrides | None | Version pinning; wholesale per-field overrides | Copy |
| Update rules, lifecycle | Whole-file overwrite; `status`: active / retired | No new version without a change, version number guards against overwrites, archiving | Copy, for the agent library's update API; retired merges into archive |
| The three AR pillars | A separate place of configuration | — | Merged into the same definition |

**Running**

| Item | Hardesk today | Zhipu | Decision |
|---|---|---|---|
| Environment | Never named; always runs in the local project repository | Environment: a declared blueprint | Introduce the name and reference now; the first version has exactly one option, "local" |
| Session | Node runs, chat, and line building each had their own name | Snapshot frozen at creation; four states | Copy the snapshot and state semantics (tier B); follow Zhipu's naming too — call them all sessions |
| Stop reasons | Nine task-level "waiting for a human" reasons | Four execution-level: turn ended / waiting for a human / retries exhausted / refusal | Copy: execution-level aligns with Zhipu; the nine task-level reasons stay |
| Interaction channel | Task event table + delivery block | Events as the only channel, replayable | Add replay (tier B); keep the delivery block |
| Interrupt / mid-run steering | "Continue" carries a human note | Interruptible; messages can be appended mid-run | Copy (tier B) |
| Threads | None | Main thread + child threads | Not adopted |
| Unreachable MCP | At save time, validates registration and enablement; connectivity is not pre-checked | No pre-check; a runtime error, then continue | The two sides agree: neither pre-checks connectivity; registration validation stays |

**Resources**

| Item | Hardesk today | Zhipu | Decision |
|---|---|---|---|
| Credentials | A user-level vault; configuration holds only key references | Grouped references, write-only, automatic OAuth refresh, validate before use | Keep, plus copy the last three (tier C) |
| Files | Three artifact kinds + filing materials | Read-only upload directory, auto-cataloged artifact directory | Add uploads (tier C) |
| Repositories | Already runs inside the project repository | The `github_repository` resource | An equivalent already exists; not doing it |
| Web search | None; goes through MCP | A built-in tool | Not built in: a search provider must be chosen; goes through MCP registration |

**Quality and automation**

| Item | Hardesk today | Zhipu | Decision |
|---|---|---|---|
| Acceptance | Acceptance-criteria text on the task sheet; review scores; self-check / re-verification gates | Outcomes: description + scoring rubric + revision cap + independent evaluator | Add (tier D; detailed when built) |
| Evaluation | Review scores; a tuning loop was once designed | Evaluation set + scoring rubric + version comparison | Add (tier D) |
| Scheduling | The engine loops, polling intake | cron; each trigger is a new run | Add (tier D) |
| Webhooks | None | 33 event types | Add (tier D) |
| Chat channels | None | Feishu | Add (last within tier D) |
| UI sections | Agent settings + platform settings | Agent runs / resource configuration | Already aligned; new resources go into platform settings |

## 11. The decisions (2026-12-19 question-by-question review, Q1–Q28, confirmed item by item by the project owner)

### The four principles

1. **Take the union**: Zhipu's dimensions take priority, with the implementer making the call; wherever Zhipu is clearly clearer and more comprehensive at a glance, copy directly; ask only when in doubt; judge every definition after a two-sided comparison.
2. **No default vendor**: providers, models, and addresses all come from user configuration; copy no vendor-specific identifiers (the built-in toolset uses Hardesk's own name; model IDs are open strings).
3. **Complete, but not messy**: no scattered single parameters; related parameters live inside the item they belong to (thinking effort inside `model`); take Zhipu's layout, not Hardesk's current one.
4. **Configuration is a superset, not a subset**: what a field accepts is not trimmed down to what the current harness or provider supports; whether each provider honors it is up to the user's own configuration.

### Structure of the agent definition

```jsonc
// The agent definition: thirteen items, each item a bundle
{
  "id": "kernel-engineer",          // stable, used for referencing (= the file name agents/kernel-engineer.json)
  "name": "Kernel engineer",        // display name, change freely
  "description": "…",
  "metadata": { },

  "model":   { "id": "glm-5.4", "effort": "low", "params": { } },   // the model and its parameters both live here
  "harness": "pi",
  "mode":    "auto",                                                // auto | plan | ask | implement

  "tools": [                                                        // all three kinds of tools live in this one array
    { "type": "builtin", "access": "write",                         // the preset, usually derived from mode; write it only to change the default
      "configs": [ { "name": "bash", "permission_policy": "always_ask" } ] },
    { "type": "mcp", "server": "audit" }
  ],

  "system":  "You are a Linux kernel engineer...",
  "skills":  [ { "id": "linux-driver", "version": "latest" } ],
  "memory":  [ { "store": "kernel-notes", "access": "read_write" } ],

  "limits":  { },                                                   // budget, retries — tier B
  "version": 3
}
```

```jsonc
// The node: an agent + the four pieces of workflow wiring
{
  "agent":       { "type": "agent", "id": "kernel-engineer", "version": 3 },
  "instruction": "Complete the driver adaptation under kernel/",
  "receives":    [ "Kickoff acceptance spec" ],
  "delivers":    [ { "name": "Kernel interface notes", "kind": "doc" } ],
  "outputs":     [ "flow:approve", "reject:send-back" ]
}
```

The `agent` field on a node has three forms: the node writes its own (anonymous; behaves as today); a reference to some version in the library; or a reference with overrides — fields are replaced wholesale, and fields not changed follow the library.

### Decided items (what the tables do not show)

- **Identity and versions**: `id` is stable, used for referencing, and is the file name; `name` is the display name and can change freely; no separate slug. A versioned agent is stored at the project root as `agents/<name>.json`; `version` increments only when the content actually changes, and a complete snapshot of each old version is recorded in the database. Anonymous inline agents are not stored separately; they travel with the workflow file.
- **References and overrides**: by default follow the latest version, with the option to pin one; the moment a task is filed, the snapshot freezes, and later library changes never affect a running task; if a referenced agent is archived, the node is flagged red and filing is blocked.
- **Tools**: `mode` is the main knob and tool presets follow it — plan and ask map to read-only, implement and autonomous map to editable; per-tool switches and approval live in `tools`. A new node written without tools carries none; when existing nodes migrate, their preset is written in explicitly, so behavior is unchanged.
- **Memory**: memory stores are created in settings; on the agent you configure "which stores to mount, read-only or read-write, what to write". The existing card memory migrates into memory stores.
- **Environment**: introduce the name and reference now; the first version has exactly one option, "local". The reference lives in workflow-level settings.
- **The three AR pillars**: merged into the same definition, each becoming a versioned agent in the library, with AR configuration changed to reference them; the "draft → verify pillar by pillar → enable" flow is untouched.
- **Model providers**: after the two built-in defaults are removed, a new project starts from an empty form the user fills in (the project owner's words: "Filling it in yourself is best. Templates can come later."); when no provider is configured at all, prompt clearly to configure one — no silent fallback.
- **`model.params`**: the field is always there and is not trimmed per harness; a harness that cannot pass them through shows one line in the UI — "the current harness does not pass through model parameters" — a hint, not a block (this annotation was my suggestion; the project owner has approved).
- **Tiers**: A (the agent definition itself) → B (the run protocol: snapshot freezing, stop reasons, interrupt, mid-run instruction appends, event replay, budget and retries) → C (resources: memory stores, grouped credential references, file uploads, custom tools) → D (outcomes, evaluation and self-improvement, scheduled runs, webhooks, chat channels).
- **Not adopted**: one-level dynamic delegation, threads, the cloud sandbox environment blueprint, MCP intranet tunnels, GLM-specific identifiers; web search is not built in — it goes through MCP registration.
- **Terminology**: stay consistent with Zhipu's official docs — where Zhipu has a term, keep both the word and its meaning. One actual run of an agent is a "session"; Hardesk's existing node runs, chat, and AR line building all fold under this definition (I originally wanted to call it "agent run" to avoid a name collision, and reverted after the project owner asked on 2026-12-19 for terminology consistent with Zhipu's). `model.effort` is called reasoning effort; the UI previously called it thinking effort. Full term definitions are in `agent-definition/`.

### Details I decided directly (the project owner can veto)

- `model.speed` is not split out; the card's `status` merges into archive.
- Skills are injected into the prompt by the engine; do not copy "skills require the built-in toolset". MCP validates registration and enablement at save time; connectivity likewise is not pre-checked.
- The delivery block protocol (`hardesk-deliver`) and the canvas DAG are kept.
- Existing data migrates once; no long-term compatibility with both shapes.

### Scope of the global layer (Q23, project owner agreed: narrow it, don't cancel it)

The three judging questions; when something new comes along later, ask them again:

1. Does it still hold with a different agent or a different workflow? If not — it belongs to the agent definition or the workflow.
2. It holds, and it changes at runtime and is shared by multiple parties — it belongs to the global resource library.
3. It holds, but it describes "how this project runs" — it belongs to the global project configuration.

The global layer holds no agent definitions and acts as no gate (registration only means "here is what exists"); every one of these can be created and selected on the spot from the agent editing UI.

| Item | Today | Which layer | Why |
|---|---|---|---|
| Keys | A user-level vault | Global, resource library | Cannot enter the definition (decided); rotation changes one place only |
| Model providers, thinking-effort declarations | `harnesses` in `hardesk.json`; AR has a separate instance-level copy | Global, resource library | Shared by multiple agents; two places coexist, to be consolidated into one (Q26; scope still open) |
| MCP servers | An instance-level registration table | Global, resource library | Q20 |
| Skills | `SKILLS/` at the project root | Global, resource library | A skill is a whole folder and needs versioning |
| Memory stores, knowledge accumulation | The card's memory files; the knowledge page | Global, resource library | Written back at runtime; cannot be written into the definition |
| Environments | None | Global, resource library (one entry only: "local") | Q12 |
| Guard checks and the auto-merge policy (`checks`, `autoMerge`, `sensitivePaths`, `maxAutoDiffChars`, `baseBranch`) | `hardesk.json` | Global, project configuration | The merge gate uses them; they are not any agent's property |
| Registered commands | `commands` in `hardesk.json` | Global, project configuration | Script nodes use them |
| Agent cards, `pm`, `workflow.designer` | `agents` and friends in `hardesk.json` | Agent definition / workflow wiring | "Who this agent is" and "who stands at which station" |
| The three AR pillars' harness, model, thinking effort, prompt | An instance-level table | Agent definition | Q19 |
| Budget, retries | None | The agent's `limits` | Q10 |
| Task for this step, receiving and delivering artifacts, outlets, connections, gates, human nodes, the commands script nodes pick | The workflow file | workflow | "Where this step sits in this workflow" — stops holding in a different workflow |
| The bounce-back limit `loopCap`, the environment reference | The workflow's `settings` | workflow | Same as above |
| The auto-loop's four circuit-breaker values, `proposer` / `gatekeeper` | `hardesk.json` | workflow (the auto-loop is a built-in workflow) | They are that workflow's caps; tier B |
| Tasks, run records, events, artifacts, task sheets, proposals, escalation tickets | The database | Data, not configuration | Produced by running |
| Login, members, roles, invitations, multi-project and ports | Instance-level tables | People and the instance — outside this discussion | — |
| HR role templates | Hard-coded in code | Not configuration | The templates hard-code `glm-5.3-flash` / `glm-5.4`, part of the default providers being removed; the templates themselves are a later matter |
| The nine relationship types | `relations` in `hardesk.json` | The organizational face of the connection layer: stored as a file in the project, alongside `agents/` and `workflows/`, not in global settings (Q24) | They are relationships between agents, independent of any specific workflow |

### Three more decisions from the same round (Q24–Q26, the project owner's words: "Kill the default providers", "Consolidate the providers into one place", "Q24, yes")

- **Kill the default providers**: the scope is three places — the built-in Zhipu provider in `backend/harness/registry.ts`, the default `zai-coding-cn` in `backend/harness/pi.ts`, and the `glm-5.3-flash` / `glm-5.4` hard-coded into the role templates in `backend/hr.ts`. No silent fallback; a new project starts from an empty form the user fills in.
- **Consolidate providers into one place**: AR's instance-level provider table and `harnesses` in the project `hardesk.json` merge into one library. How to set the scope was still open (see below).
- **The nine relationship types stay on the organizational face of the connection layer**: they are relationships between agents, independent of any specific workflow; they are stored as a file in the project, alongside `agents/` and `workflows/`, not in global settings.

### Scope: project level only (Q27, raised by the project owner, agreed by me; how to start still to be decided)

The project owner's words: "Really it's just a set of projects, not an instance level, right? Every workflow of mine sits in a concrete project." "An instance is just overhead; it makes no sense... Take the various defined projects plus one default workspace project and add them up, and that's it." "Headquarters looks at costs by the cost and output of each concrete business project too."

Conclusion: **there is no instance-level configuration**; resources and configuration all belong to the project, and the "global layer" described above is in fact the project layer. Today the instance level has 11 tables in total: the 8 for login and members stay; the 1 for MCP registration and the 2 for AR configuration move into the project.

Three places that change with it:

- AR's "configure one set at the instance level, shared by all projects" (decided 2026-12-08) becomes one set per project.
- The glossary entry "MCP global settings = managed uniformly by the Hardesk instance" becomes project-level.
- The two coexisting provider places disappear automatically; only the project `hardesk.json` place remains.

Two things that live outside the project but do not count as instance-level configuration:

- **Keys**: a user-level safe; the project configuration holds only references.
- **Login accounts**: people belong to the deployment, not to a project; membership belongs to the project.

Cost accounting: a session records its spend → task → workflow → project; Hardesk's own spending goes into the default workspace project; to see the whole instance, add the projects up.

### How a new project starts (Q28, decided by the project owner)

- **Do A first: start blank.** Providers and MCP are filled in by the user. The three AR pillars are three definitions built into the product, carrying only the method (responsibilities and prompts), not models; the first time a line is built in some project, they land in that project's `agents/`, with models chosen and verified inside that project. The default workspace project is an ordinary project that exists the moment the product is installed, hosting work that belongs to no business project (for example Hardesk's own self-improvement line), and it is also the catch-all bucket for costs.
- **The end state is B, later:** the default workspace project serves as the template source; a new project starts from a copy of it (providers, MCP, skills, the pillars' model choices), and from then on each diverges independently.

### Still open

Nothing. The details of tiers B, C, and D each get their own question-by-question review before implementation.

## 12. Implementation order

- **No implementation yet**: another session is working in the same workspace on the "Zod as the single source of truth" refactor; start after it finishes and the project owner gives the word.
- **Order**: remove the default providers (a separate small plan, a separate commit) → tier A, the agent definition (the canvas part is developed directly in the product as of 2026-12-21, with no separate prototype) → merge in the three AR pillars → tier B → tier C → tier D. Tiers B, C, and D each get another question-by-question review of their details before implementation.
- **Known cost**: batches 7 and 8 of that refactor will first write the agent-related schemas in the old shape, and they will be reworked once implementation starts here.
- **Scope of removing the default providers (three places)**: the built-in Zhipu provider in `backend/harness/registry.ts` and the default `zai-coding-cn` in `backend/harness/pi.ts`, both already on `origin/master`; plus the `glm-5.3-flash` / `glm-5.4` hard-coded into the role templates in `backend/hr.ts`. Three test spots depend on the first two (`harness-providers` 18 places, `serve` 2 places, `thinking` 1 place).
- **Folded into the first batch along the way**: delete AR's instance-level provider table, so providers exist only in the project `hardesk.json`; move MCP registration and AR configuration from the instance level into the project; move the nine relationship types out of `hardesk.json` into their own file in the project, alongside `agents/` and `workflows/`.
- **Glossary entries to change**: "MCP global settings = managed uniformly by the Hardesk instance" becomes project-level; the "agent card" and "agent node" entries merge into one agent-definition entry, with the node entry reduced to workflow wiring; memory store is added.
- **Later**: the default workspace project as template source (B in Q28); provider templates (Q22); HR role templates.

## Appendix: pages read (25)

Getting started: [Overview](https://docs.bigmodel.cn/cn/managed-agents/overview)

Defining an agent: [Define an agent](https://docs.bigmodel.cn/cn/managed-agents/agent-setup) · [Tools](https://docs.bigmodel.cn/cn/managed-agents/tools) · [Connect MCP](https://docs.bigmodel.cn/cn/managed-agents/mcp) · [MCP intranet tunnels](https://docs.bigmodel.cn/cn/managed-agents/mcp-tunnels) · [Tool permissions](https://docs.bigmodel.cn/cn/managed-agents/permission-policies) · [Agent Skills](https://docs.bigmodel.cn/cn/managed-agents/skills) · [Multi Agent](https://docs.bigmodel.cn/cn/managed-agents/multiagent)

Configuring the runtime environment: [Configure the runtime environment](https://docs.bigmodel.cn/cn/managed-agents/cloud-environment) · [Self-hosted sandbox](https://docs.bigmodel.cn/cn/managed-agents/self-hosted)

Running sessions: [Create a session](https://docs.bigmodel.cn/cn/managed-agents/create-session) · [Manage sessions](https://docs.bigmodel.cn/cn/managed-agents/session-operations) · [Session threads](https://docs.bigmodel.cn/cn/managed-agents/threads) · [Events and streaming output](https://docs.bigmodel.cn/cn/managed-agents/events) · [Define outcomes for tasks](https://docs.bigmodel.cn/cn/managed-agents/outcomes) · [Credential management](https://docs.bigmodel.cn/cn/managed-agents/vaults)

Context and memory: [Files](https://docs.bigmodel.cn/cn/managed-agents/files) · [Memory](https://docs.bigmodel.cn/cn/managed-agents/memory-stores) · [Access GitHub repositories](https://docs.bigmodel.cn/cn/managed-agents/github-repository)

Evaluation and automation: [Evaluation and self-improvement](https://docs.bigmodel.cn/cn/managed-agents/evaluation) · [Scheduled runs](https://docs.bigmodel.cn/cn/managed-agents/deployments) · [Webhook notifications](https://docs.bigmodel.cn/cn/managed-agents/webhooks) · [Connect chat channels](https://docs.bigmodel.cn/cn/managed-agents/channels)

Reference: [Protocol versions and compatibility](https://docs.bigmodel.cn/cn/managed-agents/protocol-versions) · [FAQ](https://docs.bigmodel.cn/cn/managed-agents/faq)

Not read: the two quick starts, Z Agent Builder Skill, console session debugging, preinstalled sandbox environments, the API reference, and four best-practice pieces (intelligent customer service, legal assistant, cyber security assistant, data analysis expert).

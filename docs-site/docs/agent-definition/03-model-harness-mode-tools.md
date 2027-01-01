---
title: "03 Model, harness, mode, tools, skills, memory, limits"
sidebar_position: 3
---

> **Status:** **Design finalized; step 1 (default vendor removed, resources moved into the project) shipped 2026-12-20, tier A shipped 2026-12-21, tiers B and C shipped 2026-12-21, tier D shipped 2026-12-22.** Everything in this chapter is live; for step-by-step UI walkthroughs see [09](09-walkthrough.md).
>
> This chapter covers the fine print of the seven groups in the agent definition — for each group it gives the definition, the values, the defaults, where it is configured, and how it takes effect, plus how it compares with Zhipu Managed Agents. The full field table, versioning and lifecycle are in [02 Agent](02-agent.md); providers, the vault, MCP registration, the skill library and the memory store — those resources themselves are in [06 The project layer](06-project.md), which this chapter only references without repeating; an actual run is a session, and how sessions run is in [05 Runtime](05-runtime.md). The reasoning behind each choice is in section 11 of [the comparison document](../rationale/zhipu-managed-agents.md).

| Group | Status | In one sentence |
|---|---|---|
| `model` | shipped | Same shape as Zhipu; `params` is Hardesk-only, `speed` dropped |
| `harness` | shipped | Hardesk-only; values `pi` / `dsh` |
| `mode` | shipped | Hardesk-only; the main knob for tool presets, and the preset is what actually executes |
| `tools` | shipped | Three kinds of entries in one array, same structure as Zhipu; per-tool switches, approval, and custom tools are all live |
| `skills` | shipped | Union of fields; `version` pinning is live; the body is injected into the prompt |
| `memory` | shipped | Mount fields same as Zhipu, moved up into the definition; the store resource is in [06](06-project.md) |
| `limits` | shipped | Hardesk-only; Zhipu's `budget` is always null |

**Live behavior (as of 2026-12-22)**: the mode derives the tool preset — `auto` / `implement` get write tools, `plan` / `ask` get read-only, and no `tools` means no tools. Per-tool switches (`enabled`) and approval (`permission_policy`), `model.params` passthrough (Pi passes it through on the OpenAI-compatible interface), skill `version` pinning, and memory-mount read-back are all live. When MCP and the built-in toolset coexist, an agent carrying the built-in toolset does not get MCP tools attached — a runtime reality stated in the UI.

## 1. Model (`model`)

**What it is:** the model that drives the session and its call parameters. Same shape as Zhipu: `{ "id", "effort", "params" }`, for example `{ "id": "glm-5.4", "effort": "low", "params": { } }`.

| Field | Values | Default | Rules and effect |
|---|---|---|---|
| `id` | open string | required | Not any one provider's reserved value (`glm-5.3` and the like are only examples). Must be bound to exactly one provider's model list in this project — validated at save time; the provider itself is in [chapter 06](06-project.md), and a new project starts blank with no default vendor |
| `effort` | reasoning effort (the UI label is "推理强度（effort）") | optional | The tier must be one the model declares at the provider (the thinking setting in the provider's configuration); no fixed tier set is hard-coded. Zhipu models use the three tiers `low / high / max`; Hardesk does not build that set in |
| `params` | free-form key-value object | optional | **Hardesk-only.** Other call parameters passed to the model |

- **`params` takes the superset; the effect depends on the harness**: what you can fill in is not trimmed down by the harness; whether each provider accepts it is up to whoever configures it. The current behavior: Pi passes `params` through only on the **OpenAI-compatible interface** (as samplingParams); the **anthic-messages interface does not accept them** — an event is recorded before the run and the task console shows "the current harness does not pass through: …". The save is not blocked and the field is not deleted (this matches the "configuration takes the superset" principle in [chapter 01](01-overview.md)).
- **No separate `speed` field**: Zhipu's `model` object can also carry `speed` (currently only `standard`); Hardesk does not add a field for it. Any model parameter you need to pass goes through `params` (superset, see above).
- **The model list comes from the project**: Zhipu hard-codes its available models on the platform side (the GLM family); Hardesk's list comes from the providers configured in the project ([chapter 06](06-project.md)). The agent definition only references an `id`; it never describes how to connect.
- Compared with Zhipu: same shape (`id` + `effort`); the differences are an open `id`, the added `params`, and `speed` dropped.

> **Tip:** `params` takes the superset; when a parameter cannot be passed through you get a warning, not a block — if model behavior changes abruptly after you switch harnesses or interfaces, first check whether the parameters were not passed through (the task console states "the current harness does not pass through: …").

## 2. Harness (`harness`, Hardesk-only)

**What it is:** the program that drives the model loop and executes tools. The model itself only does "read context → continue generating"; the loop of "parse tool call → execute → hand the result back → generate again" is run by the harness. The value is a harness identifier string: `pi` / `dsh` (deepseek-harness). Where it is configured: the harness item on the agent editing page; the settings page's "Harness tools" section shows install status. Effect: each agent routes by its own `harness` field, and the session runs on the harness in the definition.

**Key properties:**

- How tools are executed, and whether `model.params` passes through, is decided by the harness — that is exactly why `params` only warns and does not block.
- **The event stream, interrupts, and mid-run instruction delivery rely on Pi's RPC mode**; `dsh` has no event stream — it records only the final reply and total usage (see [chapter 05](05-runtime.md)).
- Choosing a harness means choosing a program; declaring model providers and effort tiers belongs to the project layer ([chapter 06](06-project.md)). Keep the two decisions separate.
- **Zhipu has no such dimension**: its loop is driven by the platform and invisible to the definition author, and its agent documentation has no corresponding field. Hardesk is self-hosted locally; the loop runs in its own program, so it must be chosen explicitly.

## 3. Mode (`mode`, Hardesk-only)

**What it is:** how far this agent is allowed to go — four modes; it is also the main knob for tool presets. Where it is configured: the mode item on the agent editing page. Effect: it derives the built-in toolset's default preset and adds one matching line of behavior instructions to the system prompt.

| Value | Meaning | Tool preset |
|---|---|---|
| `auto` | autonomous execution | editable (read and write both on) |
| `plan` | plans only | read-only |
| `ask` | answers questions only | read-only |
| `implement` | implementation | editable |

**Rules:**

- The tool preset follows the mode: plans-only and ask-only map to read-only tools; implement and auto map to editable ones. The preset is only a default — individual tools can still be changed in `tools` (next section).
- Example: a review agent gets `plan`, a Q&A agent gets `ask`, an implementation agent gets `implement`, long-running task agents get `auto`.
- The mode also adds one matching line of behavior instructions to the system prompt; it does not change the harness mechanism.
- Agents with no mode set (existing ones): the tool preset stays explicitly written and behavior is unchanged.
- Compared with Zhipu: Zhipu has no such dimension. Hardesk folds "how far the agent is allowed to go" into one explicit mode instead of relying on prompt self-discipline.

## 4. Tools (`tools`)

**What it is:** the tools the agent can use in a session. Three kinds of entries share one array, with entry structure the same as Zhipu's (`type` plus each kind's own fields):

```jsonc
"tools": [
  { "type": "builtin", "configs": [ … ] },                // built-in toolset; the preset is derived from mode — write access only to change the default
  { "type": "mcp", "server": "audit", "configs": [ … ] }, // MCP toolset, referencing a server registered in the project
  { "type": "custom", "name": "…", "input_schema": { … } } // custom tool
]
```

### Built-in toolset (`builtin`)

- Contents: read, write, edit, search, list directories, run commands. Tool names are Hardesk's own, not copies of Zhipu's dated toolset identifiers (`agent_toolset_20260601`). "Search" means local text search; web search is not part of the built-in toolset — it goes through MCP registration.
- The preset follows the mode; per tool you can change `enabled` and set `permission_policy`.
- Two-level inheritance, same as Zhipu: the toolset-level default (playing the role of Zhipu's `default_config`) is derived from the mode, and fields omitted in a per-tool entry (`configs`) fall back to that level's default — `enabled` defaults to on, `permission_policy` defaults to `always_allow`.

### MCP toolset (`mcp`)

- References one MCP server registered in the project: `{ "type": "mcp", "server": "audit" }`; you can set per-tool switches and approval, with the same inheritance rules as the built-in toolset.
- **MCP goes through project registration; addresses are never written directly in the agent.** Server addresses and credentials (the vault) are in [chapter 06](06-project.md). You can "Add MCP" right in the agent's tools area — it registers and selects on the spot — following n8n's way of creating credentials inside a node.
- **Validate before use**: before a node that references MCP starts running, Hardesk validates first — resolve credentials, refresh OAuth that is about to expire, probe connectivity once; failing validation stops and waits for a human with the reason stated (see [chapter 05](05-runtime.md) for the stop reason).
- You can "turn everything off by default and allow only a reviewed few": switch `enabled` off at the toolset level and turn tools on one by one; tools the server adds later are inactive by default (same as Zhipu).
- **Coexisting with the built-in toolset**: an agent carrying the built-in toolset gets no MCP tools attached — that is the runtime reality, stated in the UI; agents with only MCP entries attach MCP normally.
- Compared with Zhipu: Zhipu writes `mcp_servers` directly in the agent definition (name + URL, credentials configured separately at session time) and then references them with `mcp_toolset` entries; Hardesk keeps only a single reference entry, registered at the project layer — on save, Hardesk validates that the referenced server is registered and enabled, and validate-before-use runs again at node start.

### Hardesk's own tools (reserved server id `hardesk`)

- One entry needs no registration: `{ "type": "mcp", "server": "hardesk" }`. It references Hardesk's own tools. They ship with the engine and ride the same MCP path — per-tool switches, approval and the audit trail all work the same way. The id `hardesk` is reserved; the registry refuses it.
- Tools: `file_task` files a task on an existing workflow, with the same checks as filing from the workbench (title, hard acceptance criteria, a workflow that can run now, frozen snapshots). `external` records where the task comes from — an opaque key, a link, and a line for the merge commit body — and Hardesk stores it without interpreting it: the agent fills it because it knows the system it read from (GitHub, Gitea, a ticket tracker), and Hardesk itself has no knowledge of any of them. `list_tasks` lists tasks by that key, by `id` or by `status`, each row carrying its source, its merge commit and the outcome of the last merge-gate attempt.
- Why it exists: an agent's process never receives the database connection (by design), so an agent cannot file through the CLI or the API. Before this, agents could only change files in the repository; tasks were out of reach.
- Who grants it: whoever can edit the agent definition. Each filing is recorded on the new task (who filed, through which tool). It is filing and reading only — not signing, rejecting or editing someone else's task.

### Custom tools (`custom`)

- **What it is:** a tool whose execution is handed to a human. The entry is `{ "name", "description", "input_schema" }`; field constraints carry over verbatim from Zhipu's spec: `name` 1–128 characters, must not start with `mcp__`, no duplicate names within one agent; `description` 1–4096 characters; `input_schema` must be an object and contain `properties`.
- **Effect**: when the agent wants to use one, it outputs `{"custom_tool": "name", "input": {…}}` in the delivery block → the task stops and waits for a human ("Tool result pending") → a human presses "Send tool result" in the task console, or calls the session events API with `user.custom_tool_result` → the result lands as the artifact "Tool result · `<tool name>`" → the node reruns with the result and the session continues.
- Compared with Zhipu: Zhipu's host program executes and returns automatically; in Hardesk the executor is a **human** — the run stops at the task console until the result is pasted back. Everything else (initiated by the model, result handed back, session continues) is the same.

### Permission policy

- Same as Zhipu: `always_allow` executes automatically; `always_ask` pauses and waits for a human to approve. Values and forms are identical: `{ "type": "always_ask" }`.
- **Effect**: a tool with `permission_policy: always_ask` is withheld for **that run** — when the agent needs it, it outputs `{"ask_tool": "tool name", "reason": "…"}` in the delivery block → the task stops and waits for a human ("Tool approval"; the session returns to `idle` with `requires_action`, see [chapter 05](05-runtime.md)) → a human presses "Approve" or "Reject" in the task console (a rejection can carry a note, handed to the node as a "human note" artifact) → **after approval the node reruns with that one tool, effective for this step only and never remembered**; after rejection the node reruns without the tool. MCP tools follow the same rules.
- A denied tool does not execute; the agent receives a "call denied" result carrying the reason and keeps working. There is no middle form of "remember this decision".
- The permission policy governs when an enabled tool executes; to remove a tool entirely, use `enabled: false`. The division of labor is the same as Zhipu's.
- Custom tools do not go through the permission policy — their invocation itself stops and waits for a human to return the result (see above).

### Defaults and migration

- A new agent without `tools` has no tools (same as Zhipu: omission equals an empty array, and built-in tools are never enabled automatically).
- Existing nodes are not migrated (the principle settled on 2026-12-20: old shapes are dropped outright, no migration code).

> **Note:** a new agent without `tools` has no tools — omission equals an empty array, and built-in tools are not enabled automatically; the mode's tool preset applies to the built-in toolset entries you write out.

## 5. Skills (`skills`)

**What it is:** domain knowledge packages attached to an agent. A skill is a versioned folder (`SKILL.md` plus companion files) stored in the project's skill library at `SKILLS/<id>/` ([chapter 06](06-project.md)); the agent holds only a reference. Where it is configured: the skill mounts on the agent editing page; the settings page's "Skills" section manages the library.

| Field | Values | Default | Notes |
|---|---|---|---|
| `id` | skill identifier | required | points at one skill in the skill library |
| `version` | a concrete version or `latest` | omitted = follow the newest | omitted or `latest`: follow the newest; a concrete version: pinned |
| `mode` | `pinned` / `auto` / `disabled` | omitted = pinned | **Hardesk-only** binding style: pinned = the full skill body goes into the system prompt; auto = the skill only joins the skill pool, with the directory handed to the harness to fetch on demand; disabled = attached but inert. A lone string means pinned |

- **When the version is fixed**: resolved and fixed when the session is created, unchanged afterwards. A pinned version that was never recorded, or a skill that is not in the library, means the step cannot run — the task stops and waits for a human with the reason stated.
- **The library carries versions**: the `SKILL.md` frontmatter may declare `version`; full body snapshots of older versions are recorded in `skill_versions`; the settings page's skills section can upload new versions and retire a skill (retiring keeps the recorded snapshots, but references that follow the latest will fail).
- **How it reaches the model**: Hardesk injects the skill body into the prompt. Therefore Hardesk does **not** copy Zhipu's rule that "when `skills` is non-empty, the built-in toolset must also be declared" — that constraint exists because Zhipu mounts skills as a directory that is read with file tools; Hardesk does not take that path.
- Compared with Zhipu: the fields are a union — Zhipu's `{type, skill_id, version}` plus Hardesk's `mode`, with `skill_id` renamed to `id`. Zhipu splits built-in directories (`type: zai`) from custom uploads (`type: custom`); Hardesk does not split, everything points at the project skill library. This spec sets no hard cap on how many skills one agent can carry (Zhipu allows 20).
- Creating the library, uploading new versions and retiring a skill are covered in [chapter 06](06-project.md).

> **Tip:** a skill's version is fixed at session creation — if the skill library gains a new version while a session is running, running sessions are unaffected; to reproduce results, pin the version explicitly.

## 6. Memory mounts (`memory`)

**What it is:** the agent declares which memory stores it uses. The store itself is a project resource — creating stores, contents, version records and redaction all live in [chapter 06](06-project.md) and the settings page's "Memory" section; the agent only configures the mount.

| Field | Values | Default | Notes |
|---|---|---|---|
| `store` | memory store reference | required | a memory store registered in the project (the project root's `memory/<store>/`) |
| `access` | `read_only` / `read_write` | no default; chosen explicitly | read-only or writable |
| `instructions` | optional text | optional | tells the agent what this store is for and how to write to it; Zhipu caps it at 4096 characters |

- **The fields are the same as Zhipu's mounts**: `access` and `instructions` keep Zhipu's words and meaning.
- **Effect**: before a node starts, the engine copies the store into the task workspace at `memory/<store>/`; read-only stores are **never written back**; writable stores are written back to the project store after delivery, one immutable version record per file (who, which task, before/after summaries), and can be redacted (content and paths erased, the record numbering stays unbroken). **Memory does not travel on the task branch** — the commit lands on the main repository's current branch and contains only these paths, so the merge gate never touches it. An unattended round (scheduled runs, channels) runs in the main repository root and commits changed files of writable stores as versions when it wraps up.
- Compared with Zhipu: **the position differs** — Zhipu mounts through `resources` at session creation (at most 8 per session, `access` defaults to `read_write` when omitted); Hardesk writes the mount into the agent definition, chosen explicitly in the UI, and it is fixed with the definition snapshot at session creation. This spec sets no hard cap on how many stores one agent can mount.
- Runtime behavior (memory shows up as files, every write produces an immutable version record, redaction is available) is the same as Zhipu's and belongs to [chapter 06](06-project.md); the memory files on the old cards are not migrated, and the memory store starts empty.

## 7. Limits (`limits`, Hardesk-only)

**What it is:** two fuses on a single agent run. Where it is configured: the run-limits item on the agent editing page; both fields may be omitted, and omitting one simply means that fuse is not installed.

| Field | Meaning | Values | When the cap is hit |
|---|---|---|---|
| `maxCredits` | the usage cap for one invocation | integer; the unit matches the settings page's "Usage" view (1 token = 1 credit) | the invocation is terminated at once; the task stops and waits for a human, stating how much was used |
| `maxRetries` | how many times a retryable failure is automatically rerun | integer | when exhausted it reports "retries exhausted" (`retries_exhausted`) and stops for a human; see [chapter 05](05-runtime.md) |

- **Zhipu has no such dimension**: its `budget` field is always null (the original page notes that session-level spending caps are unsupported on the platform); Hardesk adds it.
- Fields and execution shipped together (tier B, 2026-12-21) — no placeholder fields.

## 8. The seven groups together

The fine print of every group lands on the same definition. Example (illustrative; the remaining fields such as `id`, `name`, `system` and the version rules are in [chapter 02](02-agent.md)):

```jsonc
{
  "model":   { "id": "glm-5.4", "effort": "low", "params": { } },  // open id; tiers are declared by the provider
  "harness": "pi",                                                 // the program that drives the loop
  "mode":    "auto",                                               // tool preset: editable

  "tools": [
    { "type": "builtin",                                           // preset derived from auto, no access written
      "configs": [ { "name": "bash", "permission_policy": { "type": "always_ask" } } ] },
    { "type": "mcp", "server": "audit" }                           // references an MCP server registered in the project
  ],

  "skills":  [ { "id": "linux-driver", "version": "latest" } ],    // resolved and fixed at session creation
  "memory":  [ { "store": "kernel-notes", "access": "read_write",
                 "instructions": "Distill conclusions and sources for kernel interfaces." } ],

  "limits":  { "maxCredits": 200000, "maxRetries": 2 }             // usage cap per invocation, auto-rerun count
}
```

---

For the item-by-item choices across the seven groups, see [07 Glossary: comparison and index](07-glossary.md). The previous chapter is [02 Agent](02-agent.md); the next is [04 The workflow layer](04-workflow.md).

---
title: "03 Model, harness, mode, tools, skills, memory, limits"
sidebar_position: 3
---

> **Status:** **Design finalized; step 1 (default vendor removed, resources moved into the project) shipped on 2026-12-20, and tier A (the agent definition and its versioned library, the three reference forms in a node, the canvas "+" that adds the next node; the legacy development line retired) shipped on 2026-12-21; tiers B–D are not implemented yet** (settled 2026-12-19 in a question-by-question review with the project owner). Before implementation, this set is the design baseline; for current-state terminology see the root-level [GLOSSARY.md](https://github.com/WildSoul47/hardesk/blob/master/GLOSSARY.md).
>
> This chapter covers the fine print of the seven groups in the agent definition — for each group it gives the definition, the values, the rules, and how it compares with Zhipu Managed Agents. The full field table, versioning and lifecycle are in [02 Agent](02-agent.md); providers, the vault, MCP registration, the skill library and the memory store — those resources themselves are in [06 The project layer](06-project.md), which this chapter only references without repeating; an actual run is a session, and how sessions run is in [05 Runtime](05-runtime.md). The reasoning behind each choice is in section 11 of [the comparison document](../rationale/zhipu-managed-agents.md).

| Group | Status | In one sentence |
|---|---|---|
| `model` | shipped (tier A); `params` passthrough not wired yet | Same shape as Zhipu; `params` is Hardesk-only, `speed` dropped |
| `harness` | shipped (tier A) | Hardesk-only; values `pi` / `dsh` |
| `mode` | shipped (tier A) | Hardesk-only; the main knob for tool presets, and the preset is what actually executes |
| `tools` | shipped (tier A); per-tool switches and approval not wired yet; custom tools not implemented yet (tier C) | Three kinds of entries in one array, same structure as Zhipu |
| `skills` | shipped (tier A); `version` pinning not wired yet | Union of fields; the body is injected into the prompt |
| `memory` | field shipped (tier A), execution not wired yet; store resources not implemented yet (tier C) | Mount fields same as Zhipu, moved up into the definition |
| `limits` | not implemented yet (tier B) | Hardesk-only; Zhipu's `budget` is always null |

**What actually executes (after tier A, 2026-12-21)**: only the tool preset derived from the mode — `auto` / `implement` get write tools, `plan` / `ask` get read-only, and no `tools` means no tools. Four things — per-tool switches and approval, `model.params` passthrough, skill `version` pinning, and memory mounts — have their fields, UI, and save-time validation in full but are not wired into execution; the UI labels them "not wired yet" without blocking the save. MCP tools are attached only when the agent carries no built-in toolset — for now a node with a built-in toolset gets no MCP tools, with a note left in the events (a known limitation stated in the UI).

## 1. Model (`model`)

**What it is:** the model that drives the session and its call parameters. Same shape as Zhipu: `{ "id", "effort", "params" }`, for example `{ "id": "glm-5.4", "effort": "low", "params": { } }`.

| Field | Values | Rules |
|---|---|---|
| `id` | open string | Not any one provider's reserved value (`glm-5.3` and the like are only examples). Must be bound to exactly one provider in the project — validation carries over as-is; the provider itself is in [chapter 06](06-project.md) |
| `effort` | reasoning effort (formerly labeled "thinking effort" in the UI) | Tiers are declared per model at the provider (same approach as today); no fixed tier set is hard-coded. Zhipu models use the three tiers `low / high / max`; Hardesk does not build that set in |
| `params` | free-form key-value object | **Hardesk-only.** Other call parameters passed to the model |

- **`params` takes the superset**: what you can fill in is not trimmed down by the harness; whether each provider accepts it is up to whoever configures it. When the harness cannot pass a parameter through, the UI only shows "the current harness does not pass through model parameters" — it does not block and does not delete the field (this matches the "configuration takes the superset" principle in [chapter 01](01-overview.md)).
- **No separate `speed` field**: Zhipu's `model` object can also carry `speed` (currently only `standard`); Hardesk does not add a field for it. Any model parameter you need to pass goes through `params` (superset, see above).
- **The model list comes from the project**: Zhipu hard-codes its available models on the platform side (the GLM family); Hardesk's list comes from the providers configured in the project ([chapter 06](06-project.md)). The agent definition only references an `id`; it never describes how to connect.
- Compared with Zhipu: same shape (`id` + `effort`); the differences are an open `id`, the added `params`, and `speed` dropped.

> **Tip:** `params` takes the superset; when a parameter cannot be passed through you get a warning, not a block — if model behavior changes abruptly after you switch harnesses, first check whether the parameters were not passed through.

## 2. Harness (`harness`, Hardesk-only)

**What it is:** the program that drives the model loop and executes tools. The model itself only does "read context → continue generating"; the loop of "parse tool call → execute → hand the result back → generate again" is run by the harness. The value is a harness identifier string: `pi` / `dsh` (deepseek-harness).

**Key properties:**

- How tools are executed, and whether `model.params` passes through, is decided by the harness — that is exactly why `params` only warns and does not block.
- Choosing a harness means choosing a program; declaring model providers and effort tiers belongs to the project layer ([chapter 06](06-project.md)). Keep the two decisions separate.
- **Zhipu has no such dimension**: its loop is driven by the platform and invisible to the definition author, and its agent documentation has no corresponding field. Hardesk is self-hosted locally; the loop runs in its own program, so it must be chosen explicitly.

## 3. Mode (`mode`, Hardesk-only)

**What it is:** how far this agent is allowed to go — four modes; it is also the main knob for tool presets.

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
  { "type": "custom", "name": "…", "input_schema": { … } } // custom tool (not implemented yet, tier C)
]
```

### Built-in toolset (`builtin`)

- Contents: read, write, edit, search, list directories, run commands. Tool names are Hardesk's own (decided at implementation time), not copies of Zhipu's dated toolset identifiers (`agent_toolset_20260601`). "Search" means local text search; web search is not built in — it goes through MCP registration.
- The preset follows the mode; per tool you can change `enabled` and set `permission_policy`.
- Two-level inheritance, same as Zhipu: the toolset-level default (playing the role of Zhipu's `default_config`) is derived from the mode, and fields omitted in a per-tool entry (`configs`) fall back to that level's default — `enabled` defaults to on, `permission_policy` defaults to `always_allow`.

### MCP toolset (`mcp`)

- References one MCP server registered in the project: `{ "type": "mcp", "server": "audit" }`; you can set per-tool switches and approval, with the same inheritance rules as the built-in toolset.
- **MCP goes through project registration; addresses are never written directly in the agent.** Server addresses and credentials (the vault) are in [chapter 06](06-project.md). You can "Add MCP" right in the agent's tools area — it registers and selects on the spot — following n8n's way of creating credentials inside a node.
- You can "turn everything off by default and allow only a reviewed few": switch `enabled` off at the toolset level and turn tools on one by one; tools the server adds later are inactive by default (same as Zhipu).
- Compared with Zhipu: Zhipu writes `mcp_servers` directly in the agent definition (name + URL, credentials configured separately at session time) and then references them with `mcp_toolset` entries; Hardesk keeps only a single reference entry. The registration model carries over as-is — on save, Hardesk validates that the referenced server is registered and enabled; neither side pre-checks connectivity, failures surface at runtime.

### Custom tools (`custom`, not implemented yet, tier C)

- `{ "name", "description", "input_schema" }`: the model initiates the call, Hardesk executes it and hands the result back, and the session continues.
- Field constraints carry over verbatim from Zhipu's spec: `name` 1–128 characters, must not start with `mcp__`, no duplicate names within one agent; `description` 1–4096 characters; `input_schema` must be an object and contain `properties`.

### Permission policy

- Same as Zhipu: `always_allow` executes automatically; `always_ask` pauses the session and waits for a human to approve. Values and forms are identical: `{ "type": "always_ask" }`.
- A denied tool does not execute; the agent receives a "call denied" result carrying the reason and keeps working. There is no middle form of "remember this decision".
- The permission policy governs when an enabled tool executes; to remove a tool entirely, use `enabled: false`. The division of labor is the same as Zhipu's.
- Stopping to wait for a human while an approval is pending is a runtime wait state; the semantics of events and stop reasons are in [chapter 05](05-runtime.md).
- How approval applies to the not-yet-implemented custom tools will be decided when tier C work starts.

### Defaults and migration

- A new agent without `tools` has no tools (same as Zhipu: omission equals an empty array, and built-in tools are never enabled automatically).
- Existing nodes are not migrated (the principle settled on 2026-12-20: old shapes are dropped outright, no migration code).

> **Note:** a new agent without `tools` has no tools — omission equals an empty array, and built-in tools are not enabled automatically; the mode's tool preset applies to the built-in toolset entries you write out.

## 5. Skills (`skills`)

**What it is:** domain knowledge packages attached to an agent. A skill is a versioned folder (`SKILL.md` plus companion files) stored in the project's skill library ([chapter 06](06-project.md)); the agent holds only a reference.

| Field | Values | Notes |
|---|---|---|
| `id` | skill identifier | points at one skill in the skill library |
| `version` | optional | omitted or `latest`: follow the newest; a concrete version: pinned |
| `mode` | `pinned` / `auto` / `disabled` | **Hardesk-only** binding style: pinned = the full skill body goes into the system prompt; auto = the skill only joins the skill pool and the body is fetched when used; disabled = attached but inert. A lone string means pinned |

- **When the version is fixed**: same as Zhipu — resolved and fixed when the session is created, unchanged afterwards; pinning a version explicitly suits reproduction and production acceptance.
- **How it reaches the model**: Hardesk injects the skill body into the prompt. Therefore Hardesk does **not** copy Zhipu's rule that "when `skills` is non-empty, the built-in toolset must also be declared" — that constraint exists because Zhipu mounts skills as a directory that is read with file tools; Hardesk does not take that path.
- Compared with Zhipu: the fields are a union — Zhipu's `{type, skill_id, version}` plus Hardesk's `mode`, with `skill_id` renamed to `id`. Zhipu splits built-in directories (`type: zai`) from custom uploads (`type: custom`); Hardesk does not split, everything points at the project skill library.
- Creating the library, uploading new versions and retiring a skill are covered in chapter 06; the cap on how many skills one agent can carry is undecided (Zhipu allows 20).

> **Tip:** a skill's version is fixed at session creation — if the skill library gains a new version while a session is running, running sessions are unaffected; to reproduce results, pin the version explicitly.

## 6. Memory mounts (`memory`)

**What it is:** the agent declares which memory stores it uses. The store itself is a project resource — creating stores, contents, version records and redaction all live in [chapter 06](06-project.md); the agent only configures the mount.

| Field | Values | Notes |
|---|---|---|
| `store` | memory store reference | a memory store registered in the project |
| `access` | `read_only` / `read_write` | read-only or writable |
| `instructions` | optional text | tells the agent what this store is for and how to write to it; Zhipu caps it at 4096 characters |

- **The fields are the same as Zhipu's mounts**: `access` and `instructions` keep Zhipu's words and meaning.
- Compared with Zhipu: **the position differs** — Zhipu mounts through `resources` at session creation (at most 8 per session, `access` defaults to `read_write` when omitted); Hardesk writes the mount into the agent definition, chosen explicitly in the UI, and it is fixed with the definition snapshot at session creation.
- Runtime behavior (memory shows up as files, every write produces an immutable version record, redaction is available) is the same as Zhipu's and belongs to chapter 06; the memory files on the old cards are not migrated (the tier-C memory store starts empty).
- The cap on how many memory stores one agent can mount is undecided; Zhipu allows at most 8 per session.

## 7. Limits (`limits`, Hardesk-only, not implemented yet, tier B)

**What it is:** two fuses on a single agent run.

| Concept | Meaning | When the cap is hit |
|---|---|---|
| Budget | the usage cap for this session | stop |
| Retry | the maximum number of retryable failures | report "retries exhausted" |

- **Zhipu has no such dimension**: its `budget` field is always null (the original page notes "the platform does not yet support session-level spending caps"); Hardesk adds it.
- Field names, value units, and the hookup to stop reasons ("retries exhausted", see [chapter 05](05-runtime.md)) get their own question-by-question review before tier B work starts ([chapter 08](08-roadmap.md)); **fields and execution are built together — no placeholder fields**.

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

  "limits":  { }                                                   // fill in budget and retries when tier B ships
}
```

---

For the item-by-item choices across the seven groups, see [07 Glossary: comparison and index](07-glossary.md). The previous chapter is [02 Agent](02-agent.md); the next is [04 The workflow layer](04-workflow.md).


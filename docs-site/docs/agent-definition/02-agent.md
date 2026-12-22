---
title: "02 Agent: definition, fields, versioning and references"
sidebar_label: 02 Agent
sidebar_position: 2
---

> **Status:** **Design finalized; step 1 (default vendor removed, resources moved into the project) shipped 2026-12-20, tier A shipped 2026-12-21, tiers B and C shipped 2026-12-21, tier D shipped 2026-12-22.** Everything in this chapter is live; for step-by-step UI walkthroughs see [09](09-walkthrough.md).
>
> This chapter covers the agent definition itself: what it is, which thirteen fields it has, how to save it to the library, versioning and the lifecycle, and how to reference it from nodes. The details inside the fields (model, harness, mode, tools, skills, memory mounts, limits) belong to [chapter 03](03-model-harness-mode-tools.md); the workflow wiring on nodes (task for this step, receiving and delivering artifacts, outlets, connections) belongs to [chapter 04](04-workflow.md) — this chapter only links there and does not expand on it.

## 1. Definition

Same as Zhipu: **an agent is a reusable, versioned configuration** that defines the agent's role and capabilities — the model, the system prompt, tools, MCP, and skills bundled together. Hardesk adds four more things to the same bundle: the harness, the mode, memory mounts (`memory`), and run limits (`limits`).

"Who you are" and "what to do this time" are kept separate:

- The system prompt (`system`) defines "who you are and how you work", and it travels with the agent.
- "What to do this time" is not written in the agent. It is written on the node — the task for this step (`instruction`, Hardesk-only), which corresponds to the first user message of a session in Zhipu. See [chapter 04](04-workflow.md).
- An agent is not a run. One actual run of an agent is a **session**. See [chapter 05](05-runtime.md).

## 2. Inline, library, reference

By default an agent is **inline** in the node. To reuse it, "save as an agent" puts it into the library. Once it is in the library, other nodes can reference it. All three forms shipped with tier A (2026-12-21): the library lives at `agents/<id>.json` at the project root, and every version keeps a full snapshot (`agent_versions`) in the project database.

| Form | What it is | Where it is stored | Identity |
|---|---|---|---|
| Inline (default) | The configuration is written directly in the node | Travels with the workflow file, not stored separately | Anonymous; `name` defaults to the node name |
| In the library | "Save as an agent": give it a name, with a version | `agents/<id>.json` at the project root | `id` plus the display name `name` |
| Reference | The node points at a definition in the library; individual fields can be overridden in place | Not stored separately; points at `agents/<id>.json` | Uses `id` |

Inline and library differ only in how the configuration is stored; the same configuration means the same thing either way. The library additionally gives it an identity and a version. **The file is the source of truth**: the version increments only when the content truly changes (no change, no new version), full snapshots of older versions are recorded in the project database, and archiving is a flag in the database (the library file stays).

## 3. Field table (thirteen fields)

| Field | Meaning | Values | Compared with Zhipu |
|---|---|---|---|
| `id` | Stable identity; references use it | A string, identical to the file name (`agents/<id>.json`); chosen by a human, readable | Different: Zhipu generates it on the platform |
| `name` | Display name; change it freely | A string; required when you save as an agent | Required, same as Zhipu (Zhipu caps it at 1–256 characters); anonymous inline defaults to the node name; no separate slug |
| `description` | What it is for | A string | Same as Zhipu |
| `metadata` | Arbitrary key-value pairs for your own tagging | Key-value pairs | Same as Zhipu; updates merge by key |
| `model` | The model and its parameters | `{id, effort, params}`; `id` is an open string | Same shape as Zhipu (`{id, effort, speed}`), with two changes: adds `params` (Hardesk-only) and does not list `speed` separately (parameters to pass go through `params`). Zhipu only covers the GLM family; Hardesk has no vendor restriction |
| `harness` | The harness | `pi` / `dsh` (deepseek-harness) | Hardesk-only (Zhipu runs execution on its platform; no such field) |
| `mode` | The mode, the main knob | `auto` / `plan` / `ask` / `implement` | Hardesk-only; tool presets follow it (see chapter 03) |
| `tools` | Three kinds of tool entries, all in this one array | Built-in (with presets, usually derived from `mode`), MCP (references the project's registrations), custom | Same three-way structure as Zhipu. Different: no separate `mcp_servers` field — MCP servers are registered at the project layer (see [chapter 06](06-project.md)); custom entries shipped with tier C (see chapter 03) |
| `system` | The system prompt: "who you are and how you work" | A string | Same as Zhipu (Hardesk currently calls it `systemPrompt`; a rename, not a change of meaning) |
| `skills` | Skill mounts | `[{id, version?, mode?}]` | Zhipu uses `{type, skill_id, version}`; Hardesk merges that into `{id, version?, mode?}` and adds `mode`, which sets how the skill binds (Hardesk-only) |
| `memory` | Memory store mount declaration: which stores to mount, and whether read-only or read-write (a Hardesk-only place for this field) | `[{store, access, instructions?}]`, where `access` is `read_only` / `read_write` | Different: Zhipu puts mounts in the resources of session creation; Hardesk puts them on the agent definition. The stores themselves are created at the project layer (see [chapter 06](06-project.md)) |
| `limits` | Run limits: usage and retries | `{maxCredits?, maxRetries?}`; both may be omitted | Hardesk-only; Zhipu has none (the session `budget` is always null) |
| `version` | Version number | An integer, starting at 1 | Same as Zhipu: +1 only when the content truly changes |

`model.effort` is called **reasoning effort** (`effort`; the UI label is "推理强度（effort）"). The details of the `model`, `harness`, `mode`, `tools`, `skills`, `memory`, and `limits` groups are in [chapter 03](03-model-harness-mode-tools.md).

## 4. Complete example

```jsonc
{
  "id": "kernel-engineer",          // Stable; used by references (= the file name agents/kernel-engineer.json)
  "name": "Kernel Engineer",        // Display name; change it freely
  "description": "…",
  "metadata": { },

  "model":   { "id": "glm-5.4", "effort": "low", "params": { } },
  "harness": "pi",
  "mode":    "auto",                                          // auto | plan | ask | implement

  "tools": [                                                  // All three kinds of tools live in this one array
    { "type": "builtin", "access": "write",                   // A preset, usually derived from mode; write it only to change the default
      "configs": [ { "name": "bash", "permission_policy": { "type": "always_ask" } } ] },
    { "type": "mcp", "server": "audit" }
  ],

  "system":  "You are a Linux kernel engineer...",
  "skills":  [ { "id": "linux-driver", "version": "latest" } ],
  "memory":  [ { "store": "kernel-notes", "access": "read_write" } ],

  "limits":  { "maxCredits": 200000, "maxRetries": 2 },       // Usage cap per invocation, auto-rerun count; both optional
  "version": 3
}
```

## 5. Versioning and lifecycle

Implemented (2026-12-21). Same as Zhipu, with the differences noted:

- **Storage**: a versioned agent is stored at `agents/<id>.json` in the project root; full snapshots of older versions are recorded in the database (`agent_versions`), used to pin versions and for later evaluation comparisons (evaluation shipped with tier D; see [chapter 08](08-roadmap.md)). **The file is the truth**: a file edited outside the save path is recorded as a new version when it is loaded.
- **Versioning**: `version` starts at 1, and **it increments only when the content truly changes**; if the submitted result is exactly identical to the current version, no new version is created (the same as Zhipu's "no-change detection"). Saves carry `expectedVersion` to guard against overwriting.
- **Updates**: omitted fields stay untouched; scalars are replaced wholesale; arrays are replaced wholesale; `metadata` merges by key. Passing the current `version` with an update guards against overwriting — if someone else changed it in the meantime, the update is rejected (Zhipu returns 409 for the same semantics).
- **Version history**: it can be listed; each entry is a complete configuration snapshot of that version (same as Zhipu).
- **Archiving**: archiving is a flag in the database; the library file stays. Once archived, the agent is read-only; new sessions can no longer reference it, and existing sessions keep running. The operation is idempotent. The `status` field (active / retired) on the old agent cards is folded into archiving.
- **Archive blocking**: if a referenced agent is archived, the nodes that reference it are flagged red and filing is blocked.
- **Anonymous inline**: not stored separately and has no version; it travels with the workflow file.

## 6. Three ways to reference an agent from a node

The node's `agent` field takes one of three reference forms. `inline` is the third form and is Hardesk-only; the other two use the same identifiers as Zhipu. All three forms shipped with tier A (2026-12-21) — the canvas agent node overlay switches between them.

### 1. Inline (`inline`, Hardesk-only)

```jsonc
{ "agent": { "type": "inline", "name": "Kernel", "model": { "id": "glm-5.4", "effort": "low" }, "harness": "pi", "mode": "auto", "tools": [ … ], "system": "…" } }
```

This node carries its own complete definition: anonymous, does not enter the library, and has no version.

> **Note:** The anonymous `inline` agent has no version and does not enter the library. To pin a version or let other nodes reuse it, "save as an agent" into the library.

### 2. Reference (`agent`)

```jsonc
{ "agent": { "type": "agent", "id": "kernel-engineer", "version": 3 } }
```

Uses a definition from the library. Write `version` to pin that version; **omitting `version` means following the latest version** (the same semantics as Zhipu's "an ID string is pinned to the latest version").

> **Tip:** Following the latest means that as soon as a new version lands in the library, this workflow resolves to it the next time a task is filed. To lock the behavior down, write `version` explicitly.

### 3. Reference with overrides (`agent_with_overrides`)

```jsonc
{ "agent": { "type": "agent_with_overrides", "id": "kernel-engineer", "model": { "id": "glm-5.4", "effort": "high" } } }
```

Changes a few fields for **this node only**, without touching the library. The rules are the same as Zhipu: **a field you write is replaced wholesale (not a deep merge)**; fields you do not write follow the library; and the overrides apply only to this node. Which fields can be overridden? Zhipu allows five (`model`, `system`, `tools`, `mcp_servers`, `skills`). Hardesk's decision is that **any field of the agent can be overridden**, except `id` and `version` — they say which agent and which version you are using.

> **Note:** Overrides replace wholesale; they are not a deep merge. Writing `model` swaps out the entire `model` — the remaining keys from the library are not kept. Only the fields you do not write follow the library.

```mermaid
flowchart LR
    I["inline"] -.->|"anonymous, not in the library"| F["frozen into the task snapshot when the task is filed"]
    A["agent reference"] --> L["agents/〈id〉.json in the library, with version snapshots"]
    O["agent_with_overrides (reference with overrides)"] --> L
    L -->|"pin a version or follow the latest"| F
```

Figure: how the three forms reach the task snapshot. Reference and reference with overrides resolve through the definition and version snapshots in the library; inline is anonymous and goes there directly. Everything freezes at the moment a task is filed.

Two runtime rules:

- **Frozen snapshot**: at the moment a task is filed, the resolved agent definition of every agent node in the workflow (library reference ⊕ node overrides, pinned version) and the resolved version of every skill are frozen into the task; later changes to the library, archives, or skill upgrades do not affect tasks already running (shipped with tier B, 2026-12-21).
- **Archive blocking**: if a referenced agent is archived, the node is flagged red and filing is blocked.

## 7. Dropped and no longer separate

| Item | Disposition | Why |
|---|---|---|
| `role` | Dropped | It only wrote one line of "your profile" into the prompt and served as a label in the HR list; no code branched on it. `name` plus `description` is enough |
| `access` | No longer a separate field | Folded into the mode and the tool presets: presets follow `mode`, and individual tools can still be changed and set to require approval (see chapter 03) |

---

For the main entry point, see [Start here](../index.md). For the full term-by-term comparison with Zhipu, see [chapter 07](07-glossary.md). For the reasoning behind each trade-off, see [the comparison document](../rationale/zhipu-managed-agents.md). For the implementation tiers, see [chapter 08](08-roadmap.md).

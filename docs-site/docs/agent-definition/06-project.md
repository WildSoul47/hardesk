---
title: "06 The project layer: projects, resource libraries and project configuration"
sidebar_label: 06 The project layer
sidebar_position: 6
---

> **Status:** **Design finalized; step 1 (default vendor removed, resources moved into the project) shipped 2026-12-20, tier A shipped 2026-12-21, tiers B and C shipped 2026-12-21, tier D shipped 2026-12-22.** Everything in this chapter is live; for step-by-step UI walkthroughs see [09](09-walkthrough.md).
>
> This chapter covers the project layer: what a project is, which resources and configuration belong to a project, and how they map to Zhipu's account-level resources. It does not cover the agent definition itself ([02](02-agent.md), [03](03-model-harness-mode-tools.md)), workflow wiring and gates ([04](04-workflow.md)), or sessions and cost accounting ([05](05-runtime.md)).

## 1. Projects (Hardesk-only) and "no instance level"

**Project**: the unit that owns all resources and configuration in Hardesk. One repository, one project. Agent definitions (`agents/`), workflows (`workflows/`), the organizational side of the nine relationship types, resource libraries, and project configuration all live in the project. **There is no instance-level configuration**.

The whole instance = every project + one default workspace project (see section 4). To see the entire instance, add the projects up.

Three reasons why there is no instance level:

1. **Spending must be attributable to projects.** Cost is accounted per project, and the accounting chain is session → task → workflow → project (see [05](05-runtime.md)). At the company level, what you look at is each business project's cost and output; the most you would do is cut a project. If spending hangs off the instance, this view is impossible.
2. **One fewer scope.** Resources and configuration have exactly one owner level, the project. References and overrides, and validation at save time, only ever check this one place.
3. **A project sees only its own things.** Projects are isolated by nature; no permission system is needed to keep them apart.

What lands in the project repository (the file-shaped pieces): versioned agents are stored at the project root as `agents/<name>.json` ([02](02-agent.md); shipped 2026-12-21); workflows are files under `workflows/` ([04](04-workflow.md)); the nine relationship types are stored as `relations.json` at the project root, alongside `agents/` and `workflows/` ([04](04-workflow.md)); skills live at the project root in `SKILLS/`; memory stores live at the project root in `memory/<store-name>/`; registered commands, guard checks, and the auto-merge policy live in the project's `hardesk.json`.

### Where today's instance-level things go

There used to be 11 instance-level tables: the 8 login and member tables stay; the 1 MCP registration table and the 2 AR configuration tables were deleted with step 1 (2026-12-20 — `hardesk_ar_provider`, `hardesk_ar_config`, `hardesk_mcp_server` are dropped at startup).

| What | Before | Now (after step 1, 2026-12-20) |
|---|---|---|
| Logins, members, roles, invitations | Instance-level tables (8 in total for login and members); supporting multiple projects and ports is a runtime concern of the program itself | Stay at the deployment level: people belong to the deployment, not to a project (see section 5) |
| MCP registration | Instance-level registration table (1 table) | Each project's own database table; the procedures use the project-level "manage" permission, and agents and workflows validate against the project's own registry (see section 3) |
| The three AR pillars configuration | Instance-level tables (2 tables); one set for the whole instance, shared by all projects | One copy per project, stored in the project's own database table, never shared across projects (see [04](04-workflow.md)) |

Two more things change along with this: the glossary entry "MCP global settings = managed uniformly by the Hardesk instance" is now project-level registration; and model providers collapse from "one instance-level set in AR plus one in `hardesk.json`" into a single place in the project (see section 3).

## 2. Relationship to Zhipu

Zhipu puts "resource configuration" such as environments, the vault, skills, the memory store, and files at the **account level**, and agent definitions use them by reference. Hardesk's counterparts all belong to the project:

| Zhipu (account-level resource configuration) | Hardesk (project) | Where to look |
|---|---|---|
| Environment | Project resource library; the first version has only "local" | Section 3 of this chapter |
| Vault | Keys live in the user-level safe; project configuration holds only references (groupable) | Sections 3 and 5 of this chapter |
| Skills | `SKILLS/` at the project root; travels with the repository | Section 3 of this chapter |
| Memory store | Created in the project (the project root's `memory/<store-name>/`); agents mount and use it | Section 3 of this chapter |
| Files | Uploaded through `POST /api/files`; filing materials can carry files | Section 3 of this chapter |

MCP is different. Zhipu writes MCP servers directly into the agent definition (`mcp_servers` declares names and URLs, up to 20 per agent), with authentication handled separately by referencing the vault when a session is created. Hardesk uses **project registration**; agents only reference registered entries (see section 3). One point the two agree on: secrets never enter a reusable agent definition.

```mermaid
flowchart LR
    P["Project"] --> R["Resource library"]
    P --> C["Project configuration"]
    R --> R1["Model providers"]
    R --> R2["Vault references"]
    R --> R3["MCP registration"]
    R --> R4["Skill library"]
    R --> R5["Memory store"]
    R --> R6["Environment"]
    C --> C1["Registered commands"]
    C --> C2["Guard checks and auto-merge policy"]
    P -. "does not include" .-> K["Keys — in the user-level safe"]
    P -. "does not include" .-> L["Login accounts — belong to the deployment"]
```

Figure: what is inside a project — two categories, the resource library and project configuration; keys and login accounts are not in the project.

## 3. The resource library and project configuration

Things in a project fall into two categories. For the three judging questions, see [01](01-overview.md):

- **Resource library**: things that change at runtime and are shared by multiple parties. They change at runtime, so they cannot be written into an agent definition; they are shared by multiple parties, so they are collected in one place in the project.
- **Project configuration**: things that describe "how this project runs".

| Item | Category | Current state (2026-12-22) |
|---|---|---|
| Model providers (Hardesk-only) | Resource library | One place only: the project's `hardesk.json` (`harnesses.<harness>.providers`); the default vendor is removed and a new project starts blank |
| Vault references | Resource library | User-level vault; configuration holds only key references; **credential groups** can be created and referenced by MCP registration; OAuth uses authorization code + PKCE with automatic refresh |
| MCP registration (Hardesk-only) | Resource library | The project's own database table (the settings page's "MCP Servers (this project)" section); the procedures use the project-level "manage" permission, and validate-before-use runs before a node starts |
| Skill library | Resource library | The project root's `SKILLS/`; versioned (the `version` key in the `SKILL.md` frontmatter), snapshots recorded in `skill_versions` |
| Memory store | Resource library | The project root's `memory/<store-name>/` — the directory is the store; the settings page's "Memory" section creates, deletes, redacts, and shows version history |
| Files | Resource library | Uploaded through `POST /api/files` (500 MB per file, at most 500 per session); filing materials can carry files |
| Environment | Resource library | The reference lives in the workflow's `settings` ([04](04-workflow.md)) and runs in the local project repository; the first version has only "local" |
| Registered commands, guard checks, auto-merge policy (Hardesk-only) | Project configuration | `hardesk.json` |

Neither category **holds any agent's definition, and neither acts as a gate** (registration only records "what exists"). Every item can be created on the spot and selected right in the agent editing UI.

### Model providers (Hardesk-only)

- What it is: model sources registered in the project: a name, an API address, a model list, and key references.
- Key property: **one place only, owned by the project** — AR's original instance-level provider registry was deleted, and providers live only in the project's `hardesk.json`, under `harnesses.<harness>.providers` (as of 2026-12-20). An agent's `model.id` must bind to exactly one entry in some provider's model list, validated at save time ([03](03-model-harness-mode-tools.md)).
- Key property: **no default provider** — every place that hard-coded a vendor or default models was removed on 2026-12-20: the built-in Zhipu and DeepSeek providers, the legacy pi runner's default `zai-coding-cn` (the runner was deleted along with it), the hard-coded models in HR role templates, the engine's `glm-5.4` fallbacks for stations, the zcode model map, and the automatically seeded default agent cards. A new project starts from a blank form you fill in yourself; when not a single provider is configured, the UI clearly prompts you to configure one. No silent fallback.
- Similarities and differences with Zhipu: Zhipu has no such concept; models are written directly into the agent definition. Hardesk splits out a provider layer, and the model ID is an open string (no vendor-specific identifiers are copied; for the principle, see [01](01-overview.md)).

### Vault

Same as Zhipu: the word and the meaning follow Zhipu's official documentation.

- What it is: a collection of credentials — model keys, MCP keys, webhook signing secrets, and channel secrets all live here. **Keys live in the user-level safe** (see section 5), never in the database; project configuration holds only references.
- **Credential groups**: the safe can hold "credential groups" (a set of keys or OAuth credentials), and MCP registration references a group.
- **Automatic OAuth refresh**: MCP over OAuth uses authorization code + PKCE, storing the refresh token and its expiry; refresh happens automatically on expiry or a 401, with the callback at `/api/mcp-oauth/callback`.
- **Validate before use**: before a node that references MCP starts running, credentials are resolved, OAuth about to expire is refreshed first, and connectivity is probed once (see [03](03-model-harness-mode-tools.md)).
- Key property: **write-only** — tokens and secrets are never echoed back in any response; agents and the workspace cannot get the original text.

> **Note:** Keys never enter configuration; only references are stored. No configuration file in the project should ever contain a secret in plain text; rotation changes one place only, the user-level safe.

### MCP registration (Hardesk-only)

- What it is: MCP (Model Context Protocol) servers registered in the project, managed in the settings page's "MCP Servers (this project)" section. Each entry records a server this project already has.
- Key property: agents can only reference registered servers; addresses cannot be written directly into an agent definition. Registration **is not a gate** — being registered does not mean an agent can use it; whether an agent can use a server is decided by that agent's tools configuration ([03](03-model-harness-mode-tools.md)). You can "Add MCP" directly in an agent's tools area, registering and selecting it on the spot (modeled on how n8n creates credentials inside a node).
- Key property: **validate before use** — before a node that references MCP starts running, credentials and connectivity are validated first; failing that stops and waits for a human with the reason stated.
- Similarities and differences with Zhipu: Zhipu writes servers into the agent definition (`mcp_servers`, name + URL, up to 20); Hardesk uses project registration + agent references, validated at save time to confirm the referenced servers are registered and enabled, and validated again before a node runs.

> **Note:** MCP registration is not a gate — the registration table only answers "which servers does this project have". Whether a given agent can use a given server is decided by its tools configuration.

### Skill library

- What it is: the `SKILLS/` directory at the project root, one folder per skill: `SKILLS/<id>/SKILL.md` plus reference material and scripts (compatible with the Anthropic Claude Skills format).
- Key property: **versioned** — the `SKILL.md` frontmatter may declare `version`; full body snapshots of older versions are recorded in `skill_versions`; the settings page's "Skills" section can upload new versions and retire a skill (retiring keeps the snapshots; references that follow the latest will fail). Skills are injected into the prompt by the engine; having a skill does not require turning on the built-in toolset. There is no skill marketplace.
- Similarities and differences with Zhipu: Zhipu's skills are account-level resources (a built-in catalog, or uploading `SKILL.md` with companion files; the console has a skill marketplace, and installing is not the same as enabling). Hardesk's skills travel with the project repository; mounted on an agent they take the form `{id, version?, mode?}` ([03](03-model-harness-mode-tools.md)).

### Memory store

Same as Zhipu: the word and the meaning follow Zhipu's official documentation.

- What it is: a persistent memory container — sessions are short-lived, the memory store is durable. **The directory is the store**: text files under the project root's `memory/<store-name>/`; the settings page's "Memory" section creates stores, deletes them, redacts versions, and shows version history.
- Key property: memories appear as files; agents read and write them with ordinary file tools. **Every write-back creates an immutable version record** (who, which task, before/after summaries) — auditable and redactable (content and paths can be erased for a single version while the record numbering stays unbroken, so the audit trail has no gaps). Mounts are read-only or writable; read-only stores are never written back.
- **Memory does not travel on the task branch**: a write-back lands as a commit on the main repository's current branch containing only these paths, so the merge gate never touches it (execution details in [03](03-model-harness-mode-tools.md)).
- Similarities and differences with Zhipu: Zhipu builds it at the account level and mounts it on sessions; Hardesk builds it in the project, and the agent configuration specifies "which ones to mount, read-only or writable, and what to write" ([03](03-model-harness-mode-tools.md)). The old card memories are not migrated; stores start empty.

### Files

Same as Zhipu: the word and the meaning follow Zhipu's official documentation.

- What it is: uploaded file resources. Upload through `POST /api/files`, 500 MB per file, at most 500 files per session.
- Key property: filing materials can carry files, mounted into the task workspace's `inputs/` — read-only, present for the whole task, never in the task branch. **Uploaded inputs can never be downloaded (403)**; `file`-kind artifacts the agent delivers are cataloged by the platform and downloadable.

### Environment

Same name as Zhipu: the word follows Zhipu's official documentation.

- What it is: a **blueprint** of where an agent runs, not a machine that is currently running. Describe it once; many sessions can reuse it.
- Key property: Hardesk's first version has only "local" — it runs in the project repository on your machine; the reference is written in the workflow's settings ([04](04-workflow.md)).
- Similarities and differences with Zhipu: Zhipu's blueprint describes preinstalled packages (six package managers, up to 200 items each) and an outbound network policy (unrestricted, or restricted + allowed hosts). Hardesk does not do this — "local" simply runs in the local repository, there is no sandbox to preinstall anything into, and the cloud sandbox environment blueprint is not adopted ([08](08-roadmap.md)).

### Registered commands, guard checks, and the auto-merge policy (Hardesk-only, project configuration)

- What it is: "how this project runs", written into the project's `hardesk.json`.
- Key property: **registered commands** (`commands`: name + command + optional `cwd`) are available for script nodes to pick by name. **Guard checks and the auto-merge policy** serve the merge gate — guard check commands (`checks`), sensitive paths (`sensitivePaths`), the auto-merge change cap (`maxAutoDiffChars`), and the base branch (`baseBranch`). None of these belongs to any single agent.
- Similarities and differences with Zhipu: Zhipu has no counterpart. For how the gates use them, see [04](04-workflow.md).

## 4. The default workspace project (Hardesk-only)

- What it is: an **ordinary project** that exists the moment you install Hardesk; apart from coming pre-installed, it has no special status.
- Key property: it holds work that belongs to no business project (for example Hardesk's own self-improvement line). It is also the catch-all bucket for cost — Hardesk's own spending is charged to it.
- End state: it serves as the **template source** for new projects; a new project starts by copying it (providers, MCP, skills, and the model choices of the three pillars), then each goes its own way. Comes later ([08](08-roadmap.md)).

## 5. Two things that are not in a project (and do not count as instance-level configuration)

| What | Where | Why |
|---|---|---|
| Keys | User-level safe | Project configuration holds only references; rotation changes one place, and secrets never enter an agent definition |
| Login accounts and members | Login accounts belong to the deployment; only **membership** belongs to a project | People belong to the deployment, not to a project |

## 6. How a new project starts

**Starting blank** comes first:

- You fill in model providers and MCP from a blank form; when not a single provider is configured, the UI clearly prompts you to configure one. No silent fallback.
- The three AR pillars are three definitions built into the product, carrying only the method (responsibilities and prompts), no models. The first time a line is built in a project, they land in that project's `agents/`; the models are chosen in that project and validated in that project. For the definitions of the three pillars, see [04](04-workflow.md).

The end state is **starting from a template**, which comes later: the default workspace project serves as the template source (see section 4); a new project copies it, then each goes its own way.

All of these moves — removing the default vendor, collapsing providers into one place, moving MCP registration and AR configuration into the project, and turning the nine relationship types into project files — were completed with step 1 on 2026-12-20 ([08](08-roadmap.md)).

---

For the item-by-item comparison of Hardesk and Zhipu and the index of all terms, see [07](07-glossary.md); for the build record of this chapter's content, see [08](08-roadmap.md).

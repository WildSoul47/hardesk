---
title: "10 FAQ"
sidebar_position: 10
---

> **Status:** **Design finalized; step 1 (default vendor removed, resources moved into the project) shipped on 2026-12-20, and tier A (the agent definition and its versioned library, the three reference forms in a node, the canvas "+" that adds the next node; the legacy development line retired) shipped on 2026-12-21; tiers B–D are not implemented yet** (settled 2026-12-19 in a question-by-question review with the project owner). Before implementation, this set is the design baseline; for current-state terminology see the root-level [GLOSSARY.md](https://github.com/WildSoul47/hardesk/blob/master/GLOSSARY.md).
>
> Terminology matches the rest of the set: nouns that exist in Zhipu's official documentation keep Zhipu's words and meaning; Hardesk-only ones are marked in the text.
>
> Most of the questions below were asked by the project owner in person while this design was being settled; each answer is a few sentences and points back to the chapter where the thing is defined.

## About the agent itself

This group is about the definition itself: what it is, how it is stored, how it is referenced, and why the fields are shaped the way they are.

**1. Are the old "agent card" and "agent node" now the same thing?**

They are, and they have merged into one agent definition (shipped with tier A, 2026-12-21) — three places used to talk past each other: the agent card, the agent node, and the three AR pillars (the third one is question 20). There is one definition now. A node does not have to be saved to the library — the configuration can be inlined directly on the node, anonymous, traveling with the workflow file; to reuse it, "save as an agent" — give it a name and a version, and it is stored at the project root as `agents/<id>.json`, with snapshots of old versions. The old cards were removed along with the legacy development line. Inlining and saving to the library are just two ways of storing; the same configuration means the same thing, and saving to the library additionally gives an identity (`id`) and a version. ([02](02-agent.md))

**2. Why is it called a "session" and not an "execution"?**

The terminology follows Zhipu's official documentation: nouns it has keep its words and meaning, and one actual run of an agent is called a session. Node sessions, chat sessions and line-building sessions all fall under this one definition and run the same runtime protocol (the three-way split is Hardesk-only); today the three each have their own name, and unifying them under "session" is not implemented yet (tier B). ([05](05-runtime.md))

**3. Can't I just keep copying nodes? Why have "save as an agent" at all?**

Copying only duplicates the configuration. A tuned agent has no identity — no `id`, so other nodes cannot reference it. It cannot carry versions — once an edit breaks it there is no going back, and you cannot say which version is running now. And it cannot serve as an evaluation subject — evaluation and self-improvement depend on "an agent is a versioned, evaluable object". "Save as an agent" gives it an `id`, versions and snapshots of old versions, so other nodes can reference it and pin a specific version. ([02](02-agent.md), [08](08-roadmap.md))

**4. Why was `role` removed?**

Its actual use was verified: it only wrote one line of "your profile" into the system prompt and served as a label in the HR list; no code branched on it. "Who you are" is said by `system`; what you are called and what you do is said by `name` + `description`. That is enough. The project owner raised this one, it was verified, and removing it was agreed. ([02](02-agent.md))

**5. What is `mode`, and how does it relate to tools?**

The mode (Hardesk-only): how far this agent is allowed to go, in four modes — `auto` autonomous execution, `plan` plans only, `ask` answers questions only, `implement` implementation. It is the main knob for tool presets: plans-only and ask-only map to read-only tools; implement and auto map to editable ones. The preset is only a default — individual tools can still be changed in `tools`. The mode also adds one matching line of behavior instructions to the system prompt; it does not change the harness mechanism. ([03](03-model-harness-mode-tools.md))

**6. What is `params`, and what if the harness does not support it?**

`model.params` carries other call parameters passed to the model (Hardesk-only; Zhipu's separately listed `speed` does not get its own field here — any model parameter you want to pass goes through `params`). Following the principle "configuration takes the superset, not the subset": what can be filled in is not trimmed to what the current harness or provider happens to support; whether each provider accepts it is up to how you configure it. When the harness cannot pass a parameter through, the UI shows "the current harness does not pass through model parameters" — a warning only: it does not block and does not delete the field. ([03](03-model-harness-mode-tools.md))

**7. If a referenced agent changes later, are running tasks affected?**

No. At the moment a task is filed, the resolved result is frozen into a snapshot; whatever changes afterwards in the library do not touch running tasks, and only sessions created after that point use the new definition. A node reference without `version` follows the latest version; writing `version` pins one. Snapshot freezing is not implemented yet (tier B). ([02](02-agent.md), [05](05-runtime.md))

**8. What is the difference between archiving and deleting?**

What this spec defines is archiving, and it shipped (2026-12-21): archiving is a flag in the database. After archiving, the definition is read-only, new sessions can no longer reference it, sessions already running run to completion, and the operation is idempotent; if a referenced agent is archived, its nodes turn red and filing is blocked. The `status` field on the old cards (active / retired) is folded into archiving, and full snapshots of old versions stay in the database. Deleting removes the definition from the library: nodes referencing it also turn red and filing is blocked, running sessions are unaffected (snapshots are frozen); the difference from archiving is that the definition itself is no longer kept. Whether historical versions are deleted along with it is decided at implementation time. ([02](02-agent.md))

## About tools and connections

This group is about the three kinds of entries in `tools`, MCP registration, and approval.

**9. Why does a new agent have no tools?**

No `tools` means no tools, same as Zhipu: omission equals an empty array, and built-in tools are not enabled automatically. To have tools, configure the `tools` array — built-in, MCP and custom entries share one array: the built-in preset is derived from the mode, and MCP references servers registered in the project. Custom tools are not implemented yet (tier C). ([03](03-model-harness-mode-tools.md))

**10. Why does MCP go through project registration instead of being written on the agent like Zhipu does?**

Server addresses and credentials change at runtime and are shared by many agents; by the judging criteria they belong in the project layer's resource library, kept in one place in the project (MCP registration, Hardesk-only). The agent definition keeps only one reference, such as `{ "type": "mcp", "server": "audit" }`. Zhipu writes `mcp_servers` directly on the agent (name + URL) and then references them with toolset entries; one point both sides agree on is that keys never enter the reusable agent definition. On save, Hardesk validates that the referenced server is registered and enabled; neither side pre-checks connectivity — failures surface as runtime errors. ([06](06-project.md))

**11. How do I add a new MCP from inside an agent?**

Use "Add MCP" right in the agent's tools area; it is registered into the project and selected on the spot — no need to register on a settings page first and come back to pick it — following n8n's way of creating credentials inside a node. Registration is not a gate: it only records which servers the project has; being registered does not mean any agent can use one — that is decided by the agent's own tool configuration. ([06](06-project.md))

**12. When is a skill's version fixed?**

Same as Zhipu: resolved and fixed at session creation, unchanged afterwards. Omitting `version` or writing `latest` follows the newest; writing a concrete version pins it — explicit pinning suits reproduction and production acceptance. A skill itself is a versioned folder in the project's skill library (`SKILLS/`); the agent holds only a reference. There is no skill marketplace. ([03](03-model-harness-mode-tools.md))

**13. After an approval is denied, can the agent keep working?**

Yes. A denied tool does not execute; the agent receives a "call denied" result carrying the reason and keeps working. There is no middle form of "remember this decision" — only two settings: `always_allow` executes automatically, `always_ask` stops and waits for a human to approve. Removing a tool entirely is a different matter; use `enabled: false`. ([03](03-model-harness-mode-tools.md))

## About memory, projects and cost

This group is about which layer owns a resource, how spending is counted, and where keys live.

**14. Why is memory not written directly on the agent?**

Memory is data written at runtime and shared by multiple parties, not configuration: contents appear as files, every write produces an immutable version record, everything is auditable and can be redacted — writing it into the definition would freeze it. So stores are created in the project, and the agent only configures mounts: which stores, read-only or writable, and what to write. The only difference from Zhipu is that the mount moves earlier: Zhipu mounts through `resources` at session creation; Hardesk writes it into the agent definition, fixed with the snapshot at session creation. Memory stores are not implemented yet (tier C); the memory on the old cards is not migrated. ([03](03-model-harness-mode-tools.md), [06](06-project.md))

**15. Why is there no instance level?**

Three reasons:

- **Spending must land on projects**: cost is counted per project (the cost accounting, question 17). At the company level you look at each business project's cost and output, and the most drastic move is cutting a project; with spending attached to the instance you cannot see it that way.
- **One fewer scope**: resources and configuration belong to exactly one level, the project; references and overrides, and save-time validation, all check only that one place.
- **A project sees only its own things**: projects are isolated by nature, not held apart by permissions.

The whole instance = every project + one default workspace project; to see the whole instance, add the projects up. ([06](06-project.md))

**16. What is the default workspace project for?**

An ordinary project that exists from the moment of installation, with no special status beyond "there from the start": it holds work that belongs to no business project (for example Hardesk's own self-improvement line), and it is the catch-all bucket for cost — Hardesk's own spending is charged to it. In the final state it serves as the template source for new projects; a new project starts from a copy of it. That step comes later. ([06](06-project.md))

**17. How is spending rolled up level by level?**

Spending is recorded from the session and summed level by level: session → task → workflow → project. To see what a task cost, add up the sessions under it; the same goes for workflows and projects. Budget and retries are a different matter; they belong to the agent's `limits` (question 23). ([05](05-runtime.md))

**18. Where are keys stored? Do they end up in agent definitions or workflow files?**

No. Keys live in a user-level vault: the vault is write-only — tokens and secrets are never echoed back in any response, and agents and the workspace never get the raw values; agent definitions and workflow files hold only references, so rotating a key means changing one place. Group references, automatic OAuth refresh, and validate-before-use are not implemented yet (tier C). ([06](06-project.md))

## About shipping

This group is about when things arrive, why some things are not built, and how this relates to Zhipu.

**19. What must be configured before a new project can run?**

Start from blank: model providers and MCP are filled in from blank forms; when not a single provider is configured, there is an explicit prompt to configure one — no silent fallback (every place that hard-coded a default vendor or default models was removed on 2026-12-20). The three AR pillars are three definitions built into the product, carrying method only, no model; the first time a line is built, they land in that project's `agents/`, with the model chosen and validated inside the project. Starting from a template (a copy of the default workspace project) comes later. For the full walkthrough see [09 Walkthrough](09-walkthrough.md); the configuration items themselves belong to [06](06-project.md).

**20. Are the three AR pillars agents?**

Yes. They merge into the same definition set; each pillar becomes a versioned agent in the library, and the AR configuration changes to reference them. They carry method only (responsibilities and prompts), no model — the model is chosen and validated per project; each project gets its own copy, no more "configured once at the instance, shared by all projects". The line-building flow "draft → verify pillar by pillar → enable" stays unchanged. ([04](04-workflow.md))

**21. Can this definition be exported to Zhipu?**

The shape is aligned: nouns Zhipu has keep Zhipu's words and meaning, and the skeleton — field layout, reference forms, lifecycle — also comes from Zhipu, precisely so the two sides look alike; the item-by-item differences (open model IDs, `harness`, `mode`, MCP through project registration, and so on) are listed in chapter 07. Export is not scheduled in the four-tier implementation order; it is a thing for later. ([07](07-glossary.md), [08](08-roadmap.md))

**22. Why no threads, one-level delegation, or a skill marketplace?**

All three are on the not-adopted list:

- **One-level delegation (Multi Agent)**: canvas connections already cover this and do more; orchestration belongs to the workflow layer, not squeezed into the agent definition.
- **Threads**: a session no longer splits into execution contexts; parallelism and delegation are expressed by workflow connections, and the event stream is the complete view of the session.
- **Skill marketplace**: skills are folders in the project's skill library; maintaining them yourself is enough — no marketplace distribution needed.

([08](08-roadmap.md))

**23. When will budget and retries be available?**

They belong to the agent's `limits` (Hardesk-only): budget is the usage cap for this session — hit it and the run stops; retries are the maximum number of retryable failures — hit it and the run reports "retries exhausted". Zhipu has no such dimension; its `budget` field is always null. Not implemented yet (tier B), built together with the runtime protocol pieces such as snapshot freezing and stop reasons; field names and value units get their own question-by-question review before tier B work starts; fields and execution are built together — no placeholder fields. ([03](03-model-harness-mode-tools.md))

## Where to look when a question is not answered here

- To find out what a term means: check [the glossary index in 07](07-glossary.md) first, then jump to the chapter where it is defined.
- To see what the whole thing looks like and how it runs: read [01](01-overview.md), then follow [09](09-walkthrough.md) through a run.
- To learn why things are decided this way: read the question-by-question review records in sections 10 and 11 of [the comparison document](../rationale/zhipu-managed-agents.md).

---

For the main entry point see [Start here](../index.md); for the full item-by-item comparison table with Zhipu see [chapter 07](07-glossary.md); for implementation tiers and the not-adopted list see [chapter 08](08-roadmap.md).

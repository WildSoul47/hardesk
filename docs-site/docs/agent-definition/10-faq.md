---
title: "10 FAQ"
sidebar_position: 10
---

> **Status:** **Design finalized; step 1 (default vendor removed, resources moved into the project) shipped on 2026-12-20, tier A on 2026-12-21, tiers B and C on 2026-12-21, and tier D on 2026-12-22.** Everything in this chapter has landed; for current-state terminology see the root-level [GLOSSARY.md](https://github.com/WildSoul47/hardesk/blob/master/GLOSSARY.md).
>
> Terminology matches the rest of the set: nouns that exist in Zhipu's official documentation keep Zhipu's words and meaning; Hardesk-only ones are marked in the text.
>
> Most of the questions below were asked by the project owner in person while this design was being settled; each answer is a few sentences and points back to the chapter where the thing is defined.

## About the agent itself

This group is about the definition itself: what it is, how it is stored, how it is referenced, and why the fields are shaped the way they are.

**1. Are the old "agent card" and "agent node" now the same thing?**

They are, and they have merged into one agent definition (shipped with tier A, 2026-12-21) — three places used to talk past each other: the agent card, the agent node, and the three AR pillars (the third one is question 27). There is one definition now. A node does not have to be saved to the library — the configuration can be inlined directly on the node, anonymous, traveling with the workflow file; to reuse it, create it on the Agents page (`/agents`) with "New Agent" — give it a name and a version, and it is stored at the project root as `agents/<id>.json`, with snapshots of old versions. The old cards were removed along with the legacy development line. Inlining and saving to the library are just two ways of storing; the same configuration means the same thing, and saving to the library additionally gives an identity (`id`) and a version. ([02](02-agent.md))

**2. Why is it called a "session" and not an "execution"?**

The terminology follows Zhipu's official documentation: nouns it has keep its words and meaning, and one actual run of an agent is called a session. Node sessions, chat sessions and line-building sessions all fall under this one definition and run the same runtime protocol (the three-way split is Hardesk-only); this landed with tier B — "This step's session" on the task console, the chat page, and the runs of evaluation and schedules are all sessions. ([05](05-runtime.md))

**3. Can't I just keep copying nodes? Why have "save as an agent" at all?**

Copying only duplicates the configuration. A tuned agent has no identity — no `id`, so other nodes cannot reference it. It cannot carry versions — once an edit breaks it there is no going back, and you cannot say which version is running now. And it cannot serve as an evaluation subject — evaluation and self-improvement depend on "an agent is a versioned, evaluable object". "Save as an agent" gives it an `id`, versions and snapshots of old versions, so other nodes can reference it and pin a specific version. ([02](02-agent.md), [08](08-roadmap.md))

**4. Why was `role` removed?**

Its actual use was verified: it only wrote one line of "your profile" into the system prompt and served as a label in the HR list; no code branched on it. "Who you are" is said by `system`; what you are called and what you do is said by `name` + `description`. That is enough. The project owner raised this one, it was verified, and removing it was agreed. ([02](02-agent.md))

**5. What is `mode`, and how does it relate to tools?**

The mode (Hardesk-only): how far this agent is allowed to go, in four modes — `auto` autonomous execution, `plan` plans only, `ask` answers questions only, `implement` implementation. It is the main knob for tool presets: plans-only and ask-only map to read-only tools; implement and auto map to editable ones. The preset is only a default — individual tools can still be changed in `tools`. The mode also adds one matching line of behavior instructions to the system prompt; it does not change the harness mechanism. ([03](03-model-harness-mode-tools.md))

**6. What is `params`, and what if the harness does not support it?**

`model.params` carries other call parameters passed to the model (Hardesk-only; Zhipu's separately listed `speed` does not get its own field here — any model parameter you want to pass goes through `params`). Following the principle "configuration takes the superset, not the subset": what can be filled in is not trimmed to what the current harness or provider happens to support; whether each provider accepts it is up to how you configure it. When the harness cannot pass a parameter through (Pi passes them over the OpenAI-compatible interface only; the anthropic-messages interface ignores them), an event is recorded before the run and the task console shows "the current harness does not pass through: ..." — a warning only: it does not block and does not delete the field. ([03](03-model-harness-mode-tools.md))

**7. After a task is filed, why does changing the library agent not affect the running task?**

Because the moment a task is filed, the resolved result is frozen into a snapshot: for every agent node in the workflow, the resolved definition (library reference plus node overrides, the pinned version) and the resolved version of every skill are frozen into the task. Whatever changes afterwards in the library, archiving, or skill versions do not touch the running task; only tasks filed later use the new definition. A node reference without `version` follows the latest version; writing `version` pins one. ([02](02-agent.md), [05](05-runtime.md))

**8. What is the difference between archiving and deleting?**

Archiving is a flag in the database (shipped, 2026-12-21): after archiving, the definition is read-only, new sessions can no longer reference it, running tasks run to completion (their snapshots are frozen), and the operation is idempotent; if a referenced agent is archived, its nodes turn red and filing is blocked. The `status` field on the old cards (active / retired) is folded into archiving. Deleting removes the definition from the library (the file goes away): nodes referencing it also turn red and filing is blocked, running tasks are unaffected; the difference from archiving is that the definition itself is no longer kept. Full snapshots of old versions stay in the project database either way. ([02](02-agent.md))

## About tools and connections

This group is about the three kinds of entries in `tools`, MCP registration, and approval.

**9. Why does a new agent have no tools?**

No `tools` means no tools, same as Zhipu: omission equals an empty array, and built-in tools are not enabled automatically. To have tools, configure the `tools` array — built-in, MCP and custom entries share one array: the built-in preset is derived from the mode, MCP references servers registered in the project, and custom tools are written per the entry in [03](03-model-harness-mode-tools.md). ([03](03-model-harness-mode-tools.md))

**10. Why does MCP go through project registration instead of being written on the agent like Zhipu does?**

Server addresses and credentials change at runtime and are shared by many agents; by the judging criteria they belong in the project layer's resource library, kept in one place in the project (MCP registration, Hardesk-only — the "MCP servers (this project)" section in settings). The agent definition keeps only one reference, such as `{ "type": "mcp", "server": "audit" }`. Zhipu writes `mcp_servers` directly on the agent (name + URL) and then references them with toolset entries; one point both sides agree on is that keys never enter the reusable agent definition. On save, Hardesk validates that the referenced server is registered and enabled; nodes referencing MCP also get **validation before use** (resolve the credentials, refresh an expiring OAuth token first, probe connectivity once) — failing it stops the task for a human with the reason. ([06](06-project.md))

**11. How do I add a new MCP from inside an agent?**

Use "Add MCP" right in the agent's tools area; it is registered into the project and selected on the spot — no need to register on a settings page first and come back to pick it — following n8n's way of creating credentials inside a node. Registration is not a gate: it only records which servers the project has; being registered does not mean any agent can use one — that is decided by the agent's own tool configuration. ([06](06-project.md))

**12. When is a skill's version fixed?**

Same as Zhipu: resolved and fixed at session creation, unchanged afterwards. Omitting `version` or writing `latest` follows the newest; writing a concrete version pins it — explicit pinning suits reproduction and production acceptance. A skill itself is a versioned folder in the project's skill library (`SKILLS/`); new versions can be uploaded and a skill delisted in the settings "Skills" section; the agent holds only a reference. There is no skill marketplace. A pinned version that was never recorded, or a skill missing from the library, means this step cannot run — the task stops for a human with the reason. ([03](03-model-harness-mode-tools.md))

**13. How does tool approval work? Can the agent keep working after a denial?**

Two settings: `always_allow` executes automatically; a tool set to `always_ask` is withheld for that run — when the agent needs it, it outputs `{"ask_tool": "tool name", "reason": "..."}` in its delivery block and the task stops for a human with "tool approval". At the task console, Approve = the node reruns carrying **that one** tool (for this step only, never remembered); Deny = the tool does not execute, with an optional note that is handed to the node as a human note, and the task continues. There is no middle form of "remember this decision". Removing a tool entirely is a different matter; use `enabled: false`. MCP tools follow the same rules. ([03](03-model-harness-mode-tools.md))

## About memory, projects and cost

This group is about which layer owns a resource, how spending is counted, and where keys live.

**14. Why is memory not written directly on the agent?**

Memory is data written at runtime and shared by multiple parties, not configuration: contents appear as files, every write produces an immutable version record, everything is auditable and can be redacted — writing it into the definition would freeze it. So stores are created in the project (the "Memory" section in settings; the directory is the store: `memory/<store-name>/` at the project root), and the agent only configures mounts: which stores, read-only or writable, and what to write. The only difference from Zhipu is that the mount moves earlier: Zhipu mounts through `resources` at session creation; Hardesk writes it into the agent definition, fixed with the snapshot at session creation. Before a node runs, the store is copied into the task workspace; read-only stores are never written back; writable stores are written back to the project store after delivery, one immutable version per file; memory does not travel on the task branch. The memory on the old cards is not migrated. ([03](03-model-harness-mode-tools.md), [06](06-project.md))

**15. Why is there no instance level?**

Three reasons:

- **Spending must land on projects**: cost is counted per project (the cost accounting, question 17). At the company level you look at each business project's cost and output, and the most drastic move is cutting a project; with spending attached to the instance you cannot see it that way.
- **One fewer scope**: resources and configuration belong to exactly one level, the project; references and overrides, and save-time validation, all check only that one place.
- **A project sees only its own things**: projects are isolated by nature, not held apart by permissions.

The whole instance = every project + one default workspace project; to see the whole instance, add the projects up. ([06](06-project.md))

**16. What is the default workspace project for?**

An ordinary project that exists from the moment of installation, with no special status beyond "there from the start": it holds work that belongs to no business project (for example Hardesk's own self-improvement line), and it is the catch-all bucket for cost — Hardesk's own spending is charged to it. In the final state it serves as the template source for new projects; a new project starts from a copy of it. That step comes later. ([06](06-project.md))

**17. How is spending rolled up level by level?**

Spending is recorded from the session and summed level by level: session → task → workflow → project. To see what a task cost, add up the sessions under it; the same goes for workflows and projects — the "by task / workflow" block on the Cost Insights page drills down exactly this way. Budget and retries are a different matter; they belong to the agent's `limits` (question 30). ([05](05-runtime.md))

**18. Where are keys stored? Do they end up in agent definitions or workflow files?**

No. Keys live in a user-level vault: the vault is write-only — tokens and secrets are never echoed back in any response, and agents and the workspace never get the raw values; agent definitions and workflow files hold only references, so rotating a key means changing one place. Group references have landed: the vault holds named "credential groups" (a set of keys or OAuth credentials), and MCP registrations reference a group; MCP over OAuth uses authorization code + PKCE, stores the refresh token and its expiry, and refreshes automatically on expiry or 401; nodes referencing MCP are validated before each run. ([06](06-project.md))

## About running tasks and automation

This group about what happens once a task is running: interrupts, the outcome gate, comparing evaluations, schedules, webhooks, channels.

**19. What happens after an interrupt?**

Press Interrupt in the task console's "This step's session" panel: the task stops for a human with "Interrupted", and the session closes idle (`end_turn`); Continue reruns this step from the start. Events a person sends on the session land in a table first, and the engine delivers them once a second: a steering instruction takes effect before the next model request; consumed events are never delivered twice, and ones that did not make it in time get a different treatment — a chat session answers them in a new round, a node session records on the task that "the step had already closed when this arrived, so it had no effect". Chat turns on the same session queue; they do not run concurrently. ([05](05-runtime.md))

**20. Why did the outcome gate stop the task for a human?**

Three ways it stops, and the hold reason says which: ① "goal unmet (cap exhausted)" — the revision cap (`max_iterations`, default 3, counted in evaluations) ran out without meeting the outcome; delivered files are kept for a human to handle, Continue re-evaluates once, or re-file with a revised outcome. ② "evaluation failed" — the evaluation failed or was interrupted, **no cap consumed**; after fixing the cause, Continue re-evaluates the gate. Satisfied and has-gaps do not stop for a human: satisfied goes through "approve", gaps go back to the executing node through "send-back". ([08](08-roadmap.md))

**21. Why can't two evaluation runs be compared?**

A comparison only makes sense between two runs of the **same** evaluation set: if the set or the scoring rules changed, the test conditions changed, and a difference might come from the conditions rather than the capability — so the server blocks it instead of showing a misleading table. To compare, fix the set and the rules and run again; read case by case — "regressions (passed before → fails now)" and "fixes (failed before → passes now)" — not the average score alone. ([08](08-roadmap.md))

**22. Why did my scheduled task not trigger, or not file a task on time?**

Check in this order: ① an empty `schedule` means manual-only triggering; ② the cron has five fields (minute hour day month weekday) — a malformed one does not fire; ③ adjacent triggers are at least 5 minutes apart, and an over-tight schedule yields its slot to the next one; ④ triggers missed while paused are **not re-run** — after resuming, the next scheduled time onward fires, and manual triggering is unaffected; ⑤ the scheduler lives in the engine process (on its own timer, apart from the engine tick, so a busy engine still checks for due triggers) — no engine, no trigger; ⑥ when a workflow is named, a trigger **files a task** — the task may have been created but then stopped at a gate waiting for a human, so look at the task console, not the schedule's run records. Every trigger leaves a run record (how it was triggered, the session or task created, the agent version actually used, errors) — look there first. ([08](08-roadmap.md))

**23. My webhook did not arrive — how do I debug it?**

① In settings → "Webhooks", send a test event first and read the delivery log's receipts. ② The receiving service must answer **2xx** to count as delivered (the response body is not read); a 4xx/5xx or a timeout (15 seconds per attempt) triggers retries — at most 3 attempts, gaps of roughly 5–10 seconds and then 20–40 seconds; pending notifications older than 20 minutes are dropped. ③ Only HTTPS endpoints are accepted (loopback addresses may use http for local testing). ④ Notifications carry only the resource id and a summary — query the current state by id; do not wait for full content. ⑤ Verify signatures per Standard Webhooks (`webhook-id` / `webhook-timestamp` / `webhook-signature`, secret with the `whsec_` prefix, shown only once at creation and rotation — if lost, rotate). ([08](08-roadmap.md))

**24. Why did a channel message come back as failed?**

Channels do not support mid-run confirmations that need a human — approvals, custom tools, and questions all stop and wait for one, and that message fails. A channel is an unattended entry point: an agent connected to one must use tools that complete on their own (`always_allow`, nothing that depends on a result being returned). The session itself is fine: sessions are isolated by chat scope — direct chats by person, group chats by group — and consecutive messages in the same scope reuse the current session; swap in an agent that never waits for a signature and reconnect it. ([08](08-roadmap.md))

## About shipping

This group is about when things arrived, why some things stay off the roadmap, and how this relates to Zhipu.

**25. What must be configured before a new project can run?**

Start from blank: model providers and MCP are filled in from blank forms; when not a single provider is configured, there is an explicit prompt to configure one — no silent fallback (every place that hard-coded a default vendor or default models was removed on 2026-12-20). The three AR pillars are three definitions built into the product, carrying method only, no model; the first time a line is built they are "saved into the agent library", landing in that project's `agents/`, with the model chosen and validated inside the project. Starting from a template (a copy of the default workspace project) comes later. For the full walkthrough see [09 Walkthrough](09-walkthrough.md); the configuration items themselves belong to [06](06-project.md).

**26. Are the three AR pillars agents?**

Yes. They merge into the same definition set; each pillar becomes a versioned agent in the library, and the AR configuration changes to reference them. They carry method only (responsibilities and prompts), no model — the model is chosen and validated per project; each project gets its own copy, no more "configured once at the instance, shared by all projects". The line-building flow "draft → verify pillar by pillar → enable" stays unchanged. ([04](04-workflow.md))

**27. Can this definition be exported to Zhipu?**

The shape is aligned: nouns Zhipu has keep Zhipu's words and meaning, and the skeleton — field layout, reference forms, lifecycle — also comes from Zhipu, precisely so the two sides look alike; the item-by-item differences (open model IDs, `harness`, `mode`, MCP through project registration, and so on) are listed in chapter 07. Export is not scheduled in the four-tier implementation order; it is a thing for later. ([07](07-glossary.md), [08](08-roadmap.md))

**28. Why no threads, one-level delegation, or a skill marketplace?**

All three are on the not-adopted list:

- **One-level delegation (Multi Agent)**: canvas connections already cover this and do more; orchestration belongs to the workflow layer, not squeezed into the agent definition.
- **Threads**: a session no longer splits into execution contexts; parallelism and delegation are expressed by workflow connections, and the event stream is the complete view of the session.
- **Skill marketplace**: skills are folders in the project's skill library; maintaining them yourself is enough — no marketplace distribution needed.

([08](08-roadmap.md))

**29. What is the relation between an outcome and the acceptance criteria I have always filled in?**

They coexist, with different jobs: the acceptance criteria are the mandatory text on the task sheet, written for humans and reviewed by nodes like the reviewer; the outcome is an optional addition for an independent evaluator to check item by item — description, rubric, revision cap, evaluator, all frozen into the task at filing. The workflow must contain an outcome gate (`hardesk.gate.outcome`) to carry an outcome; without one, filing with an outcome is rejected ("outcome has nowhere to be checked"). A task without an outcome passes straight through the gate. ([08](08-roadmap.md))

**30. How do budget and retries actually behave?**

They belong to the agent's `limits` (Hardesk-only); both may be omitted. The budget `maxCredits` caps usage for one call, in the same accounting as "Usage"; it accumulates while the run progresses, and hitting it terminates the run — the task stops for a human, with the used amount and the cap spelled out. Retries `maxRetries` is how many times retryable failures (timeouts, model call failures, unparseable output) are rerun automatically; when they run out the task reports "retries exhausted" and stops for a human. Budget exhaustion, configuration errors, and rejected keys or insufficient balance are never retried. ([03](03-model-harness-mode-tools.md))

## Where to look when a question is not answered here

- To find out what a term means: check [the glossary index in 07](07-glossary.md) first, then jump to the chapter where it is defined.
- To see what the whole thing looks like and how it runs: read [01](01-overview.md), then follow [09](09-walkthrough.md) through a run.
- To learn why things are decided this way: read the question-by-question review records in sections 10 and 11 of [the comparison document](../rationale/zhipu-managed-agents.md).

---

For the main entry point see [Start here](../index.md); for the full item-by-item comparison table with Zhipu see [chapter 07](07-glossary.md); for how the terms introduced by tiers B–D landed and the not-adopted list see [chapter 08](08-roadmap.md).

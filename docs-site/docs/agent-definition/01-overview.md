---
title: "01 Overview"
sidebar_position: 1
---

> **Status:** **Design finalized; step 1 (default vendor removed, resources moved into the project) shipped on 2026-12-20, and tier A (the agent definition and its versioned library, the three reference forms in a node, the canvas "+" that adds the next node; the legacy development line retired) shipped on 2026-12-21; tiers B–D are not implemented yet** (settled with the project owner in a question-by-question review on 2026-12-19). Before implementation, this set of documents is the design premise; for the current terminology, see [GLOSSARY.md](https://github.com/WildSoul47/hardesk/blob/master/GLOSSARY.md) at the repo root.
>
> This chapter holds the skeleton of the whole spec: the one-liner, who does the work, the four layers, the three judging questions, the four principles, and how to read it. Field details, the workflow layer, the runtime, and the project layer's resources each live in their own chapter ([02](02-agent.md)–[06](06-project.md)); this chapter only shows the way in and does not expand on them.

## The one-liner

Hardesk defines an agent as **a reusable, versioned piece of configuration** — a model, a harness (Hardesk-only), a mode (Hardesk-only), tools, a system prompt, skills, and memory mounts, plus limits (`limits`, not implemented yet, tier B). A workflow is made of agents and connections (Hardesk-only). One actual run of an agent is a **session**. Resources and configuration all belong to the project; there is no instance level.

Two supporting ideas:

- **"Who it is" and "what it does this time" are separate**: an agent covers only its role and capabilities (thirteen fields; see [02](02-agent.md)). What it does this time is written in the node's `instruction` ([04](04-workflow.md)).
- **Secrets stay out of the definition**: the vault is write-only. Agent definitions and workflow files hold only references (grouped credential references are not implemented yet, tier C; see [06](06-project.md)).

## Who does the work

In Hardesk, everything is done by exactly two kinds of actor: **agents** and **humans**. The engine itself does no work: it advances the task along the workflow, stops for a human at human nodes, and keeps an eye on cost and gates. "Who does what, and in what order" is written in the workflow, never hard-coded in the engine.

Three things follow. Use them when designing, implementing, or taking stock of a change:

1. **A job is an agent.** Proposing work, reviewing proposals, triage, planning, implementation, review, design review, scouting, resolving merge conflicts, writing down knowledge, writing the daily report, managing the agent library — each of these is some agent's job. When judging a feature, first ask "whose job is this": if it is an agent's job, the only questions are which agent it becomes and where it connects in a workflow — never whether to cut it.
2. **A human's sign-off becomes a human node.** Where a person must decide (acceptance, signing a merge), the workflow gets a human node and the task stops there to wait.
3. **Building a workflow is itself a job, and an agent does it.** That is what the three AR pillars are for (AI orchestrating AI; see [04](04-workflow.md)). When no human is doing it, an agent does.

> **Note:** Hard-coded workflows in the engine get cut; jobs do not. Take the legacy development line: what gets cut is its hard-coded implementation (the fixed station order, slot binding, the inline state machine, the decompose logic). Each of its jobs — proposing work, reviewing proposals, triage and the daily report, planning, implementation, review, design review, scouting, resolving merge conflicts, writing down knowledge — becomes an agent in the library ([02](02-agent.md)), wired together by workflows ([04](04-workflow.md)). What changes is who does the orchestrating, not the jobs themselves.

## The four layers

| Layer | What it contains | Relationship to Zhipu |
|---|---|---|
| **Project** | Model providers (Hardesk-only), the vault, MCP registration (Hardesk-only), the skill library, the memory store, environments, registered commands (Hardesk-only), guard checks (Hardesk-only) | Zhipu keeps "resource configuration" at the account level; Hardesk puts it in the project ([06](06-project.md)) |
| **Agent** | The agent definition: saved to the library with a version (`agents/<name>.json` at the project root), or inlined in a node | Same as Zhipu ([02](02-agent.md), [03](03-model-harness-mode-tools.md)) |
| **Workflow layer** | Workflows, nodes, connections, outlets, artifacts, the nine relationship types | Hardesk-only; Zhipu has only a single level of delegation — not adopted ([04](04-workflow.md)) |
| **Runtime** | Sessions, tasks (Hardesk-only), events | Sessions and events are the same as Zhipu; tasks are Hardesk-only ([05](05-runtime.md)) |

The project layer splits into two halves (the criteria are below):

- **Resource libraries** — things that change at runtime and are shared by multiple parties: model providers, credential references, MCP registration, the skill library, the memory store, environments.
- **Project configuration** — describes "how this project runs": guard checks (auto-merge policy, sensitive paths, the base branch), registered commands.

Putting it together, here is how a workflow runs: the project layer supplies the model providers and credential references; the agent definition says who runs this step (say, `kernel-engineer` version 3); the workflow layer says where this step sits, what it receives, what it delivers, and which outlet it takes; the runtime lands it as the sessions and events inside a task. Costs are collected bottom-up: sessions record the spend → tasks → workflows → the project.

```mermaid
flowchart TB
    subgraph P["Project layer"]
        R["Resource libraries"]
        C["Project configuration"]
    end
    A["Agent definition"] -->|"referenced by nodes"| N["Node"]
    L["Connections"] --> W["Workflow"]
    N --> W
    W -->|"runs"| T["Task"]
    T --> S["Session"]
    T --> E["Events"]
    P -->|"supplies"| A
```

Diagram: the four layers, top to bottom — the project layer supplies the agent definitions, agent definitions are referenced by nodes, nodes and connections form a workflow, a running workflow is a task, and the sessions and events live inside the task.

> **Note:** Both forms of the agent layer count — an anonymous inline definition is also an agent definition; it does not have to be saved to the library to count.
>
> **Tip:** Costs are collected bottom-up along this same diagram — sessions record the spend, then it is attributed level by level to tasks, workflows, and the project; there is no instance level to attribute them to.

Keys are not in the project, and they do not count as instance-level configuration either: the vault is a user-level safe. Projects store only references, and rotating a key means changing it in one place.

## The three judging questions

When something new comes in, ask three questions in order to place it in the layer where it belongs:

1. If you swap in a different agent or a different workflow, does it still hold? **No** — it belongs to the agent definition or the workflow layer: "who this agent is" goes in [02](02-agent.md); "where this step sits in this workflow" goes in [04](04-workflow.md).
2. Yes, and **it changes at runtime and is shared by multiple parties** — it belongs to the project layer's resource libraries. Examples: model providers, MCP servers, skills.
3. Yes, but it describes "**how this project runs**" — it belongs to the project layer's project configuration. Examples: merge gates, registered commands.

```mermaid
flowchart TD
    Q1["Question 1: does it still hold with a different agent or workflow?"] -->|"no"| T1["Agent definition or workflow layer"]
    Q1 -->|"yes"| Q2["Question 2: does it change at runtime and get shared by multiple parties?"]
    Q2 -->|"yes"| T2["Project layer: resource libraries"]
    Q2 -->|"no"| Q3["Question 3: does it describe how this project runs?"]
    Q3 -->|"yes"| T3["Project layer: project configuration"]
```

Diagram: where the three judging questions route a thing — the three checks run in order and land it in the agent definition or the workflow layer, the resource libraries, or the project configuration.

> **Note:** Ask the three questions in order and stop at the first hit — if the answer to question 1 is no, the thing goes to the agent definition or the workflow layer, and you do not ask further.

Two more boundaries:

- **What a run produces is data, not configuration**: tasks, execution records, events, artifacts, task sheets, proposals, and escalation tickets are stored in the database, not in these four layers.
- **People are not in any of the four layers**: login accounts belong to the deployment and membership belongs to the project, but both are people, not configuration.

## The four principles

Each principle: a one-sentence definition, then an example.

1. **Take the union**: Zhipu's dimensions come first — wherever Zhipu's version is clearer and more complete at a glance, copy it outright; keep the parts where Hardesk's own approach is better; settle conflicts item by item, after asking. Example: memory is copied from Zhipu — the memory store is created in settings, and mounts are configured on the agent. How skills reach the model stays Hardesk's — the engine injects them into the prompt; Zhipu's rule that having skills requires turning on the built-in toolset is not copied.
2. **No default vendor**: providers, models, and endpoints all come from the project owner's configuration; copy no vendor-specific identifiers. Example: the built-in toolset does not use Zhipu's `agent_toolset_20260601` — it uses Hardesk's own name; `model.id` is an open string; a new project starts from a blank form where you enter the provider yourself, with no silent fallback.
3. **Complete, but not messy**: no single parameters left scattered — related parameters are grouped into the item they belong to; the layout follows Zhipu's, not Hardesk's current one. Example: reasoning effort (`effort`, originally labeled "thinking effort" in the UI) lives inside `model`, not scattered outside.
4. **Configuration is a superset, not a subset**: what a field can hold is not trimmed down to what the current harness or provider happens to support; whether each provider accepts a value is up to the project owner to configure. Example: the `model.params` field is always there; a harness that cannot pass parameters through shows one line in the UI — "the current harness does not pass model parameters through" — a hint, not a block.

## How to read this spec

Terminology conventions (they apply to writing this documentation set as well):

- For any term that exists in Zhipu's official documentation, use Zhipu's term and meaning; in the Chinese text the English term is noted in parentheses after the Chinese, as in 会话 (Session) and 运行环境 (Environment).
- One actual run of an agent is a **session**. The existing terms — "node execution", "chat", "AR line building" — all fold into it after implementation; do not write "agent execution" anymore.
- `model.effort` is called reasoning effort; the UI originally labeled it "thinking effort".
- Hardesk-only terms are marked "Hardesk-only" next to their definitions.
- Implementation proceeds in tiers — A (agent definition) → B (runtime protocol) → C (resources) → D (quality and automation). Anything not implemented yet is marked "not implemented yet" with its tier noted; the details of each tier are in [08](08-roadmap.md).

Terms fall into three classes (for the term-by-term comparison and the index of all terms, see [07](07-glossary.md)):

| Class | Examples |
|---|---|
| Same term, same meaning as Zhipu | [session](05-runtime.md), [events](05-runtime.md), [memory store](06-project.md) (not implemented yet, tier C) |
| Same term, but the values differ | [`model.id`](03-model-harness-mode-tools.md) (Zhipu limits it to three GLM-family models; Hardesk's is an open string), [environment](06-project.md) (Zhipu's is a cloud sandbox blueprint; Hardesk's first version offers only "local"), [skills](03-model-harness-mode-tools.md) (Zhipu uses `{type, skill_id, version}`; Hardesk takes the union `{id, version?, mode?}` and the engine injects skills into the prompt) |
| Hardesk-only | [harness](03-model-harness-mode-tools.md), [mode](03-model-harness-mode-tools.md), [tasks](05-runtime.md), [the workflow layer (workflows / nodes / connections / outlets / artifacts / the nine relationship types)](04-workflow.md) |

All chapters:

| Chapter | What it covers |
|---|---|
| [01 Overview](01-overview.md) | The one-liner, who does the work, the four layers, the three judging questions, the four principles, how to read the spec |
| [02 Agent](02-agent.md) | The definition, the thirteen fields, versioning and the lifecycle, the three reference forms in a node |
| [03 Model, harness, mode, tools, skills, memory, limits](03-model-harness-mode-tools.md) | The detailed rules for each part of the agent definition |
| [04 The workflow layer](04-workflow.md) | Workflows, nodes, connections, outlets, artifacts, gates, the nine relationship types, the three AR pillars |
| [05 Runtime](05-runtime.md) | Sessions, tasks, events, stop reasons, cost accounting |
| [06 The project layer](06-project.md) | Projects, model providers, the vault, MCP registration, the skill library, the memory store, environments, project configuration |
| [07 Glossary: comparison and index](07-glossary.md) | A term-by-term comparison of Hardesk and Zhipu; an index of every term |
| [08 Roadmap](08-roadmap.md) | What each of tiers A–D contains, term definitions for the parts not implemented yet, the not-adopted list, the implementation order |

## Relationship to the other documents

| Document | Relationship |
|---|---|
| [`../rationale/zhipu-managed-agents.md`](../rationale/zhipu-managed-agents.md) | The comparison and the reasoning behind every decision: sections one through nine restate the Zhipu documentation factually; sections ten through twelve hold the term-by-term rulings (Q1–Q28), the decisions, and the implementation order. |
| [`GLOSSARY.md`](https://github.com/WildSoul47/hardesk/blob/master/GLOSSARY.md) | The product's current terminology; entries that do not match this set ("agent execution", "MCP global settings = instance level", and others) get brought in line during implementation. |
| [`workflows/SCHEMA.md`](https://github.com/WildSoul47/hardesk/blob/master/workflows/SCHEMA.md) | The current contract for workflow files (the write contract for `workflows/*.json`); when the workflow layer is implemented, it changes to match this set. |

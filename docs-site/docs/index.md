---
slug: /
title: "Hardesk agent definition: terms and spec"
sidebar_label: Start here
sidebar_position: 0
description: "The Hardesk agent definition spec: what an agent is, the layers that run it, the roadmap, and how the design aligns with Zhipu Managed Agents."
---

> **Status:** **Design finalized; step 1 (default vendor removed, resources moved into the project) shipped on 2026-12-20, tier A on 2026-12-21, tiers B and C on 2026-12-21, and tier D on 2026-12-22.** Everything in this set of documents has landed. Settled with the project owner in a question-by-question review on 2026-12-19 (Q1–Q28). The product's current terminology lives in [`GLOSSARY.md`](https://github.com/WildSoul47/hardesk/blob/master/GLOSSARY.md) at the repo root; it has been brought in line with this set as each tier shipped.
>
> Terminology: for any term that exists in Zhipu's Managed Agents [official documentation](https://docs.bigmodel.cn/cn/managed-agents/overview), use Zhipu's term and meaning as-is. Hardesk-only terms are marked "Hardesk-only" next to their definitions. For the term-by-term similarities and differences with Zhipu, see [07](agent-definition/07-glossary.md); for the reasoning behind each decision, see [the comparison document](rationale/zhipu-managed-agents.md).

## Chapters

| Chapter | What it covers |
|---|---|
| [01 Overview](agent-definition/01-overview.md) | The one-liner, who does the work, the four layers, the three judging questions, the four principles, how to read the spec |
| [02 Agent](agent-definition/02-agent.md) | The definition, the thirteen fields, versioning and the lifecycle, the three reference forms in a node |
| [03 Model, harness, mode, tools, skills, memory, limits](agent-definition/03-model-harness-mode-tools.md) | The detailed rules for each part of the agent definition |
| [04 The workflow layer](agent-definition/04-workflow.md) | Workflows, nodes, connections, outlets, artifacts, gates, the nine relationship types, the three AR pillars |
| [05 Runtime](agent-definition/05-runtime.md) | Sessions, tasks, events, stop reasons, cost accounting |
| [06 The project layer](agent-definition/06-project.md) | Projects, model providers, the vault, MCP registration, the skill library, the memory store, environments, project configuration |
| [07 Glossary: comparison and index](agent-definition/07-glossary.md) | A term-by-term comparison of Hardesk and Zhipu; an index of every term |
| [08 Roadmap](agent-definition/08-roadmap.md) | The four tiers A–D (all shipped), how the terms introduced by tiers B–D landed, the not-adopted list, the implementation order |
| [09 Walkthrough](agent-definition/09-walkthrough.md) | A walkthrough along the real paths in today's product: create an agent in the library → draw the workflow on the canvas → file a task (with materials, files and an outcome) → watch sessions and intervene at the task console → the chat page, cost insights, settings, and the evaluation panel |
| [10 FAQ](agent-definition/10-faq.md) | Thirty of the most frequently asked questions, each answered in a few sentences with a pointer back to the definitions |

## How to use this spec

- To look up what a term means: start with [the glossary index in 07](agent-definition/07-glossary.md), then jump to the chapter that defines it.
- To see how the whole thing fits together: read [01](agent-definition/01-overview.md), then follow [09](agent-definition/09-walkthrough.md) step by step in the product.
- To learn why each decision was made and where Hardesk differs from Zhipu: see the comparison tables in [07](agent-definition/07-glossary.md) and [the comparison document](rationale/zhipu-managed-agents.md).

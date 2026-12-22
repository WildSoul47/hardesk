---
title: "04 The workflow layer"
sidebar_position: 4
---

> **Status:** **Design finalized; step 1 (default vendor removed, resources moved into the project) shipped 2026-12-20, tier A shipped 2026-12-21, tiers B and C shipped 2026-12-21, tier D shipped 2026-12-22.** Everything in this chapter is live; for step-by-step UI walkthroughs see [09](09-walkthrough.md).
>
> This chapter covers the workflow layer: the workflow plane of the product — workflows, nodes, the task for this step, connections and outlets, artifacts and delivery, script and human nodes, gates and waiting for a human, plus the nine relationship types and the three AR pillars, which hang off the workflow layer but belong to no single workflow. How an agent itself is defined is covered in [chapter 02](02-agent.md) and [chapter 03](03-model-harness-mode-tools.md); how a run (a session) executes is [chapter 05](05-runtime.md); project-layer resources are [chapter 06](06-project.md).

**Terminology note** (stated once here at the top of the chapter, not repeated item by item below): Zhipu's Managed Agents official documentation has no workflow layer, so every term in this chapter is Hardesk-only. Terms Zhipu does have (session, system prompt, coordinator agent, and so on) keep Zhipu's word and meaning; the Chinese text notes the English term in parentheses after the Chinese.

## 1. Relationship to Zhipu

Zhipu's multi-agent (Multi Agent) is a roster of members hanging off the coordinator agent: the coordinator hands work to its members, delivery is asynchronous, and it does not wait for members to finish once work is dispatched. Members come in three kinds — a reference to an existing agent, a copy of the coordinator itself (`self`, which cannot delegate further), and a one-off advisor (`advisor`). **Only one level of delegation is allowed**: a member that itself carries a `multiagent` fails to save outright; the official documentation states plainly that there is no multi-level nested orchestration today. The client still creates only one session; once work is dispatched, the platform takes no position on which branch the next step takes — the caller has to read the messages and artifacts and judge for itself.

Hardesk does not adopt this delegation. Sequence, branching, and bounce-back between agents become workflows and connections on the canvas: who hands off to whom when done, which node a rejection returns to, where human review is mandatory — all of it declared structure in the workflow file. One level of delegation can only express "hand it down"; a workflow can also express "send it back and redo it" and "multiple ways out", which makes it the more capable of the two.

## 2. Workflow

A declarative file (`workflows/<name>.json`) made up of **nodes** and **connections**. The file is the source of truth: what the canvas draws is exactly this file. It can only be written through an editing surface — the canvas or the write API — and both validate against the same contract; failing validation means nothing lands on disk. No hand-editing. A workflow describes "where this step sits in this workflow"; move the step to another workflow and the description no longer holds (the three judging questions: [chapter 01](01-overview.md)).

Two workflow-level settings live in the workflow's `settings`:

- **A reference to the environment**: the environment itself belongs to the project layer ([chapter 06](06-project.md)); the workflow stores only the reference. The first version has exactly one: local.
- **The bounce-back limit (`loopCap`)**: defaults to 3; see section 7.

## 3. Node

A position in the workflow. An **agent node** is made of four things (this entry rewrites the old "Agent node" entry in the root GLOSSARY.md to match the new definition — configuration such as model, prompt, skills, and MCP no longer sits on the node; it belongs to the agent definition, [chapter 02](02-agent.md)):

| Part | What it is |
|---|---|
| Agent | Who stands at this position: inline an anonymous definition, reference a version in the library, or reference with overrides (each field replaced wholesale); the three reference forms are in [chapter 02](02-agent.md) |
| Task for this step (`instruction`) | What this node should do this time; required; see section 4 |
| Artifacts received and delivered (`receives` / `delivers`) | What upstream hands to it and what it must hand downstream; see section 6 |
| Outlets (`outputs`) | Which ways it can go after delivering; see section 5 |

```mermaid
flowchart LR
    N["An agent node"] --> A["Agent — who stands there"]
    N --> T["instruction — what to do this time"]
    N --> R["receives, delivers — what comes in and goes out"]
    N --> O["outputs — where to go after delivering"]
```

Figure: an agent node is made of four things — the agent, the task for this step, the artifacts in and out, and the outlets.

An agent node looks like this (only the four wiring items are drawn; the agent's thirteen fields are in [chapter 02](02-agent.md)):

```jsonc
{
  "agent":       { "type": "agent", "id": "kernel-engineer", "version": 3 },  // reference version 3 from the library
  "instruction": "Complete the driver adaptation under kernel/",
  "receives":    [ "launch acceptance spec" ],
  "delivers":    [ { "name": "kernel interface notes", "kind": "doc" } ],
  "outputs":     [ "flow:approve", "reject:send-back" ]
}
```

All node types (the complete legal-type table from `workflows/SCHEMA.md`):

| Type | type | In one sentence |
|---|---|---|
| Intake | `hardesk.station.intake` | The workflow's only entry point; tasks are filed in here. It is born with one trigger outlet, and no connection may point back to it |
| Agent node | `hardesk.station.agent` | The main character of hand-built workflows; the four wiring items are in the table above |
| Script node | `hardesk.gate.script` | Runs one project-registered command and delivers the run log; two fixed outlets, pass / fail |
| Human node | `hardesk.human` | Truly stops and waits for a person to sign off: the approver clicks approve and the flow leaves through the approve outlet; clicking send-back returns along the send-back outlet, with a comment required and carried to the other side as an artifact |
| Gates (four kinds) | `hardesk.gate.selfcheck` / `rerun` / `merge` / `outcome` | Self-check, re-verification, merge, outcome; see section 7 |
| Done / escalation | `hardesk.station.done` / `escalated` | The workflow's two endpoints: done finishes the normal way; escalated stops and waits for a human — clicking continue leaves through its pass-through outlet |
| Sticky note | `hardesk.note.sticky` | A comment; never takes part in connections or execution |

The legacy development line's seven station nodes (`hardesk.station.pm` / `planner` / `scout` / `implementer` / `reviewer` / `designer` / `integrator`) and the decompose gate (`hardesk.gate.decompose`) were retired with tier A (2026-12-21): they are no longer legal types, and declaring one is rejected outright.

## 4. The task for this step (`instruction`)

What this node should do this time; required. It corresponds to the first user message of a session in Zhipu. Zhipu separates "who you are" (the system prompt `system`) from "what to do this time" (the user message); Hardesk makes the same separation — the former lives in the agent definition ([chapter 02](02-agent.md)), the latter on the node. The same agent standing at different nodes does different work through different tasks for this step.

## 5. Connections and outlets

An **outlet** is the port through which a node hands its result to the next step; a **connection** starts at one outlet of the source node and runs to the target node. What type a connection is depends only on which outlet of the source node it leaves from; the connection carries no separate type field. There are six outlet types:

| kind | Name | Rule |
|---|---|---|
| `flow` | Pass-through | General purpose; on a node that declares no outlets, outlet 0 is always pass-through |
| `reject` | Reject | Only allowed on agent / script / human nodes; and it must truly go back — following non-reject edges, the target has to be able to walk back to the source |
| `approve` | Approve | May only point at a human node |
| `trigger` | Trigger | Belongs only to intake; declared automatically |
| `escalate` | Escalate | Not open: a declared one is rejected outright by validation |
| `delegate` | Delegate | Same — not open: a declared one is rejected outright by validation |

Three structural rules:

- **One outlet carries at most one connection**: the engine follows only the first connection out of an outlet; to split a flow, declare another outlet.
- **No dangling outlets**: a node wired into the workflow must connect every outlet it declares — the two outlets of script and human nodes and of gates, every outlet of an agent node, and both outlets of the outcome gate, alike.
- With a single outlet, that outlet is taken by default; with several, the agent picks the route by writing the outlet name in the delivery block, and outlet names must be unique.
- On the canvas, a free output outlet carries a "+": click it to add the next node and connect it in one step.

> **Note:** No dangling outlets — a node wired into the workflow must connect every outlet it declares; failing validation means nothing lands on disk.
>
> **Note:** One outlet carries at most one connection — the engine follows only the first; to split a flow, declare another outlet.

```mermaid
flowchart LR
    S["Intake"] --> W["Drafting"]
    W --> R["Review"]
    R -->|"send-back"| W
    R -->|"approve"| H["Human sign-off"]
    H -->|"send-back"| W
    H -->|"approve"| D["Done"]
```

Figure: an example workflow — a send-back from Review or Human sign-off returns to Drafting along a reject outlet; only an approval moves work downstream.

## 6. Artifacts, delivery, receives, materials

| Term | Definition |
|---|---|
| Artifact | What a node delivers, in four kinds: document (`doc`), repository file reference (`file`), command output (`log`), code changes (`diff`); kept by task, name, and version, and a name is unique within one workflow |
| Delivery | How an agent node ends a step — deliver every declared artifact and pick an outlet; **finishing the run is not delivery** |
| Receives | A node's receives list may only pick artifact names that other nodes have declared; if an artifact it wants to receive is never delivered, the task waits for a human |
| Materials | What comes attached when a task is filed; each piece becomes its own artifact |
| Rework materials | A node sent back along a reject outlet automatically receives the other side's failure log or human comment; no need to pick it in the receives list |
| This step's changes | After an agent allowed to modify the workspace finishes a step, the engine commits the changes on its behalf and automatically delivers one extra artifact, "this step's changes (node name)" (kind `diff`), which downstream nodes can pick |

Delivery runs through the **delivery block** (`hardesk-deliver`, kept): the agent's last message is a `hardesk-deliver` code block that carries the outlet name, a one-sentence summary, and the content of each artifact —

```hardesk-deliver
{"outlet": "approve", "summary": "one sentence", "artifacts": [{"name": "kernel interface notes", "content": "body"}]}
```

The delivery block can also carry three special outputs:

- `{"ask": "question"}` — a human decision is needed: the task stops and waits for a human ("Agent question"); the session returns to `idle` with `requires_action`, and the task continues once a human answers in the session.
- `{"ask_tool": "tool name", "reason": "…"}` — a request to use a tool blocked by `always_ask`: the task stops and waits for a human ("Tool approval"); the task console approves or rejects. After approval the node reruns with that one tool, effective for this step only (see [chapter 03](03-model-harness-mode-tools.md)).
- `{"custom_tool": "name", "input": {…}}` — invoking a custom tool: the task stops and waits for a human ("Tool result pending"); a human returns the result in the task console (or calls the session events API with `user.custom_tool_result`), the result lands as the artifact "Tool result · `<tool name>`", and the node reruns with the result.

Incomplete delivery (a missing artifact, a wrong outlet name, a file path that does not exist) triggers one automatic reminder; if the artifacts still do not come, the task waits for a human.

> **Tip:** Finishing the run is not delivery — a step ends only when every declared artifact has been delivered and an outlet picked in the delivery block. Incomplete delivery gets one automatic reminder; after that, the task waits for a human.

## 7. Script nodes, human nodes, gates, the bounce-back limit, waiting for a human

A **script node** runs one registered command (the `commands` in the project `hardesk.json`), automatically delivers the log after the run (named "`<node name>` log"; rename it with `logName`), and on failure the log travels with the rejection to the other side. If the command is not registered, the task waits for a human ("Unregistered command"). A **human node**'s `views` are the artifacts shown in the task console at sign-off.

The **gates** (`hardesk.gate.*`) come in four kinds:

| Gate | type | In one sentence |
|---|---|---|
| Self-check gate | `hardesk.gate.selfcheck` | An execution gate: verifies automatically once implementation finishes; on failure it retries in place, and after two failed attempts in a row it stops and waits for a human ("Gate keeps failing") |
| Re-verification gate | `hardesk.gate.rerun` | An execution gate: verifies once more before the merge; same rules — retry on failure, and after two failed attempts in a row it stops and waits for a human ("Gate keeps failing") |
| Merge gate | `hardesk.gate.merge` | The merge gate: merges changes back into the trunk. After a successful merge (automatic, or signed by a human) the flow follows outlet 0 to whatever node is there — pointing at done ends the task (final status `merged`); pointing at any other node (say, a knowledge-writing agent) keeps running with status `merged` until done. Outlet ≥ 1 is conflict recovery: it leads wherever it points, and that node digests the conflict (the conflict material is in the `merge_conflict` event). An environmental failure stops and waits for a human ("Merge failed"); the task console's "Retry merge" reruns the merge loop |
| Outcome gate | `hardesk.gate.outcome` | Here an independent evaluator checks the task's outcome goal item by item against the workspace files. Passing leaves through outlet 0; gaps leave through outlet 1 (reject), sending the missing items back to the executing node. Both outlets must be connected |

**How the outcome gate works**: the task sheet carries an outcome goal (a `description` of what to deliver, a scoring `rubric`, a revision cap `max_iterations` of 1–20 defaulting to 3, and an evaluator — one agent from the library, chosen at filing time with its version pinned and frozen; the full field definitions are in [08](08-roadmap.md)). When the task reaches this gate, the evaluator examines the workspace files **read-only**, item by item, and hands in the "Acceptance verdict (`<node name>`)" (a JSON with the verdict, the item-by-item check, and the gap list). Five verdicts: `needs_revision` (gaps exist and the revision cap is not used up: send the gaps back to the executing node through outlet 1), `satisfied` (pass, leave through outlet 0), `max_iterations_reached` (cap exhausted without meeting the goal: stop and wait for a human, delivered files kept for manual disposition), `failed` (the evaluation itself failed: stop and wait for a human, does not count against the cap), `interrupted` (the evaluation was interrupted: stop and wait for a human). The goal reaches the evaluator's session through a `user.define_outcome` event, and progress flows through `span.outcome_evaluation_*` events (see [05](05-runtime.md)); the evaluator does not verify anything online. Past evaluations and verdicts are visible in the task console's outcome panel; a task without an outcome goal passes straight through this gate.

**The bounce-back limit (`loopCap`, default 3)**: the cap on how many times in a row the same outlet can send work back to the same node. Reaching the cap means waiting for a human ("Repeated returns"); after any human decision, the count starts over.

**Waiting for a human**: the task's waiting state — sixteen kinds, named as the task console's "What is it waiting for" panel names them:

| UI name | When it happens | What "continue" means |
|---|---|---|
| Awaiting sign-off | A human node waits for sign-off, or the merge gate waits for a signature | On the human node press approve / send-back (a send-back comment is required); on the merge gate press "Sign & merge" |
| Incomplete delivery | Artifacts missing, a wrong outlet name, or a nonexistent file path, and still missing after one reminder | Press continue: the stuck node reruns with the note and delivers again |
| Agent question | The agent output `{"ask": …}` in the delivery block | Answer in the session; the task continues |
| Repeated returns | The same outlet sent work back to the same node `loopCap` times in a row (default 3) | After a human decides how to proceed, the task moves on and the bounce-back count starts from zero |
| Broken flow | Something is wrong with the workflow structure or a reference | Fix the workflow or the reference, then the run resumes |
| Unmerged changes | The session closed out, but the changes sit at the merge gate | Press "Sign & merge" (or "Retry merge") in the task console |
| Run failed | `maxRetries` exhausted — "retries exhausted" was reported | Press continue: this step runs again |
| Missing input | An artifact the node wants to receive (filing material) was never delivered | Press "Submit materials" in the task console; once complete the task resumes from where it stopped |
| Unregistered command | The script node's command is not in the project `hardesk.json`'s `commands` | Register the command in `commands`, then the script node runs |
| Gate keeps failing | A self-check / re-verification gate failed twice in a row | Handle what the gate's log reports, then press continue so the gate verifies again |
| Merge failed | A content conflict or an environmental failure | For a conflict, follow the conflict-recovery outlet to the node it points at (the conflict material is in the `merge_conflict` event); for an environmental failure, fix it and press "Retry merge" to rerun the merge loop |
| Tool approval | The agent asked to use an `always_ask` tool | Press "Approve": the node reruns with that one tool. Press "Reject": the node reruns without the tool (the note is handed to the node) |
| Tool result pending | The agent invoked a custom tool | Press "Send tool result" in the task console, or send `user.custom_tool_result`; the result lands as "Tool result · `<tool name>`" and the node reruns with it |
| Interrupted | A human interrupted on the session (`user.interrupt`) | Press continue: this step reruns from the start; or abandon the task |
| Goal unmet (cap exhausted) | The outcome gate returned `max_iterations_reached` | Delivered files are kept. Press continue to evaluate once more; or re-file with a revised goal, or abandon |
| Evaluation failed | The outcome gate returned `failed` / `interrupted` (does not count against the revision cap) | After fixing the cause, press continue and the gate evaluates again |

## 8. The nine relationship types

Relations between agents — who reports to whom, who works with whom — are a second plane for connections: **workflow connections are the execution plane; the nine relationship types are the organizational plane**. Key properties:

- Independent of any specific workflow: written into no workflow and shown on no settings page.
- Stored as `relations.json` at the project root, side by side with `agents/` and `workflows/` (moved out of `hardesk.json`'s `relations`). Endpoints are library agent ids plus two special nodes, `human` and `merge`; when the file is absent there are no relations — no default synthesis.
- The nine types are a fixed type set: `reports_to` / `delegates` / `hands_off` / `feeds` / `adversarial` / `vetoes` / `escalates_to` / `watches` / `consults` (current implementation in `backend/relations.ts`).

## 9. The three AR pillars

ARBP, Agent CoE, and SSC — three agent definitions built into the product, used to assemble a workflow draft together with a human. Key properties:

- **Method only, no model**: the three definitions carry only responsibilities and prompts; the model is chosen and validated separately in each project.
- **One copy per project**: the configuration is stored in the project's own database table, never shared across projects; the old "one set configured for the instance, shared by all projects" is gone.
- **The line-building flow is unchanged**: "draft → verify each one → enable", as before.

---

For the term-by-term comparison with Zhipu, including the one-level delegation this chapter does not adopt, see [chapter 07](07-glossary.md); for the reasoning behind each ruling, see section 10 of [the comparison document](../rationale/zhipu-managed-agents.md).

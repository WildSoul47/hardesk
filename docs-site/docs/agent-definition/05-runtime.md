---
title: "05 Runtime: sessions, tasks, events, stop reasons, cost accounting"
sidebar_label: 05 Runtime
sidebar_position: 5
---

> **Status:** **Design finalized; step 1 (default vendor removed, resources moved into the project) shipped on 2026-12-20, and tier A (the agent definition and its versioned library, the three reference forms in a node, the canvas "+" that adds the next node; the legacy development line retired) shipped on 2026-12-21; tiers B–D are not implemented yet** (settled item by item with the project owner in a question-by-question review on 2026-12-19). Before implementation, this set is the design premise; for the terminology in current use, see [`GLOSSARY.md`](https://github.com/WildSoul47/hardesk/blob/master/GLOSSARY.md) in the repo root.
>
> This chapter governs one run: sessions, tasks, events, stop reasons, and cost accounting. Workflows and nodes belong to [chapter 04](04-workflow.md). Resources (memory store, files, vault) belong to [chapter 06](06-project.md). For the item-by-item similarities and differences with Zhipu, see [chapter 07](07-glossary.md).

## 1. Sessions

**Session**: an actual run that puts one agent into one environment, carries out a concrete task, and produces a result. It can run for many turns and span hours. The agent and the environment are the **definition**; the session is the **run**. A session interacts with the outside world only through events. This definition is the same as Zhipu's.

Hardesk splits sessions into three forms. All three fall under this one definition and follow the same run protocol. (The split itself is Hardesk-only. Today each form has its own name; unifying them under "session" is not implemented yet — tier B.)

| Form | What it is | Zhipu equivalent |
|---|---|---|
| Node session | An agent node in a workflow is activated once | Single Agent Session |
| Chat session | A multi-turn conversation with one agent on the chat page | Single Agent Session |
| Line-building session | The three AR pillars jointly assemble a workflow draft | Multi Agent Session |

Zhipu's Multi Agent Session has a main thread and child threads inside. Threads are not adopted — see [chapter 07](07-glossary.md). For what the three pillars are, see [chapter 04](04-workflow.md).

```mermaid
flowchart LR
    T["Task — one run of one workflow"] --> N1["Agent node 1"]
    T --> N2["Agent node 2"]
    T -. "Activated but produces no session" .-> P["Human node / script node"]
    N1 --> S1["One session"]
    N2 --> S2["One session"]
    S1 --> E["Interacts with the outside only through events"]
    S2 --> E
```

Figure: a task activates the nodes in turn. An agent node activated once is one session, and a session interacts with the outside only through events. Human nodes and script nodes produce no sessions (not implemented yet, tier B).

### States (not implemented yet, tier B, aligned with Zhipu)

| State | Meaning |
|---|---|
| `idle` | Waiting for input: the state right after creation, or after finishing a round of work |
| `running` | The agent is executing |
| `rescheduling` | The platform is rescheduling the sandbox (restore or migration); the session then returns to execution automatically |
| `terminated` | Terminated; no longer accepts interaction |

```mermaid
stateDiagram-v2
    [*] --> idle
    idle --> running: Receives input
    running --> idle: One round closes out
    running --> rescheduling: Restore or migrate the sandbox
    rescheduling --> running: Automatically returns to execution
    running --> terminated
    idle --> terminated
```

Figure: session state transitions — once terminated, the session no longer accepts interaction (not implemented yet, tier B, aligned with Zhipu).

### Frozen snapshot (not implemented yet, tier B, same as Zhipu)

When a session is created, the agent configuration (pinned version ⊕ session-level overrides) and the environment configuration are frozen into a snapshot. Changing the agent's or the environment's definition afterward affects only sessions created later; sessions already running stay unchanged. For the three reference forms a node can use to reference an agent, see [chapter 02](02-agent.md).

### What can be changed inside a session (not implemented yet, tier B, following Zhipu's rules)

| Item | Rule |
|---|---|
| Title, metadata | Editable in any state; metadata merges by key |
| Tools, MCP servers | Editable only in `idle`; replaced as a whole |
| Model, system prompt, skills, credentials, environment | Frozen after creation; cannot be changed |

### Mounts and credentials (not implemented yet, tier C)

A session can mount memory stores and files, and reference the vault. Which kinds, what limits, and the mount paths belong to [chapter 06](06-project.md).

## 2. Tasks (Hardesk-only)

**Task**: one run of one workflow. Zhipu has no "task" layer — it works with sessions directly, and when a run finishes, all that remains is a stop reason. Hardesk turns "this run" into a task and drives it along the connections with the workflow engine.

- **Filing creates a task.** A task sheet carries only three things: a title, acceptance criteria, and which workflow to run. It can also carry materials (filing materials).
- A task activates nodes in turn along the connections: each agent node activated once is one session (a node session); script nodes and human nodes produce no agent sessions.
- Task states and "waiting for a human" are covered in [chapter 04](04-workflow.md); the session-level stop reasons they map to are in section 4 of this chapter.
- The acceptance criteria on a task sheet are a written standard. Zhipu's kind of outcome — "independent evaluator + scoring rubric + revision cap" — is an add-on and belongs to [chapter 08](08-roadmap.md).

## 3. Events

**Events**: the messages exchanged between the application and an agent session — the only communication channel. User input, agent replies, tool calls and their results, and state changes all flow as events and are persisted on the server as an event history. Every persisted event has a globally unique id. Not implemented yet; tier B; same as Zhipu.

### Client to platform

| Event | Description |
|---|---|
| `user.message` | A user message (text / image / document content blocks) |
| `user.interrupt` | A request to stop the current work |
| `user.custom_tool_result` | Returns the execution result of a custom tool |
| `user.tool_confirmation` | Approves or rejects an `always_ask` tool call |
| `user.define_outcome` | Defines an outcome; belongs to [chapter 08](08-roadmap.md) |

### Platform to client

| Event | Description |
|---|---|
| `agent.message` | The agent's text reply; this event may not appear in a given turn |
| `agent.thinking` | The thinking process |
| `agent.tool_use` / `agent.tool_result` | Built-in tool calls and results |
| `agent.mcp_tool_use` / `agent.mcp_tool_result` | MCP tool calls and results |
| `agent.custom_tool_use` | The agent asks the application to run a custom tool |
| `session.status_running` / `session.status_idle` | Enters execution / back to idle; idle carries the stop reason |
| Thread states (`session.thread_status_*` and the like) | State changes of a single thread; threads are not adopted — see [chapter 07](07-glossary.md) |
| `session.updated` / `session.deleted` / `session.error` / `session.usage` | Configuration updated / deleted / error notice / a snapshot of cumulative session usage |
| `span.model_request_start` / `span.model_request_end` | One model request span; end carries the usage of that request |

Events for outcomes (`span.outcome_evaluation_*`) belong to [chapter 08](08-roadmap.md).

### The three APIs (not implemented yet, tier B)

Emit events (1–10 per batch; the whole batch is validated atomically — one invalid event means zero writes for the entire batch), list history (paginated, filterable by type and time), and the live stream. The live stream is live-only: it pushes only events that arrive after the connection is established and never replays history — so open the stream first, then send the first message.

### Stop reasons (`stop_reason.type`, same as Zhipu)

Every time a session returns to `idle`, it carries a stop reason:

| Reason | Meaning |
|---|---|
| `end_turn` | The turn ended; an interrupt also closes out with it |
| `requires_action` | Waiting for a human: return a tool result, or approve a tool call (the event lists the pending `event_ids`) |
| `retries_exhausted` | Retries exhausted |
| `refusal` | The model refused to answer |

Idle does not mean the task succeeded: `end_turn` only says this round stopped; whether the task was actually completed has to be judged from the messages, the errors, and the artifacts. The stop reason appears only in the `session.status_idle` event — reading the session details does not give you one.

> **Note:** Idle does not mean the task succeeded — `end_turn` is only a close-out signal; the task-level "incomplete deliverables" state maps exactly to sessions that closed out normally.

### Interrupts and adding instructions mid-run (not implemented yet, tier B)

- **Interrupt**: send `user.interrupt`. The platform actively stops the current model response and sends a stop signal to running commands. Zhipu's grace period is about 3 seconds; past it, the platform force-terminates (Zhipu's value — Hardesk's own value is not implemented yet). After the interrupt, `session.status_idle(end_turn)` confirms the close-out.
- **Adding instructions mid-run**: a user message can be added while execution is under way; when conditions are met, it enters the current turn after a tool returns and before the next model request.
- While in `requires_action`, only result-return and approval events (`user.custom_tool_result`, `user.tool_confirmation`) and `user.interrupt` are accepted; sending `user.message` gets the whole batch rejected. To change course, interrupt first to cancel the wait group, then send the new message.

> **Note:** Sending an ordinary message while waiting for a human gets the whole batch rejected — even if every other event in that batch is valid, nothing gets written. To change course, interrupt first, then send.

### Resume after a disconnect (not implemented yet, tier B)

The live stream never replays history. After a disconnect: reconnect a new stream first and buffer the new events; then backfill the history from the last processed time (`processed_at`) using "greater than or equal" (`gte`), page through the cursors to the end, and deduplicate by event id. With no time anchor, replay the entire history in time order and deduplicate. Zhipu's server sends a ping frame every 15 seconds to keep the connection alive (Zhipu's value — Hardesk's own value is not implemented yet).

> **Note:** The live stream never replays history — a reconnect does not push the events you missed. Open the new stream first, then backfill; do it in the reverse order and you lose events.

### Usage (same as Zhipu)

Two places to check: the usage of a single model request is in `span.model_request_end`; the session's cumulative usage is pushed by the `session.usage` event and can also be read from the session details (input / output / cache-read tokens). Usage figures are not the final bill.

## 4. Task-level and session-level correspondence

The nine task-level "waiting for a human" states are kept as they are: human sign-off, incomplete deliverables, question asked, bounce-back limit reached, workflow broken, unmerged changes, harness did not finish, missing input, and command not registered. (Definitions are in [`GLOSSARY.md`](https://github.com/WildSoul47/hardesk/blob/master/GLOSSARY.md) in the repo root; the state machine belongs to [chapter 04](04-workflow.md).) The session-level stop reasons are the four aligned with Zhipu. The correspondence:

| Waiting for a human | Stop reason of the responsible session | Notes |
|---|---|---|
| Question asked | `requires_action` | The session stops, waiting for a human; a human answers in the session |
| Harness did not finish | `retries_exhausted` | Retries exhausted, still not complete |
| Incomplete deliverables | `end_turn` | The session closed out normally; the delivery gate found the artifacts incomplete |
| Unmerged changes | `end_turn` | The session closed out normally; the changes sit at the merge gate |
| Bounce-back limit reached | `end_turn` | Each session closed out on its own; reaching the limit is a task-level count check |
| Human sign-off | — (no session) | The human node waits for a signature; no agent session involved |
| Workflow broken | — (task-level decision) | Something is wrong with the workflow structure or a reference |
| Missing input | — (session not started) | Blocked by workflow validation; the session never started |
| Command not registered | — (no session) | A script node; no agent session involved |

Two items are still to be verified; they will be settled before tier B work starts. First, Zhipu's `requires_action` strictly means "waiting for a tool result or an approval"; which path a question takes (asking through a custom tool, or ending the turn and leaving the question behind) is not decided yet, so the table above records it under waiting for a human for now. Second, tool approval (`always_ask`, from [chapter 03](03-model-harness-mode-tools.md)) also leaves a session at `requires_action`; none of the nine waiting-for-a-human states maps to it, and which task-level state it lands in is not decided yet.

## 5. Cost accounting (Hardesk-only)

- **Costs are recorded at the session level**: every session records its own usage.
- **Aggregated level by level**: session → task → workflow → project. To see what a task spent, add up the sessions under it; the same goes for workflows and projects.
- **No instance level**: to see the whole instance, add up the projects.
- **Hardesk's own spending** (work that belongs to no business project, such as the self-improvement line) goes into the default workspace project, which is also the catch-all bucket for costs.
- Similarities and differences with Zhipu: Zhipu likewise has only usage and no session-level spending cap (the `budget` field is currently always null). What Hardesk adds is this aggregation chain. Budget and retries live in the agent's `limits` — see [chapter 03](03-model-harness-mode-tools.md).

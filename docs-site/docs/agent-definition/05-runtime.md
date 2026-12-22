---
title: "05 Runtime: sessions, tasks, events, stop reasons, cost accounting"
sidebar_label: 05 Runtime
sidebar_position: 5
---

> **Status:** **Design finalized; step 1 (default vendor removed, resources moved into the project) shipped 2026-12-20, tier A shipped 2026-12-21, tiers B and C shipped 2026-12-21, tier D shipped 2026-12-22.** Everything in this chapter is live; for step-by-step UI walkthroughs see [09](09-walkthrough.md).
>
> This chapter governs one run: sessions, tasks, events, stop reasons, interrupts and resume, and cost accounting. Workflows and nodes belong to [chapter 04](04-workflow.md). Resources (memory store, files, vault) belong to [chapter 06](06-project.md). For the item-by-item similarities and differences with Zhipu, see [chapter 07](07-glossary.md).

## 1. Sessions

**Session**: an actual run that puts one agent into one environment, carries out a concrete task, and produces a result. It can run for many turns and span hours. The agent and the environment are the **definition**; the session is the **run**. A session interacts with the outside world only through events. This definition is the same as Zhipu's.

Hardesk splits sessions into three forms. All three fall under this one definition and follow the same run protocol. (The split itself is Hardesk-only.)

| Form | What it is | Zhipu equivalent |
|---|---|---|
| Node session | An agent node in a workflow is activated once — every activation of an agent node is one node session | Single Agent Session |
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

Figure: a task activates the nodes in turn. An agent node activated once is one session, and a session interacts with the outside only through events. Human nodes and script nodes produce no sessions.

### States (aligned with Zhipu)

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

Figure: session state transitions — once terminated, the session no longer accepts interaction.

### Frozen snapshot (same as Zhipu)

When a session is created, the agent configuration (pinned version ⊕ session-level overrides) and the environment configuration are frozen into a snapshot. Changing the agent's or the environment's definition afterward affects only sessions created later; sessions already running stay unchanged. For a workflow task the freeze happens **at the moment the task is filed**: the resolved agent definition of every agent node in the workflow (library reference ⊕ node overrides, pinned version) and the resolved version of every skill are frozen into the task together; later changes to the library, archives, or skill upgrades do not affect tasks already running. For the three reference forms a node can use to reference an agent, see [chapter 02](02-agent.md).

### What can be changed inside a session (following Zhipu's rules)

| Item | Rule |
|---|---|
| Title, metadata | Editable in any state; metadata merges by key |
| Tools, MCP servers | Editable only in `idle`; replaced as a whole |
| Model, system prompt, skills, credentials, environment | Frozen after creation; cannot be changed |

### Mounts and credentials

A session can mount memory stores and files, and reference the vault. The mount paths and limits belong to [chapter 06](06-project.md): files are uploaded through `POST /api/files` (500 MB per file, at most 500 files per session), and filing materials can carry files. Inputs mounted into the task workspace's `inputs/` are read-only, stay for the whole task, never enter the task branch, and can never be downloaded (403). `file`-kind artifacts the agent delivers are cataloged by the platform and downloadable.

## 2. Tasks (Hardesk-only)

**Task**: one run of one workflow. Zhipu has no "task" layer — it works with sessions directly, and when a run finishes, all that remains is a stop reason. Hardesk turns "this run" into a task and drives it along the connections with the workflow engine.

- **Filing creates a task.** A task sheet carries a title, acceptance criteria, and which workflow to run. It can also carry materials (filing materials) and files.
- A task activates nodes in turn along the connections: each agent node activated once is one session (a node session); script nodes and human nodes produce no agent sessions.
- Task states and the sixteen "waiting for a human" kinds are covered in [chapter 04](04-workflow.md); the session-level stop reasons they map to are in section 4 of this chapter.
- The acceptance criteria on a task sheet are a written standard. The structured **outcome goal** — a deliverable description, a scoring rubric, a revision cap, an independent evaluator — shipped with tier D (2026-12-22): it is optional at filing time and enforced by the outcome gate in the workflow; the definitions are in [08](08-roadmap.md) and the gate's behavior in [04](04-workflow.md).

## 3. Events

**Events**: the messages exchanged between the application and an agent session — the only communication channel. User input, agent replies, tool calls and their results, and state changes all flow as events and are persisted on the server as an event history. Every persisted event has a globally unique id (UUID).

### Client to platform (five kinds)

| Event | Description |
|---|---|
| `user.message` | A user message (text / image / document content blocks) |
| `user.interrupt` | A request to stop the current work |
| `user.custom_tool_result` | Returns the execution result of a custom tool |
| `user.tool_confirmation` | Approves or rejects an `always_ask` tool call |
| `user.define_outcome` | Defines an outcome goal (sent by the platform on the client's behalf, handing the goal to the evaluator's session) |

### Platform to client

| Event | Description |
|---|---|
| `agent.message` | The agent's text reply; this event may not appear in a given turn |
| `agent.thinking` | The thinking process |
| `agent.tool_use` / `agent.tool_result` | Built-in tool calls and results |
| `agent.mcp_tool_use` / `agent.mcp_tool_result` | MCP tool calls and results |
| `agent.custom_tool_use` | The agent asks the application to run a custom tool |
| `session.status_running` / `session.status_idle` | Enters execution / back to idle; idle carries the stop reason |
| `session.updated` / `session.deleted` / `session.error` / `session.usage` | Configuration updated / deleted / error notice / a snapshot of cumulative session usage |
| `span.model_request_start` / `span.model_request_end` | One model request span; end carries the usage of that request |
| `span.outcome_evaluation_start` / `span.outcome_evaluation_end` | One outcome-evaluation span (the evaluator's session) |

### The three APIs (REST)

- **Emit events**: `POST /api/sessions/:id/events`. 1–10 events per batch; **the whole batch is atomic** — one invalid event means zero writes for the entire batch. A state gate applies: a `running` session accepts only appended instructions (`user.message`) and interrupts (`user.interrupt`); `requires_action` accepts only result returns (`user.custom_tool_result`), approvals (`user.tool_confirmation`), and interrupts.
- **List history**: `GET /api/sessions/:id/events`. `names` filters by type; `processed_at` uses "greater than or equal" (endpoint inclusive) as the resume-after-disconnect anchor; `cursor` pages through; `limit` defaults to 100 with a maximum of 500.
- **Live stream**: `GET /api/sessions/:id/stream`. SSE, **live-only, no replay** — it pushes only events that arrive after the connection is established, so open the stream first, then send the first message. Frames are `id:` / `event:` / `data:`; on connect the server sends `retry: 2000`, then a `: ping` frame every 15 seconds. Events emitted by this process are pushed immediately; events written to the database by other processes (the engine) are back-filled by reading the table once a second.
- In multi-project mode the paths carry a project prefix: `/api/p/<project name>/sessions/…`. The tRPC surface mirrors the same names: `sessionsCreate` / `sessionsGet` / `sessionsList` / `sessionsUpdate` / `sessionsEvents` / `sessionsUsage`.

### Stop reasons (`stop_reason.type`, same as Zhipu)

Every time a session returns to `idle`, it carries a stop reason. Stop reasons appear only in the `session.status_idle` event — reading the session details does not give you one:

| Reason | Meaning |
|---|---|
| `end_turn` | The turn ended; an interrupt also closes out with it |
| `requires_action` | Waiting for a human: return a tool result, approve a tool call, or answer the agent's question (the event lists the pending `event_ids`) |
| `retries_exhausted` | Retries exhausted (`maxRetries` used up) |
| `refusal` | The model refused to answer |

How two of the wait states land:

- **The agent asks a question**: the agent outputs `{"ask": "question"}` in the delivery block → the task stops and waits for a human ("Agent question") and the session returns to `idle` with `requires_action`; the task continues once a human answers in the session.
- **Tool approval**: when an `always_ask` tool is requested, the task-level state is "waiting for a human: tool approval", and the session is likewise `requires_action` — `event_ids` points at that `agent.tool_use` event, with ids prefixed `pending:`, which is how the task console renders approve / reject.

Idle does not mean the task succeeded: `end_turn` only says this round stopped; whether the task was actually completed has to be judged from the messages, the errors, and the artifacts.

> **Note:** Idle does not mean the task succeeded — `end_turn` is only a close-out signal; the task-level "incomplete delivery" state maps exactly to sessions that closed out normally.

### Interrupts and adding instructions mid-run

- **How events reach the harness**: events a human sends on the session are written to the table first; the engine process reads the table once a second and delivers them to the harness (Pi's RPC mode).
- **Adding instructions mid-run**: a user message can be added while execution is under way; it enters the current turn after a tool returns and before the next model request.
- **Interrupt**: send `user.interrupt`; after a 3-second grace period it terminates forcibly. An interrupted task stops and waits for a human ("Interrupted"), and the session closes out with `idle(end_turn)`; pressing "Continue" in the task console reruns this step from the start.
- **Un-delivered events are neither lost nor replayed**: an event already consumed (its `processed_at` stamped) is never delivered a second time; one that did not make it in time — on a chat session it starts a new turn and gets answered; on a node session the task records a note saying "it arrived after this step had already closed out and had no effect". Chat turns on the same session queue up; they never run concurrently.
- While in `requires_action`, only result-return, approval, and interrupt events are accepted; sending `user.message` gets the whole batch rejected. To change course, interrupt first to cancel the wait group, then send the new message.

> **Note:** Sending an ordinary message while waiting for a human gets the whole batch rejected — even if every other event in that batch is valid, nothing gets written. To change course, interrupt first, then send.

### Resume after a disconnect

The live stream never replays history. After a disconnect: reconnect a new stream first and buffer the new events; then backfill the history from the last processed time (`processed_at`) using "greater than or equal" (`gte`), page through the cursors to the end, and deduplicate by event id. With no time anchor, replay the entire history in time order and deduplicate. Even with the order reversed nothing is lost — the live stream does not replay, and the backfill is anchored on `processed_at`.

> **Note:** The live stream never replays history — a reconnect does not push the events you missed. Open the new stream first, then backfill; do it in the reverse order and you lose events.

### Usage (same as Zhipu)

Two places to check: the usage of a single model request is in `span.model_request_end`; the session's cumulative usage is pushed by the `session.usage` event and can also be read from the session details (input / output / cache-read tokens). Usage figures are not the final bill.

## 4. Task-level and session-level correspondence

The task-level "waiting for a human" state has sixteen kinds (the UI names and what "continue" means for each are in [chapter 04](04-workflow.md), section 7); the session-level stop reasons are the four aligned with Zhipu. The correspondence:

| Waiting for a human (UI name) | Stop reason of the responsible session | Notes |
|---|---|---|
| Agent question | `requires_action` | The session stops, waiting for a human; a human answers in the session |
| Tool approval | `requires_action` | `event_ids` points at that `agent.tool_use` (ids prefixed `pending:`) |
| Tool result pending | `requires_action` | Waiting for a human to return `user.custom_tool_result` in the task console |
| Run failed | `retries_exhausted` | Retries exhausted, still not complete |
| Interrupted | `end_turn` | The session was closed out by `user.interrupt`; continue reruns this step from the start |
| Incomplete delivery | `end_turn` | The session closed out normally; delivery found the artifacts incomplete |
| Unmerged changes | `end_turn` | The session closed out normally; the changes sit at the merge gate |
| Repeated returns | `end_turn` | Each session closed out on its own; reaching the limit is a task-level count check |
| Goal unmet (cap exhausted) | `end_turn` | The evaluator's session already handed in the acceptance verdict; the exhausted cap is a task-level count check |
| Evaluation failed | `end_turn` | The evaluator's session failed or was interrupted; progress flows through `span.outcome_evaluation_*` |
| Awaiting sign-off | — (no session) | The human node or the merge gate waits for a signature; no agent session involved |
| Broken flow | — (task-level decision) | Something is wrong with the workflow structure or a reference |
| Missing input | — (session not started) | Blocked by workflow validation; the session never started |
| Unregistered command | — (no session) | A script node; no agent session involved |
| Gate keeps failing | — (task-level decision) | A self-check / re-verification gate failed twice in a row |
| Merge failed | — (task-level decision) | A content conflict or an environmental failure; merging is an engine action |

## 5. Cost accounting (Hardesk-only)

- **Costs are recorded at the session level**: every session records its own usage.
- **Aggregated level by level**: session → task → workflow → project. The cost page aggregates along this chain (the per-agent view is kept as a separate lens); to see what a task spent, add up the sessions under it — the same goes for workflows and projects.
- **No instance level**: to see the whole instance, add up the projects.
- **Hardesk's own spending** (work that belongs to no business project, such as the self-improvement line) goes into the default workspace project, which is also the catch-all bucket for costs.
- Similarities and differences with Zhipu: Zhipu likewise has only usage and no session-level spending cap (the `budget` field is currently always null). What Hardesk adds is this aggregation chain. The usage cap for a single invocation and the retry count live in the agent's `limits` — see [chapter 03](03-model-harness-mode-tools.md).

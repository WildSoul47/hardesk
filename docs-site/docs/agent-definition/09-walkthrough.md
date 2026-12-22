---
title: "09 Walkthrough"
sidebar_position: 9
---

> **Status:** **Design finalized; step 1 (default vendor removed, resources moved into the project) shipped on 2026-12-20, tier A on 2026-12-21, tiers B and C on 2026-12-21, and tier D on 2026-12-22.** Everything in this chapter has landed; for current-state terminology see [`GLOSSARY.md`](https://github.com/WildSoul47/hardesk/blob/master/GLOSSARY.md) in the repository root.
>
> This chapter strings the earlier terms together through one small workflow, following the **real paths in the product as it exists today**: each step answers "which page → what to do → what the file / record looks like → what gets validated on save". Button and section names match the UI copy. Field meanings are not explained here; each step points back to its chapter.

## The scenario

A three-step content line: **Intake → Drafting → Review → Human sign-off → Done**; the send-back outlets of Review and Human sign-off both go back to Drafting. What you need to configure: model providers (Hardesk-only), one skill, one memory store, a writer agent saved to the library, an inline reviewer agent, and a workflow file; the task is then filed with materials and files attached, plus an outcome. The connection-layer terms (Hardesk-only) — workflow, node, outlet, artifact — are not flagged individually below.

## Step 0: what is in the project

All resources and configuration belong to the project: one repository, one project ([06](06-project.md)). Once the project exists and steps 1–2 are done, the repository contains these:

```text
content-project/
├─ agents/
│  └─ writer.json      ← Step 3: the writer agent saved to the library (agents/<id>.json; id = file name)
├─ workflows/
│  └─ content.json     ← Step 4: the workflow file. The file is the truth: the canvas draws exactly it
├─ SKILLS/
│  └─ writing-guidelines/
│     └─ SKILL.md      ← Step 2: a skill — one folder per skill
├─ memory/
│  └─ content-line-style/   ← Step 2: the memory store — the directory is the store (created in settings)
├─ relations.json      ← the file for the nine relationship types, sitting alongside agents/ and workflows/ (when the file is absent there are no relations — no default synthesis)
└─ hardesk.json        ← project configuration: providers, registered commands, guard checks, auto-merge policy
```

The relevant fragment of `hardesk.json` (registered commands and guard checks are Hardesk-only project configuration, [06](06-project.md)):

```jsonc
{
  // Model providers (Hardesk-only): exactly one place in the project,
  // under harnesses.<harness>.providers.<provider> (no default vendor).
  // Raw keys never enter this file: apiKeyEnv is only a key reference;
  // the secret itself lives in the user-level vault.
  "harnesses": {
    "pi": {
      "providers": {
        "Zhipu Open Platform": {
          "baseURL": "https://open.bigmodel.cn/api/paas/v4",
          "models": ["glm-5.4", "glm-5.3-flash"],
          "apiKeyEnv": "ZHIPU_API_KEY",
          // Reasoning-effort levels, declared per model;
          // the first entry is that model's default.
          "thinking": { "glm-5.4": ["low", "high"] }
        }
      }
    }
  },
  // Registered commands: script nodes pick one by name
  "commands": [ { "name": "Minimum word count check", "command": "node scripts/word-count.js" } ],
  // Guard check commands: the command strings merge gates run
  // (this content line has no merge gate; the project configuration is ready anyway)
  "checks": [ "node scripts/word-count.js" ],
  // Auto-merge policy; sensitive paths, change cap and base branch also live here — see chapter 06
  "autoMerge": true
}
```

Reasoning effort (`effort`, originally labeled "thinking effort" in the UI) levels are declared per model in the provider too, keeping the current practice ([03](03-model-harness-mode-tools.md)).

## Step 1: configure model providers

**Which page:** settings ("Platform Settings") → "Basics" → "Models".

**What to do:** fill in a blank form for the project — name, API endpoint, model list, key reference. There is no default vendor: a new project starts from the blank form and you fill it in yourself. When no provider is configured at all, the UI says so explicitly and points you to configure one; there is no silent fallback ([06](06-project.md)).

**What gets validated on save:** one model name binds to one provider only — from then on, every agent's `model.id` must resolve to exactly one entry in some provider's model list, or the save fails ([03](03-model-harness-mode-tools.md)).

## Step 2: prepare the skill and the memory store

**Skill:** write `SKILLS/writing-guidelines/SKILL.md` with these two front-matter lines (the `id` used for referencing is the folder name, [03](03-model-harness-mode-tools.md)); you can also upload new versions or delist a skill in the settings "Skills" section:

```text
---
name: writing-guidelines
description: Style, structure and fact-checking rules for the content line.
---
```

The engine injects skills into the prompt; having a skill does not require the built-in toolset to be switched on ([03](03-model-harness-mode-tools.md)).

**Memory store:** settings → "Agent Capabilities" → "Memory" → "New store": pick a store name (lowercase letters, digits, hyphens) — the directory is the store, the `memory/<store-name>/` folder at the project root; drop markdown files in it ([06](06-project.md)). Once it exists, you configure mounts on the agent — which stores, read-only or read-write ([03](03-model-harness-mode-tools.md)). The writer agent from step 3 will mount it read-write.

## Step 3: create an agent in the library

**Which page:** the "Agents" page (`/agents`, the agent library).

**What to do:** click "New Agent", pick a stable ID (the file name, `agents/<id>.json`), and fill in the nine field groups: identity (name, description, metadata), model (model + reasoning effort + params), harness, mode, tools, system prompt, skills, memory mounts, and limits; then "Save". Any agent you want to reuse is saved to the library this way, so other nodes can reference it ([02](02-agent.md)).

**What the file looks like** — all thirteen fields:

```jsonc
{
  "id": "writer",                                    // = the file name agents/writer.json; references use it
  "name": "Drafting",
  "description": "The drafting seat of the content line: produces the draft from the task sheet and materials.",
  "metadata": { },

  "model":   { "id": "glm-5.4", "effort": "low", "params": { } },  // reasoning effort low; the levels are declared by the provider
  "harness": "pi",                                   // harness (Hardesk-only)
  "mode":    "implement",                            // mode (Hardesk-only): the toolset preset can be changed

  "tools":   [ { "type": "builtin" } ],              // preset derived from mode; spell it out only to change the default (per-tool switches in configs)
  "system":  "You are the drafting seat of the content line: read the task sheet and materials, produce the draft per the writing guidelines...",
  "skills":  [ { "id": "writing-guidelines", "mode": "pinned" } ],             // pinned = the full text goes into the system prompt; version omitted = follows latest
  "memory":  [ { "store": "content-line-style", "access": "read_write" } ],    // mount: read-only stores are never written back

  "limits":  { "maxCredits": 200000, "maxRetries": 2 },                        // run limits; both may be omitted
  "version": 1
}
```

Field meanings are not explained here: identity, version and lifecycle are in [02](02-agent.md), and the seven detail groups are in [03](03-model-harness-mode-tools.md).

**What gets validated on save:** `model.id` must bind to exactly one entry in a provider's model list; `version` starts at 1 and increments only when the content actually changes (no change, no new version); referenced MCP servers must be registered in the project ([02](02-agent.md)).

## Step 4: draw the workflow

**Which page:** the "Flow Canvas". The toolbar's "＋ Station" and "＋ Note" add nodes; the "+" on a free output outlet adds the next node and connects it in one step.

**What to do:** build `workflows/content.json`: five nodes — Intake, Drafting, Review, Human sign-off, Done — and both send-back lines going back to Drafting.

**What the file looks like:**

```jsonc
{
  "name": "content",
  "description": "A three-step content line: Drafting → Review → Human sign-off; both send-backs go back to Drafting.",
  "nodes": [
    { "name": "Intake", "type": "hardesk.station.intake", "typeVersion": 1, "position": [0, 0], "parameters": {} },
    { "name": "Drafting", "type": "hardesk.station.agent", "typeVersion": 1, "position": [240, 0],
      "parameters": {
        "agent":       { "type": "agent", "id": "writer" },         // references writer in the library; no version = follows latest
        "instruction": "Read the task sheet and materials, produce the draft per the Writing Guidelines",  // task for this step (Hardesk-only): what to do this run
        "receives":    [ "task sheet" ],                            // the artifact a task carries from creation, delivered by Intake, so the first node can receive it
        "materials":   [ "topic brief" ],                           // intake materials required at filing; if not attached at filing, the task stops at "missing input"
        "delivers":    [ { "name": "draft", "kind": "doc" } ],
        "outputs":     [ "flow:approve" ]                           // the first node declares no send-back outlet — see the notes below
      } },

    { "name": "Review", "type": "hardesk.station.agent", "typeVersion": 1, "position": [480, 0],
      "parameters": {
        "agent": {                                                  // inline anonymous agent: the third reference form, Hardesk-only
          "type": "inline", "name": "Review",
          "model":   { "id": "glm-5.4", "effort": "high", "params": {} },
          "harness": "pi",
          "mode":    "plan",                                        // plan mode: read-only toolset preset
          "tools":   [ { "type": "builtin" } ],
          "system":  "You are the review seat of the content line: review the draft item by item against the acceptance criteria and the writing guidelines...",
          "skills":  [ { "id": "writing-guidelines" } ]
        },
        "instruction": "Review the draft item by item against the acceptance criteria and write review comments",
        "receives":    [ "draft" ],                                 // only artifact names declared by other nodes can be picked
        "delivers":    [ { "name": "review comments", "kind": "doc" } ],
        "outputs":     [ "flow:approve", "reject:send-back" ]     // multiple outlets: the delivery block picks the route by outlet name
      } },

    { "name": "Human sign-off", "type": "hardesk.human", "typeVersion": 1, "position": [720, 0],
      "parameters": {
        "outputs": [ "flow:approve", "reject:send-back" ],        // a human node wired into the workflow: both outlets must be declared and connected
        "views":   [ "draft", "review comments" ]                   // artifacts shown at the task console during sign-off
      } },

    { "name": "Done", "type": "hardesk.station.done", "typeVersion": 1, "position": [960, 0], "parameters": {} }
  ],
  "connections": {
    "Intake":         { "main": [ [ { "node": "Drafting", "type": "main", "index": 0 } ] ] },
    "Drafting":       { "main": [ [ { "node": "Review", "type": "main", "index": 0 } ] ] },
    "Review":         { "main": [ [ { "node": "Human sign-off", "type": "main", "index": 0 } ],  // main[0] = outlet "approve"
                                    [ { "node": "Drafting", "type": "main", "index": 0 } ] ] }, // main[1] = outlet "send-back"
    "Human sign-off": { "main": [ [ { "node": "Done", "type": "main", "index": 0 } ],
                                  [ { "node": "Drafting", "type": "main", "index": 0 } ] ] }
  },
  "settings": { "loopCap": 3 }   // how many times in a row the same outlet may send the same node back (default 3)
}
```

Two notes: (1) Drafting declares only one outlet — a send-back outlet must actually lead backward, and the only node before Drafting is Intake, which no edge may point back into, so a send-back from the first node has no legal destination; rework comes back through the send-back outlets of Review or Human sign-off. (2) The `agent` form inside node `parameters` (inline, reference, and reference with overrides — the three forms are in [02](02-agent.md)); the current contract at [SCHEMA.md](https://github.com/WildSoul47/hardesk/blob/master/workflows/SCHEMA.md) has been rewritten to match this set, and the old flat fields (`modelRef` / `thinking`) are no longer accepted. The run environment has only "local" in this first version; it is not a field of the workflow file.

**What gets validated on save** (per [SCHEMA.md](https://github.com/WildSoul47/hardesk/blob/master/workflows/SCHEMA.md); a file that fails is never written to disk):

1. Every node has all five fields (`name` / `type` / `typeVersion` / `position` / `parameters`), and `name` is unique across the document.
2. Every source and target node name in the connection table must exist; edges may not point back into Intake and may not be self-loops.
3. An agent node must have a task for this step, an agent, and at least one deliverable; deliverable names are unique across the workflow ("draft" and "review comments" do not collide).
4. For every node wired into the workflow, each declared outlet must connect onward (Review's and Human sign-off's "approve" and "send-back" each have a destination); a send-back must actually lead backward — following the non-send-back edges from the target, you must be able to walk back to the source.
5. `receives` / `views` can only pick artifact names declared by other nodes; `materials` lists intake-material names freely — anything not attached at filing stops the task at "missing input"; outlet names may not repeat.
6. Project-level checks: the `glm-5.4` referenced by Drafting must bind to exactly one provider entry, and the writing-guidelines skill must exist in the skill library.

## Step 5: file the task (with materials, files, and an outcome)

**Which page:** the "Ask an Agent" page (Chat with an Agent), via the "File task" button; or on the canvas, "File a task to this workflow".

**What to do:** the form takes four mandatory things — a title ("December issue: agent terminology quick reference", one sentence starting with a verb), acceptance criteria (itemized; verifiable, with commands, with boundaries), and the workflow to run (**required** — filing must name the workflow; there is no default line) — plus two optional ones:

- **Attached materials**: each material is an artifact of its own; it can be pasted text, or you can "Attach a file" — files upload through `POST /api/files` (500 MB per file, at most 500 files per session) and are mounted into the task workspace under `inputs/` (read-only, present for the whole task, never entering the task branch). This run attaches one material, "topic brief".
- **Outcome goal (optional)**: the section appears in the form only when the workflow contains an outcome gate (`hardesk.gate.outcome`) — a deliverables description (for the executor), a scoring rubric (for the evaluator; the evaluator never goes online, so external baselines must be prepared in advance as readable files in the workspace or the materials), a revision cap (1–20, default 3), and an evaluator (an unarchived agent from the library; it can be pinned to a version, defaulting to following the latest).

Filing creates a task (Task, Hardesk-only) ([05](05-runtime.md)); each material becomes an artifact of its own ([04](04-workflow.md)).

**What gets frozen the moment the task is filed:** for every agent node in the workflow, the resolved agent definition (library reference plus node overrides, the pinned version) and the resolved version of every skill are frozen into the task — Drafting resolves to the then-latest version of `writer` (version 1), and the reviewer's inline definition is copied verbatim. Changing `agents/writer.json` afterwards, archiving it, or bumping a skill does not affect this running task; it only affects tasks filed later ([02](02-agent.md), [05](05-runtime.md)).

## Step 6: the run

The task activates the nodes in order along the connections. Each activation of an agent node is one **session**; a human node produces no agent session ([05](05-runtime.md)). The task console's "This step's session" panel shows the session live: streaming text, tool calls this round, usage. In this run, Review sends work back only once and never hits the bounce-back limit (the same outlet sending the same node back three times in a row by default, [04](04-workflow.md)).

| Step | Who runs | Session business or task business | What it leaves behind |
|---|---|---|---|
| 1 Drafting, first activation | the node session of `writer` | Session: run the model loop, write the draft, deliver | draft (version 1); event history and usage are recorded on this session |
| 2 Review, first | the session of the reviewer's inline agent | Session: the delivery block picked "send-back"; walking the work back to Drafting along the send-back line is task business | review comments (version 1); rework materials are carried back to Drafting automatically — no need to pick them in the receives list |
| 3 Drafting, second activation | a new session opens, still on the snapshot frozen at filing | Session | draft (version 2; same artifact name, version +1) |
| 4 Review, second | the reviewer's second session | Session: this time "approve" | review comments (version 2) |
| 5 Human sign-off | no session running | Task: the task stops at "Awaiting sign-off"; the project approver clicks Approve or Reject at the task console (a reject requires a comment, which travels to Drafting as an artifact) | the sign-off record; on reject, the comment goes back to Drafting along the send-back line |
| 6 Done | the engine walks the connections to the Done node | Task | the task completes |

Event sequence of Drafting's first session (event names per [05](05-runtime.md)):

| Order | Event | What happens in this step |
|---|---|---|
| 1 | `session.status_running` | execution begins |
| 2 | `user.message` | the first message = the task for this step + the received task sheet and materials |
| 3 | `agent.thinking` | the thinking process |
| 4 | `agent.tool_use` → `agent.tool_result` | built-in tool calls and results (reading materials, writing the draft) |
| 5 | `agent.message` | the last message carries the delivery block: outlet "approve" + a one-sentence summary + the draft text |
| 6 | `session.status_idle` | back to idle, stop reason `end_turn` (appears only in this event) |

Idle does not mean the task succeeded: `end_turn` only says this round stopped. The task moves forward because the delivery block handed in all the artifacts and picked an outlet ([04](04-workflow.md)).

## Step 7: watch and intervene at the task console

When the task stops for a human, the Board entry says why; all handling happens at the task console (open the task from the "Board" page). Hold reasons:

| Hold reason (as the UI names it) | When it happens | How to handle it at the task console |
|---|---|---|
| Awaiting sign-off | a human node | the project approver clicks Approve; Reject requires a comment, which travels to the other node as an artifact |
| Incomplete delivery | delivery means all artifacts handed in; missing ones stop the task | "Submit materials / Continue" |
| Agent question | the agent output `{"ask": "question"}` in its delivery block | the answer is handed to the stopped node as a human note |
| Repeated returns | the same outlet sent the same node back up to the cap | a human decision resets the counter |
| Broken flow | the workflow file is missing / invalid, or a referenced agent is unusable | fix it, then Continue |
| Unmerged changes | changes not yet merged before the merge | handle them, then Continue |
| Run failed | the harness did not finish (retries exhausted, budget exhausted, …) | read the cause in "This step's session", handle it, then Continue |
| Missing input | a `materials` entry was not attached at filing | "Submit materials", then the task resumes by itself |
| Unregistered command | a script node picked a command that is not registered | register it in settings → "Commands", then Continue |
| Tool approval | the agent requested a tool set to `always_ask` | Approve tool = the node reruns carrying that one tool (for this step only); Refuse takes an optional note, which is handed to the node |
| Tool result pending | the agent issued a custom-tool request | run the tool and send the result from the "Send tool result" panel (it lands as "Tool result · `<tool name>`"); the node reruns with it |
| Interrupted | someone pressed Interrupt in "This step's session" | Continue reruns this step from the start |
| Gate keeps failing | self-check / rerun gate failed twice in a row | handle it; the gate reruns in place |
| Merge failed | content conflict or environment failure | digest the conflict material in the `merge_conflict` event, then Continue |
| Goal unmet (cap exhausted) | the revision cap ran out without meeting the outcome | delivered files are kept; Continue re-evaluates once, or re-file with a revised outcome |
| Evaluation failed | the evaluation was interrupted or failed (no cap consumed) | handle it, then Continue; the gate re-evaluates |

While a step is running you can still intervene from the "This step's session" panel:

- **Appending instructions mid-run**: a message sent while the step is executing is a steering instruction; it arrives before the next model request;
- **Interrupt**: pressing Interrupt stops the task for a human with "Interrupted", and the session closes with `end_turn`; Continue reruns this step from the start;
- **Outcome goal and past evaluations**: when the task carries an outcome, the task console's "Outcome goal" panel shows the deliverables description, the scoring rubric, the revision cap, and the evaluator (which version, frozen at filing); "Evaluations" expand run by run — which evaluation, the verdict, the gaps, and the verdict report itself.

## Step 8: no workflow — just chat with an agent

**Which page:** the "Ask an Agent" page (Chat with an Agent).

**What to do:** pick a library agent (or an inline configuration) under "chat with whom", and start a new conversation: multiple turns, picking a recent conversation to continue, interrupting, and automatic catch-up after a disconnection. The chat page files no task sheet and produces no task; the conversation's definition (model / persona / harness) is frozen the moment the session is created ([05](05-runtime.md)). Evaluation runs, scheduled runs and channel runs are sessions too — only their entry points differ.

## Step 9: look at the cost

**Which page:** the "Cost Insights" page.

- The "Agent × Model Cost" table shows the structure; the "By task / workflow" block drills down task → workflow, expanding to per-session detail ([05](05-runtime.md)).
- Each session records its own usage: cumulative session usage is pushed by the `session.usage` event and can also be read from the session details; usage of a single model request is in `span.model_request_end`.
- Count them: this run has 4 sessions in total — Drafting twice, Review twice; Human sign-off goes through no session and produces no usage. This task's cost = the sum of the 4 sessions under it; the content workflow and the whole project roll up the same way.
- Settings → "Data & Stats → Usage" is the same accounting in another ledger (Pi direct: 1 token = 1 credit).

## Step 10: what else lives in settings

The sections of "Platform settings" (configure each as needed):

| Group | Section | What it manages |
|---|---|---|
| Basics | General | auto-merge, diff cap, check directory (written to the top level of `hardesk.json`) |
| | Models | model providers (the thing configured in step 1) |
| | Platform | engine diagnostics, heartbeat |
| Agent Capabilities | Skills | the skill library: upload new versions, delist (folders under the project root `SKILLS/`) |
| | Memory | create / delete stores, version history, redact a single version (directories under `memory/`) |
| | MCP Servers (this project) | the project's own MCP registry: register connections, approve read-only tools; nodes referencing MCP get validated before each run (credentials, connectivity) |
| | Credential groups | named groups in the vault: MCP registrations reference them; raw tokens are never echoed |
| | Commands | register the commands script nodes can pick |
| | Harness Runtimes | the harness (`pi` / `dsh`) and its tools |
| Data & Stats | Usage | the usage ledger |
| Quality & Automation | Schedules | bind an agent to a cron and initial instructions; it can also name a workflow — a trigger files a task ([08](08-roadmap.md)) |
| | Webhooks | push task, session, agent, schedule and memory-store changes to your HTTPS endpoint (Standard Webhooks signatures) |
| | Channels | connect a pinned agent to chat channels (generic HTTP / Feishu / WeCom / DingTalk) |

## Step 11: give an agent a check-up (the evaluation panel)

**Which page:** the "Agents" page, the "Evaluate" entry on a card (the panel is titled "Evaluation & self-iteration").

**What to do:** the panel has five tabs (details in [08](08-roadmap.md)): "Sets" to build cases (each one a question, optionally with an expected answer and an expected tool trace) and scoring rules; "Runs" to start a run against a fixed agent version (or a draft / candidate) and read score, pass rate, and per-case results; "Compare" to pick two runs of the same set and read regressions and fixes; "Iterate" to evaluate a baseline → generate a candidate System Prompt → re-test → a human confirms before anything is applied; "Draft" to edit the system prompt in natural language, out of the library, ready for evaluation or apply.

## Common mistakes

| Mistake | Actual rule | Where |
|---|---|---|
| A node omits `tools` and assumes it will have tools | A new agent without `tools` has no tools; the built-in toolset is not enabled automatically. To have it, write `{ "type": "builtin" }` — the preset follows the mode | [03](03-model-harness-mode-tools.md) |
| Referencing an archived agent | After archiving, new sessions cannot reference it: the node is marked red, filing is blocked; running tasks are unaffected (their snapshots are frozen) | [02](02-agent.md) |
| Receiving an artifact nobody delivers | `receives` / `views` can only pick artifact names declared by other nodes; if what a node needs to receive is delivered by no one, the task waits for a human | [04](04-workflow.md) |
| A declared outlet left unconnected | Outlets may not dangle. If Drafting declared an extra "send-back" outlet, it would have no legal destination — only Intake sits before it and edges may not point back into Intake — so the save would fail | [04](04-workflow.md), [SCHEMA](https://github.com/WildSoul47/hardesk/blob/master/workflows/SCHEMA.md) |
| Duplicate outlet names | Multiple outlets are routed by the outlet name in the delivery block; with a duplicate name, the later one can never be picked, and validation blocks it outright | [SCHEMA](https://github.com/WildSoul47/hardesk/blob/master/workflows/SCHEMA.md) |
| Treating "finished running" as "delivered" | Delivery means all declared artifacts are handed in and an outlet is picked in the delivery block; finishing the run does not count — with artifacts missing, the task waits for a human | [04](04-workflow.md) |
| Filing a task with an outcome on a workflow without an outcome gate | Filing is rejected ("outcome has nowhere to be checked"); first add `hardesk.gate.outcome` to the workflow on the canvas and connect both of its outlets | [SCHEMA](https://github.com/WildSoul47/hardesk/blob/master/workflows/SCHEMA.md) |
| Tools that wait for a human inside scheduled runs or channels | Unattended scheduled runs withhold approval-type tools and custom tools; in a channel, a message that would need a mid-run confirmation fails | [08](08-roadmap.md) |

Terms appearing in this run → where they are defined:

| Term | Chapter |
|---|---|
| Session, events, stop reason, usage, snapshot freezing, task (Hardesk-only), filing | [05 Runtime](05-runtime.md) |
| The agent's thirteen fields, version, the three reference forms, archiving | [02 Agent](02-agent.md) |
| Harness, mode, tools, skills, memory mounts, reasoning effort | [03 Model, harness, mode, tools, skills, memory, limits](03-model-harness-mode-tools.md) |
| Workflow, node, task for this step, outlet, connection | [04 The workflow layer](04-workflow.md) |
| Artifact, deliver, receives, materials, rework materials, delivery block, human node, bounce-back limit | [04 The workflow layer](04-workflow.md) |
| Model providers, skill library, memory store, registered commands, guard checks | [06 The project layer](06-project.md) |
| Outcomes, evaluation and self-improvement, scheduled runs, webhooks, channels | [08 Roadmap](08-roadmap.md) |

---

For the main entry point, see [Start here](../index.md); for the glossary: comparison and index, see [07](07-glossary.md); for how the terms introduced by tiers B–D landed, see [08](08-roadmap.md).

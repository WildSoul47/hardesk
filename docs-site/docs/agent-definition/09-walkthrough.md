---
title: "09 Walkthrough"
sidebar_position: 9
---

> **Status:** **Design finalized; step 1 (default vendor removed, resources moved into the project) shipped on 2026-12-20, and tier A (the agent definition and its versioned library, the three reference forms in a node, the canvas "+" that adds the next node; the legacy development line retired) shipped on 2026-12-21; tiers B–D are not implemented yet** (settled item by item with the project owner in a question-by-question review on 2026-12-19). Before implementation, this document set is the design premise; for current-state terminology, see [`GLOSSARY.md`](https://github.com/WildSoul47/hardesk/blob/master/GLOSSARY.md) in the repository root.
>
> This chapter strings the earlier terms together through one small workflow. It is a **complete design-level example** — each step answers "what to do → what the file looks like → what gets validated on save". Click-by-click UI steps will be added once the product exists. Field meanings are not explained here; each step points back to its chapter.

## The scenario

A three-step content line: **Intake → Drafting → Review → Human sign-off → Done**; the send-back outlets of Review and Human sign-off both go back to Drafting. What you need to configure: model providers (Hardesk-only), one skill, one memory store (not implemented yet, tier C), a writer agent saved to the library, an inline reviewer agent, and a workflow file. The connection-layer terms (Hardesk-only) — workflow, node, outlet, artifact — are not flagged individually below.

## Step 0: what is in the project

All resources and configuration belong to the project: one repository, one project ([06](06-project.md)). Once the project exists, the repository contains these:

```text
content-project/
├─ agents/
│  └─ writer.json      ← Step 3: the writer agent saved to the library (agents/<id>.json; id = file name)
├─ workflows/
│  └─ content.json     ← Step 4: the workflow file. The file is the truth: the canvas draws exactly it
├─ SKILLS/
│  └─ writing-guidelines/
│     └─ SKILL.md      ← Step 2: a skill — one folder per skill
├─ relations.json      ← the file for the nine relationship types at the project-organization level, sitting alongside agents/ and workflows/ (shipped with step 1; when the file is absent there are no relations — no default synthesis)
└─ hardesk.json        ← project configuration: providers, registered commands, guard checks, auto-merge policy
```

The relevant fragment of `hardesk.json` (registered commands and guard checks are Hardesk-only project configuration, [06](06-project.md)):

```jsonc
{
  // Model providers (Hardesk-only): exactly one place in the project, under harnesses.<harness>.providers
  // (the AR instance-level copy is deleted; there is no default vendor either).
  "providers": [
    { "name": "Zhipu Open Platform", "baseURL": "https://open.bigmodel.cn/api/paas/v4",
      "models": ["glm-5.4", "glm-5.3-flash"], "apiKeyEnv": "ZHIPU_API_KEY" }  // key reference = user-level vault; the raw secret is not stored
  ],
  "commands":  [ { "name": "Minimum word count check", "command": "node scripts/word-count.js" } ],  // registered commands; script nodes pick one by name
  "checks":    [ "node scripts/word-count.js" ],   // guard check commands: the command strings merge gates run (this content line has no merge gate; the project configuration is ready anyway)
  "autoMerge": true                         // auto-merge policy; sensitive paths, change cap and base branch also live here — see chapter 06
}
```

Reasoning effort (`effort`, originally labeled "thinking effort" in the UI) levels are declared per model in the provider too, keeping the current practice ([03](03-model-harness-mode-tools.md)).

## Step 1: configure model providers

**What to do:** in the project settings, fill in a blank form for the project — name, API endpoint, model list, key reference. There is no default vendor: a new project starts from the blank form and you fill it in yourself. When no provider is configured at all, the UI says so explicitly and points you to configure one; there is no silent fallback ([06](06-project.md)).

**What gets validated on save:** one model name binds to one provider only — from then on, every agent's `model.id` must resolve to exactly one entry in some provider's model list, or the save fails ([03](03-model-harness-mode-tools.md)).

## Step 2: prepare the skill and the memory store

**Skill:** write `SKILLS/writing-guidelines/SKILL.md` with these two front-matter lines (the `id` used for referencing is the folder name, [03](03-model-harness-mode-tools.md)):

```text
---
name: writing-guidelines
description: Style, structure and fact-checking rules for the content line.
---
```

The engine injects skills into the prompt; having a skill does not require the built-in toolset to be switched on ([03](03-model-harness-mode-tools.md)).

**Memory store:** create a "content-line style" store in project settings. Not implemented yet, tier C; once it exists, you configure mounts on the agent — which stores, read-only or read-write ([03](03-model-harness-mode-tools.md), [06](06-project.md)). The writer agent from step 3 will mount it read-write.

## Step 3: save an agent

**What to do:** save the drafting seat as an agent: give it a name and a version, and it lands at the project root as `agents/writer.json` ([02](02-agent.md): saving to the library gives it an identity and a version, so other nodes can reference it).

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

  "tools":   [ { "type": "builtin" } ],              // preset derived from mode; spell it out only to change the default
  "system":  "You are the drafting seat of the content line: read the task sheet and materials, produce the draft per the writing guidelines...",
  "skills":  [ { "id": "writing-guidelines", "mode": "pinned" } ],             // pinned = the full text goes into the system prompt
  "memory":  [ { "store": "content-line style", "access": "read_write" } ],    // not implemented yet, tier C

  "limits":  { },                                    // budget, retries — not implemented yet, tier B
  "version": 1
}
```

Field meanings are not explained here: identity, version and lifecycle are in [02](02-agent.md), and the seven detail groups are in [03](03-model-harness-mode-tools.md).

**What gets validated on save:** `model.id` must bind to exactly one entry in a provider's model list; `version` starts at 1 and increments only when the content actually changes ([02](02-agent.md)).

## Step 4: draw the workflow

**What to do:** build `workflows/content.json` on the canvas: five nodes — Intake, Drafting, Review, Human sign-off, Done — and both send-back lines going back to Drafting.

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
  "settings": { "environment": "local", "loopCap": 3 }   // the environment reference lives in workflow settings (first version has only "local"; key name to be confirmed); loopCap defaults to 3
}
```

Two notes: (1) Drafting declares only one outlet — a send-back outlet must actually lead backward, and the only node before Drafting is Intake, which no edge may point back into, so a send-back from the first node has no legal destination; rework comes back through the send-back outlets of Review or Human sign-off. (2) The `agent` form inside node `parameters` shipped with tier A (inline, reference, and reference with overrides — the three forms are in [02](02-agent.md)); the current contract at [SCHEMA.md](https://github.com/WildSoul47/hardesk/blob/master/workflows/SCHEMA.md) has been rewritten to match this set, and the old flat fields (`modelRef` / `thinking`) are no longer accepted.

**What gets validated on save** (per [SCHEMA.md](https://github.com/WildSoul47/hardesk/blob/master/workflows/SCHEMA.md); a file that fails is never written to disk):

1. Every node has all five fields (`name` / `type` / `typeVersion` / `position` / `parameters`), and `name` is unique across the document.
2. Every source and target node name in the connection table must exist; edges may not point back into Intake and may not be self-loops.
3. An agent node must have a task for this step, an agent, and at least one deliverable; deliverable names are unique across the workflow ("draft" and "review comments" do not collide).
4. For every node wired into the workflow, each declared outlet must connect onward (Review's and Human sign-off's "approve" and "send-back" each have a destination); a send-back must actually lead backward — following the non-send-back edges from the target, you must be able to walk back to the source.
5. `receives` / `views` can only pick artifact names declared by other nodes; `materials` lists intake-material names freely — anything not attached at filing stops the task at "missing input"; outlet names may not repeat.
6. Project-level checks: the `glm-5.4` referenced by Drafting must bind to exactly one provider entry, and the writing-guidelines skill must exist in the skill library.

## Step 5: file the task

**What to do:** the task sheet has exactly three things — a title ("December issue: agent terminology quick reference"), acceptance criteria (as written text), and the workflow to run: content (filing must name the workflow; there is no default line). Attached: one material, "topic brief". Filing creates a task (Task, Hardesk-only) ([05](05-runtime.md)); each material becomes an artifact of its own ([04](04-workflow.md)).

**What gets frozen the moment the task is filed** (not implemented yet, tier B): the agent configuration of both nodes is resolved and frozen into snapshots — Drafting resolves to the then-latest version of `writer` (version 1), and the reviewer's inline definition is copied verbatim. Changing `agents/writer.json` afterwards does not affect this running task; it only affects tasks filed later ([02](02-agent.md), [05](05-runtime.md)).

## Step 6: the run (design illustration; session state, events and snapshots are not implemented yet, tier B)

The task activates the nodes in order along the connections. Each activation of an agent node is one **session**; a human node produces no agent session ([05](05-runtime.md)). In this run, Review sends work back only once and never hits the bounce-back limit (the same outlet sending the same node back three times in a row by default, [04](04-workflow.md)).

| Step | Who runs | Session business or task business | What it leaves behind |
|---|---|---|---|
| 1 Drafting, first activation | the node session of `writer` | Session: run the model loop, write the draft, deliver | draft (version 1); event history and usage are recorded on this session |
| 2 Review, first | the session of the reviewer's inline agent | Session: the delivery block picked "send-back"; walking the work back to Drafting along the send-back line is task business | review comments (version 1); rework materials are carried back to Drafting automatically — no need to pick them in the receives list |
| 3 Drafting, second activation | a new session opens, still on the snapshot frozen at filing | Session | draft (version 2; same artifact name, version +1) |
| 4 Review, second | the reviewer's second session | Session: this time "approve" | review comments (version 2) |
| 5 Human sign-off | no session running | Task: the task stops at Human sign-off; the project approver clicks approve or send-back at the task console (a send-back requires a comment, which travels to Drafting as an artifact) | the sign-off record; on send-back, the comment goes back to Drafting along the send-back line |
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

## Step 7: look at the cost

- Each session records its own usage: cumulative session usage is pushed by the `session.usage` event and can also be read from the session details; usage of a single model request is in `span.model_request_end` ([05](05-runtime.md)).
- Rolled up level by level: session → task → workflow → project. This task's cost = the sum of the 4 sessions under it; the content workflow and the whole project roll up the same way ([05](05-runtime.md)).
- Count them: this run has 4 sessions in total — Drafting twice, Review twice; Human sign-off goes through no session and produces no usage.

## Common mistakes

| Mistake | Actual rule | Where |
|---|---|---|
| A node omits `tools` and assumes it will have tools | A new agent without `tools` has no tools; the built-in toolset is not enabled automatically. To have it, write `{ "type": "builtin" }` — the preset follows the mode | [03](03-model-harness-mode-tools.md) |
| Referencing an archived agent | After archiving, new sessions cannot reference it: the node is marked red, filing is blocked; sessions already running keep running | [02](02-agent.md) |
| Receiving an artifact nobody delivers | `receives` / `views` can only pick artifact names declared by other nodes; if what a node needs to receive is delivered by no one, the task waits for a human | [04](04-workflow.md) |
| A declared outlet left unconnected | Outlets may not dangle. If Drafting declared an extra "send-back" outlet, it would have no legal destination — only Intake sits before it and edges may not point back into Intake — so the save would fail | [04](04-workflow.md), [SCHEMA](https://github.com/WildSoul47/hardesk/blob/master/workflows/SCHEMA.md) |
| Duplicate outlet names | Multiple outlets are routed by the outlet name in the delivery block; with a duplicate name, the later one can never be picked, and validation blocks it outright | [SCHEMA](https://github.com/WildSoul47/hardesk/blob/master/workflows/SCHEMA.md) |
| Treating "finished running" as "delivered" | Delivery means all declared artifacts are handed in and an outlet is picked in the delivery block; finishing the run does not count — with artifacts missing, the task waits for a human | [04](04-workflow.md) |

Terms appearing in this run → where they are defined:

| Term | Chapter |
|---|---|
| Session, events, stop reason, usage, snapshot freezing, task (Hardesk-only), filing | [05 Runtime](05-runtime.md) |
| The agent's thirteen fields, version, the three reference forms, archiving | [02 Agent](02-agent.md) |
| Harness, mode, tools, skills, memory mounts, reasoning effort | [03 Model, harness, mode, tools, skills, memory, limits](03-model-harness-mode-tools.md) |
| Workflow, node, task for this step, outlet, connection | [04 The workflow layer](04-workflow.md) |
| Artifact, deliver, receives, materials, rework materials, delivery block, human node, bounce-back limit | [04 The workflow layer](04-workflow.md) |
| Model providers, skill library, memory store, registered commands, guard checks | [06 The project layer](06-project.md) |

---

For the main entry point, see [Start here](../index.md); for the glossary: comparison and index, see [07](07-glossary.md); for the tiers of not-implemented-yet content, see [08](08-roadmap.md).


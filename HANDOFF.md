# Handoff

**Last updated:** 2026-12-22, late evening. This is the running handoff between working sessions. Update the top sections whenever a piece of work lands. The repository is public: keep other projects' names, credentials and personal notes out of this file.

## Where things stand

The Agent-definition work is complete. The specification (`docs/agent-definition/`, ten chapters in English and Chinese) is built end to end, verified in a real environment and synced with the implementation. `master` is at `d3a7d5a`, identical to `origin/master`; the working tree is clean; CI is green on that commit.

| Step | Scope | Commits |
|---|---|---|
| 1 | Remove the default vendor and the zcode harness; AR, MCP and relations move into the project | `7cbbcaf` `c79f835` |
| Tier A | One Agent definition with a versioned library; nodes reference Agents three ways; Agent library page; "+" at a free outlet | `ac978cb` `1a3fc62` `ef0c53b` |
| Legacy cut | The hard-coded development line is gone; nodes are Agent / script / human / gates | `9cc8060` `35d073b` |
| Tier A, wired | Per-tool approval, model params, skill versions and memory mounts reach execution; the three AR pillars are library Agents | `3c4e443` |
| Tier C | Real files, custom tools, MCP credential groups with pre-run verification, OAuth | `75821da` |
| Tier B | Sessions, event stream, freeze-on-file snapshots, chat on sessions | `b1bad8c` `64fd38e` `276a59a` |
| Tier D | Outcome gate, evals and self-iteration, schedules, webhooks, channels | `f2e17a0` and the batch-4 merges |
| Docs sync | Chapters 01–10 in both languages | `7bfe56d` `388874b` `ea3265c` |
| After acceptance | Persona lost on bare-instruction paths; evaluation panel crash; schedule ticks queued behind the engine tick; this project's own merge gate on an isolated database | `e8dca88` `ab0b171` `a940dcb` `4158733` |
| CI portability | Two tests that only ran on Windows | `d3a7d5a` |

Final gate on that tree: typecheck 0 errors, backend 790/790 (isolated database, 4 workers), frontend build and lint clean, docs site builds in both languages.

## Evidence so far

One real task has run end to end through Hardesk — filed, built by an Agent, stopped for human acceptance, signed, merged by the merge gate (2026-12-22, on a repository outside this one). Nothing in this repository has been built through Hardesk yet.

## In flight

The self-iteration line is open: `workflows/self-iteration.json`, built by AR on 2026-12-23 (three design rounds, two questions answered by hand, one hand edit of the draft), committed in `6f3e88d`. The first task on it, `ef3be408`, was filed at 11:05 and is being watched by a delegated sub-agent that signs the human acceptance step and waits for the merge gate. Decisions taken with the owner on 2026-12-22:

- The line is built by AR (the three pillars), not by hand: intake → build → human acceptance → merge gate → done.
- Tasks are filed by hand. There is no built-in GitHub Issue intake, and none is planned: if issues ever have to flow in on their own, an initiating Agent fetches them over MCP or a plugin.
- The first task is a small fix — three node names still shown in Chinese under the English interface (`frontend/src/routes/flow.tsx`).
- The build Agent is inline in the workflow file: glm-5.3-flash with high reasoning effort, on the `pi` harness, in `implement` mode with the built-in tools, `limits` of 6,000,000 credits and one retry.
- Human acceptance is signed by a delegated sub-agent that reads the change, runs the checks and approves or rejects with notes. The merge gate merges on its own; pushing stays a manual step.
- The first run carries no outcome gate. Add one after the line has run once.
- The merge gate for this repository runs three deterministic checks: backend `pnpm typecheck`, frontend lint and frontend build, with the frontend dependencies installed first because `frontend/` is not a workspace package. Measured on 2026-12-22 in a fresh worktree while other sessions were compiling on the same machine: root install 160 s, frontend install 147 s, typecheck 22 s, lint 11 s, build 40 s — about six and a half minutes in total, each inside its own limit (5 minutes for the install, 10 per check). The full suite is not at the gate any more: the same evening it took 9 min 17 s against the 10-minute limit, and 12 of 790 cases timed out at 5 s. The acceptance step runs the full suite instead, and CI after a push is the backstop.

## Open items

- From real use on 2026-12-23: in the first AR session the third pillar (SSC) hit the 180-second limit and the whole round was discarded, including the changes of the two pillars that had already finished. The line was built in a second session instead. Worth a task: retry a timed-out pillar once, or keep what the finished pillars produced.
- Fixed on 2026-12-23 (`4b6507c`): run limits written flat on node parameters (`maxCredits`, `maxRetries`) passed the contract but were never read at runtime, and the AR prompt did not say where limits go. The contract now points at `agent.limits`, the prompt documents it, and a real AR round confirmed the pillars put limits in the right place.
- Held by the owner since 2026-12-20: automatic retry has automated coverage but has not been run through the page and a real engine.
- After the legacy line was cut, "an Agent node hits its budget → stops for a human → the limit is raised → continue" has not been re-run on a real engine. The 2026-12-19 real run predates the cut.
- Deliberately left for later (owner's call, 2026-12-22): server-side human-readable reasons are Chinese even under the English interface. It needs its own batch.
- Deferred by the owner: a few default Agents; the default workspace project as a template source; deploying the docs site, site search, callout styling.
- Engineering notes from the build, outside the specification: Feishu events are not deduplicated by `event_id`; channel inbound URLs are built from `window.location.origin` and need an external base URL behind a reverse proxy.
- Small debts: one old `pg-smoke` case takes 86 s under 4 workers (6 s alone) and is held by a 90 s limit — root cause not investigated. The palette and the "+" menu still show three node names in Chinese under the English interface (`frontend/src/routes/flow.tsx`).

## Working with this repository

- Backend typecheck: `pnpm typecheck`. Full suite: `node scripts/gate-test.mjs` (on the isolated database `hardesk_identity_test`, 4 workers) — run it for acceptance, not at the merge gate. Frontend: `pnpm build` and `pnpm lint` inside `frontend/` — always run lint; its hook rules have caught real crashes. Docs site: `pnpm build` inside `docs-site/`.
- CI runs on Linux. Tests are often written on Windows first: avoid platform-specific commands and buffer-size assumptions.
- The merge gate allows 10 minutes per check command and 5 minutes for dependency installation (`backend/worktree.ts`, `runCheckCommands`).
- After a push, watch the real CI with `gh run watch`. Passing the CI steps locally is not the same as CI being green.
- Any new run path that does not go through `chatPrompt` must put the Agent's system prompt first itself.

## Conventions the owner has set

- The Zhipu Managed Agents definition is the reference: take the union, ask when in doubt, never default to a vendor. Configuration is a superset, clustered by ownership.
- Everything is done by Agents and Humans. What was cut from the engine becomes Agents in the library, wired by workflows. Lines and Agents are built by AR (the three pillars), not by hand.
- The canvas is built directly, without prototypes.
- No compatibility shims: old shapes are removed, not migrated.
- "Is it all done?" is answered against the specification. Engineering notes from sub-agents are not owed to the specification.
- Long-running external tasks are watched by a sub-agent, and the main session checks on it every five minutes.
- Docs are English-first in content; the quality bar is Zhipu's official documentation site.
- Handoff and other kept documents live in this repository, not on a desktop.

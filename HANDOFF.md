# Handoff

**Last updated:** 2027-01-01, evening. This is the running handoff between working sessions. Update the top sections whenever a piece of work lands. The repository is public: keep other projects' names, credentials and personal notes out of this file.

## Where things stand

The Agent-definition work is complete. The specification (`docs/agent-definition/`, ten chapters in English and Chinese) is built end to end, verified in a real environment and synced with the implementation. Everything is pushed: `origin/master` is at this handoff commit, right after `d474211`. CI is fully green on `d474211` (2026-12-25): 82 test files, frontend typecheck and build, docs site build, Docker images, Compose smoke test.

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

On top of that, 2027-01-01, local on `master` and not pushed: Issues as the front door (engine side, repository conventions) and two engine fixes — the sections below. Checked on that tree: typecheck 0 errors; backend 826/827 on the isolated database with 4 workers (85 files) — the one failure was a 5-second timeout in a test from this batch (`self-tools`), which sat at 4.9 s on an idle machine because its local endpoint waited out the keep-alive timeout on close; fixed, it takes 1.4 s. Every file touched after that run was re-run green on its own (`loop`, `resident-loops`, `sessions`, `node-sessions`, `schedules`, `self-tools`, `mcp-runtime`). Frontend lint 0 errors and build clean.

## Evidence so far

Three real tasks have run end to end through Hardesk. The first (2026-12-22, on a repository outside this one) was filed, built by an Agent, stopped for human acceptance, signed and merged by the merge gate. The second (2026-12-23) is this repository's own: task `ef3be408` on the self-iteration line was filed by hand, built by the Agent, accepted by a delegated reviewer and merged by the merge gate (`292ef93`). The third (2026-12-25) is the second task on that line, `daf24fa6`, merged in `3b82f40`.

## The self-iteration line and its first task

The self-iteration line is open: `workflows/self-iteration.json`, built by AR on 2026-12-23 (three design rounds, two questions answered by hand, one hand edit of the draft), committed in `6f3e88d`.

The first task on it, `ef3be408`, went the whole way: filed at 11:05, built by the Agent in 11 minutes (`9f45870`, three files), accepted at the human node by a delegated sub-agent at 11:46 after the fast checks and two full-suite runs, and merged by the merge gate — the merge commit `292ef93` is on local master. The owner stopped the run at about 12:10 while the engine was still cleaning up. When the instance was started again at 13:27 for the headless verification below, the engine finished that step by itself: it re-ran the merge gate's checks (six minutes), found the change already on master, marked the task `merged` at 13:33 and removed the branch and the worktree. One detail from that re-run: the task's recorded `mergeCommit` is the head of master at that moment (`b8bbcac`), not `292ef93`, the commit that carries the change. All of it, this line included, was pushed on 2026-12-25. Decisions taken with the owner on 2026-12-22:

- The line is built by AR (the three pillars), not by hand: intake → build → human acceptance → merge gate → done.
- Tasks are filed by hand. There is no built-in GitHub Issue intake, and none is planned: if issues ever have to flow in on their own, an initiating Agent fetches them over MCP or a plugin.
- The first task is a small fix — three node names still shown in Chinese under the English interface (`frontend/src/routes/flow.tsx`).
- The build Agent is inline in the workflow file: glm-5.3-flash with high reasoning effort, on the `pi` harness, in `implement` mode with the built-in tools, `limits` of 6,000,000 credits and one retry.
- Human acceptance is signed by a delegated sub-agent that reads the change, runs the checks and approves or rejects with notes. The merge gate merges on its own; pushing stays a manual step.
- The first run carries no outcome gate. Add one after the line has run once.
- The merge gate for this repository runs three deterministic checks: backend `pnpm typecheck`, frontend lint and frontend build, with the frontend dependencies installed first because `frontend/` is not a workspace package. Measured on 2026-12-22 in a fresh worktree while other sessions were compiling on the same machine: root install 160 s, frontend install 147 s, typecheck 22 s, lint 11 s, build 40 s — about six and a half minutes in total, each inside its own limit (5 minutes for the install, 10 per check). The full suite is not at the gate any more: the same evening it took 9 min 17 s against the 10-minute limit, and 12 of 790 cases timed out at 5 s. The acceptance step runs the full suite instead, and CI after a push is the backstop.

**Second task, 2026-12-25 — `daf24fa6`: the merge gate records why it failed.** The gate's function already returned the reason and its kind (`content` or `env`), but the engine dropped both when writing the `merge_finished` event, and the interface showed "Merge failed (advance)" with an empty reason. An environment failure that passes on retry therefore left no trace — which is what happened to the first task. The change is three files (`164d9dd`): both event writes carry `detail` (capped at 2,000 characters, the same cap as `merge_conflict`) and `kind` on failure, the interface takes the text from the event, and three tests pin it.

How the run went, with the engine started without a console (no window hook was running this time):

| Step | Time | Cost |
|---|---|---|
| Filed by hand, 10:15 | — | — |
| Build | 6 min 15 s, about 5 of them installing dependencies in the fresh worktree | 115,004 input and 14,082 output tokens |
| Acceptance by a delegated reviewer | 32 min | about 1.5 million tokens |
| Merge gate | 10 min 30 s | — |

Acceptance is again the expensive step, an order of magnitude more than the build, and most of it was the full suite under load: in two halves it produced 13 timeouts at 5 s, all in files the change does not touch; every re-run was green (75/75 and 371/371). The gate was slower than the day before because the machine was shared with other work.

Three things learned, in the order they matter:

- The reviewer's first test command ran without the isolated-database variables and touched the real database, because the database URL defaults to the real one. It checked for residue, and so did the main session independently: none. Tests now refuse to run without the variables (`db78079`). That commit has no full green local run — the machine was busy, and a full run produced nothing but timeouts — but CI on `d474211` ran the whole suite with it, guard test included, and was green.
- A task order cannot ask for an English commit message: the engine writes the build commit's subject from the task title. Write titles in English, or leave the criterion out.
- The line has now run twice end to end, both times accepted on the first try. The reject path (acceptance sends the task back to the build step) has still not run for real.

## Headless: no console windows (2026-12-23)

The owner asked for Pi to run headless after console windows kept opening during the first task. Cause: the instance had been started without a console, and on Windows a child process started without `windowsHide` then gets a console of its own — a visible window for every Pi, git and pnpm start. On this machine a new console opens as a Windows Terminal window, owned by `WindowsTerminal.exe`, not by the process that started it.

Fix: every child process in `backend/` is started with `windowsHide: true` (`b8bbcac`) — the engine's worker, Pi in both modes (one-shot and RPC), git, the project commands of the merge gate, the port scan. A child started this way gets a console without a window, and everything it starts inherits it. Guard 8 in `backend/test/guards.test.ts` keeps it that way: it fails on a call without `windowsHide: true` and, since `699f0be`, on a child-process starter passed around as a value.

`699f0be` also fixes the watchdog, found while extending the guard. Its restart command pointed at `src/cli.ts`, a path that has never existed in this repository (the entry is `backend/cli.ts`), so the automatic restart after a stalled heartbeat could not have worked; and its default spawn had no `windowsHide`. A test now covers the default path and checks that the entry file exists.

Verified in the real environment on 2026-12-23. The instance was started detached (no console at all) and a WinEvent hook (`EVENT_OBJECT_SHOW`) recorded every window shown — no sampling, no filter by process name.

- Positive control, done twice: a console-less parent starting a child without `windowsHide` for 300 ms opened a Windows Terminal window, and the hook recorded it. The second control ran at the end of a run, so the hook is known to catch short-lived windows and to stay alive.
- Pi on the RPC path (a chat session, 3 seconds) and on the one-shot runner path (an AR pillar check, about two and a half minutes): no window.
- Four git history reads and one port scan (PowerShell) in the web process: no window.
- A full merge-gate run was covered only by the earlier name-filtered sampling and by the guard; it was not repeated under the hook.

The AR pillar check used as the probe writes to this project's pillar configuration: one attempt came back `ok: false` (the model's output was not valid JSON), the next `ok: true`. The configuration shows the passing check.

## One bad character killed the engine (2027-01-01)

Seen on an instance of another repository: a teardown Agent ran a shell command that printed a binary asset. The tool result contained NUL bytes, and the row could not be written — PostgreSQL rejects `\u0000` in `jsonb` (`22P05`) and in `text` (`22021`). Nothing caught it. The session's event queue rejected, later events of that run were silently dropped, and the unhandled rejection ended the engine process. The task stayed in `implementing`; the workbench stayed up; somebody had to notice.

Two fixes, both with tests that fail on the old code:

- **Data.** Every `text` and `jsonb` column of every project table is now defined in `backend/db/pg-safe.ts`: same SQL types, but the value is cleaned on the way to the driver. NUL is removed; a lone surrogate becomes U+FFFD (PostgreSQL rejects those in `jsonb` too). Everything else is byte for byte what was written, including the six characters `\u0000` when they are literal text. The column definitions in `backend/db/project-schema.ts` import these two instead of the ones from Drizzle, so columns added later are covered by default. `events.payload` holds JSON text, so NUL survives there as an escape — nothing is lost on that path.
- **Run time.** In `runInSession` (`backend/session-run.ts`) each event write catches its own failure: the queue no longer rejects, later events are still written, the first failure goes to the log (error code and message only — never the statement or its parameters), and the result carries a notice ("N session events were not written: first `agent.tool_result`: 22P05 …"), which the engine records on the task as a `transition_note`. A failed `span.model_request_end` no longer counts as "usage recorded", so the adapter adds the total as before.

Tests: `backend/test/pg-safe.test.ts` (the pure cleaners; the real `tool_result` shape on the real database; keys, text columns, plain values round-tripping) and `backend/test/session-run-resilience.test.ts` (a fake executor emitting one event per macrotask; the write of one event fails). The schema parity test still passes: the SQL types did not change.

**The same crash left a session `running` for good.** Nothing closed the session of the run that died, so it showed as running while a second session was already re-running the node. Fixed: when a new engine takes over a project (`claimLoop` succeeds, which only happens once the previous engine's heartbeat is past the grace period), `closeNodeSessionsLeftRunning` (`backend/sessions.ts`) closes every `running` node session — back to `idle` with `end_turn`, the path an interrupted run takes, plus a `session.error` saying the engine exited mid-run. Chat sessions are left alone: they run in the workbench process, so a new engine says nothing about them. A failed claim touches nothing. Test: `backend/test/loop.test.ts`. Not covered: chat sessions left `running` by a workbench process that died.

## Issues are the front door (2027-01-01, local commits, not pushed)

The owner decided that all work comes in through GitHub Issues of the public repository, starting with this one; operations and sales follow later, each on its own repository. What is in place:

- **Agents can file tasks.** `backend/self-tools.ts` is a built-in MCP server with the reserved id `hardesk` (the registry refuses that id): `file_task` files through the same checks as the workbench (`fileCheckedTask`), `list_tasks` looks tasks up by source, id or status. An Agent references it with `{ "type": "mcp", "server": "hardesk" }` in its tools. Needed because Agent child processes cannot reach the database on purpose.
- **A task remembers its source.** Three opaque fields, filled by whoever files: `external_ref` (a key, up to 200 characters), `external_url` (a link shown on the task), `merge_note` (a line copied into the body of the merge commit). Hardesk stores them and does not interpret them — it knows nothing about GitHub or any other forges. The intake Agent fills them because it knows the system it reads from.
- **Repository conventions.** `.github/ISSUE_TEMPLATE/`: a task form (label `hardesk`, acceptance criteria required) and a bug report form; blank issues are off. Five labels exist on the repository: `hardesk`, `hardesk-filed`, `hardesk-merged`, `hardesk-failed`, `hardesk-needs-acceptance`. The READMEs have an "Issues" section.

What is not done yet: the intake clerk itself. It is configuration, not code — a token for the repository stored in Hardesk's own vault, a credential group, the GitHub MCP server registered with six approved tools, a library Agent `intake` (cheap model, only the two MCP entries) and a schedule every 15 minutes. The owner parked this on 2027-01-01 ("not important right now") before the token was created. Until it exists, issues are picked up by hand.

Known gaps on this path: the MCP registry has no static headers, so the `X-MCP-Lockdown` switch rides in a vault entry; an idle intake round still opens a session record (96 a day); Agents have only `file_task` and `list_tasks` for things inside Hardesk; one instance serves one repository.

## Open items

- Fixed on 2027-01-01 (#7): a NUL byte in a tool result could not be stored, and the failed write ended the engine process; a session left `running` by a dead engine is now closed when the next engine takes over (section "One bad character killed the engine"). The instance that hit it was restarted on the fixed code the same evening: both stale sessions were closed at takeover, and nothing has died since.
- Filed from the issues opened on 2027-01-01 (#1–#9, found while running another project on Hardesk), in this order and with these cuts — the owner approved both: #8 without "staged delivery", as two tasks (liveness and duration, then resume carrying the workspace); #4 including "the workbench restarts a worker that died"; #9; #1 together with the alternative to #2 (one workbench, one engine process per registered project, no port per project — not one engine ticking every project, because the single-flight guard is per process). Later: #6, the permissions half of #3, #5. Each is hand-filed into this repository's own line while the intake clerk does not exist, and accepted with targeted tests plus the gate's checks rather than the full suite.
- Done on 2026-12-25 (task `daf24fa6`, `3b82f40`): the merge gate records the failure reason and its kind on `merge_finished`, and the interface shows it. The cause of the first task's `advance` failure stays unknown — it happened before the fix.
- Open, from the second task: acceptance by a delegated reviewer costs about ten times the build (see above). Candidates: targeted tests plus the three gate checks at acceptance, with the full suite left to CI; or a cheaper reviewer. Owner's call.
- Open, from the second task: under load the full suite fails on 5-second timeouts in files unrelated to the change (`http-surface`, `pipeline`, `worktree`, `engine`, `evals`), and every re-run is green. Until that is fixed, a red full-suite run on a busy machine is not a signal.
- Fixed on 2026-12-25 (`0735ae8`): one case in `schedules.test.ts` compared the schedule preview — which uses the real clock by design — with a hard-coded date, so it failed from 2026-12-23 on. It was the only failure of the first push (`8024e68`), and it turned CI red; it now checks the shape from the real clock. `http-surface.test.ts`, the other file that failed when run alone on 2026-12-23, has passed alone and in CI since — that one failure happened under full load only.
- From the first run: the acceptance step cost far more than the build — two full-suite runs of about 11 minutes each at 100% CPU, plus re-runs of the failed files. While other sessions are compiling on this machine, the full suite is not a usable acceptance signal; the three fast checks are.
- From real use on 2026-12-23: in the first AR session the third pillar (SSC) hit the 180-second limit and the whole round was discarded, including the changes of the two pillars that had already finished. The line was built in a second session instead. Worth a task: retry a timed-out pillar once, or keep what the finished pillars produced.
- Fixed on 2026-12-23 (`4b6507c`): run limits written flat on node parameters (`maxCredits`, `maxRetries`) passed the contract but were never read at runtime, and the AR prompt did not say where limits go. The contract now points at `agent.limits`, the prompt documents it, and a real AR round confirmed the pillars put limits in the right place.
- Held by the owner since 2026-12-20: automatic retry has automated coverage but has not been run through the page and a real engine.
- After the legacy line was cut, "an Agent node hits its budget → stops for a human → the limit is raised → continue" has not been re-run on a real engine. The 2026-12-19 real run predates the cut.
- Deliberately left for later (owner's call, 2026-12-22): server-side human-readable reasons are Chinese even under the English interface. It needs its own batch.
- Deferred by the owner: a few default Agents; the default workspace project as a template source; deploying the docs site, site search, callout styling.
- Engineering notes from the build, outside the specification: Feishu events are not deduplicated by `event_id`; channel inbound URLs are built from `window.location.origin` and need an external base URL behind a reverse proxy.
- Seen on 2026-12-23 while probing, not fixed: the pillar configuration check does not retry when the model's output is not valid JSON. It reports a failed check at once, and the page shows it until someone runs the check again. A retry, as AR session rounds already do for a bad pillar, would make it less noisy.
- Small debt in the merge gate: a re-run on a task whose change is already on master records the head of master as `mergeCommit`, not the commit that carries the change (see the first task above). Harmless so far.
- Small debts: one old `pg-smoke` case takes 86 s under 4 workers (6 s alone) and is held by a 90 s limit — root cause not investigated.

## Working with this repository

- Every child process started from `backend/` carries `windowsHide: true`; guard 8 fails otherwise. To check for pop-ups for real, start the instance detached (no console) and record windows with a WinEvent hook plus a positive control, as described under "Headless" — sampling by process name misses Windows Terminal windows on this machine.
- Backend typecheck: `pnpm typecheck`. Full suite: `node scripts/gate-test.mjs` (on the isolated database `hardesk_identity_test`, 4 workers) — run it for acceptance, not at the merge gate. Any other vitest command needs `HARDESK_DATABASE_URL` pointing at `hardesk_identity_test` and `HARDESK_IDENTITY_TEST=1`; without them the run refuses to start and prints how (`backend/test/isolated-db.ts`). Do not run the full suite while other sessions are compiling on the machine. Frontend: `pnpm build` and `pnpm lint` inside `frontend/` — always run lint; its hook rules have caught real crashes. Docs site: `pnpm build` inside `docs-site/`.
- Task orders: the build commit's subject is the task title, so a criterion about the commit message's language cannot be met. Keep orders to files that exist, with line references, and spell out test commands together with their environment variables.
- Watching a run: poll the task's events from the foreground, in loops well under the tool timeout. Never walk a task worktree with `find` — its dependency folders take minutes.
- CI runs on Linux. Tests are often written on Windows first: avoid platform-specific commands and buffer-size assumptions.
- Tests never compare the real clock with a hard-coded date: CI runs on later days. Pass `now` into the service, or assert the shape (after the call, the interval, the local time).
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
- Hardesk runs headless: neither it nor anything it starts may open a console window (owner, 2026-12-23).

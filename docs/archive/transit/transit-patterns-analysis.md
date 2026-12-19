# Transit and Orchestration Patterns: Impact Analysis

> **Archived 2026-12-14 — history, not current.** An analysis of orchestration patterns against the 2026-09 specs; its proposals were never applied as written. See [the archive](../README.md).

**Status:** Analysis log. Nothing here is applied to `nexus-transit-cli-spec.md`, `transit-preset-spec.md` or the GUI phase docs yet. Spec changes wait until the CLI command surface is settled (see `transit-cli-commands.md`), so that CLI spec §9 changes once.
**Date:** 2026-09-27 (revision 3)
**Companion files:** `transit-views-mockup.html` (one preset shown as columns, diagram, hybrid and CLI), `transit-cli-commands.md` (CLI exploration).
**Input:** the Smithers pattern catalog at https://patterns.smithers.sh (26 primitives, 55 composites), read against `nexus-transit-cli-spec.md`, `transit-preset-spec.md` and the Murmur docs.

**Revision log.**

- **Rev 1** treated the patterns as run-once workflows and proposed runtime additions. Wrong frame.
- **Rev 2** separated Transit, capsule and Murmur ownership, and found that most patterns already live inside a capsule.
- **Rev 3** (this one) adds the column model: every pattern breaks down into ordered stages, and the pattern's logic lives in stage settings. It introduces the **track**, settles the GUI views, and moves the CLI into its own exploration.

---

## 1. The frame

**A board is a standing path, not a run.** A preset declares a fixed path whose stages always keep their intent. Many cards flow through it over time. A card is one task. Transit is a one-directional pipeline where each step inherits the previous outcome until completion, with cards able to travel backwards when needed. Coding is one use case. Enterprises have many one-directional business workflows of the same shape.

**Three owners.**

| Owner | Owns | Rule |
|---|---|---|
| **Murmur runtime** | Tasks. It knows nothing about cards, stages or boards | If a behaviour must be inherent in a capsule and no capsule can do it today, that is a Murmur addition |
| **Capsule** (manifest and artifacts) | Everything that happens inside one track's run | If a capsule can already do it, Transit never models it |
| **Transit** | Cards (built on top of tasks), stages, tracks, and the connections between stages | Transit connects capsules. It never adds a loop, branch or timer inside the runtime |

A loop of three steps that returns to the start is four capsules, each connected to the next, with the last connected to the first. The connections are the loop.

---

## 2. The model: board, stage, track, card

**Every pattern is columnizable.** Each Smithers diagram breaks down into ordered columns. Sequence is Start, Work, Finish. Parallel is Start, a column of three workers, Done. Branch is Input, Choose, a column with path A and path B. The columns are the stages. What makes one pattern differ from another is **the settings of its stages**, not a different engine. Columns are a way to divide a pattern so we know where each setting lives. They do not have to be rendered as columns.

**Vocabulary.**

| Term | Meaning |
|---|---|
| **Preset** | The declaration: the ordered stages, their tracks and their settings. Static, like a manifest for a capsule |
| **Board** | One running instance of a preset: its stages, the cards on it, their history. The columns together make the board, whatever the pattern |
| **Stage** | A column. A fixed step with its own intent. The unit where settings live |
| **Track** | A path inside a stage. A stage has one or more tracks. Each track has its own roster slot, typically one entry capsule or a formation |
| **Card** | One task travelling the board |

**Why "track".** It fits the Transit metaphor: a station has several tracks and a train runs on one. It reads correctly for both uses. A branch stage has two tracks and a card takes one. A fan out stage has three tracks and a card runs on all three.

**Addresses.** Columns give every place on the board a stable address: stage by number or name (`3`, `build`), track after a dot (`3.frontend`), a card on a track after `@` (`47@3.frontend`). The CLI depends on this.

**Stage settings, in three groups.** The spec already has entry and exit settings. Tracks and the new exits extend them.

| Group | Today | Added |
|---|---|---|
| **Entry**: how a card comes in | `requires` | `join: all` or `join: any` when the previous stage fanned out |
| **Work**: what runs | one roster or script | `tracks:` with a roster per track, and `mode: branch` (card takes one track) or `mode: fan_out` (card takes all) |
| **Exit**: where the card goes | `advance_on`, `on_outcome` with `return_to` and stall | Any outcome routes to any stage or track: next, choose, back (loop), skip forward |

**Choosing a track.** In a branch stage, the track is chosen by the previous stage's outcome, through its exit routing (`urgent → 5.hotfix`). The runtime never interprets the meaning. It routes a declared outcome to a declared address.

**Two kinds of fan out, both valid.** Tracks make fan out visible: each part has its own status, lease and triage entry. A multi-member roster or a Murmur plan fans out inside one track, invisible to the board. The preset author picks tracks when the parts need to be seen and controlled separately.

**Shape and property.** These are my own terms, not the catalog's. Shape primitives become stages, tracks and exits: sequence, parallel, branch, loop, subflow, approval, wait, timeout and fallback, optional. Property primitives become settings on a stage or board, not positions: triggers (they feed the first stage from outside), budgets, memory, idempotency, sandboxing, caching, retries.

---

## 3. What Murmur already gives a track's run

Checked against the Murmur docs.

| Mechanism | What it gives | Covers |
|---|---|---|
| **Plans** (`submit-plan`) | A DAG of tool, shell and capsule steps with `depends_on`, `if`, `retries`, `on_error` | Sequence, parallel, branch, retry, optional, fan out and join within one task |
| **Delegation** (`delegate-task`) | Sub-capsules through roost, outcomes returned as `completion` tasks, `delegation_deadline_secs` | Subflow, supervisor and workers, fan out |
| **Task reopening** (`on-task-end`, `reopen-task`) | A hook rejects a result and the task reruns with the reason, bounded by `max_task_reopens` | Review and revise inside a stage |
| **Memory** (`seed-context` hook, `--context <id>`, `conversation: threaded`, artifact `state`) | Memory across tasks and across runs sharing a context id | Durable memory, continue as new |
| **Human input** (`murmur-tool-request-input`) | Pause on a question, resume on the reply | Human task, approval inside a stage |
| **Event intake** (A2A endpoint, `task_acceptance: queue`) | Inbound requests become `event` origin tasks, marked untrusted | Event trigger |
| **Budgets** | `max_turns`, `max_session_tokens`, deadlines, roost depth, concurrency and machine ceilings | Runaway protection |
| **Containment, eval** | Containment classes, `mur eval` | Sandbox, eval suite, scorers |

---

## 4. Primitives mapped to the model

| # | Primitive | Where it lives | Status |
|---|---|---|---|
| 1 | Sequence | Stage order | Have |
| 2 | Parallel | Across cards: `concurrency`. Per card: fan out tracks, or inside a track (plan, delegation) | Tracks new (T1) |
| 3 | Branch | Branch tracks chosen by the previous stage's exit. Inside a track: plan `if` | Tracks and routing new (T1) |
| 4 | Loop | An exit routed back to an earlier stage. Inside a track: `reopen-task` | Routing new (T1) |
| 5 | Human approval | `advance_on: manual`, or `request-input` inside a track | Have |
| 6 | Human task | `request-input` inside a track, triage at card level | Have |
| 7 | Wait for signal | `external_confirmation` | Have |
| 8 | Retry with backoff | Plan `retries`, task reopen, `retry` command | Have |
| 9 | Timeout and fallback | Timeouts both sides. Fallback is a `failed` exit to another stage or track | Routing new (T1) |
| 10 | Event trigger | Capsules receive events. Turning one into a card is new | T2 |
| 11 | Scheduled trigger | `schedule` origin exists in Murmur, nothing enqueues it | **Murmur M1** |
| 12 | Subflow | Delegation or plan `capsule` step inside a track | Have |
| 13 | Isolated worktree | Workspace providers | Have |
| 14 | Continue as new | Inside a track: context id plus memory. Across cards: a closing stage opens the next card | T2 |
| 15 | Try, catch, finally | `on_outcome`, `reverse`, plan `on_error`, provider `release` | Have |
| 16 | Optional step | Plan `on_error: skip`. Between stages: a `failed` exit that moves on | Have (T1 for stages) |
| 17 | Durable timer | Same mechanism as scheduled trigger | **Murmur M1** |
| 18 | Sandboxed execution | Containment | Have |
| 19 | Durable memory | Murmur memory with a stable context per stage or track | T3 |
| 20 | Budget propagation | Per session and per host exist. Total per formation declined by roost | Decision |
| 21 | Idempotent side effects | Authoring rule, handles, fencing | Have |
| 22 | Stage caching | The capsule decides | Not needed |
| 23 | Checkpoint fork and replay | Resume and trace diffs exist. Card fork does not | Low priority |
| 24 | Workflow | The preset | Have |
| 25 | Task | The runtime's unit. A card wraps one | Have |
| 26 | Workflow owned UI | Nexus clients | By design |

---

## 5. Composites mapped to the model

| Where it lives | Composites | Count |
|---|---|---|
| **Stages, tracks and exits** (Transit). 17 work today; the 8 marked * need T1 routing | Oneshot, Staged pipeline, Kanban, Milestone gates, Merge queue, Migration, Refactor pass, Scaffold, ETL, Research and synthesize, Review and revise loop, Saga, Sandwich, Context handoff, Chat hijack, Poll until gate, Monitor and watchdog, Convergence loop*, Optimizer loop*, Loop until scored*, Scan fix verify*, Classifier switchboard*, Escalation chain*, Decision table*, Risk classified runbook* | 25 |
| **Inside one track** (Murmur has it today). Fan out and Parallel second opinion can also be drawn as fan out tracks when the parts need to be visible | Fan out and fan in, Map and reduce, Supervisor and workers, Panel, Debate and judge, Delegation chain, Extraction workbench, Shard and adjudicate, Check suite, Parallel second opinion, Typed extraction, Schema conformance gate, Dynamic schema selection, RAG with citation repair, Extract prompt, Adaptive retry budget, Session fork, Self authoring delegation | 18 |
| **Card intake** (T2) | Planner and executor, Dynamic discovery, Audit sweep | 3 |
| **Needs a schedule** (M1, then T2) | Ralph loop, Drift detector, Notability filter | 3 |
| **Provider layer** (Murmur drivers and manifests) | Sidecar shadow, Fallback agent pool, Model routing | 3 |
| **Other** | Eval suite and Scorers (Murmur eval), Self modifying workflow (declined) | 3 |

---

## 6. What is missing: Transit

**T1. Tracks and exit routing.** Stages gain `tracks:` with `mode: branch` or `mode: fan_out`, a roster per track, and `join` on the following stage. Exits gain routing of any outcome to any stage or track address. This one change covers loops, branches, fan outs, fallbacks, switchboards and escalation chains between stages. Loop exit is a capsule's judgement expressed as its outcome. Transit records every transition, so it can show visit counts. A visit cap stays optional operator safety.

**T2. Card intake from a capsule.** A tool artifact that creates cards through the board service API, with an optional parent link for grouping. Covers intake stages, planners and continue as new. Agents approximate it today by writing card TOML files for the watcher.

**T3. A stable context per stage or track.** Launch each run with a context id derived from the board and address, so a stage's capsule remembers across the cards it handles through Murmur memory. This is the ratchet's ledger with no new store.
As built (ADR 0017 a, amended), the context is per card and address, not per stage.

**T4. Stage placement.** A stage or track may require daemons with a given label, so a ratchet measures on one quiet host.

**T5. Script outcome mapping.** Exit codes mapped to the four outcomes, so a deterministic judge can route. Alternative with no Transit change: a judge capsule with no `inference:` block that files a task report.

**T6. Decision: standing tracks or per-card launch.** Today the daemon launches a fresh formation per card. Murmur also supports a standing capsule (`task_acceptance: queue`, `after_task: sleep`) that receives each card's task. Standing makes memory and scheduling natural. Per-card launch gives the cleanest isolation and fencing. Settle this before T2 and T3.

---

## 7. What is missing: Murmur

**M1. Scheduled tasks.** Murmur names a `schedule` origin but nothing enqueues one. A capsule needs a declared schedule in its manifest. Covers scheduled trigger, durable timer, Ralph loop, drift detector, notability filter and watchdog use cases. A board with a cron is a capsule with a schedule feeding an intake stage.

**Recorded, not gaps.** Total budget per formation is declined by roost on purpose; a card's spend can be summed from traces for display. Doc drift: CLI spec §7C.1 says the machine ceiling does not exist, but roost now documents `--max-live-capsules`.

---

## 8. Views

Every view reads the same board. None changes the model.

| View | Where | Role |
|---|---|---|
| **Hybrid** | GUI default | The graph drawn on numbered column bands. Keeps "which column is my card in", shows fan out, branch and loop, and keeps cards individual |
| **Columns** | GUI, switchable | Closest to the kanban. Tracks sit inside their column. The loop is only visible as text, which is its weak spot |
| **Designer** | GUI feature | The diagram view used to design a preset. Cards collapse to counts. As you design, it writes the preset and roster files in the background, so the result can be launched directly |
| **CLI** | Terminal | Text rendering using the column addresses. See `transit-cli-commands.md` |

The designer writing files keeps "configuration is truth" intact: the preset and roster files remain the source, and the designer is one way to author them.

---

## 9. The ratchet, stated in the model

| # | Stage | Tracks | Settings |
|---|---|---|---|
| 1 | Prepare | one, no executor | `advance_on: manual` (operator prepares the host) |
| 2 | Baseline | one, script | placement: bench |
| 3 | Propose | one, proposer capsule | stable context (the ledger). `blocked` → 6 |
| 4 | Measure | one, script or judge capsule | placement: bench, `concurrency: 1`. `success` → 5.keep, `rejected` → 5.revert |
| 5 | Settle | branch: keep, revert | both exit ↩ 3. Keep opens a review card on the delivery board (T2) |
| 6 | Close | one, script | final compare and learnings |

Needs T1 to T4 and either T5 or a judge capsule. Needs nothing from Murmur.

---

## 10. Product consequences

- **The definition holds.** Transit stays a one-directional pipeline with fixed intent carrying cards. The patterns give stages tracks and richer exits. They do not make Transit a workflow engine.
- **One control surface.** Whatever the topology, every card is controlled the same way: status, triage, retry, rerun, mv and `needs_human`, now addressable per track.
- **Modes become preset families.** A ratchet is a preset. Research and coding are presets. A Mode is a packaged preset family with a default view.
- **The split is the value.** Transit connects capsules and makes every card visible and controllable. Murmur makes each capsule capable. Most of the catalog comes free by choosing the right roster.

---

## 11. Docs to change once the CLI is settled

| Doc | Change |
|---|---|
| `nexus-transit-cli-spec.md` §2 | Premise: board, stage, track, card. Every pattern is columnizable |
| §5.3 schema | `track` on leases, transitions and reports; parent link on cards |
| §7 tick | Route step follows exit routing; fan out claims per track; join on entry; placement in Select |
| §7C admission | New wait reasons: join pending, placement |
| §7C.1 | Machine ceiling now exists in roost |
| §9 commands | Replace with the settled surface from `transit-cli-commands.md` |
| `transit-preset-spec.md` | `tracks`, `mode`, `join`, exit routing to addresses, placement, context policy |
| GUI phase docs (10 to 13), `nexus-gui-use-cases.md` | Hybrid default, column view, designer |
| `future-modes.md` | Modes as preset families |
| New ADR | Stages and tracks; exit routing; views |

---

## 12. Open questions

1. T6: standing tracks or per-card launch, and whether a preset may mix them.
2. T3: context scoped per stage or per track, and whether the preset author can override it.
3. T2: is card intake a Murmur tool artifact or a Transit-only artifact?
4. M1: does a schedule live in the manifest `lifecycle` block, and what payload does a scheduled task carry?
5. Can a track itself hold a small sequence of stages (a sub-path), or is a track always one roster? Keeping it to one roster is simpler and pushes sub-paths into the capsule.

# Nexus — Phase 4a: Transit CLI — Core (local, single machine)

> **Archived 2026-12-14 — history, not current.** The Phase 4a units-of-work plan the Transit CLI was first built from; the commands nexus has today differ from it, and several it plans were cut on 2026-12-12. See [the archive](../README.md).

### Units of work

> *Status: Planned. Depends on: Phase 1 (Conversation Memory), Phase 2 (Direct Attach). Phase 3
> was struck, and nothing here waits on it. Reference: `nexus/docs/nexus-transit-cli-spec.md`
> (authoritative), `nexus/docs/transit-preset-spec.md`, ADRs 0009–0014.*
>
> *Slices marked* **(prototype)** *implement behaviour proven by the prototype over months of
> real coding work.*

---

## Phase 4a — Transit CLI Core

This phase is the **leading implementation of Transit**. Nexus GUI's Transit Mode (Phases 10–13)
is a client of what is built here, not a parallel implementation (ADR 0009).

Everything in this phase runs on **one machine, with no mur-roost dependency** — a daemon invokes
`mur run` directly for any capsule that declares no `capabilities.spawn.allow`. Multi-VM is
Phase 4b. Multi-*member* attach and member status need no roost either: each member's running
record names it (murmur `0ab18b0a`), and the SDK lists formations (`b803ce47`) and the entry member
(`852d43e5`), so they are in 4a.8.

Sequencing note: 4a.0–4a.2 are the substrate and are worth building in order. 4a.7 (triage) is the
phase's actual product and should be reachable as early as possible — a stalled card you can
triage is a more useful milestone than a complete executor.

### nexus-4a.0 — Board service, two-file STRICT schema, and the no-SQL-in-clients boundary

- Given a board service binary that auto-starts on `127.0.0.1` and owns **two files per board** in
  `.nexus/transit/` — a stock-SQLite lease file in WAL mode, created explicitly and its header
  checked on open (spec §5.5 D1, D8), and a content store behind one store interface (ADR 0017 e) —
  all board state (`cards`, `card_fields`, `deliverables`, `reports`, `card_deps`,
  `card_stage_notes`, `transitions`, `events` in the content store; `leases` alone in the lease
  file) is created by its migrations — not hand-built. The schema is STRICT with explicit types
  and integer epoch milliseconds, and `now` is bound by the service, never read from the database
  clock (D6). Running is derived from the leases, never stored in content (D2), and the service is
  the single writer of content (D3)
- Given the API is the only interface to board state, no client code path reads `.nexus/` or opens
  a database connection; this holds in local mode exactly as it will in cloud mode (ADR 0010)
- Given `crd_`/`brd_`/`evt_`/`dmn_` identifiers, all are UUID v7 `.simple()` with the typed prefix,
  following Murmur's `<3-letter prefix>_<uuid-v7>` convention, which is real and in use (`ses_`,
  `msg_`) — the glossary records the convention but is not its source

Verify: with the board service stopped, confirm every `nexus transit` read command fails with a
clear "board service unreachable" error rather than silently falling back to reading files —
a fallback path is the failure this slice exists to prevent.

### nexus-4a.1 — Card model, TOML import/export, and the watcher **(prototype)**

- Given universal fields (`card_id`, `number`, `title`, `status`, `stage`, `position`, `epic`,
  `created_at`, `depends_on`) plus preset-declared **authored** fields, a card accumulates
  **deliverables** as it moves — attached by each stage's task report, stamped with the producing
  stage (4a.6b)
- Given `position` is **sparse**, one move rewrites one row rather than renumbering the stage
- Given card fields are **authored only** (ADR 0015), what stages produce lives in a separate
  `deliverables` table stamped with its producing stage and its `kind` — which is what makes
  backward-move clearing correct without a separate rule
- Given `nexus transit import` reads `.nexus/transit/cards/*.toml`, each file's v4 UUID is retained
  as `legacy_id` and a `crd_` v7 id assigned; `export --format toml` round-trips, and **fields the
  importer does not recognise survive untouched**
- Given a batch, `depends_on` is resolved across the **whole batch** before any of it is committed,
  so an agent can write interdependent cards referencing cards that do not exist yet
- Given the **card watcher** (ADR 0014), the directory is watched and changes applied live —
  one-way inbound only, the board service never writing card files back. Import is an upsert on the
  declared `id`. A file disappearing **archives** the card; it does not delete board state
- Given `number` is per-board and monotonic, it is what a person refers to ("card 47") — never the
  id

Verify: import the existing hand-written card set from a `.nexus/` board, export it, and diff —
confirm round-trip fidelity including `depends_on` edges, custom fields, and unrecognised keys.
Then, with the watcher running, write a batch of five interdependent cards to the directory in one
pass and confirm all five and their edges appear without an explicit import. Finally, delete a card
file and confirm the card is archived rather than destroyed.

### nexus-4a.2 — Preset v2 loader, roster model, v1 migration

- Given a preset with `version: 2` (`stages:`, executor types `roster` | `script`), loading
  validates required fields, executor type enum, field types, and that every `script` executor
  declares both `apply` and `reverse` — all-or-nothing, no partial loads
- Given a `version: 1` preset (`columns:`, executor types `capsule` | `formation` | `script`), the
  loader migrates it on import: `columns` → `stages`, `capsule` + `manifest` → `roster` +
  single-member roster, `formation` + `blueprint` → `roster` + `roster`
- Given a stage binds a **single-member roster**, it is resolved and launched through the same
  code path as a multi-member one — no fast path (ADR 0011)
- Given `advance_on` (ADR 0013), the loader accepts `executor_success` | `external_confirmation` |
  `manual`, requires `confirmed_by` with the second and rejects it otherwise, and migrates a v1
  `pass_mode` boolean
- Given `deliverable_kinds`, the loader validates the chain **end to end**: for every stage's
  `requires`, some earlier stage must declare a matching `produces`. A preset whose fourth stage
  needs a specification nothing produces is rejected at import, not discovered by a stalled card
  weeks later — this is the main reason the vocabulary exists
- Given **no fallback prompt**, a roster stage without a briefing template **fails validation** — it
  does not run something generic. Murmur's default briefing template plus a `stage_intent` satisfies
  the rule without authoring a document

Verify: import the v1 example preset from the pre-2026-09-02 `transit-preset-spec.md`; confirm it
loads as six stages with roster executors, that `pass_mode` migrated to `advance_on`, and that the
migrated form exports as `version: 2`. Then declare a roster stage with no template and no inbound
prompt field, and confirm validation rejects it by name rather than the board running boilerplate.

### nexus-4a.3 — Leases and the atomic claim

- Given `POST /cards/{id}/claim`, the board service executes the claim of spec §6.2 against the
  lease file — the key's permanent row inserted if absent, then the conditional
  `UPDATE leases … WHERE (daemon_id IS NULL OR expires_at < ?now) RETURNING fence` with `now`
  bound by the service — and returns the incremented `fence`; the daemon never issues the SQL
  itself. A loser gets no row, or `SQLITE_BUSY` (5) / `SQLITE_BUSY_SNAPSHOT` (517), and the
  service reads every one of those as "not claimed, retry"
- Given a claim is held, the daemon heartbeats to extend `expires_at`; given a lease past expiry,
  the board service releases it and emits `lease-expired` with the card returning to `idle`
- Given a report carrying a stale `fence`, the board service **rejects** it — this is what
  protects against a partitioned daemon that lost its lease, kept running, and returned to write
- Given a single local daemon, the leases table is still used; there is no uncontended fast path

Verify: **this slice implements the split** (spec §5.5 D7) — the assumption it once had to validate
was answered by the 2026-10-05 storage spike (spec §13.1). Drive N concurrent claimants at one
key through the API, round after round: confirm exactly one wins each round and the fence rises
by one per round. Then run a positive control with the claim's condition removed and confirm the
check fails — a race test never shown to fail is not evidence.

### nexus-4a.4 — Workspace providers

- Given `workspace_provider` declared per board with per-stage override, `provision(card_id,
  stage)` is **deterministic** — the same inputs yield the same handle, so a re-run after lease
  expiry addresses the same workspace rather than a fresh one
- Given `release(handle)` is idempotent, and `describe(handle)` returns the URI injected into the
  formation as `${workspace}` (script) or the launch workdir (roster)
- Given at least `git-worktree`, `tmpdir`, and `none` implemented in this slice, the runtime code
  contains no git-specific branch, commit, or repo vocabulary (ADR 0012)
- Given a provider **`budget`** (prototype), it is enforced as an admission rule at the stage that
  *provisions* — the first stage using that provider for a card — not at every stage that uses the
  workspace, because a workspace outlives the stage that created it
- Given provider config is board-level with per-stage override, stages sharing a workspace share
  its configuration

Verify: run the same card through a stage twice without releasing; confirm the second run receives
the identical handle. Then grep the runtime crate for `branch`/`commit`/`repo` — occurrences
should exist only inside the `git-worktree` provider.

### nexus-4a.5 — The tick, executors, and `advance_on`

- Given `nexus transit tick` performs one idempotent pass (reap → expire → select → claim →
  pre-flight → provision → dispatch → advance) and exits, `run` loops it until quiescent and
  `daemon` supervises that loop; `tick` is the primitive, the daemon is a wrapper
- Given a `roster` executor, the formation is launched with the briefing and workspace handle as
  input, `formation_id` is recorded on the lease, and the entry member's task report is read on reap
  (4a.6b) — its deliverables checked against the stage's declared `produces`
- Given the **briefing** is composed at dispatch (ADR 0015), it fills `{{card}}`,
  `{{deliverables}}`, `{{stage_intent}}`, `{{notes}}` and `{{workspace}}` into the stage's template.
  The entry member receives **one task** and decomposes it itself — the briefing says "here is the
  card and the work so far, you are at this stage with this intent", not "do these six things"
- Given a deliverable of kind `brief`, it is surfaced prominently in `{{deliverables}}` but does
  **not** replace the template: in a user-defined pipeline a stage cannot know what follows it
- Given a `script` executor, card fields and `${workspace}` are injected as shell variables; exit 0
  is success subject to the stage's `post_conditions`, non-zero sets `stalled`. A script files no
  task report, so such a stage has no outcome routing and no deliverables
- Given `advance_on`, `executor_success` advances, `manual` holds, and `external_confirmation` sets
  the card to **`awaiting`** and registers interest in its `confirmed_by` domain event — the
  **board service**, not the daemon, watches for it, since the wait may outlive any daemon
- Given `concurrency` counts **cards** and is enforced by the board service at claim time, it holds
  across every daemon. Resource ceilings count **capsules** instead (ADR 0016):
  `max_concurrent_capsules` at project level and at machine level, because a formation has one
  member or twenty and a card-based ceiling cannot tell those apart
- Given a roster's **declared** member count, admission reserves against it; a dynamically spawning
  roster can exceed it, so mur-roost **refuses to approve** (never queues) a spawn past the budget —
  queueing deadlocks when an entry member holds the last slot while waiting on a child. A refused
  capsule reports `blocked`
- Given **roost referees rather than running anything** (`mur-roost/src/lib.rs:7`), the **daemon
  launches the formation itself**; roost is involved only where the roster's members declare
  `capabilities.spawn.allow`, and then only to approve or refuse
- Given the launch per ADR 0017 d, the lease records the run's id: a single capsule's session id,
  or the formation id `mur run --roster` mints (`frm_` followed by 32 lowercase hex digits) and
  prints on its formation line. Everything resolving a card to a running formation depends on it —
  attach, resume, logs, capsule attribution for both ceilings
- **The refusal already exists; the machine-scoped budget does not** (verified 2026-09-03). Roost
  returns 403 `BoundRefusal::ConcurrencyReached` and seals `max_depth` into approvals, but its
  ceiling counts children **per parent session** — so sibling formations each inside their own limit
  can still exhaust the box. **Depends on card `1d92c4b7`**
- Given `executor.timeout_secs` (default 300s), it is **wall-clock, measured end to end** — not an
  idle-timeout, because an agent stuck waiting keeps producing output and never looks idle

Verify: set a stage to `concurrency: 2` and run two daemons against one board; confirm no more than
two cards are ever `running` in that stage. Then force a script executor to exit non-zero and
confirm the card stalls without blocking other cards in the same stage. Then give a stage
`advance_on: external_confirmation` and confirm the card sits in `awaiting` after a successful run,
moves only when the named domain event arrives, and never appears in `nexus transit status` while
waiting.

### nexus-4a.5b — Ordered admission **(prototype)**

- Given the five admission rules — dependencies → epic slots → stage slots → workspace budget →
  capacity — they are applied **in that order**, and every one is a restriction: none ever
  grants what another denied
- Given a card is held, it reports **one** reason: the first rule that denied it, in plain language,
  naming the cards holding it up and what will release it
- Given `stage_slots`, it caps *residency* in any state, distinct from `concurrency` which caps
  *runs*, so the queue forms upstream rather than piling into the stage. Cards already present are
  never evicted by lowering it, and a manual move overrides it
- Given `epic_slots`, it counts cards sharing an `epic` in this stage **or any later one**, ordered
  so whoever is furthest along never waits on anyone — which is what makes the group always able to
  progress and unable to deadlock

Verify: set `epic_slots: 1` on an early stage and push three cards of one epic through; confirm the
second waits for the first to leave the *last* stage the cap covers, rather than being released the
moment the first advances one stage. Then
construct a card denied by three rules at once and confirm `nexus transit show` reports exactly one
— the most fundamental — not a list.

### nexus-4a.6 — Event log, `needs_human`, and `status`

- Given every transition and outcome appends an `events` row with a v7 `event_id`, the id is
  lexicographically time-ordered and doubles as the subscription cursor — no separate sequence
- Given `needs_human` is set by the board service (card stalled, `advance_on: manual` stage awaiting
  approval, dependency deadlock, repeatedly abandoned lease), `nexus transit status` is a query
  over that flag, not a derivation from card statuses by the client
- Given a card in **`awaiting`**, it does **not** raise `needs_human` — nothing is wrong and no
  human action is available — until its `confirmation_timeout` elapses, at which point the reason
  names the event that never arrived
- Given domain events, they are carried as opaque `kind = 'domain'` rows with `name` and `payload`
  and are never interpreted by the runtime; a preset's `domain_events.needs_human` list is the only
  thing that gives one of them meaning (ADR 0012)
- Given an empty queue, `nexus transit status` prints nothing — that is the normal state

Verify: emit a `render-complete` domain event from a non-coding capsule and confirm it is stored,
queryable, and raises `needs_human` only when the preset lists it — with zero runtime changes.

### nexus-4a.6b — Run integrity: the task report **(ADR 0015)**

**This slice is why a card that should stall does.** Without it the scheduler advances bad work,
which is worse than not running at all.

**Depends on** the `murmur-tool-report` artifact — a generic structured-output tool, Transit being
its first consumer rather than its owner. It shipped as murmur-artifacts card **`5e2b8f14`**
(merged, PR #26), configured through the `config:` block on the tool's entry in the capsule's
`murmur.yaml`; there is no `report:` manifest section. Murmur's own card for it was archived when the
work moved to murmur-artifacts.

Verified 2026-09-03, before `5e2b8f14` merged — the gap is confirmed and wider than one tool:
`task_io` grants only `murmur:task-io/read`
(`runtime_manifest.rs:1039-1049`), so **a capsule has no write path at all** — today it cannot file a
conclusion by any mechanism. `murmur-tool-test-report` exists but reports test results, not a
capsule's own verdict.

- Given the entry member files a report through the tool, its shape is validated against the
  **capsule's own manifest declaration** — the manifest says what it emits, the tool enforces that,
  a consumer reads the manifest to know what to expect
- Given an `outcome` of `success | rejected | blocked | failed`, the runtime routes it through the
  stage's `on_outcome` and **never interprets it further**. Unconfigured, `success` follows
  `advance_on` and everything else stalls with `needs_human`
- Given a stall, the reason shown is the report's `summary` — **the capsule's own words**, not a
  status code
- Given `return_to`, the card moves back and the report's `notes_for` entries arrive as stage notes,
  appearing as `{{notes}}` in that stage's next briefing (4a.5)
- Given `deliverables`, each is attached with its `kind` from the board's vocabulary and stamped
  with the producing stage; they are held **by reference**
- Given `require_report: true`, a formation exiting without one is `failed` whatever its exit code.
  Without the flag, a missing report falls back to the exit code — so capsules that do not declare
  the tool still work and adoption is incremental
- Given `post_conditions`, they run **after** a successful report as a guard against a capsule that
  claims success having produced nothing — not as the definition of success
- Given `preflight` probes, they run before dispatch with a retry, so a card fails fast with "no
  network" rather than after a full timeout
- Given `progress({ note })`, it is optional and repeatable, and `status` shows time since the last
  one. **Liveness is asserted, never inferred** — a stuck agent keeps producing output and never
  looks idle, so stream activity is not a signal

Verify: have a review capsule exit 0 reporting `rejected`, and confirm the card stalls with the
capsule's own summary rather than advancing. Then confirm the bounced card's next run at the earlier
stage receives the findings in its briefing — **this is the one to test end to end**, because
without it a bounced card reproduces the same output and bounces again, a loop that looks like the
system working. Then run a non-coding board with a judging stage and confirm nothing in the runtime
needed to change.

### nexus-4a.7 — `triage`

- Given `nexus transit triage`, it walks the `needs_human` queue one card at a time, showing
  title, stage, error, formation id, and last result summary, offering
  `[r]esume [v]reverse [s]kip [d]one [p]ark [n]ext [q]uit`
- Given `d` (done), the card's `needs_human` events are resolved without moving the card; given
  `v`, reverse runs subject to `confirmation_before_reverse`
- Given `r`, the session hands off to 4a.8 and returns to the same card in the queue on exit

Verify: stall three cards across two stages; confirm `triage` presents all three in order, that
quitting mid-queue and re-entering resumes at the right card, and that resolving one removes it.

### nexus-4a.8 — `attach` and `resume` (single-member)

- Given a **live** card, `nexus transit attach <card>` uses `watchTask()` (Phase 2) to observe the
  formation's entry member and the `task_acceptance: queue` path to inject at a task boundary
- Given a **finished or stalled** card, `nexus transit resume <card>` does what nexus does today:
  it reads the conversation record through the SDK's `getConversation` (`mur conversation show
  --json`) — or nexus's own presentation history when the harness holds the conversation — replays
  it as scrollback, relaunches under the session, and continues as a new task.
  (`tasks/history` was planned for this and never built.) These are **different mechanisms** and
  must not share an implementation that pretends otherwise
- Given a single-member formation, the entry member's URL is known from launch, so neither command
  requires mur-roost

Verify: stall a card, run `nexus transit resume` on it, and confirm the REPL opens with the
capsule's prior conversation as scrollback rather than a blank session — this is the whole reason
Phase 1 comes first.

**`--member <name>` selection and formation member status in `nexus transit show` are in this
slice** (card 32b58d52), with no mur-roost dependency: each member's running record names it
(murmur `0ab18b0a`), and the SDK lists formations (`b803ce47`) and the entry member (`852d43e5`).
Neither multi-member execution nor multi-member inspection is gated.

### nexus-4a.9 — Navigation, movement, and the intervention vocabulary **(prototype)**

- Given `ls`, `show`, `shell`, and `logs -f`, each operates through the board service API;
  `shell` opens in the card's provisioned workspace
- Given `retry` and `rerun` are **different mechanisms**, not two flavours of one: `retry`
  **resumes** the stopped formation and continues it (the entry member's session persists, so this
  is the 4a.8 resume path), degrading to `rerun` with a warning if the session is gone;
  `rerun` wipes this stage's deliverables, notes and workspace and dispatches fresh
- Given `stop`, it kills the in-flight run **and everything it started**, not just its shell
- Given `clear`, it resets a card to a blank slate — workspace, links, stage notes, back to the
  first stage — and `archive`/`delete` tear down in-flight state before acting
- Given `mv` backward past a stage that produced output, that stage's `reverse` runs, and
  **run claims are cleared while card facts are preserved**: a field with a `produced_by` stage is
  a claim about a run and goes; a field with none — title, labels, dependencies, an authored source
  document — is a fact about the card and stays. A card moved back is worked again, not remembered
  as already handled
- Given a card is moved while its run is in flight, that run's results are **not applied** when it
  returns — the same fencing token as 4a.3, serving human intervention rather than partition
- Given a non-interactive context, a stage with `reverse_unattended: false` **refuses** automated
  reversal rather than prompting — a dialog cannot protect a cron job
- Given `mv` forward is denied, it reports the single most fundamental admission reason (4a.5b)
- Given any destructive action, it states **exactly what will be removed** before confirming; stall
  reasons are written for the human, not the log, and are copyable; and no command may leave the
  board in a state its own `status` output contradicts

Verify: attempt an unattended reverse (`--yes`, no TTY) on a stage with `reverse_unattended: false`;
confirm it refuses with an explanation rather than executing or prompting. Then move a running card
backward and confirm its in-flight run's results are discarded on return, and that its authored
fields survived while its produced fields did not.

---

## ● Gate — Transit CLI, local

A coding pipeline runs slice-card → PR unattended on one machine; stalled cards raise
`needs_human`; `nexus transit triage` resolves them; a non-coding preset runs through the same
runtime with no runtime changes. **This is the milestone that matters first** — it is independently
useful, and it is the substrate Phases 10–13 build the GUI on.

**The concrete acceptance test is the prototype's own pipeline, expressed as a preset.** Its seven
stages (Backlog → Design → Work → Review → Test → Done → Archive), its document chain, its rejection
loop from Review back to Work, and its three flow presets should all be reachable as *configuration*
— no runtime change, no coding-specific code path. If any of it requires one, the generalisation has
failed somewhere.

The second half of the test is the research preset in `transit-preset-spec.md` running through the
identical runtime. One pipeline proves the machinery works; two prove it is general — and until the
second exists, generality remains a claim.

---

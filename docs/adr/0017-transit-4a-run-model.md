# ADR 0017 — Transit 4a Run Model

**Status:** Accepted
**Date:** 2026-10-24
**Amended:** 2026-10-28 (card 39107e5a): a, c, d, Open — one context per card and address
**Amended:** 2026-12-14: `nexus transit export` named below was removed from nexus (commit eba9622); the decision stands.
**Amends:** ADR 0010 (storage), ADR 0011 (single-member launch path), ADR 0012 (no supplier for dolt-branch in 4a), ADR 0015 (the tool shipped as default-artifacts 5e2b8f14, configured through its config: block, no report: section), ADR 0016 (mur mints the formation id); nexus-transit-cli-spec.md §3.3, §5, §6, §7, §9
**Repository name:** this ADR says `default-artifacts` where it was written. The repository is `murmur-nexus/murmur-artifacts` from mur 0.14.0; the ADR is left as written.

## Context

Phase 4a's slices are carded against `nexus-transit-cli-spec.md`, and five questions that every one
of them depends on were left open or answered by something that has since changed:

- **What one run is.** The spec says the daemon "launches a formation per card", and
  `transit-patterns-analysis.md` T6 leaves open whether a stage should instead keep a standing
  capsule that takes each card as a task. Leases, stop, expiry, reap and capacity all count runs,
  so this has to be settled before any of them is built.
- **What a lease is keyed on.** The spec's lease is keyed on the card. T1 (`fan_out`) runs several
  tracks of one card at once.
- **What a stage's roster names.** ADR 0011 makes every stage bind a roster, a single capsule being a
  one-member roster launched by the same code path (spec §3.3). Today's mur has two launch paths,
  and they accept different flags.
- **How each kind of stage runs on today's mur.** `mur run --roster` now exists and mints a
  formation id (`frm_` followed by 32 lowercase hex digits). It cannot be combined with `--manifest`,
  `--capsule`, `--context`, `--resume`, `--workdir`, `--bind` and others; it passes `--task` to the
  entry member and `--deadline` to every member as the formation's one deadline. Its entry member
  works in the roster's project directory, and each peer in `~/.murmur/formations/<frm_id>/<member>/`
  (murmur `docs/content/reference/cli.md` "Launching a formation (`--roster`)" and
  `docs/content/reference/roster.md` "Member directories", read 2026-10-24 at murmur `e1b4b93b`).
- **What 4a stores board content in.** ADR 0010 and spec §5 chose Dolt. The 2026-10-05 storage spike
  (spec §5.5) moved leases into their own stock-SQLite file (D1) and left content in doltlite — the
  engine that lost acknowledged writes under concurrent `dolt_gc`/`dolt_add`/`dolt_commit`, with
  root cause NOT ESTABLISHED. (e is amended: content is on doltlite 0.51.4 since 2026-10-29.)

Read alongside this ADR: murmur-sdk-ts `cb2322c`, whose `spawnCapsule` takes `workdir`, `context`,
`resume` and `deadline` (`LaunchOptions` in `src/capsule/launcher.ts`), and whose `launchFormation`
takes `deadline` and no workdir or context (`FormationLaunchOptions`).

## Decision

### a. A fresh formation per card for 4a; standing tracks are deferred

Every claim launches a new run — a formation or a single capsule — for that card and that key, and
the run ends with the card's stage. No stage keeps a standing capsule that takes cards as tasks.

Reasons:

- **One lease, one run, one id.** Stop, expire and reap each address exactly one process tree, named
  by the id on the lease.
- **A fenced-out card's work can be killed without touching other cards' work.** On a standing
  capsule it would be one task among others on the same process.
- **No context or memory crosses cards by accident.** Each run starts from its briefing.
- **Restart stays reconciliation** (spec §7). It is simple when every run is bounded by
  `--deadline`: a run the daemon no longer knows about ends by itself.
- **A single-capsule run's memory comes from T3 instead** — a stable `--context` per card and
  address — which needs no standing process. It carries memory across one card's runs at that
  address (a retry, a revisit after a route back), never from card to card. Cross-card memory is
  given up: under `inference.transport: process` a context holds one harness session, the last
  run's, and the harness keys conversations by directory, while every card runs in its own
  workspace. A context shared by every card at an address made a threaded capsule's second card
  fail `E-RUN-036`, and made `retry` and `resume` continue another card's session. The agent
  capsules of `runtime-rust-sdlc` declare `lifecycle.conversation: threaded` since 0.19.0 (card
  175b713a), so a retry or a revisit there continues the card's own conversation at that address.
  The `research` preset's capsules do not, and start every run from the briefing.

What reopening standing tracks would take: a lease bound to a task on a standing door rather than to
a process, per-task cancel and fencing on that door, and a preset field that says which a stage is.
No preset may mix the two in 4a.

### b. A lease is keyed on (card, track)

The lease file's key is `(card_id, track)`, not `card_id`.

- `track` is the **name-form address**: the stage name for a stage with no tracks, `stage.track`
  otherwise (address syntax in `transit-patterns-analysis.md`, "Addresses"). Names, not numbers,
  because names survive preset edits that renumber stages.
- D5 holds per key: one permanent row, inserted on the key's first claim, never deleted.
- A card is running while any of its keys is held and unexpired (D2).
- Capacity counts the capsules of held keys' runs (ADR 0016).

Reasons: T1 `fan_out` runs several tracks of one card at once, and each needs its own fence and its
own expiry. With a key per track a late result on one track is never accepted on another, and one
track's expiry never frees its siblings. A card-keyed lease could give neither.

### c. A stage's roster names a mur roster or a single capsule

A stage's `roster` names either:

- **a mur roster** — the directory holding `roster.yaml`, which `mur run --roster` takes; or
- **a single capsule** — a manifest path, or an installed capsule name and version.

In the model a single capsule is still a one-member roster (ADR 0011, spec §3.3): it is resolved,
leased, reported and attributed the same way. Only the launch path differs.

Reasons:

- Today's mur has two launch paths, and only the single-capsule one takes `--workdir` and
  `--context`.
- A single capsule wrapped as a one-member `roster.yaml` would lose both — its workspace and its
  conversation.
- Transit writes no roster files into a card's worktree, so it cannot generate a roster per card to
  work around that.

### d. How a stage runs on today's mur

| Stage | Invocation | Id on the lease |
|---|---|---|
| Single capsule | `mur run --manifest\|--capsule --workdir <workspace> --context <id> --deadline <s>`, one `<id>` per card and address (a) | its session id (`ses_…`) |
| Multi-member | `mur run --roster --deadline <s> --task <briefing>` | the formation id (`frm_…`) from its formation line |

The two command lines, verbatim:

```
mur run --manifest|--capsule --workdir <workspace> --context <id> --deadline <s>
mur run --roster --deadline <s> --task <briefing>
```

- **A multi-member stage's entry member works in the roster directory, not the card workspace**,
  until mur can do otherwise; each peer works in its own directory under `~/.murmur/formations/`.
- **A preset whose multi-member stage needs a workspace is refused at load**, with that reason.
  "Needs a workspace" means the stage's or the board's `workspace_provider` resolves to anything but
  `none`. The refusal names the stage, the field, and ADR 0017 d.
- **`--deadline` is the stage's wall-clock timeout** (spec §7A.6, `executor.timeout_secs`). The
  daemon still expires the lease; the deadline ends the run, the lease expiry frees the key.
- **`--context <id>` is per card and address**: `transitContextId(boardId, cardId, address)`, so
  each card has its own conversation at each stage, and each fan-out track its own (a).
- **A multi-member stage gets no `--context`**, so it has no conversation to continue.
- **A single capsule's briefing reaches it as an A2A task carrying the same context id**, because
  `--context` reaches only a workdir `task.md` task (SDK `src/capsule/launcher.ts`, the `context`
  option's comment). Card 6a7dde87 owns the delivery.
- **The SDK covers both paths.** At `cb2322c`, `spawnCapsule` takes `deadline` (passed as
  `--deadline=`; the option landed in SDK `901363a`) alongside `workdir` and `context`, and
  `launchFormation` takes `deadline`. Card 6a7dde87 uses them.

Reason: these are the only invocations today's mur accepts (cli.md "Launching a formation"):
`--roster` refuses `--workdir` and `--context`, and only `--roster` mints a formation id.

### e. Storage for 4a

The board service keeps content behind **one store interface**. 4a first built content on **stock
SQLite**: STRICT, WAL, a file of its own beside the lease file, through the same engine and Node
binding as the lease file (card 0dfcd522 chose the binding).

**Amended 2026-10-29 (card 27e5641c):** content is now on **doltlite**, `@dolthub/doltlite` 0.51.4,
in `.nexus/transit/board/content.doltlite`, behind the same store interface
(`DoltliteContentStore`). Leases stay in the stock-SQLite lease file on better-sqlite3. The board has
a history: each tick that changed content is one doltlite commit, written by the driver, and each
command's write commits in its own transaction (spec §5.2 "Board history"). The swap waited on
`docs/transit/doltlite-contract.md`, whose verdict is "27e5641c may proceed on @dolthub/doltlite
0.51.4": 0.51.4 kept every acknowledged write beside `dolt_add`, `dolt_commit` and `dolt_gc`, and the
0.50.12 control lost writes. A board made by the stock-SQLite build (`content.sqlite`) is refused,
except by `nexus transit export`, which reads it so the cards can be imported into a new board.
`SqliteContentStore` is gone: content has one engine, with no switch.

The reasons 4a first chose stock SQLite, and what became of each:

- The lease file must be stock SQLite anyway (D1, D8): one dialect, one binding. *Now:* two
  bindings, both inside `src/transit/board/`: better-sqlite3 for leases, doltlite for content. One
  dialect still: doltlite speaks SQLite's.
- doltlite lost acknowledged writes under concurrent `gc`/`add`/`commit`, root cause NOT
  ESTABLISHED, on Linux btrfs only. *Now:* the contract suite shows 0.51.4 does not lose them, where
  0.50.12 still does; the root cause of the old loss is still not established, and every result is
  still Linux btrfs.
- doltlite's licence is an operator question. *Now:* `LICENSE.md` at `v0.51.4` gives Apache-2.0 for
  the doltlite extensions and public domain for SQLite's sources; how nexus ships it is still the
  operator's call.
- Under D2, content holds no coordination state, so nothing in content needs what a versioned
  engine adds in order to be correct. *Still true:* the history is for people, not for correctness.

What 4a gave up, and what it has now: spec §5.1's free history now exists as one commit per tick and
per command write, readable with `doltlite <file> "select * from dolt_log"`; reading it through
nexus is card 6a288b85's. Diff and branch are not built. `dolt-branch` (spec §10.3, ADR 0012) has
no supplier.

What a swap to a versioned engine would take, and what each became:

- implement the store interface over the new engine — `DoltliteContentStore`
  (`src/transit/board/doltliteContentStore.ts`), the only content store;
- port the content DDL to its dialect (defect 6) — none needed: every content migration runs
  unchanged on doltlite;
- add commit points, with retry on busy (D4) — a command's commit is the last statement of its
  write; a driver commits once per tick (`commitPending`); busy, classified by message since the
  binding gives no code, is retried by the same `withBusyRetry`;
- keep one content writer while doltlite's lost-update bug stands (D3) — kept: the in-process writer
  queue plus the file's write lock;
- keep leases in stock SQLite regardless (spec §6.1, §5.5 evidence) — kept, on better-sqlite3;
- check the lease file's header if it is ATTACHed to a doltlite main database (D8) — nothing
  ATTACHes: the lease file is opened on its own by better-sqlite3, and its header is still checked;
- move existing boards' content through TOML export and import (spec §5.4) — that is the legacy
  refusal's instruction; export reads the old file read-only.

Clients change nothing (ADR 0010).

## Consequences

- **The lease table** is the one in spec §5.3: a permanent row per `(card_id, track)`, nullable
  `daemon_id`, a fence that never resets, epoch-ms times bound by the service, and either a
  `session_id` or a `formation_id` recording the run. `reports` and `transitions` carry the same two
  columns.
- **Every run has exactly one id the rest of Murmur knows.** A formation id is minted by mur, not by
  Transit, so ADR 0016's attribution and the `formation-start`/`formation-stop` pairing use the same
  id `mur ps` and the SDK's formation listing report.
- **Multi-member stages are workspace-less in 4a.** A coding pipeline's stages that edit a worktree
  are single-capsule stages until mur gives `--roster`'s entry member a workdir. Spec §7 step 7 says
  so, and the preset loader enforces it.
- **The single-member fast path that spec §3.3 forbids is a launch-path difference, not a model
  difference.** Resolution, leasing, reporting, attach and capacity treat both kinds the same.
- **The board has a history, but no branches.** Each tick and each command write is a doltlite
  commit naming its actor (e). A reviewable board change is still a TOML change reviewed in git,
  imported by the watcher (ADR 0014).

## Open

- **A mur ask: a workdir for `--roster`'s entry member.** Not carded here; the murmur board is managed
  by another agent, so this side does not write to it.
- **No `--context` for multi-member stages**, so `retry` cannot continue them.
- **Cross-card memory**, if a preset ever needs it, needs a mur context whose harness session is not
  tied to one directory (a).
- **SDK `spawnCapsule`'s deadline option.** The card that commissioned this ADR believed it was
  missing; at SDK `cb2322c` it exists (landed `901363a`). Nothing is left open here unless a later
  SDK removes it.
- **A non-agent capsule refuses `--deadline`** (a manifest with no `inference:` block fails with
  `E-IO-003`). How such a stage gets its wall-clock timeout is card 6a7dde87's to settle.
- **macOS not run.** Every storage result is Linux x86_64 on btrfs.
- **The root cause of doltlite 0.50.12's lost writes is not established.**
  `docs/transit/doltlite-contract.md` shows 0.51.4 keeps acknowledged writes beside
  `dolt_add`/`dolt_commit`/`dolt_gc` (8 of 8 clean, control 6 of 6 red), not why the old build lost
  them.
- **Standing tracks** (a above, T6).
- **Whether a preset may mix standing and per-card stages**, once standing tracks exist.

## Related

- `docs/transit/nexus-transit-cli-spec.md` §3.3, §5 (§5.5 holds D1–D8 and the defects), §6.2, §7 step 7, §9.3, §13.6
- `docs/archive/transit/transit-patterns-analysis.md` — T1 (tracks and `fan_out`), T3 (stable context), T6 (standing tracks), "Addresses"
- [0010-board-service-is-the-sole-board-state-interface.md](0010-board-service-is-the-sole-board-state-interface.md) — clients never see storage, which is why e changes nothing for them
- [0011-blueprint-renamed-to-roster-every-stage-binds-a-roster.md](0011-blueprint-renamed-to-roster-every-stage-binds-a-roster.md) — every stage binds a roster; c keeps the model and splits the launch path
- [0012-domain-events-leave-the-core-workspace-provisioning-is-pluggable.md](0012-domain-events-leave-the-core-workspace-provisioning-is-pluggable.md) — `dolt-branch` loses its supplier in 4a
- [0015-structured-task-report-and-deliverables.md](0015-structured-task-report-and-deliverables.md) — the task report, shipped as default-artifacts `5e2b8f14`
- [0016-concurrency-is-counted-in-capsules.md](0016-concurrency-is-counted-in-capsules.md) — capacity counts the capsules of held keys' runs
- murmur `docs/content/reference/cli.md` "Launching a formation (`--roster`)"; `docs/content/reference/roster.md` "Member directories"
- the planning folder's `handover-transit-storage-and-phase2.md` and `~/doltlite-spike/playground/REPORT.md` — the storage evidence

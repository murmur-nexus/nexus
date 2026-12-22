# Nexus Transit CLI — Specification

**Status:** Accepted — **leading design.** This document is authoritative for Transit's runtime,
data model, and execution semantics. Nexus GUI's Transit Mode is a client of what is specified
here, not a parallel design.
**Date:** 2026-09-03 (prototype incorporation; originally 2026-09-02)
**Supersedes (in part):** the GUI-first framing of `transit-preset-spec.md` and
`units-of-work-nexus/phase-10` … `phase-13`. Those described Transit as a Mode inside Nexus GUI
that happened to own board state. Board state now lives in a **board service**; the GUI is one
client of it, the CLI is another, and a phone will be a third.
**Related ADRs:** 0009 (CLI leads), 0010 (board service + Dolt), 0011 (roster rename),
0012 (domain events + workspace providers), 0013 (`advance_on`), 0014 (card watcher),
0015 (task report + deliverables), 0016 (concurrency in capsules), 0017 (4a run model).
**Prototype input:** a working prototype of this system, hardcoded to one coding pipeline,
iterated over months of real work. Sections below marked *(prototype)* originate there.

---

## 1. Why this spec exists, and why it leads

`nexus-cli-spec.md` established a sequencing principle already proven once in this project:
*prove the mechanism in the cheap surface before building the expensive one.* The Nexus CLI's
conversation memory and attach model were designed first so that Nexus GUI's Dev Face would
inherit a working answer rather than re-solve it under Tauri.

Transit is the same shape of problem, one layer up. The GUI-first plan (Phases 10–13) had
Transit Mode owning cards, stages, scheduling, and executor dispatch inside a Tauri app. That
makes every one of those concerns unavailable to a terminal, to CI, to a second machine, and to
a phone — and it makes the *runtime* semantics of a pipeline a byproduct of a UI implementation.

Three requirements break that plan outright:

1. **Operate from a terminal.** The pipeline should be manageable without a GUI at all.
2. **Operate from a phone, later.** Which forbids a client that reads local files or holds
   database credentials.
3. **Run across multiple VMs against one board.** Which forbids board state living inside any
   one client process.

Each of these independently forces the same conclusion: **board state is a service, and every
surface is a client.** Once that is true, the CLI is the cheapest possible first client — and
building it first means the GUI inherits a working scheduler, data model, and event stream
instead of inventing them.

### 1.1 Status is the product

The GUI's proposition is *watching* a board. The CLI's is the opposite: **you do not watch.**
You start the pipeline, you leave, and you are told when a human is required. Then you fix the
one thing that needs fixing and leave again.

This is not a degraded version of the board. It is a better fit for the actual work, and it
sets the design priorities: notification and deciding what needs a person are first-class;
visualization is not. There is deliberately **no TUI board view** in this spec.

---

## 2. The premise

> A board is a UI affordance. What actually exists is a set of formations tied to each other,
> each with its own task and instructions.

Everything below follows from taking that literally.

- A **stage** is a triple: `(roster, task template, requirements)`.
- A **card** is a token that flows through stages, accumulating typed fields.
- A **board** is a linear rendering of what `depends_on` already makes a graph.
- **Kanban is a skin.** Nothing in the runtime needs it.

The consequences are load-bearing throughout this document:

- Stages are not special objects with behaviour. They are configuration.
- The runtime's job is scheduling, leasing, dispatch, and evidence — not domain logic.
- A non-coding pipeline is *only* a different stage list. If the runtime has to change to
  support one, the abstraction has failed. §10 makes that falsifiable.

---

## 3. A formation's declaration is a roster

> ⚠️ **Corrected 2026-09-03, verified against source.** This section was written from planning
> documents and read them as runtime fact. **Nothing in Murmur was renamed, because none of it
> existed:** the closed set of `runtime:` values is `tool | hook | driver | skill`, so
> `runtime: blueprint` never shipped; `roster` appears **zero times** in the codebase; and
> "capsule roster" was never a live roost listing — roost serves four routes (`POST /spawn`,
> `POST /register`, `POST /deregister`, `GET /status/{session_id}`), none of which lists anything,
> and it referees rather than running anything (§4).
>
> **This settles vocabulary for unbuilt work**, which is cheaper than settling it later. Read every
> "is renamed" as "will be called", and see ADR 0011.

**A roster is the declaration file for a formation** — what a manifest is to a capsule, a roster is
to a formation. It names the formation's **members**, designates the entry member, and declares how
they are instantiated together. The planned artifact type is `runtime: roster`.

**"Blueprint" is retired, not renamed.** It was a word from a discarded plan; nothing in Murmur ever
carried it. Write "roster", never "roster (was: blueprint)" — the parenthetical keeps alive a term
the codebase never knew.

The rename is motivated, not cosmetic: a roster is literally a list of who is on the team, which
is precisely what the artifact declares. It also resolves cleanly against the live/static
distinction the domain already depends on:

| Term | Layer | Meaning |
|---|---|---|
| **Roster** | Declaration | The versioned artifact naming a formation's members. Static. |
| **Formation** | Runtime | The group of literal running capsules under one `formation_id`. Live. |
| **Members** | Runtime | The individual capsules within a live formation. |

### 3.1 The collision this resolves

"Capsule roster" was already in use for a **planned** mur-roost listing of running capsules per
`formation_id` — `.nexus/roadmap/capsule-roster.md` and card `21cc5a1a`. Keeping both meanings would
have made "roster" mean the static spec *and* the live listing — the exact conflation the
blueprint/formation boundary exists to prevent.

**Resolution:** that planned lookup is named the **formation members endpoint** (informally,
"member lookup"). It answers *who is alive right now in formation X, and at what URL* — a runtime
question. It never returns a roster. `roster` is exclusively the declaration.

**The collision was between two planning documents, not between a name and a shipped concept**
(verified 2026-09-03). Both sides of it are unbuilt: the artifact type and the endpoint. That makes
this a cheap naming decision rather than a migration — and it means the endpoint's *design* is a
separate and harder problem, since roost's `RegisterRequest` is `{session_id, name, version}` with
no address field and so could not answer the question even if a route existed to ask it.

Every affected file is enumerated in §12.

### 3.2 The simplification the rename buys

Every stage binds to a **roster** — including a stage that runs one capsule, which binds a
single-member roster. This dissolves a distinction that existed only because the two things had
different names.

**Executor types collapse from three to two:**

| Before | After |
|---|---|
| `capsule` — a single capsule by manifest | *(gone — a single-member roster)* |
| `formation` — a formation by blueprint | **`roster`** — a formation by roster reference |
| `script` | **`script`** |

Two direct consequences for existing docs:

- `CONTEXT.md`'s "Transit v1.0.0 scope note" — *blueprint support in stage slots deferred to
  v1.1+; in v1.0.0 only a single capsule manifest may be assigned* — **is dissolved, not
  deferred.** There is no longer a second kind of thing to defer. A single-capsule stage and a
  multi-capsule stage differ only in the contents of the roster the stage points at.
- The "Formation executor" item in `units-of-work-nexus/parked.md` is **unparked by
  construction** — it is no longer a separate executor to build.

This inverts a sequencing assumption: `phase-13`'s gate note says *"Transit v1 uses no
formations, so nothing in the later Murmur milestone is required to reach this gate."* That is no
longer true if stages are rosters from the start. See §11.3 for how the dependency is bounded so
this does not simply push Transit behind all of Murmur's spawn work.

### 3.3 Single-member rosters are not a special case

A single-member roster must be a real roster, resolved and launched by the same code path as a
multi-member one, with the same `formation_id`, the same event shape, and the same member
lookup. If the runtime has a fast path that skips roster resolution when there is one member,
the abstraction will rot — the multi-member path will be the untested one, which is exactly
backwards from where the complexity lives.

On today's mur a single capsule launches by the single-capsule path, not as a one-member
`roster.yaml` (ADR 0017 c).

---

## 4. Architecture

**Three deployables, four concerns.**

| Component | Role | Cardinality |
|---|---|---|
| **`nexus`** (CLI) | Client. Chat REPL + `nexus transit` subcommands. Speaks HTTP to the board service and A2A directly (or via mur-roost) to capsules. | Many |
| **Transit daemon** | Worker. Claims cards, provisions workspaces, launches formations, reports results. Installed on every machine that executes work. | One per VM |
| **Board service** | Coordinator. Owns board state and the event log. Owns the lease file and the content store. The **only** interface to board state. | One per board |

The fourth concern is the **event log** — not a deployable, but a first-class part of the board
service's contract (§8). It is what makes notification, mobile push, GUI live-update, and audit
one mechanism instead of four.

```
      ┌──────────┐   ┌──────────┐   ┌──────────┐
      │  nexus   │   │ Nexus GUI│   │  mobile  │        clients
      │  (CLI)   │   │ (Transit │   │          │
      └────┬─────┘   │   Mode)  │   └────┬─────┘
           │         └────┬─────┘        │
           │  HTTP + event stream        │
           └──────────────┼──────────────┘
                          ▼
                 ┌──────────────────┐
                 │  board service   │  ← owns the lease file and the content store, emits event log
                 │   (one/board)    │
                 └────────┬─────────┘
                          │ claim / report (HTTP)
        ┌─────────────────┼──────────────────┐
        ▼                 ▼                  ▼
  ┌───────────┐     ┌───────────┐     ┌───────────┐
  │  transit  │     │  transit  │     │  transit  │   workers (one per VM)
  │  daemon   │     │  daemon   │     │  daemon   │   ← these launch formations
  └─────┬─────┘     └─────┬─────┘     └─────┬─────┘
        │ launches        │                 │
        ▼                 ▼                 ▼
   formation         formation         formation
        ▲
        └── mur-roost approves/refuses spawn requests; it launches nothing
```

**Roost referees, it does not run anything** (`mur-roost/src/lib.rs:7`). It approves or refuses a
spawn request and hands back an approval; the requester's own runtime launches. So the **transit
daemon is the launcher** in every deployment. Roost matters for sub-capsule spawning within a
formation, for the depth and concurrency bounds it seals into approvals, and — once built — for
attach transport. It is not in the launch path of the formation itself.

Clients attach to running capsules **directly or through mur-roost** — that path is unchanged
from `nexus-cli-spec.md` and does not pass through the board service. The board service tells a
client *which* formation a card is running as. Each member's running record names the member
(murmur `0ab18b0a`), and the SDK lists running formations (`b803ce47`) and their entry member
(`852d43e5`), which resolves that to live capsule URLs with no mur-roost lookup (§9.3). The board
service is never in the data path of a capsule stream.

### 4.1 The rule that makes mobile possible

**The client never speaks SQL.**

Every read and write of board state goes through the board service's HTTP API. No client holds
database credentials; no client reads `.nexus/` directly. This is the single constraint that
makes a phone client possible at all, and it must hold from the first commit — a CLI that reads
files directly "for now, locally" produces two divergent implementations, and the local one is
the one that will rot.

### 4.2 Local and cloud are the same code path

| | Board service | Storage | Clients |
|---|---|---|---|
| **Local** | Auto-started on `127.0.0.1`, lifetime tied to the project | A stock-SQLite lease file and the doltlite content store (ADR 0017 e) in `.nexus/transit/board/` | `nexus` on the same machine |
| **Transit Cloud** | Hosted by Murmur Nexus | Not yet designed | `nexus`, GUI, mobile — authenticated |

Same binary, same API, same schema, same migrations. Local mode is not a simplified mode; it is
the same service with one client, no auth boundary crossed, and storage embedded rather than
remote. How a board gets to the cloud is **not settled** (§5.5, defect 6): there are three SQL
dialects in play — local SQLite, cloud Postgres (doltgres) and the MySQL this spec was first
written in — and the lease SQL alone already differs between them in time functions,
`RETURNING` against `ROW_COUNT()`, and `STRICT`. Cloud is out of scope for now.

A `transit daemon` serves one project's board (`--project`); a daemon serving boards in both
modes at once is not designed.

---

## 5. Storage

### 5.1 Why Dolt specifically

> **Status (2026-10-29, card 27e5641c):** board content lives in doltlite, `@dolthub/doltlite`
> 0.51.4, in `.nexus/transit/board/content.doltlite`; leases stay in stock SQLite (§5.2, D1). The
> board has a history: one doltlite commit per tick and one per command write (§5.2 "Board
> history"). The engine was taken up only after [doltlite-contract.md](doltlite-contract.md) found
> that 0.51.4 keeps every acknowledged write beside `dolt_add`, `dolt_commit` and `dolt_gc`, where
> 0.50.12 lost them (§5.5). The board is local and on one branch: no branch, merge or network
> access is built, and `dolt-branch` (§10.3) still has no supplier. Reading the history (`history`,
> `show --at`) is card 6a288b85's.

Transit needs the board to be **git-shaped** (diffable, branchable, reviewable, mergeable, part of
the project's history) *and* **queryable over a network** (multi-VM claims, indexed queries of what
needs a person, auth, mobile). Those are normally opposing choices: pick files and lose queries, or pick
a database and lose the git properties.

Dolt collapses the choice. It is a MySQL-compatible database whose storage is a versioned,
branchable, diffable repository. Concretely it gives Transit:

- **Board history for free.** `dolt_history_<table>` and `dolt_diff_<table>` mean "what happened
  to this card, and who changed it" is a query, not a feature to build.
- **A reviewable board.** A roadmap change can be a branch and a diff.
- **The `.nexus/` property preserved.** The board is still a directory in (or beside) the repo.
- **A real second implementation of "workspace"** (§10.3) — a Dolt branch is an isolated,
  provisionable, destroyable workspace for non-coding pipelines, which is what proves the
  workspace abstraction is not just git-worktrees wearing a hat.

### 5.2 What goes in the content store, what goes in the lease file — and what goes in neither

A board is **two files** (D1, defect 7), both owned by the board service and both behind its API
(§4.1):

**In the content store** (ADR 0017 e): cards, card field values, deliverables, reports, stage
notes, card dependencies, stage definitions and presets, card transitions, the event log, daemon
registrations. Nothing in it says a card is running (D2). It is `content.doltlite`, a doltlite
database (`@dolthub/doltlite` 0.51.4, the one runtime binding beside better-sqlite3), stamped
`application_id` NXTC and refused on open unless its first four bytes are `CTLD`. Every table in it
is content, so each commit stages all of it (`dolt_commit('-A', …)`); nothing is listed in
`dolt_ignore`.

**Board history.** Every change to content ends in a doltlite commit:

| Writer | When it commits | Message |
|---|---|---|
| `nexus transit tick`, `run`, `daemon` | once per tick and once per drain that changed content, after the notify pass | `tick (daemon dmn_…): card 3 advanced Design→Work; card 5 stalled` |
| every other command that writes (`mv`, `retry`, `park`, `import`, `event`, …) | in the same transaction as its write, as its last statement | `mv (alice via nexus transit mv): card 3 moved Inbox→Next` |
| a new board | once, when the file is made | `create (nexus transit): board brd_…, content schema v7` |

A message is `<action> (<actor>): ` and then one part per card, `card <n>` and what happened to it
(created, advanced, moved, stalled, …, with `<from>→<to>` on a move, `Stage.track` when a track is
set), at most 20 cards and then `and <k> more cards`. A write that changed nothing commits nothing.
The committer is the actor, with email `nexus-transit@localhost`. A command that lands while a
tick's writes are still uncommitted carries them in its commit, and its message says so in a
second paragraph. A busy board is retried under the busy policy (D4) and is never a lost write.

**Garbage collection.** `nexus transit daemon` runs `dolt_gc` when nothing is in flight, at most
once a day (the time is kept in `.nexus/transit/board/gc.json`), and prints
`gc: removed <n> chunks, kept <m>; content.doltlite <before> → <after> bytes in <ms> ms`. It never
waits for, or runs beside, another writer: when another process holds the board, it tries again at
the next idle pass.

**A board folder holding a `content.sqlite`** (the content file of a board from before board
history) opens like an empty one: nexus makes `content.doltlite` beside it and never reads or
changes `content.sqlite`. Its cards, reports, deliverables and events do not carry over; write each
card as a card file and `nexus transit import <dir>` to bring the cards across.

**In the lease file** (stock SQLite, WAL mode, D1 and D8): leases, and nothing else. Coordination
is physically separate from content, so no content operation can touch a lease and no lease write
can bloat or contend with content (§5.5).

**In neither:** capsule and formation *output artifacts*. Diffs, transcripts, generated files,
logs, and streamed content are large and change constantly. Cell-level versioning of
multi-megabyte blobs will bloat the repository and make clones progressively more painful —
losing exactly the git-shaped property that motivated choosing Dolt.

**Rule: board storage is the index, not the store.** Outputs are held by reference — a workspace
path, an object-store URI, a PR URL, a capsule workdir path. This is already the design intent in
`CONTEXT.md`: *"Formation outputs are expected to be references … not inline content payloads."*
This spec makes it a storage invariant rather than a convention.

Bounded exception: a short `result_summary` (text, capped) may be stored inline on the
transition row so that `nexus transit status` and `needs` can render something useful without
resolving references.

### 5.3 Schema sketch

Local storage is the SQLite family (doltlite for content, stock SQLite for leases), so the schema
is written as **STRICT SQLite** (D6, defect 2); every content migration runs unchanged on doltlite: explicit
types, integer epoch milliseconds for every time, `CHECK` lists in place of enumerated types, and
`STRICT` on every table. Without `STRICT`, SQLite accepts the first edition's MySQL types as
affinities and enforces nothing — in the 2026-10-05 storage spike a `BIGINT` column stored the
string `'not-a-number'`. Column names are unchanged from the first edition.

**The content store** (ADR 0017 e):

```sql
CREATE TABLE cards (
  card_id       TEXT PRIMARY KEY,       -- crd_ + UUID v7 (.simple())
  board_id      TEXT NOT NULL,
  number        INTEGER NOT NULL,       -- human-facing, per board, monotonic
  title         TEXT NOT NULL,
  stage         TEXT NOT NULL,
  status        TEXT CHECK (status IN ('idle','awaiting','stalled',
                                       'blocked','complete','parked')),
                                        -- no 'claimed' or 'running': a card is running while
                                        -- any of its lease rows is held and unexpired and its
                                        -- status is 'idle' (D2)
  position      INTEGER NOT NULL,       -- sparse (prototype) — one drag rewrites one row
  epic          TEXT,                   -- grouping key for epic_slots (prototype)
  legacy_id     TEXT,                   -- pre-migration v4 UUID, if imported
  created_at    INTEGER NOT NULL,       -- epoch ms, bound by the board service (D6)
  updated_at    INTEGER NOT NULL,       -- epoch ms
  UNIQUE (board_id, number)
) STRICT;
CREATE INDEX cards_by_stage ON cards (board_id, stage, position);
CREATE INDEX cards_by_epic  ON cards (board_id, epic);

CREATE TABLE card_fields (              -- AUTHORED only: facts about the card, not about a run
  card_id       TEXT NOT NULL,
  name          TEXT NOT NULL,
  type          TEXT NOT NULL,          -- text|url|file|number|date|select
  value         TEXT,
  PRIMARY KEY (card_id, name)
) STRICT;

CREATE TABLE deliverables (             -- PRODUCED: what stages made (ADR 0015)
  deliverable_id TEXT PRIMARY KEY,      -- UUID v7
  card_id        TEXT NOT NULL,
  name           TEXT NOT NULL,         -- the producer's own name for it
  kind           TEXT NOT NULL,         -- from the preset's declared vocabulary
  uri            TEXT NOT NULL,         -- BY REFERENCE — never an inline payload
  produced_by    TEXT NOT NULL,         -- the stage. Drives backward-move clearing
  report_id      TEXT NOT NULL,
  at             INTEGER NOT NULL,      -- epoch ms
  superseded_at  INTEGER,               -- epoch ms a routed backward move superseded it; null while current
  superseded_by  TEXT REFERENCES transitions (transition_id)  -- that move's transition
                 CHECK ((superseded_by IS NULL) = (superseded_at IS NULL))
) STRICT;
CREATE INDEX deliverables_by_kind     ON deliverables (card_id, kind);
CREATE INDEX deliverables_by_producer ON deliverables (card_id, produced_by);

CREATE TABLE reports (                  -- one per run, a formation's or a single capsule's (ADR 0015)
  report_id     TEXT PRIMARY KEY,       -- UUID v7
  card_id       TEXT NOT NULL,
  stage         TEXT NOT NULL,
  session_id    TEXT,                   -- ses_… of a single-capsule run (ADR 0017 d)
  formation_id  TEXT,                   -- frm_… printed by mur run --roster (ADR 0017 d)
  script_id     TEXT CHECK (script_id IS NULL OR script_id GLOB 'scr_*'),  -- scr_<pgid>_<token> of a script run
  outcome       TEXT CHECK (outcome IN ('success','rejected','blocked','failed')),
  summary       TEXT,                   -- the capsule's own words; becomes the stall reason
  extra         TEXT,                   -- manifest-declared fields Transit does not interpret
  at            INTEGER NOT NULL,       -- epoch ms
  track         TEXT,                   -- the track name the run was for; null for a stage without tracks
  visit         INTEGER CHECK (visit IS NULL OR visit >= 1),  -- the card's visit to stage; a fan-out join reads its tracks' latest per visit
  CHECK ((session_id IS NOT NULL) + (formation_id IS NOT NULL) + (script_id IS NOT NULL) = 1)  -- exactly one: every run has one id
) STRICT;
CREATE INDEX reports_by_stage ON reports (card_id, stage, report_id);

CREATE TABLE card_stage_notes (         -- from a report's notes_for — findings carry backwards
  card_id       TEXT NOT NULL,
  stage         TEXT NOT NULL,          -- the stage these notes are FOR
  origin_stage  TEXT NOT NULL,          -- the stage that wrote them
  body          TEXT NOT NULL,
  at            INTEGER NOT NULL,       -- epoch ms
  PRIMARY KEY (card_id, stage, origin_stage)
) STRICT;

CREATE TABLE card_deps (
  card_id       TEXT NOT NULL,
  depends_on    TEXT NOT NULL,
  PRIMARY KEY (card_id, depends_on)
) STRICT;

CREATE TABLE transitions (              -- append-only; the card's own history
  transition_id  TEXT PRIMARY KEY,      -- UUID v7 → sorts by time
  card_id        TEXT NOT NULL,
  from_stage     TEXT,
  from_track     TEXT,                  -- the card's track in from_stage; null for a stage without tracks
  to_stage       TEXT,
  to_track       TEXT,                  -- the track entered in to_stage
  outcome        TEXT CHECK (outcome IN ('advanced','stalled','reversed','skipped','manual','routed')),
  exit           TEXT CHECK (exit IS NULL OR exit IN ('to','return_to')),  -- how a routed move's on_outcome exit was written
  report_id      TEXT REFERENCES reports (report_id),  -- the report whose outcome made the move; null for a join's move
  session_id     TEXT,                  -- ses_… of a single-capsule run (ADR 0017 d)
  formation_id   TEXT,                  -- frm_… of a formation run (ADR 0017 d)
  script_id      TEXT CHECK (script_id IS NULL OR script_id GLOB 'scr_*'),  -- scr_… of a script run
  result_summary TEXT,
  actor          TEXT NOT NULL,         -- daemon id, or user identity for manual moves
  at             INTEGER NOT NULL,      -- epoch ms
  chosen_by      TEXT,                  -- a to_chosen move: the deliverable whose Track: line chose it (23ade1b4);
                                        -- no REFERENCES, so rerun, restart, mv and delete can still remove that row
  report_outcome TEXT CHECK (report_outcome IS NULL OR report_outcome IN ('success','rejected','blocked','failed')),  -- the run's outcome on an advanced or routed move the engine made, a join's included; null on every other move (content schema v12, "routed outcome")
  CHECK ((session_id IS NOT NULL) + (formation_id IS NOT NULL) + (script_id IS NOT NULL) <= 1)  -- a manual move has none
) STRICT;
-- Visits are never stored: a card's visits to a stage are its entries into it, counted from these rows
-- (any move that is not a stall and changes stage or track, and every routed move, a self-route included).
-- Rounds are never stored either: an exit's max_rounds count is its routed moves with its report_outcome, from its
-- owner, since the card's latest person move (manual, reversed, skipped) that landed at or before its target.

CREATE TABLE events (                   -- §8; the subscription surface
  event_id      TEXT PRIMARY KEY,       -- UUID v7 → sorts by time, doubles as cursor
  board_id      TEXT NOT NULL,
  card_id       TEXT,
  kind          TEXT NOT NULL,          -- execution event, or 'domain'
  name          TEXT,                   -- domain event name when kind='domain'
  payload       TEXT,
  needs_human   INTEGER NOT NULL DEFAULT 0 CHECK (needs_human IN (0,1)),
  at            INTEGER NOT NULL        -- epoch ms
) STRICT;
CREATE INDEX events_by_cursor      ON events (board_id, event_id);
CREATE INDEX events_by_needs_human ON events (board_id, needs_human, event_id);
```

**The lease file** (stock SQLite, WAL mode, header checked on open — D1, D8). It holds this one
table:

```sql
CREATE TABLE leases (           -- one permanent row per (card, track); never deleted (D5)
  card_id      TEXT NOT NULL,
  track        TEXT NOT NULL,   -- name-form address: '<stage>' or '<stage>.<track>' (ADR 0017 b)
  daemon_id    TEXT,            -- NULL = unclaimed (D5)
  fence        INTEGER NOT NULL DEFAULT 0,  -- +1 on every claim; never reset
  acquired_at  INTEGER,         -- epoch ms, bound by the board service (D6)
  expires_at   INTEGER,         -- epoch ms
  session_id   TEXT,            -- ses_… of a single-capsule run (ADR 0017 d)
  formation_id TEXT,            -- frm_… printed by mur run --roster (ADR 0017 d)
  capsules     INTEGER NOT NULL DEFAULT 0 CHECK (capsules >= 0),  -- reserved by the claim; 0 for a script
  script_id    TEXT CHECK (script_id IS NULL OR script_id GLOB 'scr_*'),  -- scr_… of a script run
  seized       INTEGER NOT NULL DEFAULT 0 CHECK (seized IN (0, 1)),  -- 1: a person's command took the key
  PRIMARY KEY (card_id, track),
  CHECK (session_id IS NULL OR formation_id IS NULL)
) STRICT;
```

> **As built (0f3a7491).** Lease migration 4, "seized leases", adds `seized`. The claim sets it 0
> and `seize` sets it 1; heartbeat, release, `recordRun` and expiry never write it, so a released
> row still says who held it last. Expiry reads it to tell a person's lease from a run's. Only the
> claim and `seize` advance `fence`.

> **As built (b9c5077b).** Content migration 6 and lease migration 3, both named "script runs",
> add `script_id`. `reports` is rebuilt for its new CHECK, and `deliverables` and `transitions`,
> which reference it, are rebuilt with it in one transaction; every index is re-created. A claim
> nulls all three run ids and `recordRun` writes all three, so a lease row names at most one run.

`daemon_id` is nullable because the claim's own predicate is `daemon_id IS NULL` (defect 1): the
first edition declared the column non-null, so a row could never be unclaimed, and the spike
confirmed it by execution — releasing the row failed the column's not-null constraint. NULL is
what "unclaimed" means. The fence is a column of the permanent row, so it survives every release
(D5).

**Identifier scheme.** `CONTEXT.md` mandates UUID v7 with typed prefixes for business
identifiers. Transit adds `crd_` (card), `brd_` (board), `evt_` (event), `dmn_` (daemon).
Using v7 for `event_id` means the event log is lexicographically time-ordered, so the id *is*
the subscription cursor — no separate sequence column.

**Migration note.** The existing card-file convention uses UUID v4 filenames,
which contradicts `CONTEXT.md`'s v7 rule. The import path (§5.4) assigns a `crd_` v7 id and
retains the original v4 as `legacy_id` so existing boards and cross-references survive.

### 5.4 TOML does not go away — it stops being the storage

Hand-writing card files to seed a board from a roadmap (as documented in the
`nexus-transit-create-card` skill) is a genuinely good workflow and must survive. It survives as
an **import format**, not as the storage layer.

**Paths.** Going forward, card files live at `.nexus/transit/cards/<card_id>.toml`, alongside
`.nexus/transit/preset.yaml` and the board's lease file and content store in `.nexus/transit/board/`
(their file names are the board service's to choose). `.nexus/transit/` splits in two. The
board's process is what a person writes and commits with the project: `preset.yaml` and any
flow files, `templates/`, `capsules/` (with the `murmur.lock` `mur` writes beside a
capsule's manifest on its first run), `cards/`, a script stage's own scripts, and the cards'
documents under `docs/`. The board's state is ignored: `board/` (content store and its lock,
lease file, driver lock, chat holds, gc stamp), the per-card script logs under
`scripts/crd_*/`, and the `murmur.nexus-launch.yaml`/`murmur.nexus-chat.yaml` manifests
and `*.nexus-model-*.yaml` copies nexus writes beside a capsule's own. Opening a board writes `.nexus/transit/.gitignore`
listing that state when nothing is at that path, and never rewrites it. Older boards
using the flat `.nexus/cards/<uuid>.toml` layout are read by the importer and migrated; that path
is legacy, not an alternative.

**A watcher, not just a command** *(bf — ADR 0014)*. Requiring an explicit `import` after every
batch is friction in the loop that matters most: an agent writing a roadmap's worth of
interdependent cards in one pass. So the card directory is **watched**, and changes are applied
live.

The watcher is **one-way, inbound only.** The board service never writes card files back — a card
advancing a stage does not rewrite its TOML. This is the load-bearing half: a bidirectional watcher
would re-trigger itself on every scheduler write, and telling "the scheduler did this" from "a human
did this" would need change-origin tracking on every field. One-way makes the loop impossible rather
than merely unlikely.

| Mode | Who watches | Why |
|---|---|---|
| Local | The board service, directly | It runs on the machine holding the repository |
| Cloud | The **transit daemon** on each VM, pushing over the API | A hosted board service has no repository to watch; the daemon already has the checkout |

Same importer, same validation, different transport. Import is an **upsert keyed on the declared
`id`**, so re-importing an unchanged file is a no-op and several VMs watching clones of one
repository is safe. A batch resolves `depends_on` across the whole batch before committing any of
it, so cards may reference cards that do not exist yet. **Unknown fields round-trip untouched.** A
card file disappearing **archives** the card — it does not delete board state, because the files are
a projection and an accidental `git clean` must not destroy a board.

```
nexus transit import cards/*.toml     # TOML → board service → content store
```

The board service owns the schema; TOML is a serialization of it. This keeps the "an agent can
seed a board by writing files" property without keeping two sources of truth.

### 5.5 Storage decisions D1–D8, and the evidence behind them

Answered 2026-10-05 by the storage spike that §13.1 asked for. The source is the handover written
that day (`handover-transit-storage-and-phase2.md`, §6–§9) and the spike report it cites
(`~/doltlite-spike/playground/REPORT.md`). **Every result below was observed on Linux x86_64,
Ubuntu 24.04, btrfs on NVMe**, against doltlite master `1817c97` (214 commits past release
`v0.50.12`, so unreleased code) and, where marked, on `v0.50.12` itself. doltlite is a fork of
SQLite with Dolt's prolly-tree storage under SQLite's B-tree interface: it speaks SQLite's dialect,
not MySQL's.

**The claim holds on the SQLite family.** 34 runs, 18,460 card-rounds, 449,440 claim attempts:
exactly one winner every round, fences monotonic. Positive control: the same harness with file
locking disabled reported 8 winners per round, so the green results came from a harness shown
able to go red. Why it holds: an `UPDATE` takes the write lock before it evaluates its `WHERE`, so
exactly one writer at a time evaluates the predicate against the latest committed state. **This is
a SQLite-family property and says nothing about Dolt or doltgres.**

**The versioned store loses acknowledged writes** when another connection runs `dolt_gc`,
`dolt_add` or `dolt_commit` on the same file:

| Build | Pattern | Result |
|---|---|---|
| `v0.50.12` | `dolt_commit('-Am')` | lost 221 of 343 acked writes in 8 s |
| master `1817c97` | `dolt_gc` | lost writes in 3 of 3 runs |
| master `1817c97` | commits at a realistic density, 20 minutes | lost 4 acked writes |

The controls passed: content writes alone, with no version-control calls, and leases in an
attached stock-SQLite file (18 of 18). **Root cause NOT ESTABLISHED** — reproduced and bounded,
not diagnosed. The symptom is the dangerous kind: a lost increment rewinds the fence, which fails
*open* — the staleness check that rejects a partitioned daemon's late report (§6.2) stops working.

**Versioning leases is incoherent anyway**, bug or no bug:

- 918,000 `dolt_history_leases` rows after 3,060 commits, which nobody will ever diff.
- About 0.5 GB/day of new chunks at one lease write per second, reclaimable only by the GC that
  is itself the unsafe operation.
- Version-control operations become lease operations: `dolt_reset('--hard')` released a live
  lease, and `dolt_reset('--hard','HEAD~1')` rewound a fence from 6 to 5.
- Contention: with leases in the content file, 90 lease ops in 30 s with a p99 of about 13 s;
  with leases split out, 6,551 ops with a p99 of 39 ms.

**Re-tested 2026-10-29** by [doltlite-contract.md](doltlite-contract.md): `@dolthub/doltlite`
0.51.4 kept every acknowledged write beside `dolt_add`, `dolt_commit` and `dolt_gc`, in threads and
in processes (8 of 8 clean), while 0.50.12, the control, lost writes (6 of 6 red). Its verdict,
"27e5641c may proceed on @dolthub/doltlite 0.51.4", is why board content is on doltlite. The root
cause of the 0.50.12 loss is still not established: 0.51.4 is shown not to lose, not shown why.

**NOT ESTABLISHED:**

- macOS — every result is Linux x86_64 on btrfs. Do not write "claims serialise" without "on Linux".
- The loss rate under a real Transit workload.
- doltlite's licence — an operator question, not an engineering one.

**The decisions:**

- **D1 — Leases move out of the versioned store**, into a separate **stock-SQLite file in WAL
  mode**. Content is in doltlite, as the handover's D1 had it (ADR 0017 e). Leases stay on
  better-sqlite3 even so: doltlite turns a missing or empty path into a doltlite file (the D8
  trap), its reading of stock files is observed, not contracted, and the lease race tests are
  better-sqlite3's.
- **D2 — "Running" is not stored in board content. It is derived from the lease table:** a card is
  running while any of its lease rows is held and unexpired and its stored status is `idle`
  (0f3a7491). Claims are made only on idle cards, and every holder ends by writing a non-idle
  status, a move, or idle in place, so a live lease on a non-idle card is a leftover: a holder whose
  release never came (a driver killed between its stall and its release, or a person's command that
  died), not a run. `retry` and `park` take a leftover over, and admission's own claim guard still
  counts every live lease. An atomic commit across two files is
  refused, so a stored status would be a second transaction — measured at 145 lease/card
  disagreements across 300 crashes, against 0 for the single-file shape. Deriving removes the
  thing that could disagree instead of adding a reconciler for it. So `cards.status` loses
  `claimed` and `running` (§5.3).
- **D3 — The board service is the single writer of board content.** Within a process, one writer
  queue per content file runs one write at a time; across processes, the file's write lock
  serialises them (`BEGIN IMMEDIATE`), and busy is retried (D4). A command's doltlite commit is the
  last statement of its write, so no writer can slip in between a write and its commit.
- **D4 — A busy commit is retried.** In the spike runs 1–12 % of commit attempts failed busy.
  "Busy" from SQLite means "not done, retry"; it never loses a write.
- **D5 — `daemon_id` is nullable, with one permanent lease row per key.** Release is an `UPDATE`
  that sets `daemon_id` to NULL, never a `DELETE`. Measured: with delete-on-release, 800 rounds
  each had one winner, and the winner's fence was 1 every time, because deleting the row deletes
  the fence. The key is (card, track), per ADR 0017 b.
- **D6 — STRICT tables, explicit types, integer epoch milliseconds.** `now` is bound by the board
  service and never read from the database clock: one clock, testable, and no text comparison in
  `expires_at < now`.
- **D7 — Slice 4a.3 is "implement the split", not "validate the assumption".**
- **D8 — The lease file is created explicitly as stock SQLite, and its `SQLite format 3\0` header
  is checked on open.** A file that lacks it is refused. The trap that found this: under doltlite,
  `ATTACH` of a missing or empty path creates a doltlite file, and `doltlite_engine()` reports only
  the main database, so it cannot vouch for an attached one.

**Defects in this spec's first edition, fixed in this edition** (handover §8):

1. A `daemon_id` declared non-null contradicted the claim's `daemon_id IS NULL`. Fixed in §5.3 (D5).
2. The MySQL DDL is replaced by STRICT SQLite DDL. Fixed in §5.3 (D6).
3. Losers' behaviour was unspecified. Stated in §6.2.
4. Admission would be two transactions — one in each file. Moot under D2: nothing in content says
   "running", so there is no second write to order.
5. The heartbeat SQL was unspecified. Stated in §6.2.
6. §4.2's "moving a board to the cloud is a `dolt push` and a config change, not a rewrite" is not
   settled: three dialects (local SQLite, cloud Postgres/doltgres, MySQL), and the lease SQL
   already differs between them. Cloud is out of scope. Fixed in §4.2.
7. Leases are not versioned with board content. The coordination/content split is physical: two
   files (§5.2, §6.1).

---

## 6. Leasing: the multi-VM correctness core

Two daemons must never execute the same card. This is the single hardest correctness property
in the system and the place where Dolt's unusual nature is most likely to bite.

### 6.1 Leases must not use Dolt's branch model

The tempting design — each VM works on its own Dolt branch and merges — is **wrong here**, and
wrong in a specific, dangerous way: a double-claim would not surface as a rejected write. It
would surface as a *merge conflict after both daemons had already run the card*, with two
formations having done real, external, possibly irreversible work. That is the worst available
failure mode for a mutual-exclusion primitive.

**Leases live on a single branch, under real transactions.** Branching is for board *content*
(roadmap edits, reviewable board changes), never for execution coordination.

**Leases are now not versioned at all** (defect 7). They live in their own stock-SQLite file, apart
from board content (§5.2). The 2026-10-05 spike measured what versioning them costs even on a
single branch — unbounded history, chunk growth, and `dolt_reset` releasing a live lease and
rewinding a fence (§5.5) — so the split is right even against a fixed engine.

### 6.2 The claim

The board service runs the claim against the lease file (§5.3), with `now` bound by the service
(D6). The first statement creates the key's permanent row on its first claim and does nothing
after; the second is the claim:

```sql
INSERT INTO leases (card_id, track) VALUES (?card, ?track) ON CONFLICT DO NOTHING;
UPDATE leases
   SET daemon_id = ?daemon, fence = fence + 1,
       acquired_at = ?now, expires_at = ?now + ?ttl_ms,
       session_id = NULL, formation_id = NULL
 WHERE card_id = ?card AND track = ?track
   AND (daemon_id IS NULL OR expires_at < ?now)
RETURNING fence;
```

A returned row means claimed, and carries the new fence. No row means not claimed. The claim is
issued **by the board service**, not by the daemon — daemons call `POST /cards/{id}/claim` and
never touch SQL (§4.1), which also means the isolation guarantee is enforced in one place.

**Losers' contract** (defect 3). With a conditional `UPDATE` and a busy timeout, a loser gets
`changes = 0` — no `RETURNING` row — and never an error. With `busy_timeout=0`, or a read-then-write
transaction, a loser gets `SQLITE_BUSY` (5) or `SQLITE_BUSY_SNAPSHOT` (517). The board service reads
both as **"not claimed, retry"**, never as an error that loses the card.

**Heartbeat** (defect 5):

```sql
UPDATE leases SET expires_at = ?now + ?ttl
 WHERE card_id = ? AND track = ? AND daemon_id = ? AND fence = ?;
```

`changes()` = 1 means the holder still holds the lease; 0 means it has lost it.

**Release** is an `UPDATE`, never a `DELETE` (D5), guarded the same way so a fenced-out holder
cannot release its successor's lease:

```sql
UPDATE leases SET daemon_id = NULL, expires_at = NULL
 WHERE card_id = ? AND track = ? AND daemon_id = ? AND fence = ?;
```

**Recording the run's id** once the launch returns it is `UPDATE leases SET session_id = ?` (or
`formation_id = ?`) `WHERE card_id = ? AND track = ? AND fence = ?` — the single capsule's session id
or the formation id `mur run --roster` printed (§7 step 7, ADR 0017 d).

- **Heartbeat.** The daemon extends `expires_at` while the formation runs. Lease TTL should be
  comfortably longer than a heartbeat interval and shorter than a plausible stage runtime.
- **Fencing.** Every report carries the `fence` value from the claim. The board service rejects a
  report whose fence is stale — this is what protects against a partitioned daemon that lost its
  lease, kept running, and comes back to write a result.
- **Expiry ≠ kill.** A daemon that loses its lease due to a network partition may still have a
  live formation. Its results will be fenced out, but the formation is still consuming resources
  and may still be mutating a shared workspace. §6.3 is why this is survivable.

### 6.3 Idempotency is a stage-authoring requirement

Because leases can expire under partition, a stage may be executed more than once for the same
card. The runtime cannot prevent this without distributed consensus, which is not worth buying.
Instead the contract is explicit:

> **A stage's apply must be safe to run twice for the same card.**

The runtime helps by making it possible: the card's workspace handle is derived deterministically
from `(card_id, stage)`, so a re-run addresses the same workspace rather than a fresh one, and a
stage that finds its own prior output can short-circuit. Stages that touch external systems
(opening a PR, sending a message, charging something) must key those operations on `card_id` and
stage. This is documented in the preset spec as an authoring rule, and it is the honest cost of
distribution.

---

## 7. The tick

The scheduling primitive is a single idempotent pass. Not a daemon loop, not a stream — a
function that can be called by a loop, a cron, a CI job, or a human.

**One tick, in order:**

1. **Reap.** Poll formations this daemon launched. For each finished one: validate the fence, read
   the entry member's **task report** (§7A.1), attach its deliverables and stage notes, run any
   **post-conditions** (§7A.2), append a transition and events, release the lease.

   > **As built (31051a0f).** The report is read by the session id the driver launched (a single
   > capsule's, or the formation's entry member's), from the store `mur run --explain-scope --json`
   > names for the manifest or installed capsule, or, for a formation, for its entry member's
   > capsule and version, with the roster's directory as project directory (5379450a), located at
   > dispatch and recorded on `card-claimed` as `report: { sessionId, stateDir, problem }`. A
   > concluded report decides. Without one, the exit code decides, unless the stage sets
   > `require_report`, in which case the run is `failed`. A file the SDK refuses is always
   > `failed`. Post-conditions run on any `success` and can only turn it into `failed`. The full
   > table is in the preset spec, "Run Integrity: As built".
2. **Expire.** (Board service side.) Leases past `expires_at` are released, and each card on the
   board gets a `lease-expired` event. Expiry restores; it never resets: it never sets a card
   `idle`, so it never clears a needs-a-person item.

   > **As built (0f3a7491).** The event carries `effect`. `stalled`: a run's lease (not seized)
   > lapsed while its card was idle, unarchived, in the lease's stage, so its run never reported an
   > end; the card is stalled in place with a `stalled` transition and a `card-stalled` raise whose
   > payload has `cause: "lease-expired"`, and nothing reruns it. `freed`: the card was idle (a
   > person's lease, or idle in another stage) and is free to claim. `kept`: the card keeps its
   > non-idle status, or is archived. `gone`: the card is not on the board (no event). The tick
   > prints `expired before its run ended; the card is stalled and needs a person`, `expired; the
   > card is idle again`, `expired; the card stays <status>` or `expired; the card is not on the
   > board`. Reconcile likewise stalls only a card still idle in the lease's stage; any other card
   > is left as it was, its lease released, and the tick prints `reconciled … released: <reason>`.

   > **As built (670afa88): release.** After settling confirmations and promoting, and before it
   > selects, every tick (dispatching or not) runs a release pass when a stage of the preset sets
   > `release_workspace` (`true` or `{ keep_branch: source }`). For each card not archived in such a stage, with no live lease, no
   > run of this driver in flight, no live chat hold and no open `workspace-kept` item, it takes the
   > card's chat hold and asks each of the preset's workspace providers to tear down the card's
   > workspace through its own `teardown`. A removal writes `workspace-released` and prints
   > `released   card <n>  <stage>  workspace <path> removed` (with `keep_branch`, followed by
   > `; work kept on <ref> at <first 12 of the commit> in <source checkout>`); the budget is recounted, so a card
   > waiting on it can be claimed in this tick. A refusal, or a teardown that throws, keeps the
   > workspace, raises `needs_human` with `workspace-kept` (unless the card has left the stage), and
   > prints `kept       card <n>  <stage>  workspace <path> kept: <provider message>`. The card is
   > not tried again until a person runs `nexus transit resolve <card>`. Both kinds count as
   > activity for `nexus transit run`, and both appear in its closing line (`quiet`, or `stopped`
   > when it was stopped) when non-zero.
3. **Select.** Ask the board service for eligible cards, applying the **ordered admission rules**
   (§7C).
4. **Claim.** Attempt the atomic claim (§6.2) on selected cards, respecting the project and machine
   `max_concurrent_capsules` ceilings (§7C.1). Lost races are simply skipped — another daemon has it.
5. **Pre-flight.** Run the stage's declared probes (§7A.5). A failure stalls the card immediately
   with the probe's reason, before anything is launched.

   > **As built (31051a0f).** It runs after the claim and before provisioning. Each probe is tried
   > up to 3 times, 2 s apart, and its result holds for the rest of the tick, so every card claimed
   > at a failing stage stalls with the same reason:
   > `preflight <probe> failed after 3 attempts: <reason>`. The targets are fixed:
   >
   > - `network`: `github.com:443`;
   > - `registry`: `https://github.com/murmur-nexus/murmur-artifacts`;
   > - `credentials`: the manifest's driver credential.
6. **Provision.** Ask the stage's workspace provider for a workspace handle for `(card_id, stage)`.
7. **Dispatch.** Resolve the stage's roster or capsule, compose the **briefing** (§7B.1), and
   **launch the run itself** per ADR 0017 d — obtaining a spawn approval from mur-roost first where
   the roster's members declare `capabilities.spawn.allow`. A single-capsule stage launches as
   `mur run --manifest|--capsule --workdir <workspace> --context <id> --deadline <s>`; a
   multi-member stage as `mur run --roster --workdir <workspace> --context <id> --deadline <s> --task <briefing>`. The launch records on
   the lease (§6.2) either the single capsule's session id (`ses_…`) or the formation id that
   `mur run --roster` mints — `frm_` followed by 32 lowercase hex digits — and prints on its
   formation line.

   **A team's lead in the card's workspace (ADR 0022).** From mur 0.18.0, `mur run --roster` passes
   `--workdir` and `--context` to the entry member only: the lead works in the card's workspace
   under the card's conversation, and each peer in its own directory under
   `~/.murmur/formations/<frm_id>/<member>/` (murmur `docs/content/reference/roster.md`, "Member
   directories"). The mur check refuses a mur whose `mur run --roster` lacks either flag before
   anything is dispatched.

   > **Roost referees; it does not run anything** (`mur-roost/src/lib.rs:7`, verified 2026-09-03).
   > It approves or refuses a spawn request and returns an approval carrying name, version, sha256,
   > depth and expiry — **the requesting side's own runtime does the launching.** So the daemon is
   > the launcher in every deployment; what changes across deployments is whether an approval is
   > needed first, not who starts the process. Earlier editions of this spec said "launch the
   > formation via mur-roost", which described a process manager roost is not.

   > **As built (b9c5077b): a script stage.** A stage whose own executor is a script composes no
   > briefing and locates no report store. Its claim reserves 0 capsules. After provisioning, the
   > driver runs `apply` as `/bin/sh -c` in its own process group, in the workspace (or the project
   > directory), with the card's variables, bounded by `timeout_secs`. Stdout and stderr go to
   > `.nexus/transit/scripts/<card id>/<sha8(address)>-<fence>.log`. The run id is
   > `scr_<pgid>_<sha8(start token)>`, recorded on the lease like a session id. The driver then
   > writes `script-started` and `card-claimed` (with `scriptId` and `output`, and no `report`). At
   > the reap, exit 0 is `success` and anything else `failed`, then post-conditions run against the
   > card's deliverables. The `ended` line says `script; exit code decides`. On restart, reconcile ends every inherited script's group before it stalls the card:
   > `the transit driver restarted while script <id> was in flight (fence <n>); it was not resumed: <stop line>`.

   > **As built (ee90cf0b): a script track.** A `type: script` executor on a branch or fan-out
   > track runs exactly as a stage's own script does, under the track's lease (`Stage.track`), in
   > the track's workspace, with `track=<track name>` added to its environment. Its output file is
   > `scriptOutputPath(project, card, "Stage.track", fence)`, and its summary names the address:
   > `the apply script of "Spread.lint" exited 0; …`. On a fan-out its outcome is the track's
   > result and the join reads it like any capsule track's; on a branch, success follows
   > `advance_on` and anything else stalls the card on that track.
8. **Route.** Apply the report's outcome through the stage's `on_outcome`. On `success`:
   `advance_on: executor_success` moves to the next stage, `external_confirmation` sets `awaiting`
   and waits for its `confirmed_by` event, `manual` stays put. Any other outcome routes per
   `on_outcome`, defaulting to `stalled` with `needs_human` and the report's `summary` as the reason.

   > **As built (31051a0f).** The outcome routed is the verdict's, after post-conditions. The report's
   > deliverables are attached from the run's address (`Stage` or `Stage.track`), and its
   > `notes_for` become stage notes from that address. A `success` first clears the notes its
   > address wrote before. So after a `return_to` the earlier stage's next briefing carries the
   > findings in `{{notes}}`, until the stage that wrote them passes the card. The `ended` line
   > says what decided the outcome, with one of:
   >
   > - `reported <outcome>`;
   > - `no report; exit code decides`;
   > - `no report; require_report: failed`;
   > - `report refused: failed`;
   > - `script; exit code decides` (b9c5077b).

**Composition:**

```
nexus transit tick                  # one pass, exit
nexus transit run                   # tick until quiescent, stream to terminal
nexus transit daemon [--boards …]   # the same loop, supervised, long-lived
```

`tick` being the primitive rather than the daemon is what makes Transit runnable from CI and a
git hook, and testable without a supervisor. The daemon is a convenience wrapper, not the
architecture.

> **Stopping a driver.** The first Ctrl+C (or SIGTERM) to `tick`, `run` or `daemon` stops
> dispatching. With no run in flight it prints `stopped: no runs were in flight` on stderr and exits
> 0. With runs in flight it prints
> `stopping: waiting for <n> run(s): card <n> at <address>, … (Ctrl-C again to leave them running)`
> on stderr, one `card <n> at <address>` per run ordered by card number then address (a fan-out card
> appears once per track in flight), and waits for them to end and be routed. A signal that lands
> while a pass is launching lets that launch finish; the driver then prints the waiting line naming
> it. A second Ctrl+C exits 130 and leaves the runs running; the next driver's reconcile stops them
> and stalls their cards. A stopped `run` or `daemon` closes on stdout with
> `stopped    <n> dispatched, <n> advanced, <n> completed, <n> stalled since it started`, followed
> before `since it started` by any other non-zero kind the `quiet` line shows: the totals since the
> command started. `tick`, and a `run` that reached quiet, close with `quiet      …`.

**Local single-daemon note.** With one daemon the leases table is degenerate but still used —
there is no separate uncontended path, for the same reason single-member rosters get no fast
path (§3.3).

**Restart is reconciliation, not resumption.** A daemon that comes back after a crash or a restart
must reconcile what was in flight — those cards surface as stalled with an explanation rather than
appearing to run forever. This is the single-machine case of §6.2's lease expiry, and it needs
saying because a daemon that optimistically resumes its own prior work is the natural
implementation and the wrong one.

> Reconcile stops each run its daemon id's leases recorded before it stalls the card: a capsule
> through the session stop `nexus transit stop` uses, a team through `mur stop <frm_id>`, a script
> by ending its process group. The reason says whether transit stopped the run, found it already
> ended, or could not stop it; the run is never relaunched or resumed.

---

## 7A. Run integrity — ask the capsule, don't infer

The scheduler's worst failure mode is **advancing a card whose run was not actually good.**
The prototype established that exit 0 does not mean success, and two of its mechanisms were adopted
wholesale in the first pass over it. Both are now superseded (ADR 0015), for one reason: they
**inferred a capsule's conclusion from the outside instead of asking it.**

Transit has something the prototype did not — a formation with an **entry member**, by definition the
capsule that produces the formation's output. Asking it what happened is available to us.

### 7A.1 The task report

The entry member files a structured report before it exits, via a generic Murmur tool artifact
(`murmur-tool-report`) whose **shape is declared in the capsule's own `murmur.yaml`** — the same
pattern as the `nexus:` section: the manifest says what the capsule emits, the tool validates
against that declaration, and a consumer reads the manifest to know what to expect.

```
outcome       success | rejected | blocked | failed
summary       the capsule's own words — becomes the status line and the stall reason
deliverables  [{ name, kind, uri }]  — open list, by reference (§7A.3)
notes_for     [{ stage, body }]      — findings addressed to a stage (§7B.2)
```

The tool is **not Transit-specific.** "What did this capsule conclude" is a question Fleet, CI, a
parent capsule, or a human reading `mur trace` may equally ask. Transit is its first consumer, not
its owner.

**Outcome is four values and the runtime never interprets them beyond routing:**

```yaml
on_outcome:
  rejected: { return_to: Work }     # send it back, carrying notes
  blocked:  { stall: true }
```

Unconfigured, `success` follows the stage's `advance_on` and everything else stalls with
`needs_human`, showing the report's `summary` — **the capsule's own explanation, not a status
code.** Whoever wrote the summary already said the useful thing.

This is what replaces the verdict, and it removes the reviewer assumption entirely: no stage type,
no nominated field, no value matching. Five judging stages configure five `on_outcome` blocks; a
board with no notion of judgement configures none.

**A missing report is a signal.** `require_report: true` makes a formation that exits without filing
one `failed`, whatever its exit code. Without it, a missing report falls back to the exit code — so
capsules that do not declare the tool still work, and adoption is incremental.

### 7A.2 Post-conditions — the demoted output contract

A stage may declare checks run *after* a successful report:

```yaml
post_conditions:
  - { deliverable_kind: specification, non_empty: true, sections: [Scope, Deliverables] }
```

These are no longer the definition of success. They are a guard against a capsule that reports
`success` having produced nothing — which is exactly the empty-template failure the prototype found,
so they stay. Making them *primary* is the mistake ADR 0015 corrects.

### 7A.3 Deliverables replace produced fields

A card carries two structurally different things:

| | Written by | Backward move |
|---|---|---|
| **Authored fields** | Whoever authored the card — title, labels, `epic`, source document | Preserved: facts about the card |
| **Deliverables** | A stage, via its report — `{ name, kind, uri, produced_by }` | Cleared: claims about a run |

The prototype's *"run claims do not survive a backward move; card facts do"* now falls out of the
model rather than being a rule to enforce separately.

Deliverables are **held by reference** — a workspace path, an object URI, an external URL. A slice
document, a rendered video in S3, a dataset, and a pull request URL are all the same shape.

**Kinds are a project-declared vocabulary.** Free-text names are too loose to gate on; a
preset-declared typed field schema is the rigidity ADR 0015 removes. The middle is declared
categories, with stages declaring `produces` and `requires` in terms of them:

```yaml
- name: Work
  requires: [specification]
  produces: [implementation-record]
```

**This buys an end-to-end preset check**: at import, every stage's `requires` must be satisfied by
some earlier stage's `produces`, so a preset whose stage 4 needs a specification nothing produces is
rejected then, not discovered by a stalled card three weeks later. That check is the main reason the
vocabulary exists.

The accepted cost: a deliverable's *payload* is unvalidated. The kind says what category of thing
you are getting, not that its contents are well formed. `post_conditions` cover what is worth
checking; the rest is the price of not having a fixed schema.

### 7A.4 Progress is declared, never inferred

`report.progress({ note })` is optional, repeatable, and cheap.

Liveness **cannot** be derived from stream activity, token counts, or tool-call frequency, because
the prototype established that a stuck agent produces all of those: *"an agent stuck waiting on
something keeps producing output and never looks idle."* It has to be asserted — and a stuck capsule
does not assert it.

This turns "silent for 12 minutes" into "running 14m, last progress 20s ago: running integration
tests" — the difference between a card worth investigating and one worth leaving alone.

### 7A.5 Pre-flight checks

Probes for common failure causes — no network, missing credentials, an unreachable registry — run
before dispatch, with a retry. Changes what `status` says from "stalled after 300s" to "no network".

### 7A.6 Timeout is wall-clock, not idle

`executor.timeout_secs` is measured end to end, deliberately — **not** from the last sign of
activity, for §7A.4's reason. It is the backstop beneath progress reporting, not a substitute for
it. Recorded because the reasoning is what stops this being "improved" later.

---

## 7B. The feedback loop *(prototype)*

A pipeline is a chain of documents. These are the mechanisms that make the chain compose rather
than merely sequence — asserted in §2, unspecified until now.

### 7B.1 The briefing — one task, composed, not a prepared prompt

The prototype's Design stage writes Work's literal prompt and attaches it as a prompt-link, which Work
runs verbatim instead of its own template. The first pass over the prototype adopted that.
**It does not generalise**, for a reason that only shows up once stages are user-defined: Design can write Work's prompt because
the prototype's pipeline is fixed and Design knows what follows it. In a user-defined pipeline a stage
does not know what comes next, and should not have to.

So the stage's template is a **briefing**, not an instruction. It composes, per run:

| Placeholder | Content |
|---|---|
| `{{card}}` | Title, authored fields, `epic`, dependencies |
| `{{deliverables}}` | Everything produced so far — filterable, e.g. `{{deliverables.specification}}` |
| `{{stage_intent}}` | What this stage is for, in the preset author's words |
| `{{notes}}` | Findings carried back from a later stage (§7B.2) |
| `{{workspace}}` | The provisioned handle |

The entry member receives **one task** built from this and decomposes it itself — which is the whole
point of a formation having a lead. The briefing says *"here is the card and the work so far, you
are at this stage with this intent"*; it does not say *"do these six things"*.

A deliverable of `kind: brief` written by an earlier stage is surfaced prominently in
`{{deliverables}}`, so the prototype's pattern still works where a preset author wants it — but it
**augments** the briefing rather than replacing it. That is the principle kept and the mechanism
dropped.

### 7B.2 Findings carry backwards

A report's `notes_for` entries are written to `card_stage_notes` against `(card, target stage)` and
**appear as `{{notes}}` in that stage's next briefing**. A capsule addresses them explicitly — it
names the stage its findings are for — which is what makes this work without the runtime knowing
which stage judges which.

When `on_outcome` routes a card back (`return_to`), it arrives at a stage that already holds the
notes explaining why.

Without this, a card bounced from Review back to Work re-reads the original brief, produces
materially the same implementation, and bounces again — a loop that looks like the system working.
This is the hardest-won item in the prototype's spec and the one least likely to be derived from
first principles.

Notes are cleared when the card passes the stage that produced them.

### 7B.3 Templates are required; there is no fallback prompt

A roster stage must declare a briefing template. A stage without one **fails preset validation** —
it does not run something generic. Silently running boilerplate produces a plausible-looking bad
result; an actionable error does not.

Murmur ships a **default briefing template** that composes the placeholders above with a
preset-supplied `stage_intent`, so declaring one is usually a matter of writing the intent rather
than authoring a document. That keeps the rule strict without making every stage a writing exercise
— which was the practical objection to a no-fallback rule.

---

## 7C. Admission: ordered rules, one reason *(prototype)*

> Every admission rule is a **restriction** — none ever grants what another denied — so a card
> reports the single most fundamental reason it is waiting, and the user always has one thing to
> act on.

That invariant is what makes "report the first failing rule" correct rather than arbitrary. For a
CLI whose product is `status`, it is worth more than any individual rule: a card reporting seven
reasons it is waiting is a card nobody acts on.

**Applied in this order:**

| # | Rule | Waits until |
|---|---|---|
| 1 | **Requires** | the card holds a current deliverable of every kind in the stage's `requires` |
| 2 | **Required fields** | every field in the stage's `requires_fields` has a value |
| 3 | **Dependencies** | every `depends_on` card has cleared this stage; into a waiting stage (`deps_must_reach_terminal`), entry is not checked and the card waits in the stage, at dispatch, until each has reached a terminal stage or is archived |
| 4 | **Epic slots** | the card's `epic` group has room in this stage *or any later one* |
| 5 | **Touch lock** | no unfinished card in this stage or a later one inside the preset's `touch_lock` span declares a path overlapping the card's (`touch-lock`, aa055b4d) |
| 6 | **Stage slots** | the destination stage is below its residency cap |
| 7 | **Workspace budget** | the stage's workspace provider is below its budget |
| 8 | **Capacity** | the stage is under `concurrency` (cards), and the project and machine are under `max_concurrent_capsules` (§7C.1) |

**A card's own inputs come first.** A card without its inputs cannot run, whatever else is true, so
no other wait is worth reporting before it: freeing a slot or finishing a dependency would only
reveal that the card still cannot start. Kinds come before fields because a missing document needs
an earlier stage to run, while a missing field needs only an edit.

**Stage slots are not run concurrency.** `concurrency` caps how many cards may *run*; `stage_slots`
caps how many may *sit* in a stage in any state. With concurrency alone a hundred cards pile into
Review and the board tells you nothing useful; with a residency cap the queue forms upstream, where
it is visible as pressure on the actual bottleneck. Cards already present are never evicted by
lowering the cap, and a manual move always overrides it.

**Epic slots serialise related work.** The cap counts cards sharing an `epic` in this stage *or any
later one*. The "or later" is the whole trick — a same-stage-only cap is satisfied the moment the
predecessor advances one stage, which is not what serialising means. Ordered so that **whoever is
furthest along never waits on anyone**, which is what lets the group always make progress and makes
deadlock impossible.

**Workspace budget belongs to the provider, not the stage.** A workspace outlives the stage that
created it, so no per-stage limit can bound its resource use. The budget is declared on the provider
and enforced at the stage that *provisions* — the first stage using that provider for a given card —
not at every stage that uses the workspace.

Waits are shown on the card with a plain-language summary, the cards holding it up, and what will
release it.

> **As built (d1a3016d).** Requires and required fields apply at `enter` and at `dispatch`, to
> automatic moves (advance, forward exits, promotion, settle) and to a person's (`mv`) alike; a
> person's move waives only stage slots. "Current" means every deliverable
> on the card: `rerun`, `restart` and a backward `mv` remove the reversed stages' deliverables, and a
> routed backward move (`return_to`) keeps them. A field is empty when it has no value or only
> whitespace. A requires wait names the missing kinds and the earlier stages that produce them:
> `requires: Work requires a deliverable kind the card does not hold: "specification"; released
> when a run of Design attaches one`. A required-fields wait names the empty fields:
> `requires-fields: Check requires a field that is empty on the card: "commit_type"; released when
> it is set on the card`. Neither raises a `needs_human` item.

> **As built (909d273d): waiting stages.** A stage with `deps_must_reach_terminal: true` is a
> waiting stage. The dependencies rule does not apply at `enter` into it, so a person's `mv`, a
> run's advance or forward exit (`to`, `to_chosen`) and the promotion of a card waiting `complete`
> before it all move the card in. There it is `idle`, and at `dispatch` the rule still holds it until
> every dependency is finished (at a terminal stage, or archived): `dependencies: 3 of 3
> dependencies have not reached a terminal stage (deps_must_reach_terminal); held by #2 …; released
> when each reaches a terminal stage or is archived`. The next tick after the last one finishes
> dispatches it. A stage without the flag is unchanged: each dependency must have cleared it, at
> both points, for automatic and manual moves. Epic slots (at both points) and stage slots (at
> `enter`) never count a card that depends on the requesting card, directly or transitively
> (`dependentsOf`, cycle-safe): a dependent waiting in a stage must never hold the slot its own
> dependency needs, or under `epic_slots: 1` the two would deadlock. The guard only stops counting;
> it never admits what another rule refuses. `nexus transit status` lists every idle card the next
> dispatch would hold on dependencies under `waiting on dependencies`, immediately before `waiting
> on capacity`, one `#<n> "<title>" (<stage>): <wait>` line each; `status --json` carries them as
> `waitingOnDependencies` (`{ card, track, reason, rule, summary, release, heldBy }`), before
> `waitingOnCapacity`. Both sections come from one read of the admission facts.

> **As built (aa055b4d): the touch lock.** A card declares the repository paths it expects to
> change: its `touches` column (content migration 13, `"card touches"`), set by `nexus transit
> touches <card> (<path>... | --file <path> | --clear)` or by a stage's `touches_from` key. An entry
> is a path from the repository root that covers itself and everything beneath it; globs (`*`, `?`,
> `[`) are refused. Entry `a` overlaps entry `b` when `a === b`, `b` starts with `a/`, or `a` starts
> with `b/`, case-sensitively. The preset's top-level `touch_lock: { from, until? }` names the span:
> every stage from `from` up to, not including, `until` (to the end without `until`). The rule
> `touch-lock` is rule 5 of 8, after `epic-slots` and before `stage-slots`; a card held by both
> reports the epic wait. It applies at both points and to a person's move (`mv` is refused with
> `card <n> cannot enter <Stage>: touch-lock: …`). It holds a declared card entering or dispatched in
> a stage of the span while another unfinished card, not one of its dependents (`dependentsOf`),
> in that stage or a later one inside the span declares an overlapping path. At `dispatch` an idle,
> unclaimed card queued behind in the same stage does not count, so the card furthest along never
> waits. The wait reads `touch-lock: the card's paths overlap <n> card(s) holding the touch lock
> (<from> to <until>|<from> onward): "<path>", … (at most 5, and N more); held by …; released when each
> reaches <until> or a terminal stage, is archived, or moves back before <from>` (without `until`,
> `<until> or ` is dropped), and carries `paths`. A card with no declaration, and every board whose
> preset has no `touch_lock`, is decided exactly as before. `nexus transit status` lists every card
> the next tick would hold on it under `waiting on locks`, between `waiting on dependencies` and
> `waiting on capacity`: idle cards as `#<n> "<title>" (<stage>): <wait>`, and complete cards waiting
> to be promoted as `#<n> "<title>" (<from>, to enter <to>): <wait>`; `status --json` carries them as
> `waitingOnLocks` (`{ card, track, point, to, reason, rule, summary, release, paths, heldBy }`),
> after `waitingOnDependencies`. Limits: like `epic_slots`, the rule is checked from facts read just
> before a move and not again inside the move's write, so two drivers on two hosts promoting
> overlapping cards at the same instant can both be admitted; one driver promotes one card at a time
> from fresh facts, so waiting cards are released one at a time. A declaration set once a card is
> already inside the span takes effect from its next admission, and two cards both already past
> `from` never wait for each other (`touches` prints a note). A stalled or parked holder keeps its
> lock. A backward move, `rerun` and `retry` keep a declaration; re-running the declaring
> stage replaces it.
> As built (62fa7abc): the lock starts at the first span stage whose `skip_if` does not hold for
> the card, so a card skipping every span stage neither holds nor waits, and one skipping the first
> stage(s) enters them freely and waits at, and holds from, its first stage that runs (preset spec,
> "The touch lock (as built, aa055b4d)").

### 7C.1 Capacity is counted in capsules (ADR 0016)

The prototype counts **cards**, and is right to: it runs one agent per card, so counting cards and
counting agents are the same thing there. Transit runs a **formation** per card, and a formation has
one member or twenty. Three stages at `concurrency: 1` may be running three capsules or thirty, and
no card-based ceiling can tell the difference. **The limit that protects the machine must count the
thing that consumes the machine.**

| Ceiling | Unit | Owner | Purpose |
|---|---|---|---|
| Stage `concurrency` | **Cards** | Preset | Pipeline shape — how much work is in flight at this step |
| Project `max_concurrent_capsules` | **Capsules** | Preset / project config | What this board may consume |
| Machine `max_concurrent_capsules` | **Capsules** | Daemon config | Self-protection across every project on the box |

Stage `concurrency` stays in cards deliberately: it expresses *pipeline* intent ("only two
implementations in flight"), which is a statement about work, not resources. Several Transit
projects share one machine — unlike the prototype, which has one board open at a time — so the project
and machine ceilings are different questions with different owners.

**Admission reserves the roster's declared member count**, which is the best estimate available
before the formation exists.

**A dynamic roster can exceed it, so the real ceiling is enforced at approval:** mur-roost
**refuses to approve** a spawn that would breach the budget, returning an error the requesting
capsule can handle. Roost does not stop a process — it withholds the approval the requester's own
runtime needs before launching.

**Refuse, do not queue** — queueing looks kinder and deadlocks. An entry capsule holding the last
slot, blocked on a child that cannot start because the entry capsule holds the last slot, is a cycle
nothing can break, because the resource is held by the thing waiting for it. Refusal keeps the
failure local, and a capsule receiving one has a good move available: report `blocked` (§7A.1),
which stalls the card with "could not spawn: machine at capacity" — a reason a human can act on.

Because admission already reserved the declared members, a formation never *starts* unless its
declared size fits. Only growth beyond the declaration can be refused, so a well-declared roster
never sees a refusal at all.

> ✅ **Corrected 2026-09-03.** This argument did not need making; it needed citing. **Roost already
> refuses rather than queueing** — 403 `BoundRefusal::ConcurrencyReached` (`mur-roost/src/lib.rs:439-448`)
> — and seals `max_depth` into every approval, decrementing per level.
>
> **What is missing is scope, not enforcement.** `--max-concurrent` caps children *per parent
> session* (`lib.rs:99-101`), so twenty sibling formations, each inside its own ceiling, can still
> exhaust the box. The machine-wide ceiling this section assumes does not exist. Carded `1d92c4b7`
> (depends on `c30f9b45`, the same roost handlers).

---

## 8. The event log and notification

### 8.1 Event-sourced from the first commit

Every card transition, execution outcome, and domain signal appends a row to `events`. This is
not an audit feature bolted on later — it is the mechanism from which every outward-facing
behaviour is derived:

| Surface | Implementation |
|---|---|
| `nexus transit status` | Query events with `needs_human = TRUE`, unresolved |
| A watch stream (designed, not built) | Long-poll / SSE from an `event_id` cursor |
| Desktop notification | The preset's `notify:` command (preset spec "Notify"), run by `nexus transit tick\|run\|daemon` from the same event log |
| Mobile push | Transit Cloud subscribing to the same stream, fanning out to devices |
| GUI live board | Same stream, rendered spatially |
| Audit / "what happened" | `SELECT … WHERE card_id = ?` |

Retrofitting an event log after the fact is expensive and always produces gaps. Starting with one
costs a table and a discipline.

### 8.2 `needs_human` is a first-class flag

Because status is the product, "a human is required" is not something a client derives by
inspecting statuses. It is a boolean on the event, set by the board service when a card stalls,
when a stage with `advance_on: manual` completes and awaits approval, when a dependency deadlocks,
or when a lease is abandoned repeatedly. Clients subscribe to `needs_human = TRUE`; the phone
does not have to understand Transit's status model to be useful.

**`awaiting` is not `needs_human`.** A card in `awaiting` — a stage with
`advance_on: external_confirmation` that has run and is waiting for its `confirmed_by` event
(§7, ADR 0013) — is working as designed. Nothing is wrong and no human action is available, so it
must not raise the flag. It becomes `needs_human` only if the stage declares a
`confirmation_timeout` and that elapses, at which point the reason is "no `pr-merged` in 7 days",
which is genuinely actionable.

### 8.3 Canonical events are execution-only

`CONTEXT.md`'s canonical event table currently contains `pr-merged`, `coverage-updated`, and
`ci-result` — three coding-domain events in the runtime's core vocabulary. Those are removed from
the canonical set and re-expressed as **domain events**: opaque `kind = 'domain'` rows with a
`name` and a `payload` that the runtime routes without interpreting.

The board stores a closed vocabulary. `src/transit/board/events.ts` holds the one list, and the
board service refuses any kind that is not on it before a row is written:

| Group | Kinds | Stored |
|---|---|---|
| Execution | `formation-start`, `formation-stop`, `capsule-starting`, `capsule-spawned`, `capsule-done`, `script-started`, `script-done`, `error`, `card-created`, `card-claimed`, `card-reported`, `card-advanced`, `card-awaiting`, `card-stalled`, `card-reversed`, `lease-expired` | Yes |
| Transit's own | `card-updated`, `card-archived`, `card-completed`, `card-held`, `card-routed`, `card-joined`, `card-waiting`, `needs-human-resolved`, `needs-human-cleared`, `card-notified`, `workspace-released`, `workspace-kept`, `workspace-entered` | Yes |
| Domain | `domain`, with a `name` matching `^[a-z][a-z0-9-]*$` and an opaque `payload` | Yes |
| Stream frames | `connection-ack`, `state-snapshot` | Never: they describe the stream, not the board |

A capsule or team run carries two launch marks and an end mark (73adcfe4):

| Kind | Payload | Written |
|---|---|---|
| `capsule-starting` | `{ track, fence, visit, manifest }` for a capsule by manifest, `{ …, capsule, version }` for an installed one, `{ …, roster, members }` for a team | Under the run's fence, just before Transit spawns `mur run`. Its `at` is the starting mark. Nothing is spawned unless it was written. |
| `capsule-spawned`, `formation-start` | their keys, then `startedAt`, `readyAt`, `launchMs` | In the claim's transaction, next to `card-claimed`; the row's own `at` is when the claim was recorded. |
| `capsule-done`, `formation-stop`, `script-done` | their keys, then `endedAt` | When the run's result is written. |

A move a `to_chosen` exit made (23ade1b4) is told apart in its events, never in the `exit` column,
which still holds only `to` or `return_to` (the move records `to` and `chosen_by`):

| Kind | Payload for a chosen move |
|---|---|
| `card-routed` | `{ from, to, exit: "to_chosen", direction, chosenBy: { deliverableId, name, kind, uri }, … }`; after an admission wait also `afterWaiting: true` |
| `card-waiting` | a chosen forward move admission refused: `{ from, to, rule, reason, exit: "to_chosen", direction, chosenBy, … }`; promotion later moves the card to `to` with the same `chosenBy`, without reading the file again |

`nexus transit logs`, `show`'s recent events and the tick's own output name the deliverable that
chose: `chosen by <kind> "<name>"` (`to Build.standard (to_chosen, forward) · chosen by plan "plan"`
in a tick).

`startedAt` is read just before the SDK spawn call whose result became the run (for an installed
capsule mur refuses `--deadline` for, the second call's). `readyAt` is read when that call
resolved: mur's readiness line plus one `mur ps --json` containment read, before the briefing is
sent, so a single capsule's `readyAt` comes before its first model request. A team's task goes in
at spawn, so its entry member may start before `readyAt`. `launchMs` is `readyAt - startedAt`;
both stamps are epoch ms from the driver's one clock. `endedAt` is when the launched process
exited. A script run has no `capsule-starting` and no launch stamps. Events written before
73adcfe4 have none of these keys.

A script run (b9c5077b) has its own start and end, next to a capsule's and a team's:

| Kind | Payload |
|---|---|
| `script-started` | `{ track, fence, scriptId, pid, output, cwd }` |
| `script-done` | `{ track, fence, scriptId, exitCode, signal, stoppedByTransit }` |

Its `card-claimed` carries `{ track, fence, visit, daemonId, scriptId, taskId: null, deadlineSecs,
deadlineEnforcedBy: "transit", workspace, output }` and no `report`. `lease-expired` carries
`scriptId` next to `sessionId` and `formationId`.

`lease-expired` is `{ track, fence, daemonId, sessionId, formationId, scriptId, expiresAt,
expiredAt, seized, effect }`, `effect` one of `stalled`, `freed`, `kept` (0f3a7491). An event
written before 0f3a7491 has neither `seized` nor `effect`.

`card-notified` records one run of the preset's `notify:` command for a card, whatever its result:
`{ state, key, reason, ok, exitCode, signal, timedOut, firstError }`, with `needs_human` false.

The release pass (§7, 670afa88) writes one of two per workspace it tears down or is refused:

| Kind | `needs_human` | Payload |
|---|---|---|
| `workspace-released` | false | `{ stage, path, kind, provisionedBy, provisionedAt, detail, kept, actor }`: the stage the card was in, the removed path, the provider kind, the provisioning stage and time and the provider's detail as described just before teardown (for `git-clone`: `branch`, `baseCommit`, `head`, …), and what teardown kept (`git-worktree` branches). `keptBranch?` `{ ref, commit, repo }`, only at a `keep_branch` stage: the full ref the card's branch was fetched into, its full commit and the source checkout's real path; the card's next clone starts from it until `card-restarted` |
| `workspace-kept` | true | `{ stage, path, kind, refusal, message, paths, actor }`: `refusal` is the provider's reason (`dirty`, `unpushed`, `untrusted`, `foreign`, `locked`, or `keep-branch` when `keep_branch` could not keep the card's branch in the source checkout) or `error` when teardown threw; `message` is the provider's words, verbatim. The reason is `card <n>'s <kind> workspace <path> was kept when it entered <stage>: <message>. Once that is dealt with, run nexus transit resolve <n>; the next pass tears it down again.` |

A visit's first dispatch into a `git-clone` or `git-worktree` workspace writes `workspace-entered`
(`needs_human` false) after the workspace is provisioned and before anything is launched, once per
stage, visit and workspace path: `{ stage, track, visit, workspace, kind, commit, dirty, dirtyPaths,
untrusted, snapshot, snapshotRef, snapshotError }`. `commit` is HEAD's full object name; `dirty` the number of changed and untracked paths
(ignored files left out), or null when the trust check refused and `git status` was not run;
`dirtyPaths` at most the first 20, sorted; `untrusted` the trust check's refusal or null;
`snapshot` and `snapshotRef` the saved working tree and index of a dirty entry (a commit whose
parents are HEAD and the index's commit, held by
`refs/worktree/transit/entry/<cardId>/<visit>/<address>/<snapshot>`), else null; `snapshotError`
why a dirty entry could not be saved, else null. An event without a `snapshot` key predates
saving. The
earliest such event for the card's stage, visit and workspace (across a fan-out stage's tracks) is
where `rerun` resets the workspace for the visit it undoes. A backward `mv` to T resets each git
workspace to the earliest such event, for that path, of a stage after T on a visit begun since the
card's latest entry into a stage after T from one not after it (visits compared by number); a run
claimed there since then with no earlier entry refuses the move. `logs` prints
`workspace-entered  <track> · visit <n> · <12 hex> · <kind> <path>[ · <n> uncommitted path(s)[, saved as <12 hex> | , not saved: <why>] | · uncommitted paths not read]`.

The log is append-only: SQLite refuses to update or delete an event row. An event that raises
`needs_human` names a card and carries a reason a person can read. The open items are a projection
of the log: a raise opens or refreshes its card's item, and `needs-human-resolved` (a person) or
`needs-human-cleared` (the board service, when the card's stage or status changes or it is
archived) closes it.

**Domain events:** anything a capsule wants to report that the runtime does not need to
understand — `pr-merged`, `ci-result`, `coverage-updated`, `render-complete`, `dataset-published`.
Presets may declare which domain event names set `needs_human`. A stage with
`advance_on: external_confirmation` names one as its `confirmed_by` (ADR 0013) — the runtime waits
for an event *called* `pr-merged` without knowing what a pull request is.

The reasoning is §10's.

---

## 9. Command surface

One binary. `nexus` is the chat REPL that exists today; `nexus transit` is the board. They are
not separate CLIs, and `murmur`/`mur` remains the runtime CLI beneath both.

```
nexus                                  # chat REPL over one capsule (existing prototype)
nexus --host <url> --attach            # attach to a running capsule (nexus-cli-spec.md §2)

nexus transit status                   # ONLY what needs a human, then what waits on a person, then what is running. The primary read.
nexus transit ls [--stage X] [--all]   # one line per card
nexus transit show <card>              # fields, deliverables, deps, stage, last report, recent events
nexus transit deliverables <card> [--kind K] [--all]  # what stages produced, by producer, with local paths; --all adds superseded ones
nexus transit logs <card> [-f] [--limit n] [--json]  # the card's event log; -f follows it; --json prints each event whole
nexus transit logs <card> --output [-f] [--limit n]  # the card's latest script output; -f follows a running apply
nexus transit history [<card>] [--limit n]   # the board's commits, or the card's, newest first
nexus transit show <card> --at <commit>  # the card as that commit held it, read only
nexus transit attach <card> [--member] [--track]  # watch a live capsule or member; s then y steers
nexus transit resume <card> [--track]  # replay + continue a stopped card's single-capsule session

nexus transit shell <card>             # a shell in the card's provisioned workspace

nexus transit mv <card> <stage>[.<track>] [--yes] [--dry-run]  # manual move; backward reverses
nexus transit retry <card> [--yes]     # continue the stopped session; rerun when it is gone
nexus transit rerun <card> [--yes]     # wipe this stage's work for this card and start clean
nexus transit park <card>              # nothing runs it until retry
nexus transit resolve <card> [--note T]  # clear needs_human without moving the card
nexus transit event <name> --card <card> [--note T]  # record a domain event; confirms an awaiting card, raises a listed name
nexus transit stop <card> [--yes]      # kill the in-flight run and everything it started
nexus transit restart <card> <stage> [--yes]  # send the card back to an earlier stage and start it over from there
nexus transit archive|delete <card> [--yes]  # both tear down in-flight state first

nexus transit tick|run|daemon
nexus transit import [<path>...]      # card files into the board
```

**`retry` continues; `rerun` starts over.** These are not two flavours of one command — they are two
mechanisms Transit already has, correctly named:

| | Meaning | Mechanism |
|---|---|---|
| **`retry`** | The formation stopped and the entry member exited, for whatever reason. **Continue it.** | The session persists, so this is `resume` (§9.2): replay the session's conversation and relaunch under it, continued as a new task |
| **`rerun`** | Wipe this stage's work for this card and start clean. | Discard the stage's deliverables and notes, reset the workspace, dispatch fresh |

Retry is the more valuable of the two precisely because it keeps context: a formation that died
mid-work does not have to rediscover what it had learned. Where the session is gone — expired,
compacted away, never persisted — `retry` degrades to `rerun` and says so rather than silently
doing something different.

An earlier draft had retry as "re-run as-is" and rerun as "clear output so the card can be edited",
which made them two spellings of the same dispatch. This split is the useful one.

**What "the session is gone" means, as built (fcbde9e4).** `retry` continues only a single
capsule's session: the next tick relaunches the stage under the card's own conversation id
(`transitContextId(boardId, cardId, address)`, one per card and address, ADR 0017 a), which mur
keeps across runs. It falls back to `rerun`, with
`warning: retry cannot continue card <n>: <why>. It reruns "<S>" from the start instead.`, when the
stage's last run was a team (`mur run --roster` takes neither `--context` nor `--resume`), when the
stage runs a script (which keeps no session), when none of the card's runs at the stage started a
session, when the session ran under a conversation other than the card's own (the one every card
at the address shared before card 39107e5a, which the run's `card-claimed` event records as its
`contextId`), when the stage's capsule manifest does not set `lifecycle.conversation: threaded`
(175b713a), or when mur answers that it has no such conversation (`SessionNotFoundError`). The
manifest is read before mur is asked: on `transport: process` mur saves nothing for such a capsule,
and on `http` it keeps a record the next run does not start from. A manifest whose setting nexus
cannot read leaves it to mur. `SessionNotFoundError` does not say that mur ever had the conversation,
so the reason lists what may have happened. Any other failure to ask mur refuses and changes nothing.

**The commands as built (fcbde9e4).** Every command takes `--project <dir>`; those that read the
preset take `--preset <file>`. A command that removes something prints exactly what it removes,
then asks `Proceed? [y/N]`; without a terminal it refuses unless given `--yes`. A backward move or
`restart` that would run the reverse script of a stage with `reverse_unattended: false` refuses without
a terminal, `--yes` or not, and ends with the command a person runs; a stage with no reverse script
is not locked. Exit codes: 0
done or nothing to do, 1 refused, declined or failed, 2 usage. Interventions take the card's lease
keys first (`BoardService.seize`, under a daemon id of their own), so a run in flight is fenced out
and nothing it returns is applied.

An intervention seizes the key of the card's current stage even when that stage runs nothing
(`work: none`, such as Inbox). The seize advances the key's fence whoever holds it, and that is
what keeps two interventions on one card at once from both applying: the later seize stales the
earlier one's token, and the earlier one's fenced write is refused. Release keeps the row (D5), so
the lease file holds a released row for every key an intervention took, not only one per run:
after `nexus transit mv 1 Run` from Inbox there is an `Inbox` row with no daemon and fence 1,
beside the `Run` row the run then takes.

| Command | What it writes | What `status` then shows |
|---|---|---|
| `ls`, `show`, `show --at`, `deliverables`, `logs`, `shell`, `history` | nothing | unchanged |
| `retry` | card `idle`; `card-retried` (or, when the session is gone, what `rerun` writes) | the card is gone from it |
| `rerun` | this stage's notes removed, and its deliverables and workspace changes: on a git workspace one visit's (the current visit when it dispatched, else the visit a backward `mv` just undid, else none), reset to the commit the card entered that visit at, keeping ignored files, then the uncommitted paths saved when it entered put back (refused when that commit is unknown, or the card entered with uncommitted paths that were not saved or are gone); on `tmpdir` or no workspace every deliverable of the stage; card `idle`; `card-rerun`, whose `removed.workspace` carries `resetTo` and `restored` (the snapshot put back, or null) | the card is gone from it |
| `stop` | its runs stopped; card `stalled`; `card-stopped`, raising | the card, `stopped by <who>: run <id> at <address> was ended…` |
| `park` | card `parked`; `card-parked` | the card is gone from it |
| `resolve` | `needs-human-resolved` | the card is gone from the needs-a-person blocks; a card it leaves `stalled` is listed under `resolved, waiting for a move` (d3b64aa6) |
| `archive` | its runs stopped; each workspace torn down through its provider, or kept with the provider's reason; card archived; `card-archived` (with `workspaces`) and `workspace-released` per removal | the card is gone from it |
| `delete` | its runs stopped, workspaces torn down; the card becomes a tombstone (its history stays); `card-deleted` | the card is gone from it, and from every read |
| `restart` | card moved back to the earlier stage, `idle`; the reverse scripts of the stages it passes run; their deliverables removed, notes kept; the target stage's git workspace reset to the current tip of `start_point`; a `manual` transition; `card-restarted` (with `reversed`, `addresses`, the new `base` and the `discarded` commits) | the card is gone from it |
| `mv` | card moved, `idle`; backward: reversed stages' deliverables removed, each git workspace reset to where the card first entered a stage after the target (refused as `rerun` refuses), `reversed` transition, `card-reversed` with `removed: { deliverables, workspaces }`; forward: `manual` transition, `card-moved` | the card is gone from it |

**`archive` gives the workspace back (a054c905).** `archive` reads `--preset` (default
`<project>/.nexus/transit/preset.yaml`; without one it tears nothing down and says so, and a preset
that does not load prints its issues as `warning:` lines). It seizes the card's stage keys, as
`delete` does, so no daemon dispatches the card while its workspace is torn down. It plans a
teardown of every workspace a provider of the preset holds a record of for the card, prints the plan
and asks (`--yes` without a terminal). After the stops, each goes through the provider's own
`teardown`, never a reset: a removed workspace frees its budget place and is recorded as a
`workspace-released` with `source: "archive"`; a refused one (uncommitted or unpushed work, or an
error) is kept, the output quotes the provider's reason, and the archive still goes through and
raises no person. `card-archived` carries `workspaces: { released: [{ path, kind }], kept: [{ path,
kind, refusal, message }] }`. A workspace an archived card still has counts against its provider's
budget, and the wait names the holder `(<stage>, archived)`. `archive` on an archived card that still
has a workspace retries the teardown (`card <n> is already archived`, then a line per workspace); with
none it prints `card <n> is already archived`.

**Board history, as built (6a288b85).** `history` and `show --at` read the doltlite commits
§4 promises (one per tick that changes content, one per command write) through `ContentReader`, and
never write or commit.

- **`history [<card>] [--limit <n>]`** prints one line per commit, newest first, in `dolt_log`'s
  own order: `<hash>  <YYYY-MM-DD HH:MM:SS> UTC  <author>  <message line 1>`, with further message
  lines indented 10 spaces. With a card, only the commits that changed a row of it, the one that
  created it included. When changes wait for a commit (a tick in progress), the first line is
  `uncommitted  changes not in any commit yet (a tick in progress commits them)`; `--limit` does
  not count it.
- **Commit ids.** doltlite prints and takes only full 40-hex hashes, so nexus prints the first 8
  digits and resolves any unique prefix of at least 4 hex digits (or the full hash) itself, against
  `dolt_log`. A person's ref never reaches doltlite.
- **`show <card> --at <commit>`** prints `show`'s layout as that commit held the card, headed by
  `as of <hash>` and `read only: running, workspace and admission are not kept in history`.
- A deleted card's `history` and `show --at` stay readable, by its number or its `crd_` id.

As built (ee90cf0b), a backward `mv` or `restart` over a stage with tracks plans one reverse per
track that produced output, in track order: `  run the reverse script of "Spread.lint" in <cwd>;
its output goes to <file>` for a script track, `  reverse "Spread.review": remove its run claims (a roster track gets no
reverse task in this build)` for a roster track. The `card-reversed` and `card-restarted` payloads
carry `reversed`, the reversed stage names once each in plan order, and `addresses`, every planned
reverse's address (the stage, or `Stage.track`) in plan order. Each `outputs` entry, and the
`card-stalled` payload of a failed reverse, names `address` beside `stage`, and the failure reason
names the address: `the reverse script of "Spread.lint" failed (exit 4): …; its output is in
<file>; card 1 was not moved`.

When a step cannot be completed (a run whose end cannot be confirmed, a failing reverse script, a
workspace that cannot be reset or removed), the card is left `stalled` with a reason saying what
was and was not done, and the command exits 1.

`logs` is the card's event log. A capsule's own output is not on the board; `attach` watches a live run.

> **As built (05d90b57).** Each event prints as one line in words,
> `<YYYY-MM-DD HH:MM:SS> UTC  <kind>[ <name>]  <detail>[  (needs a person)]`, the detail being the
> event's fields joined with ` · `, its reason when not already among them, and `  by <actor>` for an
> event a person or daemon made. Values are never cut: ids and paths print whole and a long line
> wraps in the terminal. A newline in board text prints as ` ↵ `. Each kind has its own formatter
> (`src/transit/intervene/eventLine.ts`); a kind with none, such as one a newer nexus wrote, prints
> its payload as `key value` pairs, never as JSON. `show`'s "recent events" use the same lines.
> `--json` prints each event as the stored record whole, one JSON object per line with the keys
> `eventId`, `boardId`, `cardId`, `kind`, `name`, `payload`, `needsHuman`, `reason` and `at` (epoch
> ms), with `--limit` and `-f` as in the text mode. `--json` with `--output` exits 2: the script
> output is not JSON.

`logs --output` prints the card's latest script output instead: the newest of its `apply` runs
(`script-started`) and the reverse scripts an intervention ran (`card-reversed`, `card-restarted`, or
the `card-stalled` of a failed reverse). A header goes to stderr, `card <n>  <address>  script <id>
<running|ended>  output <file>` for an `apply` run and `card <n>  reverse script of "<stage>"  ended
output <file>` for a reverse; stdout gets the file's lines, each cleaned of control characters, or
the last `--limit` of them. An `apply` run is running while no `script-done` names it and a live
lease of the card holds it. With `-f` on a running `apply` run it polls every second, printing each
complete new line, and stops when the run ends (printing `script <id> has ended` on stderr), the card
is deleted, or on Ctrl-C; on anything else it prints once. It exits 1 with `nexus transit logs: card
<n> has no script output: no script has run for it`, or `nexus transit logs: card <n>'s script output
<file> is gone`.

**`status`, as built (7596f9d6, 31051a0f, 3a1053d7, d3b64aa6).** It takes `--project <dir>` and
`--preset <file>`, resolved against the working directory (default
`<project>/.nexus/transit/preset.yaml`). It prints the needs-human blocks, or
`nothing needs a person`, then the `waiting on a person` section, then the
`resolved, waiting for a move` section, then `running`. A card is in at most one of the first
three.

The waiting section holds the cards no run will move and no needs_human item names. A candidate is
not archived, not running, has no open needs_human item, and is either `awaiting` or `idle` after a
run's own move (`advanced` or `routed`) into its stage; a card a person placed (import, `mv`,
`restart`, a reverse) is not one. With no candidate, the section is not printed and the preset is
never read. Otherwise the preset is loaded, which runs no `mur`, and
each candidate is one of three kinds:

| Kind | Card | Detail line |
|---|---|---|
| manual | `idle` at a stage that runs nothing, not the first stage and not terminal | `"<stage>" runs nothing and moves on by hand: nexus transit mv <n> <next>` |
| awaiting | `awaiting` at a stage with `advance_on: external_confirmation` | the confirming event arrived and the next tick moves it on; or it waits with no `confirmation_timeout`; or it waits with time left; or it timed out and the next tick stalls it |
| unconfirmable | `awaiting` at a stage that does not advance on `external_confirmation` in this preset, or that this preset lacks | `nothing confirms it: "<stage>" does not advance on external_confirmation in this preset; nexus transit mv <n> <next> moves it by hand`, with a literal `<stage>` for `<next>` when no stage follows |

Led by one blank line, the section prints `waiting on a person`, then per card, by `since` then
card number:

```
card <n>  <stage>  <status>  since <YYYY-MM-DD HH:MM> UTC  <title>
    <detail line>
```

It prints nothing when no candidate waits. When the preset is missing or does not load, the section
is the single line `waiting on a person: not computed: <why>`, where `<why>` is
`no preset at <file>; name one with --preset` or `the preset <file> did not load`, and `status`
still exits 0.

The resolved section (d3b64aa6, `src/transit/resolved.ts`) holds the cards whose needs-a-person item
was resolved while they were `stalled`: no tick runs a stalled card, and no item asks anyone about
it. A candidate is `stalled`, not archived, not running, and has no open needs_human item; a stalled
card always had an item, so its item was resolved. Its `since` is the `at` of its latest
`needs-human-resolved` event, else the card's `updatedAt`. Led by one blank line, the section prints
`resolved, waiting for a move`, then per card, by `since` then card number:

```
card <n>  <stage>  stalled  since <YYYY-MM-DD HH:MM> UTC  <title>
    nothing runs it until a person moves it on: nexus transit retry <n>, nexus transit mv <n> <next>, nexus transit park <n> or nexus transit restart <n> <stage>
```

The moves are joined `a, b, c or d` (`a, b or c` with three). `retry` is left out when the preset
lacks the card's stage or the stage runs nothing. `<next>` is the stage after the card's (the
next stage, on a branch stage's `default_track`), or a literal `<stage>` at the last stage, before a
branch stage with no `default_track`, at a stage the preset lacks, or with no preset. With no
candidate the section is not printed. The waiting and the resolved sections share one read of the
preset, made at most once per run and only when either has a candidate. A missing or broken preset
prints no `not computed` line for this section: its cards are listed with the preset-free moves (all
four, `<stage>`).

When any lease is live, `status` then prints one blank line, `running`, and one line per running
card, by card number then address:

```
card <n>  <address>  running <age since its claim>  <progress>
```

`<progress>` is the capsule's own assertion, read from its report file:

- `last progress <age> ago: <first line of the last note>`;
- `no progress reported`;
- `reported <outcome> <age> ago`;
- `progress not readable: <why>`;
- `script <scr_…>, output in <file>`, for a script run (b9c5077b), which reports no progress.

Ages read `<s>s`, `<m>m`, `<h>h<mm>m` or `<d>d<h>h`. Nothing is inferred from output or tokens, and
no run is ended for lack of progress. `status` runs no `mur`, and loads the preset at most once, only
when a card could be waiting on a person or is resolved and still stalled.

**`show`, `attach` and `resume`, as built (32b58d52, 4a.8).** All three take one `<card>` (a `crd_`
id, a number or a legacy id) and `--project <dir>`, and open the board without creating it.

- **`show <card>`** prints the card's header and its run block. The rest of `show` belongs to
  fcbde9e4. It needs no terminal and no preset. `mur` is asked only for live runs, and for a stopped
  team that mur may still list. A `mur` that cannot list still prints the board's part, and exits 0.

  ```
  card <n>  <title>
  stage    <stage> · <status>[ · running]
  chosen   <address> by <kind> "<name>" · from <address> · <YYYY-MM-DD HH:MM> UTC
  run      <address> · session <ses_…> · <state>         a live single capsule
  run      <address> · session <ses_…> · stopped (nexus transit resume <n>)
  run      <address> · team <frm_…> · <live summary>     then one line per member, the lead first,
                                                          marked (lead); then ended members; then a note
  run      <address> · team <frm_…> · not running on this machine
  run      <address> · starting: its run has not launched yet
  run      none at <stage>
  ```

  With a preset whose exits set `max_rounds` (bf138f4f), `show` prints a `rounds` line right after
  the `stage` line, one entry per capped exit on the board, in preset stage order, a stage's own
  exits before its tracks' own, each as `<owner> <outcome>: <used> of <max_rounds>`, where `used` is
  the rounds that exit has used on this card's current trip:

  ```
  rounds   Review rejected: 2 of 3 · Verify rejected: 0 of 2
  ```

  `show --json` carries the same counts as its `rounds` key, placed after `visit` and before `chosen`: one
  `{exit, outcome, to, used, maxRounds}` per capped exit, in the same order, where `exit` is the
  owner (the stage, or `Stage.track` for a track's own exit) and `to` the exit's target address. It
  is `[]` without a preset and under `--at`.

  A board with no capped exit, `show` without a preset, and `show --at` print no `rounds` line. A
  card a round cap stalled has its `max_rounds: …` reason in its `needs a person` lines, and
  `status` lists it under needs a person with that reason.

  The `chosen` line (23ade1b4) is printed, right after the `stage` line and any `rounds` line, when the card's latest
  entry into its stage (its latest transition into the stage that is not a stall) was a `to_chosen`
  move: where it went, the kind and name of the deliverable whose `Track:` line chose it, where it
  came from and when, for example `chosen   Build.standard by plan "plan" · from Triage ·
  2026-11-06 14:02 UTC`. When that deliverable's row has since been removed (a rerun, restart or mv),
  it reads `chosen   <address> by deliverable <dlv_…> (removed) · from <address> · <when>`. A manual
  move into the stage after the chosen one drops the line. `show --at` prints it as the commit held
  it; a commit from before the `chosen_by` column has none. `show --json` carries it as `chosen`:
  `{ to, from, at, deliverableId, kind, name, removed }`, or null (`kind` and `name` are null when
  `removed` is true).

  A card that is resolved and still stalled (as `status`'s resolved section defines it) gets, as
  line 4 right after the `id` line (one line later for each `rounds` or `chosen` line), where a card with an open item has its `needs a person` lines,
  `resolved <YYYY-MM-DD HH:MM> UTC; nothing runs it until a person moves it on: <moves>`, with the
  same moves as `status` (d3b64aa6). `show --at` never prints it.

  Between the `needs a person` lines and the run block, after the `waiting` line when there is
  one, `show` prints the card's workspace (670afa88). With a preset, the first of its providers
  that holds a record for the card (or finds something foreign at its path) gives
  `workspace <path> · present|missing|foreign`; otherwise the card's latest `workspace-released`
  event gives `workspace released <YYYY-MM-DD HH:MM> UTC · was <path>`, followed by
  ` · work kept on <ref> at <first 12 of the commit> in <repo>` when the event carries `keptBranch`
  (1bb37af1). Without a preset, only the event is read. A provider that cannot describe the workspace gives no line.

- **`attach <card> [--member <name>] [--track <name>]`** opens Track A's watch view
  (`nexus --formation`'s) on the card's **live** run. For a single capsule, that is the capsule. For
  a team, it is the lead (the entry member), or `--member`, and Tab walks the team. The view is
  watch-only until `s` then `y`. Ctrl+C leaves, and the run carries on. Attach never stops,
  cancels or relaunches anything.
- **`resume <card> [--track <name>] [--preset <file>]`** continues the card's **stopped**
  single-capsule session through `nexus --resume`'s own resolution. It looks under the workspace
  of the run's `card-claimed` event, or under the project when that workspace is null. A team is
  refused, because `mur run --roster` refuses `--resume`. An `idle` card is refused too, because the
  next tick may claim it. Resume is a conversation, not a move on the board: the card keeps its stage and
  status. For a process-transport capsule it first links the run's harness
  conversation into the chat's store, as §9.1 describes, and refuses when it cannot.
- **`--track <name>`** picks one run when the card has several: `Stage.track`, or the bare track
  name. A fan-out card holds one live run per track at once (ADR 0017 b), and without `--track`
  attach could reach none of them.

Which run a card has is read from the lease file alone. Each `(card, track)` row is permanent, and
a released row keeps its last run's id. Rows from earlier stages are ignored.

Three principles the intervention commands inherit *(prototype)*:

- **Destructive actions state exactly what will be removed** before confirming.
- **Stall reasons are written for the human, not the log**, and are copyable.
- **No command may leave the board in a state its own status display contradicts.** The prototype's
  instance: *"Retry turns the column's automation on if it was off, so the switch never lies."*

### 9.1 What a person reads and does

A person reads the queue with `nexus transit needs` (and `status`, which opens with it), reads
what the capsule concluded in `show`, and acts with `resume`, `retry`, `restart`, `mv`, `park` or `resolve`. What they read is the
**task report** (§7A.1): the capsule's outcome, its own summary, and what it produced.

**Resume.** `nexus transit resume` reopens a single-capsule run whose stage is run by a manifest. It finds the session exactly as
`nexus --resume <session>` would: with `mur trace list`, its conversation read with
`mur conversation show`, in the workspace the run was given (else the project directory). A capsule
still serving the session is reattached to. A formation run, a run that never started, a running
card, an installed or roster stage, and a removed workspace are refused with a line saying which.
Each card has its own conversation at each stage address (the engine sends one context id per card
and address), so the replay shows only that card's turns there. A run whose `card-claimed` event
records another context — the one every card at the address shared before card 39107e5a — is
refused with `card <n>'s session <ses> ran under conversation <ctx>, which every card at <address>
shared, not under card <n>'s own conversation <own>; nexus transit retry <n> reruns the stage
instead`, as `nexus transit resume` refuses it.

A conversation the harness holds (`inference.transport: process`) continues from Claude Code's own
store: the transit run filed it under the real `~/.claude/projects/<workspace slug>/`, and nexus's
chat runs under the same real home in the same workspace, so the harness finds it with nothing
linked. `nexus transit resume` and plain `nexus --resume` both continue it the same way.
A conversation whose directory is not there fails `E-RUN-036` from `mur`, as it would for any run.

### 9.2 Attach and resume are different mechanisms

Both appear as "talk to the agent," but they are not the same thing, and conflating them will
produce a confusing implementation:

| | Card state | Mechanism |
|---|---|---|
| **`attach`** | Live — formation still running | `watchTask()`, which calls the **`stream/watch` A2A method** (`identity.rs:313`), plus queue-at-task-boundary injection (`nexus-cli-spec.md` §2). The entry member's URL is known from launch; a *non-entry* member is found through the running records and the SDK's formation listing (§9.3). |
| **`resume`** | Finished or stalled — formation gone | What nexus does today (`src/resumeResolution.ts`, read 2026-10-24 at nexus `bb45f11`): read the runtime's **conversation record** through the SDK's `getConversation` (`mur conversation show --json`) — or, when the harness holds the conversation (`inference.transport: process`), nexus's own presentation history under `<workdir>/.murmur/nexus-history/` — replay it as scrollback, and relaunch under that session, continuing as a new task. A `tasks/history` method was planned for this and never built. |

As built (4a.8), the two share only the board lookup that says which run a card has
(`src/transit/session/cardRun.ts`). They share no code that opens a session, and a test fails on
any import that crosses between them. `attach` opens Track A's watch view
(`watchMember`, or the same watch-only App on a single capsule), with one `mur ps --json` to find
the capsule. `resume` opens `src/index.ts`'s `resolveResume` → `App` path, aimed at the card's last
session and workspace. `resume` takes no `--member`: a team is relaunched only through
`mur run --roster`, which refuses `--resume` (ADR 0017), and relaunching its entry member alone
would run it without its team.

`resume` is the one that makes deciding what a stalled card needs work at all, since by
definition a stalled card's formation has usually exited. It depends on Phase 1 (conversation memory), which nexus
already has; Phase 3 was struck, and nothing in resume waits on it.

### 9.3 Multi-member attach no longer depends on mur-roost

`--member <name>` once required a live member lookup that mur-roost **does not have**, and so was
gated on it. That gate is gone: each formation member's running record names the member (murmur
`0ab18b0a`), the SDK lists running formations and their members (`b803ce47`), and it keeps the
entry member that `mur ps --json` reports (`852d43e5`). So **`--member` selection and formation
member status in `nexus transit show` belong in 4a.8** (card 32b58d52), with no roost dependency.
4a.8 shipped them: `attach --member` and the member lines of `show` read the SDK's formation
listing through Track A's `readMachineCapsules`, and mark the lead by `formationEntry`, never by
name.
Attaching to a single-member formation never needed one — the entry member's URL is known from the
launch. Rosters are the model from day one, and now multi-member observability does not wait
either.

> **Why the gate once existed** (kept as history). Murmur card `21cc5a1a` (formation members,
> formerly "capsule roster") was **archived 2026-09-01**. Its design assumed "a thin lookup over the
> existing in-memory job store, extended to be `formation_id`-aware" — and after D5 (`6f0b3d27`,
> murmur#105) there is no job store of running capsules. Roost holds registrations, and
> `RegisterRequest` carries no address, so roost cannot report or re-resolve a `capsule_url`. D5
> ruled the feature out by name, and this section then planned `--member` and member status as
> dependent on a re-card. The running-record and SDK cards above answer the need without roost.
> (That D5 is murmur's decision `6f0b3d27`, not storage decision D5 in §5.5.)

---

## 10. The branch test

> *Can the runtime spec be written without the word "branch"?*

If yes, git and GitHub are genuinely extensions and Transit generalizes to non-coding pipelines.
If no, Transit is a coding tool with aspirations. This section runs the test.

### 10.1 Current answer: no — but the leaks are shallow, localized, and three in number

Auditing `transit-preset-spec.md` and `CONTEXT.md` for coding-domain vocabulary in runtime-level
positions turns up exactly three sites:

| # | Leak | Where | Severity |
|---|---|---|---|
| 1 | `pr-merged`, `ci-result`, `coverage-updated` in the **canonical event schema** | `CONTEXT.md` § Event Schema | **Serious.** Three of ten runtime-core events are coding-specific. |
| 2 | Git worktrees as *the* workspace model; `<repo>-worktrees/<card_id>/` as a documented default | `CONTEXT.md` § Workspace | **Structural.** Assumes every board is a repo. |
| 3 | `branch_strategy: feature-branch`; `branch` as an example produced field | `transit-preset-spec.md` | **Cosmetic.** Preset *content*, not runtime vocabulary. |

A fourth audit, against the prototype, found the same result from the
opposite direction: its largest features — branch strategy, checkpoint commits, PR creation, merge
detection, revert, tagging — are all coding-specific, and every one of them lands in a capsule, a
workspace provider, or a preset convention rather than the runtime. The single generalisation worth
extracting was `advance_on: external_confirmation` (ADR 0013): *"wait for an outside system to
confirm before advancing"* is domain-free; *"poll GitHub for a merged pull request"* is a capsule's
job.

Leak 3 is a false positive on inspection: `branch` there is a user-declared custom field of type
`text` in an example preset. The runtime never interprets it. A video pipeline would declare
`render_uri` in the same slot. **No change needed** — it is the abstraction working correctly.

Leaks 1 and 2 are real. They are also the *only* real ones, which is the encouraging result: the
card model, `depends_on`, `advance_on`, `requires`/`produces`, stalling,
reversal, leasing, and the tick are all already domain-free.

### 10.2 Fixing leak 1 — domain events leave the core

Covered in §8.3. `pr-merged` is not a runtime concept; it is a thing a *capsule* observed. The
runtime's obligation is to carry it, index it, and let a preset declare that it sets
`needs_human`. It has no obligation to know what a pull request is.

Test of the fix: a video-generation board emits `render-complete` through the identical path with
zero runtime changes.

### 10.3 Fixing leak 2 — workspace provisioning becomes pluggable

The runtime needs one thing from a workspace: **an isolated, addressable, mutable place to work,
provisioned for a card and releasable afterwards.** Git worktrees are one implementation of that
— they are not the concept.

Introduce a **workspace provider**, declared per stage (or per board, with stage override):

```yaml
workspace_provider:
  type: git-worktree            # or: tmpdir | object-prefix | dolt-branch | none
  config: { … }
```

The contract is three operations and one opaque value:

```
provision(card_id, stage) -> handle      # deterministic — same inputs, same handle (§6.3)
release(handle)                          # idempotent
describe(handle) -> uri                  # what gets injected into the formation
```

| Provider | Provisions | Natural use case |
|---|---|---|
| `git-worktree` | A worktree at `<parent>/<repo>-worktrees/<card_id>/` | Coding pipelines |
| `tmpdir` | A scratch directory | Document/research pipelines |
| `object-prefix` | An `s3://`/`gs://` prefix | Cluster deployments, media |
| `dolt-branch` | A branch of a Dolt database | Data pipelines — *including boards operating on other boards* |
| `none` | Nothing; formation runs stateless | Pure-inference stages (classification, summarization) |

The runtime deals only in handles. It never knows what a branch is.

Note that `dolt-branch` is not a hypothetical filler entry — Transit's own storage supplies it,
which means the abstraction has two structurally different real implementations from day one.
That is the actual test of whether an abstraction is real rather than a generalization of a
single case.

### 10.4 The residue

One further leak sits outside the runtime but inside the domain: `CONTEXT.md` defines **Project**
as *"typically mapped to one repository."* Under the generalized model a project is *a board plus
a workspace root*, where a repository is one kind of workspace root. Corrected in §12.

### 10.5 Verdict

**The test passes after two changes** — clean the event schema, make workspace provisioning
pluggable. Both are small, both are localized, and neither requires re-architecting anything
established. GitHub then genuinely is an extension: a set of capsules (open PR, read CI), a
workspace provider (`git-worktree`), and a preset that wires them together. Nothing in the
runtime imports it.

**The standing check for future work:** *if a change to the runtime spec requires the word
"branch", "commit", "PR", or "repo", it belongs in a provider, a capsule, or a preset instead.*

---

## 11. What this changes about the plan

### 11.1 Transit CLI comes before Transit GUI

Phase 4 of `units-of-work-nexus` was reserved as *"Nexus CLI × Transit"* and left as a marker.
That is the slot this work occupies. GUI Phases 5–13 keep their numbering; Phases 10–13 are
reframed from *"build Transit"* to *"build Transit's GUI client"* — they consume the board
service, the card model, the tick, and the event stream rather than defining them.

The previously-scoped Phase 4 content (SWE-validated coding-capsule quality via `/swe`) is not
dropped; it is a dependency of the *coding preset's quality*, not of the Transit runtime, and is
re-sequenced accordingly.

### 11.2 The gate claim inverts

`phase-13` states that Nexus Transit v1 is the gate unblocking a later Murmur milestone, on the
reasoning that *"Transit v1 uses no formations."* With rosters as the stage model (§3.2), that
reasoning no longer holds and the dependency runs the other way for part of the work.

> **Versions struck, not renumbered** (verified 2026-09-03). Murmur has shipped exactly two
> releases, `0.1.0` and `0.2.0` — `CHANGELOG/` holds two files and `[workspace.package] version =
> "0.2.0"` governs the workspace, `mur-roost` included. Every `v0.3.3` / `v0.4.6` / `v0.5.8` /
> `v0.6.8` citation in this document's earlier editions pointed at nothing. "Needs roost v0.6.8"
> was always trying to say **"needs a capability roost does not have"**, which is both true and more
> useful, so that is what it now says.

### 11.3 …but the dependency is bounded

The split:

| Needs capabilities mur-roost lacks | Does not |
|---|---|
| Cross-machine capsule addressing where addresses are internal-only | Single-member roster execution |
| | Local daemon spawning via `mur run` |
| | `--member` attach/selection in multi-member formations (4a.8, §9.3) |
| | Formation member status in `nexus transit show` (4a.8, §9.3) |
| | Card model, leases, tick, event log, board storage, board service |

The local path needs no roost instance — a daemon invokes `mur run` directly. So the entire local
single-machine Transit CLI — which is the milestone that matters first — ships without roost.
Multi-VM execution needs roost for addressing; multi-*member* observability comes from the members'
running records and the SDK's formation listing (§9.3), not from a roost lookup.

---

## 12. Affected documents

Enumerated so the rename and the re-lead are executed deliberately rather than discovered.

**In this workspace (updated alongside this spec):**

| File | Change |
|---|---|
| `CONTEXT.md` | *(Since maintained by the Murmur board's own agent — see the note below this table.)* Roster and Roster File replace the discarded "blueprint" entries; mur-roost capsule roster → Formation Members; "Column Executor" heading → Stage Executor, taxonomy collapsed to roster/script; **"column" retired in favour of "stage" throughout**, including `KanbanColumn` → `KanbanStage`, `column-header` → `stage-header`, `moveCard` arg `column` → `stage`; canonical event schema cleaned (§8.3), `card-awaiting` and `card-reported` added; Stage un-superseded, Project redefined off "repository"; Session Map demoted to UI-hint state; `advance_on` replaces `pass_mode`; new entries: Nexus CLI, Card, Board Service, Transit Daemon, Lease, Event Log, Workspace Provider, Domain Event, Triage, Formation Members, Advance Condition, Stage Slots · Epic Slots, Admission Rules, Card Watcher, Intervention Vocabulary, **Task Report, Outcome Routing, Deliverable, Deliverable Kind, Post-Conditions, Stage Notes, Briefing, Progress Reporting, Capacity** |
| `nexus/docs/transit-preset-spec.md` | Re-led by this document; executor taxonomy collapsed; `workspace_provider` added; roster vocabulary; idempotency authoring rule |
| `nexus/docs/adr/0009`–`0016` | New — the decisions this spec records |
| `nexus/docs/adr/0008` | Executor taxonomy reference updated (capsule/formation/script → roster/script). The ACP decision itself is unchanged. |
| `nexus/units-of-work-nexus/conventions.md` | Phase table: Phase 4 becomes Transit CLI (4a/4b/4c); gates restated; v0.6.x gate claim withdrawn |
| `nexus/units-of-work-nexus/parked.md` | "Formation executor" unparked by construction |
| `nexus/units-of-work-nexus/phase-4a`, `phase-4b` | New Transit CLI phase files; `phase-4-coding-capsule-quality.md` re-sequenced as 4c |
| `nexus/units-of-work-nexus/phase-10`–`13` | Reframed as GUI clients of the board service |
| `nexus/units-of-work-nexus/phase-9-debug-mode.md`, `future-modes.md` | Rename + phase-number follow-through |

**New Murmur runtime work this spec depends on** — both on Transit's critical path, both carded in
Murmur's phase 2 on 2026-09-03:

| What | Why | Status |
|---|---|---|
| `murmur-tool-report` artifact, configured through the `config:` block on the tool's entry in the capsule's `murmur.yaml` | ADR 0015. A generic structured-output tool, not Transit-specific. Verified 2026-09-03, before `5e2b8f14` merged: **confirmed absent, and the gap is wider than one tool:** `task_io` grants only `murmur:task-io/read`, so a capsule has no write path at all and literally cannot file a conclusion by any mechanism | Shipped as murmur-artifacts card `5e2b8f14` (merged, PR #26), configured through its `config:` block (`config_version: 1`); there is no `report:` manifest section. The murmur card first carded for it was archived when the work moved to murmur-artifacts |
| A **machine-scoped** capsule ceiling in mur-roost | ADR 0016. Roost already refuses past `max_concurrent` with 403 `BoundRefusal::ConcurrencyReached` and seals `max_depth` into approvals — the enforcement exists. What is missing is **scope**: that ceiling counts children per *parent session*, so twenty sibling formations each within their own limit can still exhaust the machine | Carded `1d92c4b7` (depends on `c30f9b45`) |

Both verified against source on 2026-09-03. Also confirmed absent and unbuilt: `tasks/history`, and
**`murmur-driver-local`** — the shipped drivers are `anthropic` (0.4.0), `deepseek` (0.2.0) and
`openai` (0.2.0), so Phase 7's offline-reasoning dependency is unbuilt work, not a release to wait
for.

**Vocabulary follow-through (applied 2026-09-02):**

> ⚠️ **The `.nexus/` rows below are edits to the Murmur board, which is led by another agent.**
> They were made before that ownership was established and **should be reviewed by the board's lead
> rather than treated as settled.** Two of them warrant particular scrutiny: card `21cc5a1a` was
> retitled on 2026-09-02, one day *after* it was archived as superseded; and both edits assumed a
> rename of shipped concepts, which ADR 0011's correction withdraws — `runtime: blueprint` never
> existed. **No further board edits will be made from this side.**

| File | Change |
|---|---|
| `.nexus/roadmap/blueprint-system.md` | Retitled **Roster system**; the planned artifact type written as `runtime: roster`; planned flag `--roster`. *Filename deliberately unchanged* so the card's `roadmap_doc_path` keeps resolving |
| `.nexus/roadmap/capsule-roster.md` | Retitled **Formation members** — the planned live lookup, named to vacate "roster". Filename unchanged, same reason |
| `.nexus/roadmap/mur-new-formation.md`, `attach-proxy.md` | Dependency lines follow the two above |
| `.nexus/cards/7d239766`, `422741c3`, `21cc5a1a` | Titles and descriptions follow the roadmap docs |
| `.nexus/workspace/roadmap/manifest-yaml-to-murmur-yaml-rename.md` | `runtime:` value enumeration |
| `docs/murmur-registry-api.md` | Artifact kind comment |
| `docs/murmur-runtime-phase-2-slices.md` | The blueprint/formation boundary passage — reasoning intact, new nouns; slice `21cc5a1a` retitled |
| `docs/murmur-agent-loop-and-hooks.md` | "roster formation launches" |
| `docs/murmur-pharmakon-framework.md` | Roster reference; "stage executors" |
| `docs/murmur-architecture-decisions.md` | ACP decision's executor prose → Stage Executor / roster, with a terminology banner |
| `concepts-split-prompt.md`, `runtime-capability-analysis.md` | `runtime:` field enumeration; Transit stage vocabulary |
| `nexus/docs/nexus-attach-roost-proxy-spec.md` | "capsule roster" → formation members |
| `nexus/docs/adr/0008` | Executor taxonomy amended; Column Executor → Stage Executor |
| `nexus/docs/adr/0006`, `CONTEXT.md` | `moveCard` arg `column` → `stage` |
| `nexus/units-of-work-nexus/phase-8`, `-9`, `-12`, `-13`, `parked.md`, `future-modes.md` | Rename + stage vocabulary follow-through |

`nexus/roadmap-nexus.html` was **rebuilt as v4** alongside this revision, and reconciled against
landed source as **v5** on 2026-09-03 — Phase 4a/4b/4c with their
gates, Phases 10–13 reframed as the GUI client, the roster rename, the retirement of "column", the
withdrawn v0.6.x gate claim, and the prototype-derived cards. It remains the authoritative
*visual* of the phase plan and should be re-checked whenever the phase structure changes, since it
is hand-maintained rather than generated.

~~`mur run` should accept `--blueprint` as a deprecated alias.~~ **Withdrawn (verified 2026-09-03):**
the flag was never implemented and `runtime: blueprint` never existed — Murmur's `runtime:` values
are `tool | hook | driver | skill`. The rename names planned work rather than migrating shipped
work, so there is nothing to deprecate. See ADR 0011's correction.

---

## 13. Open questions

1. **Dolt under concurrent transactional load — answered 2026-10-05 by the storage spike (Linux
   only).** The question was whether §6's `UPDATE … WHERE` claim holds under concurrent load on a
   single branch, with the fallback "leases move to a separate store". The claim holds on the
   SQLite family; the versioned store loses acknowledged writes under concurrent
   `dolt_gc`/`dolt_add`/`dolt_commit`; and versioning leases is incoherent anyway. So leases moved
   to their own stock-SQLite file, and running is derived from them. Decisions D1–D8, their
   evidence and what is NOT ESTABLISHED (macOS among them) are in §5.5; the claim, heartbeat and
   release are in §6.2; ADR 0017 e records what 4a stores content in. On 2026-10-29
   [doltlite-contract.md](doltlite-contract.md) found doltlite 0.51.4 keeps acknowledged writes
   beside version control, and board content moved onto it (§5.2).
2. **Board-service HA.** One board service per board is a single point of failure. Acceptable
   locally; needs an answer for Transit Cloud.
3. **Auth model for Transit Cloud.** Board membership, per-daemon tokens, and how they relate to
   roost's own credential handling and the parked `roost.yaml` binding (card `fad78d19`). Note that
   roost mints credentials through `SpawnAuthority`, generated **per process** — so a token issued by
   a previous daemon verifies against nothing. Check the current mechanism against source before
   designing to it.
4. **Reverse under automation.** Reverse is destructive and the executor does not reason about
   it. Running it non-interactively (CI, a daemon acting on a rule) needs an explicit per-stage
   opt-in rather than a global `--yes`.
5. **Concurrent board branches.** If board *content* can be branched (§5.1), what does it mean
   for a daemon to execute cards on a non-default branch? Probably: it does not — daemons only
   execute the default branch. Worth stating explicitly rather than leaving implied.
6. **Who mints a `formation_id` — answered.** `mur run --roster` mints it: every member is launched
   with it, and the launcher prints it on its formation line under `--json` as `formation_id`, `frm_`
   followed by 32 lowercase hex digits (murmur `docs/content/reference/cli.md`, "Launching a
   formation", read 2026-10-24 at murmur `e1b4b93b`). A single-capsule stage has no formation; its
   run is identified by its session id (`ses_…`). The lease records whichever the launch returned
   (§6.2, §7 step 7, ADR 0017 d). When this item was written (verified 2026-09-03), `run.rs:755`
   carried `TODO(formation)` and no assignment existed; that is no longer the case.

   This is load-bearing here in a way it is not elsewhere in Murmur. The run's id on the lease is
   what resolves *a card* to *a running formation* — which `attach`, `resume`, `logs`, capsule
   attribution for both capacity ceilings (ADR 0016), and the `formation-start`/`formation-stop`
   event pairing all depend on. Because mur mints the id, it is the same id the rest of Murmur
   groups the formation's members by — not a Transit-only id invisible to anything else.
7. **Editing a card mid-flight — answered.** An edit to a running card, from the watcher or from
   `nexus transit edit` / `dep`, is written to the board at once. The run in flight keeps the
   briefing it was dispatched with, and the card's next stage reads the new values; `show` prints a
   `changed while running:` line until the run ends.
7. **Divergent card-file edits across VMs.** Two daemons may import conflicting edits of the same
   file. Currently last-write-wins with both recorded in the event log; a stale-version rejection is
   possible later. Low urgency, because card files carry *authored* material and the fields the
   scheduler owns are never written to them.
8. **Formation member addressing — answered on one machine, open across machines.** This item
   first restated §9.3's warning: mur-roost cannot resolve a running capsule's address, and the card
   that would have fixed it (`21cc5a1a`) is archived as superseded, so multi-member attach and
   member status were planned as dependent on a re-card. That no longer holds on one machine: each
   member's running record names it (murmur `0ab18b0a`), and the SDK lists formations (`b803ce47`)
   and the entry member (`852d43e5`). So `--member` selection and member status in
   `nexus transit show` belong in 4a.8 (card 32b58d52), with no roost dependency (§9.3). What stays
   open is cross-machine addressing where addresses are internal-only (4b.2, and what 4b.3 still
   holds). Transit's own state helps there too: the **board service records `formation_id` on the
   lease** (item 6) and the daemon knows where it launched the formation, so Transit can answer
   "which members are alive for this card, and where" for the cards it launched — without a
   general-purpose roost lookup. That would not serve the GUI Dev Face's needs (Panels bound to
   formations Transit did not launch).

   **That Transit-side route is now more attractive than when first written**, because the daemon is
   the launcher (§7 step 7) rather than a client of a spawn service — it holds the addresses at the
   moment it creates them. It also composes with item 6: the formation line `mur run --roster`
   prints carries the formation id and every peer's name, session id and URL, so Transit holds the
   mapping the lookup would return.

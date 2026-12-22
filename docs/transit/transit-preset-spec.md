# Transit Preset — Specification

**Status:** Accepted — **subordinate to `nexus-transit-cli-spec.md`.** That document is
authoritative for Transit's runtime, data model, and execution semantics. This document specifies
the *configuration format* those semantics are driven by.
**Date:** 2026-09-03 (prototype incorporation; re-led 2026-09-02; originally GUI-first)

> **v5 note, verified against source 2026-09-03.** Two claims in this document's capacity section are
> corrected by the roadmap's v5 pass: **roost's refuse-not-queue behaviour already exists** (403
> `BoundRefusal::ConcurrencyReached`, `max_depth` sealed into approvals), so what is missing is the
> **machine-scoped** ceiling — roost's counts children per *parent session*. And version citations
> elsewhere in this workspace are struck rather than renumbered: Murmur has shipped `0.1.0` and
> `0.2.0` only.
**Related ADRs:** 0009 (CLI leads), 0010 (board service + Dolt), 0011 (roster rename),
0012 (domain events + workspace providers), 0013 (`advance_on`), 0014 (card watcher),
0015 (task report + deliverables), 0016 (concurrency in capsules).
**Prototype input:** the capacity controls, carried-back findings and the intervention vocabulary
originate in a working prototype hardcoded to one coding pipeline. Where its solutions did not
generalise, this spec revised them (ADRs 0015–0016).

A Transit Preset is an importable/exportable YAML file that fully describes a board's
configuration: stage definitions, per-stage roster assignments, card field schema, workspace
provisioning, and behavioural settings. Importing a preset reproduces the same board on any
board service — local or Transit Cloud.

---

## What a preset is, and is not

A preset is **configuration consumed by the board service.** It is not GUI state and not a board.

- The **board service** owns board state (cards, fields, transitions, leases, events), with leases
  in the lease file and everything else in the content store (`nexus-transit-cli-spec.md` §5).
- The **preset** declares how that board behaves — what its stages are and what runs in them.
- Clients (`nexus transit`, Nexus GUI, mobile) read and write board state through the board
  service's API. They do not interpret the preset independently.

**Stage, everywhere.** The unit is a **stage** — in the runtime, in the board-service API, in the
CLI, and in the GUI alike. There is no second name for it. A kanban column is a *layout*, one way
of drawing a set of stages alongside a list, a table, or a terminal; it does not name the domain
object (ADR 0009). "Column" appears in this document only in the `columns:` key of superseded v1
presets.

---

## File Format

```yaml
version: 2
name: "Coding Pipeline"
description: "..."
mode: transit

workspace_provider:              # board-level default; a stage may override
  type: git-worktree
  budget: 8                      # max cards holding a workspace at once (see below)
  config:
    base: "<parent>/<repo-name>-worktrees"

max_concurrent_capsules: 12      # project count ceiling in CAPSULES (ADR 0016); `auto` or absent = none

capacity:                        # the host rules (ADR 0018); both optional
  memory_reserve: 1GiB            # memory no run may take; default 1GiB
  cpu_factor: 1.25                # expected cores may reach vCPUs × this; default 1.25

touch_lock:                      # optional: where a card's declared paths hold a lock (aa055b4d)
  from: Build                    # first stage of the span
  until: Ship                    # optional: the span ends before this stage; absent = to the end

card_fields:                     # AUTHORED only — facts about the card, not about any run
  - name: source_doc
    type: file
    label: "Source specification"
  - name: commit_type
    type: select
    options: [feat, fix, chore, docs, refactor, test, perf]
    label: "Commit type"

deliverable_kinds:               # the vocabulary stages produce and require (ADR 0015)
  - { name: specification,         label: "Specification" }
  - { name: implementation-record, label: "Build record" }
  - { name: assessment,            label: "Assessment" }
  - { name: artifact,              label: "Produced artifact" }
  - { name: brief,                 label: "Brief for a later stage" }

uncommitted_deliverables:        # optional; declared kinds nothing commits on purpose (see "Committing deliverables")
  - { kind: brief, reason: "read by the next stage from this host's clone; never travels" }

effect:                          # optional; the measures a card's expected effect may name (see "Expected effect")
  measures:
    launch-time: 'bash scripts/launch-time.sh "$effect_expected"'
  timeout_secs: 300              # optional; default 300
  unblock: { commands: [] }      # optional; the effect item's commands, hide may name only resolve

domain_events:                   # domain events that should raise needs_human
  needs_human: [ci-result-failed]

notify:                          # a host command run when a card starts needing a person
  command: 'notify-send "Transit: card $number" "$reason"'
  on: [needs_human, waiting]     # optional; default [needs_human]

min_nexus_version: "0.2.0"       # optional; the oldest nexus whose drivers run this board (see "Minimum nexus")
mur_version: "0.11.0"            # optional; checked for form and recorded; nothing installs or compares it (see "Pinned mur")

commit_identity:                 # optional; every commit's author and co-author (see "Commit identity")
  author: "Ada Lovelace <ada@example.com>"   # optional; default the checkout's user.name/user.email
  co_author: false               # optional; default Nexus by Murmur, false drops the trailer

board_files:                     # optional; copied into each card's git-clone at every stage start (see "Board files in the clone")
  - from: scripts/stack.sh       # in the board's folder (the preset's directory)
    to: .transit/stack.sh        # in the card's clone

start_command: "bash .nexus/transit/scripts/board.sh start"   # optional; the board's own start, run by target provision (see "Board start command")

host_check:                      # optional; a read-only check of the host, run by target provision (see "Host check")
  command: "pkg-config --exists libseccomp"   # required; /bin/sh -c in the board's folder, exit 0 passes
  timeout_secs: 60               # optional; 1..600, default 120

stages:                          # ordered — pipeline order
  - name: Backlog
    executor: null               # nothing runs here
    advance_on: manual
    new_card_position: bottom

  - name: Design
    executor:
      type: roster
      roster: { manifest: capsules/coding-agent/murmur.yaml }   # a single capsule
      template: templates/design-briefing.md
      stage_intent: |
        Cut one implementable slice from the source specification. Produce the slice
        specification and a brief the implementing stage can start from.
    advance_on: executor_success
    concurrency: 3               # CARDS running here
    stage_slots: null            # residency cap — distinct from concurrency
    epic_slots: null
    requires: []
    produces: [specification, brief]
    require_report: true
    post_conditions:
      - { deliverable_kind: specification, non_empty: true, sections: [Scope, Deliverables] }

  - name: Work
    executor:
      type: roster
      roster: { manifest: capsules/coding-agent/murmur.yaml }   # a single capsule: it gets the worktree
      template: templates/work-briefing.md
      stage_intent: "Implement the slice in the provided workspace."
    workspace_provider:
      type: git-worktree
    advance_on: executor_success
    concurrency: 2
    stage_slots: 4
    epic_slots: 1                # serialise one card per epic from here onward
    requires: [specification]
    produces: [implementation-record]
    require_report: true
    post_conditions:
      - { deliverable_kind: implementation-record, non_empty: true, sections: [Summary] }
    confirmation_before_reverse: true
    reverse_unattended: false

  - name: Review
    executor:
      type: roster
      roster: { manifest: capsules/review-agent/murmur.yaml }
      template: templates/review-briefing.md
      stage_intent: |
        Assess the implementation against its specification. Reach a judgement and, if
        it does not pass, address your findings to the stage that should act on them.
    advance_on: executor_success
    concurrency: 3
    requires: [specification, implementation-record]
    produces: [assessment]
    require_report: true
    on_outcome:
      rejected: { return_to: Work }   # the report's notes_for arrive with it
      blocked:  { stall: true }
    preflight: [network]

  - name: Publish
    executor:
      type: script
      apply: |
        gh pr create --title "${title}" --body "" --head "${workspace}"
      reverse: |
        gh pr close "${pr_url}"
    advance_on: external_confirmation
    confirmed_by: pr-merged      # a domain event; the runtime never interprets it
    confirmation_timeout: 7d
    concurrency: 5
    requires: [implementation-record]
    produces: [artifact]
    reverse_unattended: false

  - name: Done
    executor: null
    advance_on: manual
    new_card_position: top
    requires: [artifact]

  - name: Archive
    executor: null
    advance_on: manual
    new_card_position: bottom
```

> **`version: 2`.** Version 1 presets used `columns:` with `capsule` / `formation` / `script`
> executor types and a boolean `pass_mode`. **Version 1 is not read**: the loader refuses a
> `version: 1` file and says how to rewrite it. The rewrite is: `columns` → `stages`;
> `type: capsule` + `manifest` → `type: roster` + `roster: { manifest: … }`;
> `type: formation` + `blueprint` → `type: roster` + `roster: { path: … }`; `pass_mode: true` →
> `advance_on: executor_success`, `pass_mode: false` → `advance_on: manual`.

---

## Card Fields and Deliverables

A card carries two structurally different things (ADR 0015), and the split is what makes backward
movement correct without a separate rule:

| | Written by | On backward move |
|---|---|---|
| **Authored fields** (`card_fields`) | Whoever authored the card | **Preserved** — facts about the card |
| **Deliverables** | A stage, via its task report | **Cleared** — claims about a run |

Earlier drafts had stages writing into the same typed field schema humans authored into. That made
"which of these survives a move backwards" a rule to remember; now it is a property of where the
value came from.

### Authored fields

Declared in `card_fields`. Every card also starts with a set of universal fields.

**Universal fields (always present, not declared in a preset):**

| Field | Notes |
|---|---|
| `card_id` | `crd_` + UUID v7. Injected as `${card_id}` |
| `number` | Human-facing, per board, monotonic. What a person says out loud |
| `title` | Injected as `${title}` |
| `status` | `idle \| claimed \| running \| awaiting \| stalled \| blocked \| complete \| parked` |
| `stage` | Current stage name |
| `position` | Sparse ordering within the stage, so one move rewrites one row |
| `epic` | Optional grouping key, used only for scheduling — see `epic_slots` |
| `created_at` | ISO timestamp |
| `depends_on` | List of card ids this card depends on |

**Custom field types:** `text`, `url`, `file`, `number`, `date`, `select`

A stage's `requires_fields` names the `card_fields` entries that must have a value before a card
may enter it (admission rule 2, CLI spec §7C); a field with no value, or only whitespace, is empty.

`nexus transit import` checks every card file's `[fields]` against `card_fields`: a field the preset
does not declare, a type other than the declared one, or a `select` value outside its options refuses
the file. An empty or missing field passes import; requiring one is `requires_fields`' business. See
[the card file format](card-file-format.md#checked-against-the-preset).

### Deliverables

What a stage produced, attached by its **task report**: `{ name, kind, uri, produced_by }`. Always
**by reference** — a workspace path, an object URI, an external URL, never an inline payload
(ADR 0010: Dolt is the index, not the store). A slice document, a rendered video in S3, a dataset,
and a pull request URL are all the same shape.

The list is **open**: a capsule names its own deliverables. What is *not* open is the **kind**, drawn
from the board's declared `deliverable_kinds` vocabulary — because a consumer needs something to gate
on, and a free-text name is too loose while a preset-declared typed schema is the rigidity ADR 0015
removes.

Stages declare what they contribute and what they need in terms of kinds:

```yaml
requires: [specification]              # at least one deliverable of this kind must be present
produces: [implementation-record]      # what this stage undertakes to attach
requires_fields: [commit_type]         # card_fields entries that must have a value
```

Admission checks `requires` before anything else (rule 1, CLI spec §7C): a card may enter the stage,
or be dispatched in it, only while it holds a current deliverable of every listed kind, and the wait
names the missing kinds and the stages that produce them.

**Import validates the chain end to end.** For every stage's `requires`, some earlier stage must
declare a matching `produces` — so a preset whose stage 4 needs a specification nothing produces is
rejected at import, not discovered by a stalled card three weeks later. That check is the main reason
the vocabulary exists, and it is impossible with free-text names.

No standard kind vocabulary ships yet, so a preset declares every kind it uses.

**Accepted cost:** the *payload* is unvalidated. A kind says what category of thing you are getting,
not that its contents are well formed. `post_conditions` cover what is worth checking; the rest is
the price of not having a fixed schema, which is the point.

There is still no transformation layer between stages — the next stage's briefing composes what is
already attached. Structuring output so it is good input remains the roster's responsibility.

### Expected effect: `effect` and `measure_effect` (as built, e7ecae34)

A change can pass every proof and still not do what it promised. A card states the effect it
expects, and one stage after the merge measures it.

```yaml
effect:
  measures:                      # required: measure name → shell line, run by /bin/sh -c
    launch-time: 'bash scripts/launch-time.sh "$effect_expected"'
    error-rate: 'bash scripts/error-rate.sh --below "$effect_expected"'
  timeout_secs: 120              # optional, positive integer; default 300
  unblock:                       # optional; as a stage's unblock, hide may name only resolve
    commands: ["nexus transit log add 'looked at the effect of card {{ card.number }}' --card {{ card.number }}"]
stages:
  - name: Observe
    executor: { type: script, apply: "true", reverse: "true" }
    advance_on: executor_success
    measure_effect: true
```

**Card fields.** With `effect:`, the loaded preset's `card_fields` are the declared ones followed by
`effect_claim` (`text`), `effect_expected` (`text`) and `effect_measure` (`select`, options the
measure names in written order). Import, `add`, `edit`, `requires_fields` and `skip_if` see them like
any declared field. A preset with `effect:` may not declare them itself, nor a deliverable kind
`effect`. Without `effect:` the names are ordinary.

**The card's effect.** All three fields blank: no effect, nothing measured or recorded. All three set:
stated. Some but not all: incomplete, recorded as not measurable without running anything. A
measure name the preset no longer lists is not measurable too.

**When it runs.** In the reap of a run of the `measure_effect` stage whose outcome is still `success`
once `post_conditions` apply, before the run's result write and once per result (a retried reap
reuses it). The measure runs on the host through the `confirm_check` runner: cwd the run's workspace,
else the project directory; the environment a script gets (`card_id`, `number`, `title`, `stage`,
`epic`, `workspace`, `track` on a branch track, every card field by name, the commit identity
variables); timeout `effect.timeout_secs`.

Before the measure starts, the run's lease is extended to `timeout_secs` plus the lease grace; a
lease already lost measures nothing and the result write fences out. The reap does not wait for the
measure: the run stays in flight, other runs are reaped meanwhile, and the result write happens in
the first reap after the measure settles, from the verdict read before it started. The daemon loop
wakes when a measure settles; `drain()` (one-shot `tick`, `prove`, shutdown) waits for every flight
still measuring and reaps again.

| End | Result | `why` |
|---|---|---|
| exit 0 | met | — |
| exit 1 | missed | — |
| exit ≥ 2 | not measurable | `exit N`, or `exit N: <first stderr line>` |
| a signal | not measurable | `by SIGTERM` |
| past `timeout_secs` | not measurable | `timed out after Ns` |
| did not start | not measurable | `exit 127: <error>` |
| incomplete effect | not measurable | `the card's effect has no effect_expected` |

`measured` is the first non-blank stdout line, trimmed and cut to 500 characters (499 and `…`), or
null.

**What the result write holds.** Beside the run's report and before its route:

- an `effect` deliverable (name `effect`, `producedBy` the run's address) whose file is
  `<project>/.nexus/transit/scripts/<cardId>/<sha8(address)>-<fence>.effect.md`, 0600, a Markdown
  record of claim, expected, measure, command, measured, result, exit, why, stage and time;
  `deliverables <n> --show effect` reads it there;
- one event, `effect-met`, `effect-missed` or `effect-not-measurable`, with payload `{ stage, track,
  fence, visit, reportId, deliverableId, claim, expected, measure, command, measured, result,
  exitCode, signal, timedOut, why, file, actor }`. The last two raise needs_human with a one-line
  reason; history names them `effect met`, `effect missed`, `effect not measurable`, after the move;
- `extra.effect` on the report: `{ result, claim, expected, measure, command, measured, why,
  exitCode, signal, timedOut, file }`.

The result never changes the route. The raise is written before the route, so a raise the route
writes in the same write (`card-held`, `card-stalled`) names the needs item; the effect is still
recorded. An open effect item is need kind `effect`, listed after `needs-person`, with
`effect.unblock`'s commands and then `nexus transit resolve <n>`; like any open item it holds the
card's next dispatch.

| Refusal | Field |
|---|---|
| `effect` not a mapping; `measures` missing, empty or not a mapping; a measure name outside `^[a-z][a-z0-9_-]{0,63}$`; a blank or non-string measure; an unknown key; `timeout_secs` not a positive integer | `effect…` |
| `effect.unblock.hide` names a suggestion other than `resolve`, or hides with no commands | `effect.unblock.hide` |
| `card_fields` declares an `effect_*` field, or `deliverable_kinds` an `effect` kind, with `effect:` | that entry's `name` |
| `effect:` with no stage setting `measure_effect: true` | `effect` |
| `measure_effect` not a boolean, on a stage that runs nothing, on a `fan_out` stage, without `effect:`, or on a second stage | the stage's `measure_effect` |

---

## Stage Settings

| Field | Type | Description |
|---|---|---|
| `name` | string | Stage name. Unique within the preset |
| `executor` | object or null | What runs here. `null` = nothing runs; cards rest until moved |
| `workspace_provider` | object or null | Overrides the board-level provider for this stage |
| `advance_on` | `executor_success` \| `external_confirmation` \| `manual` | When the card leaves |
| `executor.template` | file path | The stage's briefing template. Required for a roster stage — there is no fallback |
| `executor.stage_intent` | text | What this stage is for, in the preset author's words. Fills `{{stage_intent}}` in the briefing |
| `executor.model` | model id or null | The model this stage's runs launch with, in place of the manifest's `inference.model`. Only on a roster executor bound by `roster: { manifest }`, on the stage or on a track. A set `model` drops the manifest's `inference.effort` and `inference.thinking` unless the executor sets them too. See "Model per stage and track" |
| `executor.effort` | one word or null | The reasoning effort this stage's runs launch with, in place of the manifest's `inference.effort`: letters, digits, `-` and `_`, at most 64. `mur` judges the word against the driver at launch. Where `executor.model` may be set. See "Model per stage and track" |
| `executor.thinking` | `enabled`, `disabled` or null | The thinking setting this stage's runs launch with, in place of the manifest's `inference.thinking`. Where `executor.model` may be set. See "Model per stage and track" |
| `confirmed_by` | domain event name | Required with `external_confirmation`; rejected otherwise |
| `confirmation_timeout` | duration or null | After which an awaiting card stalls as `needs_human` |
| `confirm_check` | mapping or null | `{ command, every?, timeout_secs?, on_failure? }`: a shell line the driver runs while a card awaits here. Exit 0 records the stage's `confirmed_by` event on the card. `on_failure` is an unblock block (`{ commands?, hide? }`) for the person this check raises; see "Unblock commands". Only with `external_confirmation`; see "Awaiting" |
| `unblock` | mapping or null | `{ commands?, hide? }`: the shell lines the needs list offers first for a card waiting on a person at this stage, and the built-in suggestions it leaves out. Allowed where nothing runs; refused on a track. See "Unblock commands" |
| `concurrency` | positive integer, `unlimited`, or null | Max **cards** running in this stage across all daemons. A script stage (a script executor, or tracks that are all scripts) with none, or `null`, runs at most 2 (`DEFAULT_SCRIPT_CONCURRENCY`); another stage with none is uncapped. `unlimited` turns the cap off on any stage that runs something. A card the script-stage default holds back waits with `capacity: <Stage> is running <n> of 2 cards (concurrency, the default for a script stage); …`. Refused where nothing runs |
| `start_spacing_secs` | integer ≥ 0 or null | Two runs of this stage start at least this many seconds apart. `0` = no spacing; null = learned from the stage's measured runs once 3 exist (ADR 0018). Refused where nothing runs |
| `expected_memory` | size > 0 or null | What one run of this stage is expected to use at its peak (the whole run, a team's members together), replacing the capsule's caps until 3 runs are measured (ADR 0018). A size per `capacity.memory_reserve` (`6GiB`, `512 MiB`, `2GB`, or bytes). Accepted on a script stage, where it has no effect; refused where nothing runs |
| `stage_slots` | integer or null | Max cards **residing** in this stage in any state |
| `epic_slots` | integer or null | Max cards of one `epic` in this stage **or any later one** |
| `max_visits` | integer or null | Most times a card may enter this stage by an automatic move; reaching it stalls the card for a person. Null = no cap. The runaway guard on a stage, whatever sends the card there; to cap a judge's loop, use the exit's `max_rounds` (see Tracks and exits) |
| `deps_must_reach_terminal` | boolean | Make this a **waiting stage**: a card may enter it with unfinished dependencies and waits here, idle, until every `depends_on` card has reached a terminal stage or is archived; only then is it dispatched. `false`: a card enters, and is dispatched, only once each dependency has cleared this stage. Default `false` |
| `new_card_position` | `top` or `bottom` | Where arriving cards are placed |
| `requires` | list of deliverable kinds | Kinds the card must hold a current deliverable of to enter or be dispatched. A deliverable whose uri resolves to a local file that does not exist is not held, and the wait names its kind, name, producing stage and path. Checked by admission, rule 1 (CLI spec §7C) |
| `requires_fields` | list of `card_fields` names | Authored fields that must have a value for a card to enter or be dispatched. Each must be declared in `card_fields`; a universal field is refused. Admission rule 2. Allowed where nothing runs |
| `produces` | list of deliverable kinds | Kinds this stage undertakes to attach |
| `require_report` | boolean | A formation exiting without a task report is `failed`. Default `false` |
| `on_outcome` | map | Routing per outcome — see Run Integrity |
| `post_conditions` | list | Structural checks run *after* a successful report |
| `preflight` | list of probe names | Checks run before dispatch |
| `confirmation_before_reverse` | boolean | Prompt before running reverse (interactive clients) |
| `reverse_unattended` | boolean | Whether this stage's reverse script may run without a person at a terminal. Default `false`. A stage with no reverse script is never locked |
| `release_workspace` | boolean, or `{ keep_branch: source }` | Tear down the workspace of every card in this stage through its provider's own teardown (see Workspace Providers). The mapping form also turns it on, and has a `git-clone` workspace's card branch fetched into the source checkout first (see "Keeping the card's branch: `keep_branch`"). Where nothing runs (`executor: null`), or on a script stage (every executor a script) that works in a workspace provider of its own: some non-`none` provider of the preset is not the stage's own or one of its tracks'. Refused on a stage that runs a capsule or a team, and on a script stage that works in every provider the preset uses. Default `false` |
| `touches_from` | deliverable kind or null | After a run whose outcome is still `success` once `post_conditions` apply, the last deliverable of this kind the run attached is read as a touch list and replaces the card's touch declaration, in the run's result write (see "The touch lock"). A file that is missing, outside the workspace, unreadable or invalid fails the run (`touches_from: the <kind> deliverable "<name>" …`); no deliverable of the kind leaves the declaration and warns. Must be a declared kind the stage lists in `produces`, on a stage that runs something. A stage key, not a track key |
| `commit_deliverables` | boolean | After each run, nexus commits every file the run attached in the card's `git-clone` workspace, on the card's branch (see "Committing deliverables: `commit_deliverables`"). Only on a stage that runs something, and only where the stage's workspace, or each of its tracks', is `git-clone`. A stage key, not a track key. Default `false` |
| `rebase_on_start` | boolean | Before every run of the stage, the card's `git-clone` workspace is moved onto the current tip of its `start_point`: its own commits replayed there, its uncommitted changes carried, and the clone's `origin/<trunk>` moved to the same tip (see "Rebasing onto the current start point before a run: `rebase_on_start`"). Only on a stage that runs something, not `fan_out`, and only where the stage's workspace, or each of its tracks', is `git-clone` without `fetch: every_run`. A stage key, not a track key. Default `false` |
| `remove_build_output` | boolean | When a run of the stage ends, whatever its outcome, the driver removes the build output it left, after its report, `post_conditions`, attached files and `to_chosen` deliverable are read and before its result is written. Removed is every folder that holds `CACHEDIR.TAG`, `.rustc_info.json` or `.cargo-lock`, below `tmp/` and `home/` of each session's records folder, below the work folders of the capsules a session delegated to (`children/<capsule>-<16 hex>/` in its records folder) and, by the same rule, in those capsules' own sessions, and below the run's workspace when its provider is `tmpdir`. Any other workspace, such as a `git-clone`, is left alone. `trace.jsonl` and its seal, `logs/`, `out/` and `blobs/` are never entered, no link is followed, and the files the card's runs attached stay. The removal does not hold up the tick: the run's lease is extended by 30 minutes and its result waits. A run that lost its lease is cleaned in its sessions only. A restarted driver does the same for a run it finds in flight once that run is stopped, and removes nothing when it could not be. What cannot be removed is a `warning` entry and changes no verdict, route or report. Only on a stage that runs something, not `fan_out`. A stage key, not a track key. Default `false` |
| `skip_if` | mapping or null | `{ fields?, has?, lacks?, track? }`: a rule over the card's fields and the deliverable kinds it holds. When it holds for a card about to be dispatched here, the stage does not run for it and the card moves on to the next stage, as a success would, on the rule's `track` when it names one (see "Skipping a stage: `skip_if`"). Only on a stage that runs something, with `advance_on: executor_success`, and not on the last stage. A stage key, not a track key. Default none |
| `measure_effect` | boolean | After a successful run of this stage (its `post_conditions` applied) on a card that states an effect, the driver runs the card's measure from `effect:` and records the result in the run's result write (see "Expected effect"). Exactly one stage sets it when the preset has `effect:`, and none without. Only on a stage that runs something, not `fan_out`; any `advance_on` and branch tracks are allowed. A stage key, not a track key. Default `false` |

### Unblock commands

A card that waits on a person is listed by `nexus transit needs` (and `status` and the
board tool's `needs` verb) with the commands that move it on. A preset can put its own commands
first and leave out built-in suggestions that are unsafe on this board, with one block of one shape
in two places:

```yaml
  - name: Wait
    advance_on: external_confirmation
    confirmed_by: merged
    unblock:                         # every needs item for a card at this stage
      commands: ["nexus transit log --card {{ card.number }}"]
      hide: [mv]
    confirm_check:
      command: …
      on_failure:                    # only the item this check raised, and its raise reason
        commands: ["bash .nexus/transit/replan.sh {{ card.number }}"]
        hide: [event]
```

| Key | Type | Meaning |
|---|---|---|
| `commands` | list of strings | Shell lines, each one line and not blank, listed before the built-ins in the order written. The only placeholders are `{{ card.number }}` and `{{ card.id }}` (inner spaces optional), filled in with the card's number and its `crd_` id |
| `hide` | list of suggestion names | Built-in suggestions left out: `event`, `mv`, `retry`, `park`, `resolve`, `restart` |

| Hide name | The built-in it leaves out |
|---|---|
| `event` | `nexus transit event <confirmed_by> --card <n>`; in a stage `unblock`, only on an `external_confirmation` stage |
| `mv` | each `nexus transit mv <n> <next>` that moves the card one stage on |
| `retry` | `nexus transit retry <n>` for a stalled card |
| `park` | `nexus transit park <n>` for a stalled card |
| `resolve` | `nexus transit resolve <n>`, for an item that needs a person, and the fallback when nothing else is left |
| `restart` | each `nexus transit restart <n> <stage>` for a stalled card, and the `not offered` line for a stage the stall's reason names |

- An item lists the block's commands, filled in, then each built-in not hidden; a line that appears
  twice is listed once, in its first place. For the item a `confirm_check` raised, the commands are
  `on_failure`'s then the stage's, and the hidden names are both lists'.
- The raise reason a failing check writes ends with ` Fix the check, or ` and, joined by `; or `, a
  `run: <command>` per command, then `record the event by hand: nexus transit event … --card <n>`
  unless `event` is hidden (see "As built (8cd17a6f)" under "Awaiting").
- No list is ever empty: a stage `unblock` that hides needs `commands`, and an `on_failure` that
  hides needs `commands` of its own or in the stage's `unblock`. An absent block, `null`, or one
  with both lists empty is the same as none.
- Hiding a suggestion only stops it being offered: `nexus transit event` and `mv` behave as before.
- A preset that declares no block prints exactly what it printed before.
- The waiting line (`status --json`'s `waitingOnPerson[].detail`, notify, `why`) of a card at a
  stage where nothing runs reads `"<stage>" runs nothing and moves on by hand: <commands>; or
  nexus transit mv <n> <next>` (the `mv` left out when hidden); an `awaiting` card at a stage that
  does not confirm on an event reads `… in this preset; to move it: <same list>` when the stage has
  a block.

**`advance_on` replaces `pass_mode`** (ADR 0013). The boolean had two values and the decision has
three: a stage may run and then wait for an *outside system* to confirm, which is neither
auto-advance nor waiting for a person. A stage awaiting confirmation is `awaiting`, not `stalled`,
and does **not** raise `needs_human` — nothing is wrong and no human action is available — until
`confirmation_timeout` elapses.

**`concurrency` counts cards, deliberately** — it expresses *pipeline* intent ("only two
implementations in flight"), which is a statement about work, not resources. It is global, not
per-daemon: the board service enforces it when issuing claims, so three daemons on three VMs sharing
a `concurrency: 2` stage still run at most two cards.

**Resource ceilings count capsules, not cards** (ADR 0016). The prototype runs one agent per card, so
counting cards and counting agents are the same thing there; Transit runs a *formation* per card,
and a formation has one member or twenty. Three stages at `concurrency: 1` may be running three
capsules or thirty. So:

- `max_concurrent_capsules` at **project** level (this preset) — what this board may consume.
  A positive integer, or `auto` (the same as absent: no count ceiling).
- `--max-capsules auto|<n>` at **machine** level (a `nexus transit tick|run|daemon` flag; `auto`,
  the default, is no count ceiling) —
  self-protection across every project on the box, since several Transit projects share one
  machine. It counts the capsules of the live leases of every Transit driver the user runs on the
  machine, on any board, through `~/.nexus/transit/machine.sqlite`; each driver holds its own `<n>`
  against that one count, and a driver without the flag still counts against the others.

**The host rules sit on top of the counts** (ADR 0018). After the three count ceilings, a
capsule run is admitted only when `capacity.memory_reserve` plus what running capsules may still
grow to leaves room in the host's available memory for its expected peak, when expected cores stay
within vCPUs × `capacity.cpu_factor` (a run with nothing else running always passes), and when no
run of the same stage started within its spacing (`start_spacing_secs`, or learned). Memory and CPU
are counted machine-wide and checked again under the machine lock at claim. A run's expected
need is the stage's `expected_memory` (when set) or its capsule's caps until 3 runs of it at that
address are measured from their cgroups, then the 90th percentile of the newest 20. An installed
capsule's caps are mur's defaults (4 GiB, 1 core), and a roster's are those per declared member:
their manifests are not readable outside mur. An expected peak not measured yet passes the memory
rule when no Transit capsule runs on the machine and memory is above the reserve, so every run can
start and be measured; a measured one is a hard rule. Memory is checked only where the host
reports `MemAvailable` (Linux). Nothing running is ever stopped by these rules.

Admission reserves a roster's **declared** member count. A dynamic roster can exceed it, so the real
ceiling is enforced at approval: mur-roost **refuses to approve** — never queues — a spawn past the
budget. *(That refusal already exists; the **machine-scoped** budget does not — roost's ceiling
counts children per parent session. Carded `1d92c4b7`.)*

**Roost referees; it does not run anything.** It approves or refuses, and the requester's own runtime
launches — so the **transit daemon is what launches a formation**, with roost involved only where a
roster's members declare `capabilities.spawn.allow`.
Queueing deadlocks, because an entry capsule holding the last slot would wait on a child that cannot
start until the entry capsule releases it. A refused capsule reports `blocked`, which stalls the card
with a reason a human can act on.

**`stage_slots` is not `concurrency`.** `concurrency` caps how many cards may *run*; `stage_slots`
caps how many may *sit* here in any state, so the queue forms upstream where it is visible as
pressure on the actual bottleneck rather than piling into the stage. Cards already present are never
evicted by lowering it, and a manual move always overrides it.

**`epic_slots` serialises related work.** It counts cards sharing an `epic` in this stage *or any
later one* — the "or later" is the point, since a same-stage cap is satisfied the moment the
predecessor advances one stage. Ordered so whoever is furthest along never waits on anyone, which
makes the group always able to progress and unable to deadlock. Setting it to `1` on an early stage
means the next card of that epic waits for a real completion, not a shuffle. A card that depends on
the card asking, directly or through a chain, never counts against it: a dependent waiting in a
stage must never hold the slot its own dependency needs.

**`deps_must_reach_terminal`** makes the stage a **waiting stage**. Entering it does not check
dependencies at all: a person's `mv`, a run's advance or forward exit, and a promotion all move a
card in whatever its dependencies' state. The card then sits here `idle`, no run starts, and
`nexus transit status` lists it under `waiting on dependencies`, naming the dependencies still open.
The first tick after every dependency has reached a terminal stage or been archived dispatches it.
This is how a split parent waits for its children: Plan routes it straight to an Observe stage that
sets the flag. A dependent waiting in a stage never counts against its own dependency's
`epic_slots` or `stage_slots`, directly or through a chain of dependencies, so the card it waits for
can always enter after it. Without the flag a stage keeps the weaker test, at entry and at dispatch,
for automatic and manual moves alike: each dependency must have cleared this stage. Validation
checks only that the key is a boolean.

### The touch lock (as built, aa055b4d)

A card can declare the repository paths it expects to change, and the preset's top-level
`touch_lock: { from: <stage>, until?: <stage> }` turns those declarations into a lock. A declaration
is board state, the card's `touches` column, not card-file state: `nexus transit touches <card>
(<path>... | --file <path> | --clear)` sets it, and so does a stage's `touches_from`. Card files
neither read nor write it, so re-importing a card file never wipes what a capsule declared, and a
`touches` key in a card file stays an unknown key. A backward move, `restart`, `rerun` and `retry`
keep it; re-running the declaring stage replaces it.

| Part | Rule |
|---|---|
| Entry | A path from the repository root, covering itself and everything beneath it (`src` covers `src/cli.rs`). Trimmed; leading `./` and one trailing `/` stripped. Refused: empty, absolute, an empty, `.` or `..` segment, a NUL byte, a glob character (`*`, `?`, `[`), more than 1024 bytes |
| Declaration | Sorted, de-duplicated entries; at most 500; empty is none. A touch-list file has one entry per line, blank lines and `#` comments skipped; its first invalid line refuses it |
| Overlap | `a` overlaps `b` when `a === b`, `b` starts with `a/`, or `a` starts with `b/`. Case-sensitive |
| `touch_lock.from` | Required: the first stage of the span |
| `touch_lock.until` | Optional: a later stage; the span ends before it. Absent: the span runs to the last stage |
| The rule | Admission rule 5 of 8, `touch-lock` (CLI spec §7C): a declared card may not enter, or be dispatched in, a stage of the span while another unfinished card in that stage or a later one in the span declares an overlapping path. It applies to a person's `mv` too |
| Released | When the holder reaches `until` (or a later stage), is archived, or moves back before `from`. With `until`, a stage before it where nothing runs (a manual Review) still holds. Without `until`, the holder also releases on reaching a terminal stage or finishing the last stage. A stalled or parked holder keeps the lock |

Two cards whose declarations do not overlap run side by side; a card with no declaration, and a
preset without `touch_lock`, behave as before. A card is never held by a card that depends on it,
directly or through a chain, and at dispatch an idle card queued behind in the same stage does not
count, so the lock cannot deadlock with `depends_on` and the card furthest along never waits.
Validation refuses a non-mapping `touch_lock`, an unknown key, a missing or unknown `from`, an
unknown `until`, and an `until` at or before `from`, each naming the key path.

Accepted limits: the rule is checked from facts read just before a move, as `epic_slots` is, and
not again inside the move's write, so two drivers on two hosts promoting overlapping cards at the
same instant can both be admitted (one driver releases waiting cards one at a time). A declaration
set once a card is inside the span applies from its next admission, and two cards both already past
`from` never wait for each other. A stalled or parked holder keeps its lock: the waiter names it,
and the holder is in the needs list. The board tool has no verb that sets a declaration.

As built (62fa7abc): the lock starts at the first stage of the span whose `skip_if` does not hold
for the card, the same test the engine uses to bypass a stage (`touchLockStart`, `skipsStage` in
`src/transit/admission/rules.ts`). A card that skips every stage of the span takes no lock and waits
for none. A card that skips only the first stage(s) enters them freely, waits (if anyone holds
overlapping paths) to enter its first stage that runs, and holds from there. A skipped stage after
that start does not release the lock: the card holds until `until` (a terminal stage without
`until`), archiving, or a move back before `from`, as before; moved back into a stage it skips
before its start, it holds nothing while it sits there. A stage where nothing runs cannot carry
`skip_if`, so it is never skipped and holds as before. A card whose holding was not read (a board
with no `requires`, `requires_fields` or `skip_if`, or a card missing from the facts) reads as
skipping nothing and holds and waits exactly as before, as does every board with no `skip_if` inside
the span. Accepted limits: the start is computed from what the card holds now (its field values and
current deliverable kinds). Between the card's current stage and its start every stage is skipped,
so no run writes deliverables in between and the answer holds, unless a person edits a field or a
deliverable meanwhile. `show`'s `holds the touch lock` reads the holding without the file-existence
check the engine applies to a deliverable whose file is gone, so a kind whose file was deleted
still counts there.

**`reverse_unattended` exists because a reverse script is destructive and the executor does not
reason about it.** `confirmation_before_reverse` protects an interactive user; it cannot protect a
cron job, a rule-driven daemon or a capsule calling the board tool. A stage whose reverse script
deletes real work must set `reverse_unattended: false` (the default), and a backward `mv` or a `restart`
that would run that script without a person at a terminal is refused rather than prompted, `--yes`
or not; the refusal ends with the command a person runs at one. The lock covers only a reverse
script: a stage with none (a roster stage, or a tracks stage none of whose script tracks produced
output) is reversed by removing its run claims, which runs nothing, so it is never locked, and a
move over it needs only `--yes` without a terminal.

---

## Executor Types

Two types (ADR 0011 — `capsule` and `formation` collapsed into `roster`).

### Roster

```yaml
executor:
  type: roster
  roster: { path: rosters/panel }   # one of the three forms below
  template: templates/briefing.md   # the stage's briefing template file — required, see below
  stage_intent: |                   # what this stage is for; fills {{stage_intent}}
    ...
  config:                           # only fields declared configurable by the roster's members
    key: value
  model: claude-sonnet-4-5          # optional, roster: { manifest } only: replaces inference.model
```

`roster` takes exactly one of three forms (ADR 0017 c):

| Form | Binds | Launched with | `model` |
|---|---|---|---|
| `{ path: rosters/panel }` | A mur roster: the directory holding `roster.yaml`, or that `roster.yaml` file | `mur run --roster`, with its lead's `--workdir` and `--context` | refused: each member's `model`, `effort` and `thinking` are set in `roster.yaml` |
| `{ manifest: capsules/coder/murmur.yaml }` | A single capsule, by its manifest file | `mur run --manifest` | allowed, when the manifest has an `inference:` block |
| `{ capsule: local/judge, version: 0.1.0 }` | A single capsule installed in the store, by name and exact version | `mur run --capsule` | refused: its manifest is inside the artifact |

Paths, here and in `template`, are relative to the preset file's directory, or absolute; a leading
`~` is not expanded. Loading the preset runs no `mur`: a roster folder must hold a `roster.yaml`
nexus can read (one `entry: true` member; each `source:` member's folder holding `murmur.yaml`) and
a manifest file must exist. Whether the capsule can start is decided per host by `mur doctor --json`
before a card is claimed ([Which capsules can start on this host](../content/reference/cli.md#which-capsules-can-start-on-this-host)).
No template registry and no default template ship yet: `template` names a file.

Each single-capsule run's `--context` and A2A task carry one conversation id per card and stage
address, so a `lifecycle.conversation: threaded` capsule remembers across that card's runs at that
address (a retry, a revisit) and never across cards. A team's lead gets the same id as its
`--context`, so a threaded lead remembers too; the other members start fresh each run. Under
`inference.transport: process` a conversation holds one harness session, keyed by the directory it
ran in, and every card runs in its own workspace, so one conversation shared by the cards at a stage
would continue another card's session (ADR 0017 a).

An installed capsule runs as a manifest does, with the same workspace, context id, deadline and
briefing. Where it differs:

| | Installed capsule |
|---|---|
| Where mur finds it | `<workspace>/.murmur/artifacts`, then `~/.murmur/artifacts`. A stage with no workspace looks in the daemon's working directory instead of the workspace |
| Its task report | read from the store mur names for that capsule and workspace |
| A capsule that is not an agent | mur refuses its `--deadline`, so transit relaunches it once without one and sends SIGTERM at the deadline |
| `nexus transit resume` | refused, as for a mur roster |

A **roster** is the declaration file for a formation — what a manifest is to a capsule. It names
the formation's members and designates the entry member. A stage running a single capsule binds a
**single-member roster**; there is no separate single-capsule executor type, and no fast path for
one (ADR 0011). Every model stage is a formation (ADR 0022): a member is a published capsule
(`capsule` + `version`) or a private one (`source:`, a folder holding `murmur.yaml` and
`murmur.lock`, relative to the folder holding `roster.yaml`), and may set `model`, `effort`,
`thinking` and `reads_lead`. Each of a member's `model`, `effort` and `thinking` replaces its
manifest's `inference:` value; a key the member leaves out keeps the manifest's value (murmur
`docs/content/reference/roster.md`, "A member's model, effort and thinking").

| Check nexus makes on a manifest | On a mur roster |
|---|---|
| Login (readiness), preflight `credentials`, `commit_identity` merge trailer, provisioning | Each `source:` member's `murmur.yaml`; each installed member is installed with `mur install -g` |
| Report kinds | The entry member's `murmur.yaml` when it is a `source:` member; else unchecked |
| Capacity | The sum of the members' declared limits, mur's defaults for an installed member |
| Content hash | `roster.yaml` and every file under each `source:` member's folder, less `.murmur/`, `workdir/` and `.git/` |

`config` may only contain fields the roster (or its members' `murmur.yaml` `nexus:` sections)
explicitly declare configurable. The roster and its members' manifests own all internals; stage
config cannot override them. The one exception is `model`, `effort` and `thinking` on a single
capsule bound by manifest (see "Model per stage and track").

- **Apply:** the formation is launched; the entry member receives the card as a task, with the
  card's fields and a workspace handle as input. Its output is the formation's output.
- **Reverse:** the entry member receives a `reverse` task with the card's current field values.
  The formation handles cleanup.

**The template is a briefing, not an instruction.** The entry member receives **one task**, composed
per run, and decomposes it itself — which is the point of a formation having a lead:

| Placeholder | Content |
|---|---|
| `{{card}}` | Title, authored fields, `epic`, dependencies |
| `{{deliverables}}` | Everything produced so far; filterable — `{{deliverables.specification}}` |
| `{{stage_intent}}` | What this stage is for, in the preset author's words |
| `{{notes}}` | Findings carried back from a later stage, then the card's log notes |
| `{{workspace}}` | The provisioned handle |
| `{{commit_identity}}` | How to commit on the card's branch: the author and the co-author line (see "Commit identity") |

`{{notes}}` renders `none`, or one `- from <origin stage>: <body>` line per stage note addressed to
this stage. When the card has log notes (`log-entry` events written by `nexus transit log add
"<text>" --card <card>`, by a person or by a capsule through the board tool), that text is followed
by one blank line and this block:

```
Log notes on this card (nexus transit log add), newest last:
(<k> older log notes left out; nexus transit log --card <number> lists every one)
- <YYYY-MM-DD HH:MM:SS> UTC, <actor>: <text>
  <second line of a multi-line text, indented two spaces>
```

Notes are in commit order, newest last, and the latest 20 are shown. The `left out` line appears
only when more than 20 exist (`1 older log note left out` for one). A null actor reads `actor not
recorded`. Log notes appear at every stage; cardless notes and other cards' notes never do. The
briefing is composed per dispatch, so a note written during a run reaches the next run, not the
current one. A card with no log notes renders `{{notes}}` exactly as before.

The briefing says *"here is the card and the work so far, you are at this stage with this intent"* —
not *"do these six things"*.

An earlier draft let a stage attach a `kind: prompt` field that **replaced** the next stage's
template, following the prototype. That does not generalise: the prototype's Design can write Work's
prompt because the pipeline is fixed and Design knows what follows it. In a user-defined pipeline a
stage does not know what comes next. A deliverable of kind `brief` is surfaced prominently in
`{{deliverables}}` instead — it **augments** the briefing rather than replacing it.

**Templates are required; there is no fallback prompt.** A roster stage without one **fails preset
validation** — it does not run something generic. Silently running boilerplate produces a
plausible-looking bad result; an actionable error does not. No default briefing template ships yet,
so each roster stage names a template file. A template may use only the placeholders above, with
`{{deliverables.<kind>}}` for a kind the preset declares; a template that uses `{{stage_intent}}`
needs `executor.stage_intent`.

### Model per stage and track (as built, d3497c63; effort and thinking, 6a489f68)

A roster executor bound by `roster: { manifest }` may set `model: <id>`, `effort: <word>` and
`thinking: enabled|disabled`, on a stage's executor or on a track's executor. Its runs launch with
those in place of the manifest's `inference.model`, `inference.effort` and `inference.thinking`,
so one manifest can run with sonnet at Plan and Build, with opus on a `Prove.careful` track and
with haiku on a `Ship.rescue` track, or with the same model at `effort: low` at Draft and
`effort: high` at Check. Each track carries its own executor, so there is no stage-level `model`,
`effort` or `thinking` and no inheritance between stages; there is no top-level `models:` map
either.

```yaml
  - name: Prove
    mode: branch
    default_track: careful
    tracks:
      - name: careful
        executor: { type: roster, roster: { manifest: capsules/prover/murmur.yaml }, template: templates/brief.md, model: opus, effort: high, thinking: enabled }
      - name: quick
        executor: { type: roster, roster: { manifest: capsules/prover/murmur.yaml }, template: templates/brief.md, model: haiku }
    advance_on: executor_success
```

**The id.** After trimming, at most 200 characters of letters, digits and `. _ - : / @ + [ ]`,
starting with a letter or digit. Whether a driver serves it is the driver's to say when the run
starts: under `transport: process` the harness takes any string. An id that passes and is not
served fails at launch with mur's own error, which stalls the card with "the run did not start: …".

**The effort word.** After trimming, one word of at most 64 (`EFFORT_MAX`) letters, digits, `-`
and `_`, starting with a letter or digit. The word is the provider's own, so nexus never checks it
against a driver: `turbo` loads. At launch, before any request, mur refuses with `E-RUN-070` a
value the serving driver does not declare for the model (`inference.effort is '<v>', which driver
<name>@<version> does not take for model '<model>'; it takes: <declared>`), and the card stalls with that line:
`the run did not start: error[E-RUN-070]: …`.

**Thinking** is `enabled` or `disabled`, as text after trimming. YAML `true` and `false` are
refused, as is anything else. mur refuses a value the driver does not declare, as for effort.

**Inheritance.** An effort word belongs to its model, so:

| The executor sets | Model | Effort | Thinking |
|---|---|---|---|
| `model` | the executor's | the executor's, else removed | the executor's, else removed |
| no `model` | the manifest's | the executor's, else the manifest's | the executor's, else the manifest's |

`inference.compaction` (with its own model, so it inherits neither key) and `inference.alternates`
(which name their own) are never touched.

**Refused at load**, each at field `executor.model`, `executor.effort` or `executor.thinking` with
the stage and track, all reported at once. `<key>` is the field's own name:

| Problem | Message |
|---|---|
| `model` not a string, or blank | `model must be a model id, a non-empty string; got <value>` |
| `model` not a model id (this catches an unrendered `{{ param.x }}`) | `model "<id>" is not a model id: use letters, digits and . _ - : / @ + [ ], start with a letter or digit, and keep it to 200 characters` |
| `effort` not a string, or blank | `effort must be one word, a non-empty string; got <value>` |
| `effort` not one word | `effort "<word>" is not one word: use letters, digits, - and _, start with a letter or digit, and keep it to 64 characters` |
| `thinking` anything but `enabled` or `disabled` | `thinking must be enabled or disabled; got <value>` |
| On a script executor | `a script executor runs no model; <key> is set only on a roster executor` |
| On `roster: { path }` | `a mur roster's members each run their own manifest's <key>; <key> is set only on a single capsule bound by roster: { manifest: … }` |
| On `roster: { capsule, version }` | `nexus cannot change the <key> of an installed capsule, whose manifest is inside the artifact; bind it by roster: { manifest: … } to set <key>` |
| A manifest whose top level or `inference` is not a mapping | `<key> is set, but <manifest> has no inference: block, so it runs no model` |
| A manifest that is not YAML | `<key> is set, but <manifest> cannot be read as YAML: <first line of the parser's message>` |
| A manifest that cannot be read | `<key> is set, but <manifest> cannot be read: <error>` |

The manifest checks read the file once and add one issue per key set.

**How the settings reach mur.** `mur run` has no model or effort flag, and murmur-sdk-ts
`LaunchOptions` has no such option, so nexus writes a copy of the manifest beside it,
`<stem>.nexus-model-<first 12 hex of the copy's sha256>.yaml`, that differs only in those
`inference:` settings, and launches `mur run --manifest <copy>`. `stem` is the manifest's file
name with one `.yaml` or `.yml` taken off. The name is the same for every setting, so the board's
`.gitignore` and the doltlite contract need nothing new. Beside the original, relative paths
(`inference.system_prompt_file`, `artifacts[].source`), `murmur.lock` and the project store
`.murmur/artifacts` resolve as they do for it. The copy keeps every other key and comment, and a
flow-style `inference: { … }` stays flow-style. The original is never written. A copy already
there with the same text is reused; otherwise it is written through a temporary file renamed over
it. nexus never deletes a copy: a changed manifest or setting gets a new name. A manifest whose
three settings already match (compared as values, not text) launches as it is. Admission
profiles, readiness (`nexus transit doctor`), the report store and the briefing keep using the
original manifest.

A copy that cannot be prepared (the manifest was edited since the preset loaded, or the file
system refuses the write) stalls the card before anything starts, with `the manifest with the
preset's inference settings could not be prepared: <manifest>: <reason>`.

**What each run records.** Every `capsule-starting` and `capsule-spawned` of a single capsule
carries six keys, each value with its source:

| Key | Value |
|---|---|
| `model` | the preset's, else the manifest's `inference.model`, else null |
| `effort`, `thinking` | the preset's; else null when the preset set `model`; else the manifest's; else null |
| `modelFrom`, `effortFrom`, `thinkingFrom` | `preset`, `manifest`, or null exactly when the value is |

All six are null for an installed capsule. When a copy was launched the events also carry
`modelManifest` (the copy's path; `manifest` stays the original). `formation-start` and
`script-started` carry none of them. These are payload keys, so no board migration. `show --json`
runs carry all six, after `modelFrom`, and `nexus transit logs` adds
`model <id> (<from>) · effort <word> (<from>) · thinking <value> (<from>)` to those two events,
leaving out a part whose value is null; `logs --json` prints the payloads whole.

**Resume** relaunches a run from the same copy when any of its recorded `modelFrom`, `effortFrom`
or `thinkingFrom` is `preset`, with those values; a run recorded before 6a489f68 has no effort
keys and resumes on its preset model alone. If the copy cannot be prepared, resume refuses with
`card <n> cannot be resumed at <address>: the manifest with the inference settings its run used
(<settings>) could not be prepared: <reason>`, where `<settings>` lists the set values in the
order model, effort, thinking (`model haiku, effort low`). Retry and rerun launch through the
engine, so they take the preset's current settings.

The board's `.gitignore` lists `*.nexus-model-*.yaml` beside `murmur.nexus-launch.yaml` and
`murmur.nexus-chat.yaml`. An existing `.gitignore` is never rewritten, so an older board needs the
line added by hand.

### Script

```yaml
executor:
  type: script
  apply: |
    # card fields injected as shell variables
    echo "${card_id} ${title}"
  reverse: |
    # cleanup — runs when a card moves backward past this stage
```

Card field values (universal and custom) are injected as shell variables, along with
`${workspace}` (the provisioned workspace handle's URI). Exit 0 = success, subject to the stage's
`post_conditions`; the card then follows its `advance_on`. Non-zero = card `stalled`.

**A script executor files no task report**, so a stage using one has no progress signal and routes
only one outcome: its refusal. Exit 99 (`SCRIPT_REFUSAL_EXIT`), not stopped by transit, on a
single-script stage whose `on_outcome.rejected` is a `return_to` is the outcome `rejected`; the card
goes back by that exit, and the last 20 lines (at most 2,000 characters, read from the last 64 KiB)
of the run's output file become a stage note for the target stage, origin the script stage. Any
other non-zero exit, a signal, a timeout, a stop, and exit 99 without that exit stall the card. Its deliverables are the `<kind> <uri>` lines it writes to the file named in
`$TRANSIT_DELIVERABLES` (see "As built"). That is the trade for not running a capsule.

`apply` and `reverse` are independent — the reverse may have a completely different order and set
of commands. Both are required together; a script executor declaring only `apply` fails preset
validation.

### As built (b9c5077b)

**The preset author is trusted like any code in the repository.** A script runs on the host,
outside any capsule, with the transit driver's own environment and credentials, `git` and `gh`
logins included. Nothing sandboxes it. A card field named like an environment variable (`PATH`,
`HOME`) replaces that variable for the script; this holds for `apply` and `reverse` alike.

**What runs (as built, ee90cf0b).** The tick runs a script's `apply` wherever the preset puts it:
as a stage's own executor, or on a `mode: branch` or `mode: fan_out` track. Each runs under its own
key's lease, the stage or `Stage.track`. On a fan-out the script's outcome is the track's result,
which the join reads like a capsule track's; on a branch, success follows `advance_on` and anything
else stalls the card on that track. A script run is claimed, fenced and released like a
capsule run, and reserves 0 capsules: it counts against `concurrency`, `stage_slots`, `epic_slots`
and the workspace budget, and not against `max_concurrent_capsules` or `--max-capsules`. Because
no capsule ceiling holds it, a script stage that sets no `concurrency` (or `concurrency: null`)
runs at most 2 cards at once (`DEFAULT_SCRIPT_CONCURRENCY`); `concurrency: <n>` sets another
number and `concurrency: unlimited` turns the cap off. A stage whose tracks mix a script and a
roster keeps the capsule stage's meaning: no `concurrency`, no cap.
`preflight` probes `network` and `registry` as for any stage; `credentials` passes unchecked,
because the stage binds no manifest.

**How it runs.** `apply` and `reverse` go through one runner, `src/transit/run/script.ts`:

| | |
|---|---|
| Command | `/bin/sh -c <script>`, in its own process group |
| Directory | the card's workspace, or the project directory when the stage has none |
| Environment | the driver's, then `card_id`, `number`, `title`, `stage`, `epic`, each card field by name, then `workspace`, then `track` (the track's name) on a track (as built, ee90cf0b), then for `apply` only `TRANSIT_DELIVERABLES` (the run's deliverables file; neither a card field nor the driver's environment can set it, and a `reverse` never has it), then `NEXUS_TRANSIT_SCRIPT_ID` (the run id). Every process the script starts inherits it |
| Bound | `timeout_secs`, 300 by default |
| End | at the timeout, on a stop, and when the shell exits, every process left in its group gets SIGTERM, then SIGKILL after 5 s. A process that should outlive the script must leave the group itself, with `setsid` |
| Run id | `scr_<pgid>_<first 8 hex of sha256(the leader's start time)>`. Another process ends the group only while the process at that pid still has that start time or, once the leader has exited, while a process left in the group carries `NEXUS_TRANSIT_SCRIPT_ID=<run id>`. A script that clears its environment can only be ended by the driver that runs it |
| Output | stdout and stderr, appended to `<project>/.nexus/transit/scripts/<card id>/<first 8 hex of sha256(address)>-<fence>.log` (file 0600, directory 0700). It is kept after the run, and `show`, `status` and the tick name it; `nexus transit logs <card> --output` prints it. A reverse script appends to `<project>/.nexus/transit/scripts/<card id>/<first 8 hex of sha256(address)>-reverse-<epoch ms>.log` (the address is the stage, or `Stage.track` for a track's reverse, as built ee90cf0b), which the intervention's plan names, as does a failed reverse's stall reason |

**The verdict.** A script files no report, so its exit status decides:

| End | Outcome | Summary and stall reason |
|---|---|---|
| exit 0 | `success` | `the apply script of "<address>" exited 0; its output is in <file>` |
| exit N | `failed` | `the apply script of "<address>" failed (exit N)[: <first stderr line>]; its output is in <file>` |
| a signal | `failed` | `… failed (signal SIGTERM)[: …]; …` |
| the timeout | `failed` | `… failed (timed out after <timeout_secs>s)[: …]; …` |

`<address>` is the stage's name, or `Stage.track` for a track's script. `<first stderr line>` is the
first non-blank stderr line, trimmed. A success then follows `advance_on`; anything else stalls the
card with the summary as its reason.

**Deliverables.** Before the tick runs `apply`, it creates an empty file,
`<project>/.nexus/transit/scripts/<card id>/<first 8 hex of sha256(address)>-<fence>.deliverables`
(file 0600, directory 0700, outside the workspace, kept after the run), and names it in
`TRANSIT_DELIVERABLES`. The script may write one `<kind> <uri>` line per document to it. Only after
an exit 0 that transit did not stop is the file read; after any other end nothing is attached and the
report's `extra.deliverables` is `null`. A script that removes the file, or writes nothing, attaches
nothing and succeeds as before. Each line is checked:

| Rule | Refusal (`line <n> "<line>": <why>`) |
|---|---|
| The whole file is at most 65 536 bytes | `the deliverables file is larger than 65536 bytes` (the file is refused whole) |
| Lines split on `\n`, one trailing `\r` stripped, numbered from 1; a blank or whitespace-only line is skipped | |
| No C0 control but tab, no DEL, no C1 control | `the line holds a control character` |
| The kind is the first whitespace-delimited token; the uri is the rest, trimmed, and may hold spaces | `expected "<kind> <uri>"` |
| The kind is one of the preset's `deliverable_kinds` | `kind "<k>" is not one of the preset's deliverable_kinds` |
| … and in the stage's `produces` | `stage "<stage>" does not list kind "<k>" in produces` |
| A uri with a scheme other than `file:` is a URL, accepted as written | |
| A `file:` URI or an absolute path is refused | `uri "<u>" is not a URL or a path relative to the workspace` |
| A relative path needs a workspace | `uri "<u>" is relative and stage "<stage>" runs without a workspace` |
| … and must stay inside it (`path.posix.normalize` is not `..` and does not start with `../`) | `uri "<u>" leaves the workspace` |

`<line>` is the line trimmed, cleaned of control characters and cut at 200 characters. A file that
is not a regular file is refused with `<file> is not a regular file`, and one that cannot be read
with `<file> could not be read (<code>)`. It is all or nothing: when every line checks, each
becomes a deliverable produced by the run's address (the stage, or `Stage.track` for a track's
script, as built ee90cf0b; its kinds are still checked against the stage's `produces`), as a capsule's are, stored with the uri exactly as
written and a name that is a URL's last path segment (else its host) or a path's basename; a
repeated `(kind, uri)` is kept once. A later stage's `requires` can depend on it, and `show` and
`deliverables` list it. When any line does not check, nothing is attached and the run fails with
`the apply script of "<address>" exited 0, but its deliverables did not check: <p1>; …; its output is
in <file>`, naming at most five problems and then `and <k> more`; the tick line reads `script; exit
code decides (deliverables refused)`. Transit never opens the file a uri names, except for a
post-condition.

**`post_conditions` on a script stage check the deliverables this run attached**, as a capsule
run's do. Before a6fd1190 they read the card's deliverables as they stood, because a script could
attach nothing; now that a script stage attaches its own, a document an earlier run left on the
card no longer satisfies them. Deliverables that checked are attached even when a post-condition
then fails. A relative uri resolves against the script's workspace. A failure reads
`post_conditions failed: …. The run reported: <summary>`.

**Restarts and interventions.** `stop`, `mv` and every intervention that seizes the card's lease
end the script and its group; the driver's result for it is then dropped. A driver that restarts
ends every script it inherited before it stalls the card. A track's script is ended the same way.

**Reversing a stage with tracks (as built, ee90cf0b).** A backward move or `restart` over a stage
with tracks reverses each track that produced output on the card (a report at the stage on that
track, a deliverable produced by `Stage.track`, or a live lease on `Stage.track`), in track
declaration order. A script track runs its `reverse`, with `track` set, in that track's workspace
(or the project directory); a roster track's run claims are removed. A failing reverse stops the
move there, naming `Stage.track`, and no later reverse runs.

---

## Workspace Providers

The runtime needs one thing from a workspace: an isolated, addressable, mutable place to work,
provisioned for a card and releasable afterwards. Git worktrees are one implementation, not the
concept (ADR 0012).

```yaml
workspace_provider:
  type: git-worktree | git-clone | tmpdir | object-prefix | dolt-branch | none
  config: { … }
```

| Provider | Provisions | Use case |
|---|---|---|
| `git-worktree` | A worktree at `<parent>/<repo-name>-worktrees/<card_id>/` | Coding |
| `git-clone` | A self-contained clone at `<parent>/<repo-name>-clones/<card_id>/`, its `.git` inside it | Coding in a capsule that runs git |
| `tmpdir` | A scratch directory | Document / research |
| `object-prefix` | An `s3://` / `gs://` prefix | Cluster deployments, media |
| `dolt-branch` | A branch of a Dolt database | Data pipelines |
| `none` | Nothing; the formation runs stateless | Pure-inference stages |

**`budget` belongs to the provider, not the stage.** A workspace **outlives the stage that created
it** — a card provisioned at Work still holds it at Review and Publish — so no per-stage limit can
bound its resource use. The budget is declared on the provider and enforced as an admission rule at
the stage that *provisions*, which is the first stage using that provider for a given card. Cards
queue upstream when it is full. A workspace on disk counts whatever the card's state, archived
included, until it is torn down — by a `release_workspace` stage, or by `nexus transit archive`, which
tears an archived card's workspace down through its provider (keeping it, and its budget place, while
it holds uncommitted or unpushed work).

**Provider config is board-level, overridable per stage, and stages sharing a workspace must agree.**
The prototype makes its branch strategy project-wide *"because several stages act on branches and all
of them must agree on one answer"* — that reasoning generalises past git and is the rule here.

The provisioned handle is passed to the executor as `${workspace}` (script) or as the launch
workdir (roster). **Provisioning is deterministic:** the same `(card_id, stage)` always yields the
same handle, which is what makes a re-run after lease expiry address the same workspace rather
than a fresh one.

The `git-worktree` provider retains the placement analysis previously recorded under
`CONTEXT.md` § Workspace: a sibling directory outside the repo working tree (immune to
`git clean -fdx`, no `.gitignore` entry needed, still discoverable), and a filesystem allowlist
granting exactly the two prefixes — the repo path and its `-worktrees` sibling — rather than one
wide grant to their shared parent.

| Provider | `config` key | Default |
|---|---|---|
| `git-worktree` | `repo` | the project directory |
| `git-worktree` | `base` | `<parent>/<repo-name>-worktrees` (the only tokens); must be outside the checkout, its git common directory and the project directory |
| `git-worktree` | `branch_prefix` | `transit/`; a card's branch is `<branch_prefix><card_id>` |
| `git-worktree` | `start_point` | `HEAD` |
| `git-clone` | `repo` | the project directory |
| `git-clone` | `base` | `<parent>/<repo-name>-clones` (the only tokens); must be outside the checkout, its git common directory and the project directory |
| `git-clone` | `branch_prefix` | `transit/`; a card's branch in its clone is `<branch_prefix><card_id>` |
| `git-clone` | `start_point` | `HEAD` |
| `git-clone` | `depth` | unset, a full clone; a positive whole number makes a shallow clone of that many commits |
| `git-clone` | `origin` | the source repository's `origin` URL, else the source itself |
| `git-clone` | `fetch` | `false`; `true` fetches `start_point` from origin for each new clone; `every_run` makes a new clone from `start_point` fetched from origin before every run of the stage, replacing the one there (see "Starting from origin: `fetch`"). `every_run` is refused with `push: stage` and on a `fan_out` stage's tracks |
| `git-clone` | `push` | unset; `stage` pushes the card's branch to origin after each run, and makes a clone where none is from that branch (see "Card work on origin: `push`"). Needs an origin URL; does not need `fetch` |
| `git-clone` | `ignore_untracked` | unset (none); a list of gitignore-style patterns, matched from the clone's top level (`["*.profraw", "coverage/"]`). Untracked files matching one never keep a clone at teardown and go with it, as ignored files do; changes to tracked files always keep it. Refused: not a list, an empty pattern, a non-string, a pattern starting with `!`, a pattern holding a NUL or a line break |
| `tmpdir` | `root` | `<tmpdir>/nexus-transit-workspaces/<project-name>-<hash>`; must be outside the project directory |

A `git-clone` clone never uses alternates, even when the source repository does, so it stays whole
when the source is gone. Its teardown refuses uncommitted changes (untracked files matching
`ignore_untracked` left out), and commits held only by the clone's own branches, tags, notes, stash
or detached HEAD that the trunk does not already hold (a tag the source holds at the same commit
does not count; see "Merged work" below).

The card's capsule can write all of its clone, `.git` included, and nexus runs git there on the
host to preview a reset, reset and tear down. That git:

- never runs the clone's hooks or fsmonitor, never runs git in a submodule, and never reads the
  user's global or system git config;
- refuses a clone whose `.git/config` sets a key outside this allowlist, naming the keys and
  changing nothing:

  | Section | Keys |
  |---|---|
  | `core` | `repositoryformatversion`, `filemode`, `bare`, `logallrefupdates`, `ignorecase`, `precomposeunicode`, `symlinks` |
  | `extensions` | `objectformat`, `refstorage` |
  | `user` | `name`, `email` |
  | `pull` | `rebase`, `ff` |
  | `push` | `default`, `autosetupremote` |
  | `commit`, `tag` | `gpgsign` |
  | `advice` | any key |
  | `remote.<name>` | `url`, `pushurl`, `fetch`, `push`, `tagopt` |
  | `branch.<name>` | `remote`, `merge`, `rebase`, `pushremote` |

- refuses a clone with a populated submodule.

A `git-worktree` worktree shares the source repository's config and hooks, which the capsule
cannot write, but the capsule can write the worktree's files and its `.git` file. nexus's git on
the host, previewing a reset, resetting and tearing down:

- never runs git in a submodule;
- refuses a worktree with a populated submodule, changing nothing;
- treats a worktree whose `.git` file names any gitdir other than the one git registers for that
  worktree as foreign.

`rerun`, `restart` and `delete` read a `git-clone` or `git-worktree` workspace only once the card's
run has stopped. `rerun` (and a `retry` that falls back to it) resets such a workspace to the commit
recorded by the visit's `workspace-entered` event, after the same trust check, with `git clean -ffd`
so ignored files stay, then puts back the working tree and index saved when the card entered (held
under `refs/worktree/transit/entry/`, which a `git-clone` teardown ignores and a `git-worktree`
removes with the worktree); `delete` resets to the base with `-ffdx`. `nexus transit shell` opens the user's own shell in the clone, where git does run
the clone's config and hooks. `git-clone` needs git 2.32 or newer.

#### Starting from origin: `fetch`

Without `fetch`, a new clone starts from `start_point` as the source checkout has it, and the
checkout goes stale as soon as a pull request merges somewhere else. Set `fetch: true` on any board
whose merges happen outside this checkout, such as a board whose pull requests merge on GitHub.
Each new clone then starts from `start_point` as origin has it now.

- **The URL.** The fetch reads the URL the clone's `origin` is set to: the `origin` config key
  when it is set, else the source checkout's `origin` remote URL. A preset with `fetch: true` and
  neither is refused.
- **The start point.** With `fetch: true`, `start_point` names a branch on origin:

  | `start_point` | Fetches |
  |---|---|
  | `HEAD` (the default) | the branch origin's HEAD names when the clone is made |
  | `<b>`, `origin/<b>`, `refs/heads/<b>`, `refs/remotes/origin/<b>` | origin's branch `<b>`, which the checkout need not have |

  Any other form is refused: a commit id, `~`, `^`, `:`, `..` or `@{`, and any other `refs/…` such
  as a tag.
- **The fetch.** nexus first clones the source checkout locally into the staging directory, as
  without `fetch`. It then fetches the branch from origin into that staging clone, as
  `refs/remotes/origin/<b>`, with the host user's own git, config and credentials. The fetch is
  plain git in the driver's process, never inside a capsule, and never in a clone a capsule has
  had. The card's branch starts at the fetched commit, which becomes the record's base commit.
  `origin/HEAD` is a symbolic ref to `origin/<b>`, so `git rev-parse --abbrev-ref origin/HEAD`
  and `git diff origin/HEAD` work as before. The record gains `fetchedFrom` (the URL) and
  `fetchedRef` (`refs/heads/<b>`).
- **The checkout stays untouched.** The fetch writes nothing in the source checkout: no working
  tree, index, HEAD, branch, remote-tracking ref, `FETCH_HEAD` or config change.
- **A failed fetch waits.** When the network, credentials or a missing branch stop the fetch, or
  git does not finish within 300 seconds, nothing is made: no clone, no record and no staging
  directory. nexus never falls back to the checkout's commit. The card does not stall. Its claim is
  released, its stage, status and position do not change, and the next tick tries again. One
  `workspace-fetch-failed` event is written per streak of the same failure. The tick line and
  `nexus transit show <card>` read:

  ```text
  waiting    card 3  Build  start point "HEAD" could not be fetched from https://github.com/o/r.git: no access: origin says there is no such repository, which is also what GitHub answers a credential that cannot see a private repository; check the URL and that the credential has access to it; git said: fatal: repository 'https://github.com/o/r.git/' not found; the next tick tries again
  waiting  start point "HEAD" could not be fetched from https://github.com/o/r.git: no access: origin says there is no such repository, which is also what GitHub answers a credential that cannot see a private repository; check the URL and that the credential has access to it; git said: fatal: repository 'https://github.com/o/r.git/' not found; the next tick tries again
  ```

  Any user name or password in the URL is printed as `***`.
- **`show` names the base.** The workspace line of a `present` or `missing` workspace ends
  `· base <commit, 12> from <start_point> fetched from <url>`, or `· base … in <checkout>` for a
  base from the checkout (a `git-worktree` workspace included).
- **Making a deleted clone again.** A `missing` clone whose base the checkout lacks fetches it
  again from the URL its record names. If origin no longer has that commit, the provision fails
  with `workspace <path> cannot be made again: its base <commit>, fetched from <url>, is no longer there`.
- **Reset and teardown work as without `fetch`.** The clone holds its base, so a reset to the
  base or to a stage's entry point works, and a clean clone at the base tears down.
- **A kept branch wins.** A card coming back after `keep_branch: source` starts from its kept ref,
  and nothing is fetched. With `push: stage`, the card's branch on origin comes first (below).

##### A new clone for every run: `fetch: every_run`

`fetch: true` reads `start_point` once, when the clone is made; the clone is then kept for the
card's later runs, and a rerun or a degraded retry resets it to where the card entered the stage.
A stage that judges what origin's main holds now (MAP's Observe) needs `fetch: every_run`: its
stage gets a new clone of `start_point`, fetched from origin, before **every** run (a first run, a
later visit, a retry, a rerun, a re-dispatch after a crash).

- **What every-run provisioning does.** Under the workspace lock, an `absent` or `missing` clone is
  made as `fetch: true` makes one. A `present` one is replaced: the new clone is built in the
  staging directory, and only once it is whole is the old directory removed and the new one
  renamed into place, with a new record. No git runs in the old clone. Nothing the previous run
  left survives: no changed, untracked or ignored file and no local commit. A kept branch and
  `push`'s card branch are not read.
- **A failed fetch** throws `fetch-failed` and leaves the old clone, its record and the checkout as
  they were; the card waits as above and nothing is launched, so a run never falls back to the old
  clone.
- **The record** is what `fetch: true` writes, plus `everyRun` `"true"`.
- **The stage entry.** Every new clone gets its own `workspace-entered` event, written even when the
  visit has one already, with `source` `"every-run"`, `startPoint` and `replaced` (the replaced
  clone's base commit, or null). A rerun resets to the latest entry whose `source` is
  `"rerun-from-main"` or `"every-run"`, else to the earliest. `nexus transit logs` ends the line
  with `· new clone of <start_point> for this run, replacing <commit, 12>`.
- **Refusals.** The provider refuses `every_run` with `push: stage` (`invalid-config`) when it is
  made, so a card at that stage stalls naming it. At load, the preset is refused when a `fan_out` stage's track would run with an every-run provider, and when an
  every-run git-clone provider has the same `repo` and `base` (as written, defaults
  `.` and `<parent>/<repo-name>-clones`) as a git-clone provider that keeps its clone: the two
  would share each card's clone. Give the every-run provider a `base` of its own.
- **Refusals at run time.** A provider that keeps its clone refuses (`config-mismatch`) a clone
  whose record says `everyRun`; an every-run provider refuses a kept clone made by another stage. It
  takes over a kept clone made by its own stage, so an existing Observe clone made under
  `fetch: true` moves over on its next run with no cleanup.

###### As built (ff37ed6b)

- **The seam.** Before this card, `start_point` was read only when a clone was made: by
  `GitCloneProvider.create`/`createFrom` for an `absent` workspace, by `recreate` (the recorded
  `startPoint`) for a `missing` one, and by `startPointTip` only for `rerun`/`retry --from-main`.
  `provision` of a `present` clone returned `created: false` and read nothing, and every dispatch
  calls `provision`; a rerun and a degraded retry reset the clone to the visit's
  `workspace-entered` commit. So a stage like MAP's Observe judged the commit its clone was first
  made at, every time.
- **What changed.** Only when `start_point` is read: with `fetch: every_run`, `provision` reads it
  again, and fetches it from origin, on every call. Its shape did not change. `start_point` alone
  could not be the switch, because MAP's board provider (Plan, Work, Review) also says
  `start_point: main` and builds on the card's commits; `fetch` already said when `start_point` is
  taken from origin, so `every_run` is its third answer. MAP's change is one line of its preset.

##### Rebasing onto the current start point before a run: `rebase_on_start`

`fetch: true` reads `start_point` when the clone is made; a card held in an earlier stage then
builds on the start point of when it entered the board. A stage key, `rebase_on_start: true`,
moves the card's clone onto the current tip before **every** run of that stage (a first run, a
later visit, a retry, a rerun, a re-dispatch after a crash), keeping its work.

- **Where it runs.** In the tick, after provisioning (and after any `workspace-restored` or
  `workspace-unshelved` event) and before the visit's `workspace-entered` is written, so a rerun of
  the stage resets to the rebased HEAD. Skipped when this dispatch's provision made an `absent`
  clone from `start_point` (no kept branch, no card branch on origin, no shelf), which starts at the
  tip already. A `missing` clone, made again at its recorded base, is rebased.
- **The tip.** `startPointTip`, as `rerun --from-main` reads it: with `fetch: true` from origin
  through the fetch relay (below), else the commit `start_point` names in the checkout. A
  `fetch-failed` waits as a provisioning fetch does (one `workspace-fetch-failed` per streak); any
  other error stalls with `the card's clone could not be rebased onto start point: <message>`.
- **The rebase.** `WorkspaceProvider.rebase(handle, { onto })` (git-clone only; null for tmpdir and
  git-worktree). Under the workspace lock and the hardened context, after the trust check, with HEAD
  on the card's branch and no rebase, merge, cherry-pick or revert under way. The card's own
  commits are those reachable from its branch and from neither the tip nor the base. Outcomes:
  `current` (HEAD holds the tip and the base is the tip: nothing written), `adopted` (HEAD holds the
  tip: only the record's `baseCommit` changes), `moved` (no commits of its own), `rebased`,
  `conflict`, and `refused` (`untrusted`, `not-on-branch`, `in-progress`, and `rewritten`: the base
  is not in the tip's history and the card has commits of its own).
- **How.** Uncommitted paths (`git status`, ignored files left out) go into one temporary commit
  (fallback identity, no hooks, no signing); `git rebase --no-autosquash <tip>` runs with
  `gc.auto=0`, `rerere.enabled=false`, `rebase.autoStash=false`, `rebase.updateRefs=false`,
  `commit.gpgsign=false`, no editor, and the clone's `user.name`/`user.email` else
  `nexus transit <transit@nexus.invalid>` as committer; when the base is not in the tip's history
  (and there are no own commits) only the temporary commit is replayed
  (`git rebase --onto <tip> HEAD~1`). The temporary commit is then undone with `reset --mixed`.
  Merge commits are linearised; a commit already in the tip or emptied by it is dropped
  (`skipped`). The record's `baseCommit` becomes the tip.
- **`origin/<trunk>`.** On `adopted`, `moved` and `rebased`, before the record is written, the
  clone's remote-tracking ref for `start_point`'s branch is set to the tip with a local
  `git update-ref --no-deref` (nothing is fetched again; the tip is already in the clone as
  `refs/remotes/nexus-transit/start-point`). With `fetch: true` it is `refs/remotes/origin/<b>`
  for a branch `start_point`; for origin's HEAD, the target of the clone's symbolic
  `refs/remotes/origin/HEAD`, or `refs/remotes/origin/HEAD` itself when it is a plain ref. Without
  `fetch`, `git rev-parse --symbolic-full-name <start_point>` in the checkout: `refs/heads/<b>` or
  `refs/remotes/origin/<b>` gives `refs/remotes/origin/<b>`; anything else (a tag, a commit id, a
  revision expression, a detached HEAD) moves no ref. A ref already at the tip is not written. A
  failed write is `provider-failed` with the record unchanged; the next rebase onto the same tip
  is `adopted` and writes both.
- **A conflict.** The rebase is aborted and the temporary commit undone: HEAD, the branch, the
  working tree's bytes and the untracked files are as they were, the record is unchanged and
  nothing is left under `.git/rebase-*` (a staged path comes back unstaged). Under one fenced write,
  `workspace-rebase-conflict` { stage, track, path, startPoint, source, from, ref, previousBase,
  tip, at, paths, actor } (`at` { commit, subject } or null for the uncommitted changes), an `error`
  event and the stall, with the reason
  `the card's work does not rebase onto start point "<sp>" at <tip12> (<from>): commit <at12> "<subject>" conflicts in <paths, at most 5, then "and N more">; the clone is as it was. Rebase it by hand in <path> (git rebase refs/remotes/nexus-transit/start-point) and run nexus transit retry <n>, or send it back with nexus transit restart <n> <address>`
  (`its uncommitted changes conflict` when `at` is null). Nothing launches and no
  `workspace-entered` is written.
- **A refusal** stalls with `the card's clone could not be rebased onto start point "<sp>": <message>`.
- **A move.** `adopted`, `moved` and `rebased` write `workspace-rebased` { stage, track, path,
  startPoint, source, from, ref, outcome, previousBase, base, previousHead, head, commits,
  rewritten (at most 20 { from, commit, subject }), skipped, carried (at most 20 paths), tracking
  ({ ref, previous }: the ref moved and the commit it held before, null when it did not exist; or
  null when no ref was moved), actor }
  and print `rebased    card <n>  <address>  onto <sp> <base12> (was <previousBase12>)`, ending
  `, <k> commit(s) of its own replayed` for `rebased` and `, already on it` for `adopted`.
- **Load refusals,** at the stage's `rebase_on_start`: on a stage where nothing runs; on a run
  whose effective workspace is not `git-clone` (one per offending track); on a `fan_out` stage; on
  a git-clone with `fetch: every_run`. It is not a track key.

##### The fetch relay

Every fetch of `start_point` into an existing clone with `fetch: true` (`rerun`/`retry
--from-main`, `restart`, `rebase_on_start`, and the teardown's merge check) goes through a bare
relay nexus owns, `<base>/.nexus-transit/fetch.git`, made with `git init --bare` on first use:
plain host git, with the user's own config and credentials, runs
`-c gc.auto=0 fetch --no-tags --no-recurse-submodules --no-write-fetch-head <url> +<ref>:refs/nexus-transit/start/<card id>`
there (no `--depth`, so the merge base of an old shallow base and the new tip stays reachable),
then the hardened context fetches that ref from the relay into the clone as
`refs/remotes/nexus-transit/start-point`. The relay step holds the relay's lock nested inside the
clone's, and the relay ref is deleted after each fetch. Error texts are those of a direct fetch.
The relay keeps every object it fetched and is never pruned. Its name starts with `.`, so it is
never a card's workspace or counted in a budget.

#### Card work on origin: `push`

Without `push`, a card's commits live only in this host's clone: a clone deleted, or a card picked
up by a driver on another host, starts again from `start_point` and every earlier stage's work is
gone. With `push: stage`, the card's branch, `<branch_prefix><card id>`, lives on origin too.

- **When it pushes.** After each run of a stage or track ends, whatever its verdict, except a run
  ended by `nexus transit stop`, the driver pushes the card's branch (its tip, never `HEAD`) to
  origin. The push runs inside the tick, after any `commit_deliverables` commit and before the
  run's result is written, and can take up to the same 300 seconds a fetch can.
- **Host credentials, through a relay.** The push runs on the host with the user's own git config
  and credentials (credential helpers, ssh keys, `insteadOf`), never inside a capsule and never
  under the clone's own config. After the clone's trust check, plain git fetches the card's branch
  from the clone into a bare relay repository nexus owns, `<base>/.nexus-transit/push.git`, under
  `refs/nexus-transit/push/<card id>`, and pushes it from there to the provider's URL (the
  `origin` config key, else the source checkout's `origin` remote), never to a URL read from the
  clone. The relay ref is deleted after each push. A clone that fails the trust check, borrows
  objects through alternates, or has no card branch is not pushed, and the push fails with that
  reason. A clone's planted `pushurl`, `pre-push` hook or `core.sshCommand` never runs.
- **The lease, never a plain force.** A push origin rejects as a non-fast-forward (a `rerun` or a
  backward move rewrote the branch) is tried once more with `--force-with-lease` to the commit
  this board last recorded pushing (the latest `workspace-pushed`, across restarts). If origin's
  branch is anywhere else, someone else moved it, and the push fails with
  `card branch "<b>" on <url> is not where this board last pushed it (<commit, 12, or "never pushed">), and <tip, 12> does not build on it; push or delete that branch there yourself`.
- **A failed push waits.** A push that fails does not change the run's verdict, report,
  deliverables or routing: the result is applied as it would be without it. The card then waits,
  like a failed fetch: it starts no further stage, its workspace is not released, and every tick
  tries the push again; once one succeeds the card goes on, in the same tick. One
  `workspace-push-failed` is written per streak of the same reason. The tick lines and
  `nexus transit show <card>` read:

  ```text
  pushed     card 3  Build  transit/crd_… at 0123456789ab to https://github.com/o/r.git
  pushed     card 3  Build  transit/crd_… at 0123456789ab to https://github.com/o/r.git (forced over 89abcdef0123)
  pushed     card 3  Build  transit/crd_… at 0123456789ab to https://github.com/o/r.git (already there)
  waiting    card 3  Build  card branch "transit/crd_…" could not be pushed to https://github.com/o/r.git: fatal: unable to access …; the next tick tries again
  waiting  card branch "transit/crd_…" could not be pushed to https://github.com/o/r.git: fatal: unable to access …; the next tick tries again
  ```

  Any user name or password in a URL is printed and stored as `***`. The waiting line in `show`
  comes before any other wait, whatever the card's status.
- **Restoring on another host.** When the driver makes a clone where none is (`absent`: no clone
  and no record on this host; `missing`: the record is here and the directory is not), it first
  looks the card's branch up on origin (`git ls-remote`, plain host git in the staging directory).
  When origin has it, the clone starts at its tip, before a kept branch, `fetch` or `start_point`;
  `origin/HEAD` is not moved. The record is written new, with that commit as its base,
  `startPoint` and `fetchedRef` `refs/heads/<b>`, `fetchedFrom` the URL, and `restored` `true`, so a
  reset to the base keeps the earlier work. Only when origin has no such branch does the clone
  start as without `push`. A lookup that cannot reach origin waits as a failed fetch
  (`workspace-fetch-failed`), with `card branch "<b>" could not be looked up on <url>: <git's words>`.
- **Rewinding a restored clone.** A `rerun` or backward `mv` resets a clone that is on this host to
  the stage's entry point, as without `push`. A clone restored from origin starts at the branch's
  tip, and a rerun does not rewind it. A rerun of the card's current stage starts at that stage's
  entry point anyway, since the last push was the previous stage's end.
- **`restart` starts over.** After `nexus transit restart <card> <stage>` the next clone starts from
  `start_point`, not from the branch on origin, until the card pushes again; that push goes over
  the old branch with the lease.
- **Events.** `workspace-pushed` `{ stage, branch, url, commit, forced, unchanged, actor }`,
  `workspace-push-failed` `{ stage, branch, url, reason, actor }` and `workspace-restored`
  `{ stage, path, url, ref, commit, actor }`; `stage` is the run's address. `nexus transit logs`
  prints each on one line.
- **Release.** A successful push sets the clone's `refs/remotes/origin/<b>` to the pushed tip, so a
  pushed clone tears down at a `release_workspace` stage with no `workspace-kept`.
- **`depth`.** A shallow clone pushes only if origin holds the commits at the shallow boundary;
  pair `depth` with `fetch: true` so the clone starts from origin's own commits.

Shipped presets do not set `push`.

#### Committing deliverables: `commit_deliverables`

A stage that produces deliverables in a `git-clone` workspace keeps them in this host's clone unless
something commits them. With `commit_deliverables: true`, after each run (not one ended by `stop`)
nexus commits every file the run attached that lies inside the clone, and only those files, on the
card's branch, with the message `transit: <address> deliverables for card <n>`, before the push.
URLs and files outside the clone are left out; other changes stay as they were. Files already
committed with the same bytes make no commit. The commit runs with the hardened git that runs in
every clone, and when the clone sets no `user.name`/`user.email` it commits as
`nexus transit <transit@nexus.invalid>`. A refusal (HEAD not on the card's branch, a failed trust
check) is a `warning` tick line and never changes the run's verdict. The deliverable's row then
names the new commit; one still not committed shows as `not committed: …` in `deliverables` and
`show`, as before.

A stage that produces deliverables in a `git-clone` workspace without `commit_deliverables` loads
with a warning, printed by every command that loads the preset (`tick`, `run`, `daemon`,
`capacity`, `event` and the daemon's preset reload):

```text
warning: <preset>:<line>: stage "Build", produces: nothing in the preset commits these deliverables (spec): unless the stage's capsule or script commits each file, it stays in this host's clone and does not travel with the card's branch; set commit_deliverables: true to have nexus commit them after each run
```

A tracks stage gets one warning per `git-clone` track. `tmpdir`, `git-worktree` and `none` get none.

A kind the preset means to leave uncommitted can be marked, with one line saying why, in the
top-level `uncommitted_deliverables` (as built, 57038596):

```yaml
uncommitted_deliverables:
  - { kind: spec, reason: "kept in .transit/ on purpose" }
```

A marked kind is left out of the warning above on every command that loads the preset: a stage
that produces only marked kinds gets no warning, and one that produces marked and unmarked kinds
gets the same warning listing only the unmarked ones. `nexus transit doctor` lists the marks
once, before anything else it prints on stdout, and in its `--json` document as
`uncommittedDeliverables` (`[{ kind, reason }]`, `[]` without marks):

```text
deliverable kinds left uncommitted on purpose:
  spec  kept in .transit/ on purpose
```

The mark changes nothing about what is committed: a `commit_deliverables: true` stage still
commits a marked kind it produces. Absent or `null` is no marks. Refusals, each naming the entry:

| Refusal | Field | Message |
|---|---|---|
| Not a list | `uncommitted_deliverables` | `must be a list; got <value>` |
| An entry not a mapping | `uncommitted_deliverables[i]` | `an uncommitted deliverable is a mapping { kind, reason }; got <value>` |
| A key other than `kind`, `reason` | `uncommitted_deliverables[i].<key>` | `unknown key "<key>" (allowed: kind, reason)` |
| `kind` missing, not a string, or not in `deliverable_kinds` | `uncommitted_deliverables[i].kind` | `"<k>" is not a declared deliverable kind (deliverable_kinds: a, b)`, or `(none are declared)` |
| `kind` already marked by an earlier entry | `uncommitted_deliverables[i].kind` | `deliverable kind "<k>" is marked uncommitted twice` |
| `reason` missing, not a string, or blank | `uncommitted_deliverables[i].reason` | `an uncommitted deliverable needs a reason: one line saying why nothing commits it` |
| `reason` (trimmed) holds a line break | `uncommitted_deliverables[i].reason` | `reason is one line of at most 200 characters; got more than one line` |
| `reason` (trimmed) longer than 200 characters | `uncommitted_deliverables[i].reason` | `reason is one line of at most 200 characters; got <n> characters` |

The reason is stored trimmed.

#### Board files in the clone: `board_files` (as built, ade67059)

A board's check scripts live in the board's folder, beside the preset; a card's capsule or script
reads them from its own clone. A top-level list names them, and every stage start copies the
board's current version of each into the card's clone, so an edit to the board reaches cards
already in flight at their next stage start:

```yaml
board_files:
  - from: scripts/stack.sh     # in the board's folder (the preset's directory)
    to: .transit/stack.sh      # in the card's clone
  - from: scripts/lib.sh
    to: .transit/lib.sh
```

- **The key.** Optional; absent, `null` or `[]` is no board files, and the board behaves exactly as
  without the key. Each entry is a mapping with exactly `from` and `to`, both required. `from` is a
  relative path in the board's folder (`Preset.baseDir`, `<project>/.nexus/transit/` for an
  installed board): after every symbolic link is followed it must stay inside that folder, and it
  must be a regular file when the preset loads. `to` is a relative POSIX path in the clone: each
  segment matches `[A-Za-z0-9._@+=,-]+` and is not `.` or `..`, the first segment is not `.git`, no
  `to` is listed twice and none is a folder of another. The charset carries no gitignore or
  pathspec magic, so `/<to>` is an anchored exclude pattern and `<to>` a verbatim pathspec.
- **Load refusals,** at the entry's `board_files[i].from` or `board_files[i].to` (`<baseDir>` is the
  preset's directory):

  | Problem | Message |
  |---|---|
  | Not a list | `board_files must be a list of { from, to } entries; got <describe>` |
  | Entry not a mapping | `each board_files entry must be a mapping { from: <file in the board's folder>, to: <path in the card's clone> }; got <describe>` |
  | `from` missing or not a non-empty string | `from must name a file in the board's folder <baseDir>; got <describe>` |
  | `from` absolute or `~` | `from is relative to the board's folder <baseDir>; got "<value>"` |
  | `from` outside | `from must stay inside the board's folder <baseDir>; "<value>" is <realpath>` |
  | `from` missing or not a file | `from "<value>" is not a file in the board's folder: <source> is missing` (or `is not a regular file`) |
  | `to` missing or bad | `to must be a relative path in the card's clone made of letters, digits and . _ - + @ = , between slashes; got <describe>` |
  | `to` into `.git` | `to may not point into .git; got "<value>"` |
  | Duplicate | `to "<to>" is listed twice` |
  | Nesting | `to "<a>" is a folder of "<a/b>"; a board file cannot be both` |

  An unknown key in an entry is `unknown key "<key>" (allowed: from, to)`. The `from` file checks
  run with the other file checks, after the structural rules; reading a preset's card fields
  (import) checks no board file.
- **When.** At every dispatch of a stage whose workspace is a `git-clone`, after provisioning (a new,
  `every_run`, restored or unshelved clone alike) and after the `rebase_on_start` move, before the
  `workspace-entered` record and before anything runs; script and roster stages alike. `tmpdir`,
  `git-worktree` and `none` workspaces copy nothing and run on.
- **Steps,** under the workspace lock, with the hardened git that runs in every clone. Everything is
  checked before anything is written:
  1. The clone's trust check (its git config and submodules); a refusal is `untrusted`.
  2. Each destination: every existing folder on the way must be a real folder, and the
     destination itself absent or a regular file; so must `.git/info/exclude` (`unsafe-path`).
  3. Each board file is read, bytes and mode (`unreadable` when missing, not a regular file or
     unreadable).
  4. `git ls-files --cached` and, when HEAD exists, `git ls-tree -r HEAD` on the destinations: a
     tracked destination is `tracked`.
  5. Each missing line `/<to>` is appended to `.git/info/exclude` in list order (a newline first when
     the file lacks one at its end; `.git/info` made when absent), written through a temporary file
     and a rename. No line is duplicated and every other byte is kept.
  6. Each file absent from the clone is `created`; one whose bytes and mode equal the board's is left
     alone, its mtime unchanged; any other is `updated`. A write makes each missing folder one at a
     time, writes `.<basename>.nexus-board-<pid>-<hex>` beside the destination with the board file's
     mode and renames it over the destination. A write that fails throws, and the card stalls.

  An excluded file is ignored by git: `git add -A`, the rebase's temporary commit, the entry
  snapshot and the teardown's untracked-file check all leave it out, so it never reaches the card's
  branch or its pull request. A reset with no `to` (`git clean -ffdxq`) deletes it, and the next
  stage start creates it again. A dropped entry's file and exclude line stay; nothing is ever
  deleted, and nothing outside the clone is written.
- **The event.** When at least one file was created or updated: one `board-files-refreshed` event,
  payload `{ stage, track, path, files, count, actor }`, `files` at most 20 `{ to, from, change }`
  (`change` is `created` or `updated`) in list order and `count` all of them. Nothing changed writes
  no event. `nexus transit logs` shows
  `board-files-refreshed  <track> · refreshed <count> board file(s) in <path>: <to> (<change>), …`,
  ending `, and N more` when `count` exceeds the files listed; the tick prints
  `refreshed  card <n>  <address>  <count> board file(s): <to>, …`, naming at most 5 and then
  `, and N more`.
- **The stall.** A refusal or a failed write stalls the card before the run, with nothing written
  for a refusal, no `workspace-entered` record and nothing run:
  `the board's files could not be refreshed in the card's clone: <message>; nothing ran. Fix it, then run nexus transit retry <n>`.
  A tracked destination's message is `<to> is tracked in the card's clone, so a refreshed copy would
  be committed with the card's work; remove it from the card's branch (git rm --cached <to> in
  <clone>, then commit) or drop it from board_files` (with ` (and N more)` after the first `<to>`
  when there are more); an unsafe one `<to> in <clone> passes through the symbolic link
  <component>; nexus writes no board file there` (or `ends at a symbolic link`, `has <component>,
  which is not a folder`, `is not a regular file`); a missing board file `<source> (board_files
  from "<from>") is missing` (or `is not a regular file`, `could not be read: <err>`).
- **Known limit.** Nothing checks between a run's end and its push. A capsule that force-adds a board
  file (`git add -f`) gets it committed, and `push: stage` pushes it; the next stage start then
  refuses with `tracked`.

#### What travels with a board

A board's state can move to another host; not everything a card touched goes with it.

| Travels | Does not travel |
|---|---|
| Board state and history (the board's content file) | Uncommitted files in a card's clone |
| The preset, its templates and capsules | Entry snapshots of uncommitted files: they live in the clone, so a rerun's restore on another host refuses `snapshot-gone` |
| Card files | `tmpdir` workspaces |
| Commits on the card's branch, once pushed (`push: stage`) | `git-worktree` branches (they live in the source repository on this host) |
| Board files (`board_files`): copied into each clone again at every stage start | |
| | Work done in a chat after the card's last run (pushed only after a run) |
| | Capsule sessions and traces |
| | Credentials (each host uses its own) |

### Giving a workspace back: `release_workspace`

A stage where nothing runs may set `release_workspace: true`; so may a script stage that works in
a workspace provider of its own (below). Each pass of the driver
(`nexus transit tick`, `run`, `daemon`), after promotion and before dispatch, looks at every card
that is not archived and sits in such a stage, and tears down any workspace one of the preset's
providers holds for it, through that provider's own `teardown`. It reads where the card is, not how
it got there: an advance, a promotion, a confirmed external event, `mv`, `restart`, and a card that was
already there when the key was added are all covered. The provider's record goes with the
workspace, so the budget stops counting the card, and a card waiting on the budget can be
dispatched in the same pass.

- **Never while something holds the card.** A card with a live lease, a run of this driver in
  flight, or a live chat hold (`nexus transit resume`) is passed over until the next
  pass. The release holds the card's chat hold itself while it tears down.
- **The provider decides.** `git-clone` refuses uncommitted changes, unpushed commits and planted
  git config; `git-worktree` refuses a locked worktree or a populated submodule; every provider
  refuses a foreign path. A refusal keeps the workspace and raises a person on the card with a
  `workspace-kept` event carrying the provider's own words. The card's stage, status and position
  do not change. While that item is open the card is not tried again; once a person has pushed,
  committed or discarded the work and run `nexus transit resolve <card>`, the next pass tries again.
- **The board remembers.** A release writes `workspace-released` with the path, the provider kind,
  the stage that provisioned it, when, and the provider's detail (for `git-clone`: branch, base
  commit and head). `nexus transit show <card>` prints `workspace released <time> · was <path>`.
- **Going back provisions afresh, without `keep_branch`.** A card moved back out of the stage finds
  no workspace, and its next dispatch provisions a new one from the provider's `start_point`, as for
  a new card. The new branch has the same name as any branch pushed earlier, so a later non-force
  push of it can be refused by the remote. With `keep_branch`, the new clone starts from the kept
  branch instead (below).

**A script stage that works in a provider of its own.** A stage whose every executor is a script
(a script executor, or tracks that are all scripts) may set `release_workspace` (`true` or
`{ keep_branch: source }`) when it works in a workspace provider of its own: some non-`none`
provider of the preset, compared by type and config, is not the stage's own effective provider or
one of its tracks'. The typical case is an Observe stage with `workspace_provider: { type: tmpdir }`
on a `git-clone` board. A stage that runs a capsule or a team is refused, and so is a script stage
that works in every provider the preset uses (there would be nothing to give back).

- **What goes.** Each pass tears down, through each provider's own teardown, the card's workspaces
  under every provider of the preset except the ones the stage works in. The stage's own workspace
  is never touched while the card is there, also when two `git-clone` specs with the same `repo`
  and `base` would place both in one directory: a released provider's workspace at the same path
  as one the stage works in is left alone.
- **Before dispatch, in the same pass.** The release comes after promotion and before dispatch in
  every pass, so a card entering the stage gives up its earlier workspaces before it is dispatched
  there, and a card waiting at the stage, or running there, holds no place in the earlier
  provider's budget. A running card is released before its run: once its run starts it holds a
  lease and is passed over, as above.
- **A refusal stops the card.** A refused teardown keeps the workspace and raises `workspace-kept`
  exactly as at a stage where nothing runs; a card with that item open is not dispatched, so it
  does not run at the stage until a person resolves it and the next pass releases it.
- **Required files that went with the clone.** At dispatch into such a stage, a required
  deliverable kind whose only file is gone (it lived in a released workspace) counts as held, so
  the `requires` rule does not hold the card back for what the release took away. When a card
  enters the stage, and at every stage that does not release, a gone required file still refuses
  as before.
- **Limit.** If the pass skips the card for another reason (its chat hold is busy, or a board write
  fails), that pass's dispatch can run the card with its earlier workspace still present; it is
  released at the next releasing stage or by `nexus transit archive`.

Without `fetch` or `push`, `git-clone` never contacts `origin` (its merge check, below, reads the
source checkout's `start_point`); with `fetch` it contacts `origin` to make a clone and to look for a merge, and with `push: stage` also to look up and push the
card's branch. A commit counts as pushed when a `refs/remotes/*` ref in the clone, or the record's
base commit, reaches it. Untracked files that are not ignored, and match no `ignore_untracked`
pattern, are refused as uncommitted; ignored ones, such as `target/`, and those the patterns match
go with the clone, and the event lists the latter. A deliverable whose uri is relative to the
released workspace shows as `(missing)` afterwards; the pull request holds the work.

#### Merged work

When the safety check finds refs holding commits that no remote-tracking ref and not the base
reaches, `git-clone` asks the trunk before refusing. It fetches `start_point`'s tip into the clone
under `refs/remotes/nexus-transit/start-point`, as `rerun --from-main` does: from origin with
`fetch: true` or `every_run` (under the fetch timeout, through the fetch relay), else the commit `start_point` names in the
source checkout. A ref counts as merged when merging it into that tip changes nothing:
`git merge-tree --write-tree <tip> <ref>` exits 0 and prints the tip's own tree.

- **What it catches.** A merge commit, a squash (several commits as one) and a rebase merge, also
  after the trunk has moved on. No forge is asked, and the board need not record a push with
  `update-ref`.
- **What it refuses.** A ref the merge would change (work not on the trunk), a conflict (the trunk
  later changed the same lines, so a merged ref can still be refused, never the reverse), a git
  older than 2.38, a shallow clone without a merge base, and a trunk that cannot be fetched. The
  stash is never merged. The refusal is the `unpushed` refusal, listing only the refs not merged;
  when the trunk could not be read it ends with
  `; <start_point> could not be read from <origin or checkout> to look for a merge: <why>`.
- **Only when needed.** A clone whose refs are all reached by remote-tracking refs or the base
  never contacts origin or reads the checkout's trunk. `keep_branch: source` keeps the branch
  first; the merge check looks only at what is still unreached.
- **The record.** `workspace-released` carries `merged: [{ ref, commits, target, source }]` (`target`
  the trunk tip's full commit, `source` `origin` or `checkout`), and `nexus transit logs` shows
  `merged <ref> (<n>) in <target, 12>`. The tick line appends
  `; <ref> (<n> commit(s)) already in <start_point> at <target, 12>`, several refs joined by `, `.
  With `ignore_untracked`, `ignoredUntracked: { count, paths }` (the first 20) is recorded and the
  tick line appends `; <n> ignored untracked path(s) went with it`.

#### Keeping the card's branch: `keep_branch`

A board that commits locally and never pushes sets `release_workspace: { keep_branch: source }`.
`keep_branch` is required in the mapping, and `source` (the board's source checkout) is its only
value. The preset is refused when no stage or track uses a `git-clone` workspace provider; other
providers ignore the setting (a `git-worktree` branch already lives in the source repository).

- **The fetch.** Before removing a clean, trusted clone, `git-clone` fetches the clone's
  `refs/heads/<branch_prefix><card id>` into the source checkout under the same name
  (`refs/heads/transit/<card id>` by default), with no `+`: a new ref or a fast-forward, nothing
  else. It runs after the trust check and the uncommitted-changes check, under the workspace lock,
  and writes nothing else in the source: no HEAD, index, working tree, config, tag or `FETCH_HEAD`
  change, no force and no delete. It never contacts `origin`. The safety check then runs as
  before, counting the kept tip as reached, so commits held by another ref (a tag, another branch,
  a detached HEAD past the tip, the stash) still refuse `unpushed`.
- **The refusal.** If git refuses the fetch (the ref is checked out in the source or one of its
  worktrees, or holds commits the card's branch lacks), the clone has no card branch, or the ref
  does not end at the branch's tip, teardown refuses with reason `keep-branch` and the provider's
  message, which carries git's own words. The card raises a person (`workspace-kept`), as for any
  refusal.
- **The record.** `workspace-released` carries `keptBranch: { ref, commit, repo }`: the full ref
  name, the full commit and the source checkout's real path. The tick line reads
  `released   card <n>  <stage>  workspace <path> removed; work kept on <ref> at <commit, 12> in <repo>`,
  and `nexus transit show <card>` appends `· work kept on <ref> at <commit, 12> in <repo>` to its
  `workspace released` line.
- **Going back starts from the kept ref.** The card's next dispatch provisions its clone from the
  kept ref as it is in the source checkout now, not from `start_point`, so its earlier work is
  there; the record's `startPoint` is the ref and its base is that commit, so a reset to the base
  keeps the earlier work. A kept ref that no longer names a commit stalls the dispatch with the
  `update-ref` command that brings it back. Finishing again fast-forwards the ref.
- **`restart` starts over.** After `nexus transit restart <card> <stage>` the next clone starts from
  `start_point` again. Clear leaves the ref in the source checkout and does not delete it.

### Parking gives the clone back: the shelf

A parked card (`nexus transit park`, the board tool's `park`) holds nothing that needs
its clone, so each pass of the driver, right after the release pass and before dispatch, shelves
the `git-clone` workspace of every parked card that is not archived, not in a `release_workspace`
stage (the release pass tears those down) and held by nothing (the same holds as the release:
running, a live lease, a run in flight, a chat hold, an open `workspace-kept` item, a pending
push). It reads the card's status, not the command that parked it. Stalled cards are not shelved:
`nexus transit park <card>` is how a stalled card frees its place.

- **What the shelf keeps.** Every ref of the clone (branches, tags, notes, `refs/remotes/*`
  with `refs/remotes/nexus-transit/start-point`, and the entry snapshots under
  `refs/worktree/transit/entry/`), HEAD, and the uncommitted working tree and index, saved as an
  entry snapshot is (a commit pair; ignored files and `ignore_untracked` matches left out). They go
  into a bare repository the provider owns, `<base>/.nexus-transit/shelf.git`, under
  `refs/nexus-transit/shelf/<card id>/`, and a record beside it,
  `<base>/.nexus-transit/shelf/<card id>.json` (the clone's workspace record verbatim, HEAD and the
  ref it named, the snapshot, every saved ref and its commit, `shelvedAt`). Only once every saved
  ref is checked in the shelf are the clone and its record removed. No capsule ever has the shelf;
  it is written with plain git right after the trust check, as the push relay is, with
  `gc.auto=0`, and shares objects between cards. Ignored build output (`target/`) is not kept.
- **What it frees.** A shelved workspace is in state `shelved`, which the workspace budget does
  not count, so a card waiting on the budget can be dispatched in the same pass. The pass writes
  `workspace-shelved` (`{ stage, path, kind, store, name, head, tip, saved, changed, changedPaths,
  detail, actor }`) and the tick line
  `shelved    card <n>  <stage>  workspace <path> shelved in <store> (<n> uncommitted path(s) kept)`.
  `nexus transit show <card>` prints `workspace <path> · shelved <time> in <store>`.
- **What it refuses.** A clone the trust check refuses, one whose index has unmerged paths
  (`conflicted`), and one holding a stash (`stash`: apply or drop it) stay as they are, with
  nothing written to the shelf, and the card raises a person: `workspace-kept` with
  `during: "shelve"` and the reason
  `card <n>'s <kind> workspace <path> was kept when it was parked in <stage>: <message>. Once that is dealt with, run nexus transit resolve <n>; the next pass shelves it again.`
  A failure part way removes what it added to the shelf and keeps the clone, with the same raise.
- **Nothing to shelve.** A clone with `fetch: every_run` is removed unshelved, as its next run
  starts over anyway, and one whose directory is already gone has its record forgotten; both write
  `workspace-released` as a release does. `git-worktree` and `tmpdir` keep a parked card's
  workspace, as before.
- **Getting it back.** `nexus transit retry <card>` sets the parked card idle and leaves the shelf
  alone; the next dispatch builds the clone again at the same path before anything else (a kept
  branch and the card's branch on origin are not consulted): objects from the shelf alone, every
  saved ref at its saved commit (entry snapshots with a reflog), HEAD on its branch or detached at
  its commit, the working tree and index as they were, the `origin` remote the record names, no
  hooks, no alternates, and the record written verbatim. It writes `workspace-unshelved`
  (`{ stage, path, kind, store, name, head, actor, source: "dispatch" }`), then the card's shelf
  entry is deleted. A rebuild that fails stalls the card, leaves nothing at the path and keeps the
  shelf.
- **Interventions.** `rerun`, `mv` backward and `delete` of a card with a shelved
  workspace plan `restore workspace <path> from its shelf in <store>, then` before the reset; the
  executor makes the clone again first, then resets (and removes) it as for a present one, and
  records `workspace-unshelved` with `source` the command. `archive` leaves the shelf alone and
  lists `the shelved work of workspace <path> (in <store>)` among what it keeps. Anything that
  needs the clone present for more than a reset (a reverse script's working directory,
  `nexus transit shell`, `--from-main`) refuses with
  `card <n>'s workspace <path> is shelved while the card is parked; nexus transit retry <n> restores it when the card next runs`.

---

## Run Integrity — ask the capsule, don't infer

Exit 0 does not mean a run was good; the prototype established that. But its two mechanisms — a
document-existence contract and a nominated verdict field the runtime string-matches — both **infer
the capsule's conclusion from outside instead of asking it**, and both are superseded (ADR 0015).

Transit has what the prototype did not: a formation with an **entry member**, by definition the
capsule producing the formation's output. Ask it.

### The task report

The entry member files a structured report before exiting, via a generic Murmur tool artifact whose
**shape is declared in the capsule's own `murmur.yaml`**. Transit reads four things from it:

```
outcome       success | rejected | blocked | failed
summary       the capsule's own words
deliverables  [{ name, kind, uri }]
notes_for     [{ stage, body }]
```

Anything else the manifest declares is stored and ignored by the runtime.

### `on_outcome` — routing, not judging

```yaml
on_outcome:
  rejected: { return_to: Work, max_rounds: 3 }
  blocked:  { stall: true }
```

Unconfigured: `success` follows `advance_on`; every other outcome stalls with `needs_human`, showing
the report's `summary` — **the capsule's own explanation, not a status code.**

`max_rounds` caps this exit: the card may take it at most that many times on its current trip, and
the time it would take it once more, it stalls where it is, for a person (see **Rounds** under
Tracks and exits). It takes a positive integer, or null for no cap. It is refused on a `stall: true`
exit, on `success`, on a `to:` exit that goes forward to a later stage, and on a `to_chosen` exit,
because none of those loops back to one known stage. Beside `keep_track: true` on a `return_to` it
is allowed, and the trip is counted against the target stage.

This is what replaces the verdict, and it removes the reviewer assumption entirely. There is no
judging stage type, no nominated field, no value matching. Five judging stages configure five
`on_outcome` blocks; a board with no notion of judgement configures none. A stage's outcomes are
about *that stage*, not about a role the runtime assigned it.

`return_to` sends the card back — and the report's `notes_for` entries arrive with it as stage notes,
appearing as `{{notes}}` in that stage's next briefing. Without carried-back findings a bounced card
produces materially the same output and bounces again: a loop that looks like the system working.
Notes clear when the card passes the stage that produced them.

### `require_report`

A formation exiting without filing a report is `failed`, whatever its exit code. Without this flag a
missing report falls back to the exit code — so capsules that do not declare the tool still work, and
adoption is incremental.

### `post_conditions` — the demoted output contract

```yaml
post_conditions:
  - { deliverable_kind: specification, non_empty: true, sections: [Scope, Deliverables] }
```

An entry with only `deliverable_kind` fails, `deliverable "<name>" (<kind>): <path> does not exist`,
when a matching deliverable's local file is gone; a uri naming no local file passes.

Checked *after* a successful report. **Not** the definition of success — a guard against a capsule
that reports `success` having produced nothing, which is exactly the empty-template failure
the prototype found. Keeping them is belt and braces; making them primary was the mistake.

### `preflight`

Named probes run before dispatch, with a retry — `network`, `credentials`, `registry`. Changes what
`status` says from "stalled after 300s" to "no network".

### Progress, and why it cannot be inferred

The same tool takes `progress({ note })` — optional, repeatable, cheap. Liveness **cannot** be
derived from stream activity, token counts, or tool-call frequency, because a stuck agent produces
all of those: *"an agent stuck waiting on something keeps producing output and never looks idle."*
It has to be asserted, and a stuck capsule does not assert it.

`executor.timeout_secs` remains **wall-clock, measured end to end** — the backstop beneath progress
reporting, deliberately not an idle-timeout, for the same reason.

### As built (31051a0f)

When a run ends, the driver reads the task report of **the session it launched**: a single
capsule's own session, or a formation's entry member's. It locates the report store with
`mur run --explain-scope --json` (the `tool-report` or `*/tool-report` row), and reads
`<store>/reports/<session_id>.json` once, through murmur-sdk-ts. It never takes a session id from a
report file. The code is in `src/transit/run/verdict.ts`.

**The verdict**

| What the read found | `require_report: false` | `require_report: true` |
|---|---|---|
| A concluded report | its `outcome`, whatever the exit code (a deadline stop included); the stored summary and stall reason is its `summary`, verbatim | the same |
| No report file, progress notes only, or no locatable store | exit 0 is `success`, anything else `failed`; the record says `source: exit-code` | `failed`, `source: no-report`; the reason says why there is no verdict, then how the run ended |
| No locatable store because the SDK refuses the mur on `$PATH` (none, or one that does not serve `mur run --explain-scope --json` at the schema the SDK reads) | `failed`, `source: mur-refused`; the reason starts with that mur (`The mur on $PATH, … serves … at schema …, and nexus reads schema …`), then says the run's report could not be located, then how the run ended; the ended line reads `mur unreadable; failed` | the same |
| A file the SDK refuses: another session's, malformed, unreadable, another `report_version` | `failed`, `source: refused-report` | the same |

A missing report is never a success report. Routing is unchanged: `success` follows `advance_on`
unless `on_outcome` routes it, and another outcome with no exit stalls, raising `needs_human` with
the summary as its reason.

**The guard.** `post_conditions` run only when the judged outcome is `success`, whatever decided it.
That covers an exit-0 run with no report, too. They check only the deliverables this run attached,
and every deliverable of the named kind:

- a relative uri resolves against the run's workspace;
- a `file://` uri becomes a path;
- another scheme cannot be checked, so it fails.

A failure turns the outcome into `failed`, with the reason
`post_conditions failed: <failure>; <failure>. The run reported: <summary>`. The stored outcome is
the guarded one, so a fan-out join counts a guarded track as failed. A section is a Markdown ATX
heading (`#` to `######`) whose text equals the name, ignoring case.

**Attachments.** Every concluded report's attachments are written with its result, whatever its
outcome:

| Attachment | Written as | Dropped when, with a `warning` line and an entry in `extra.dropped` |
|---|---|---|
| A deliverable | its name, kind and uri, `producedBy` the run's address (`Stage` or `Stage.track`) and the report row | its kind is not in `deliverable_kinds` (when any are declared) |
| A `notes_for` entry | a stage note for the named stage (matched ignoring case; `Stage.track` names its stage), from the run's address. Several entries for one stage are joined by a blank line | it names no stage of the preset |

**When notes clear.** A `success` from an address first removes every note that address wrote
before, then writes the report's own notes. So after a `return_to`, the findings sit in the earlier
stage's `{{notes}}` until the stage that wrote them passes the card.

**When deliverables are superseded.** A routed backward move (a `return_to`, or a `to` an earlier
stage) marks as superseded the deliverables of every stage from the target through the stage the
card leaves, in the same write that moves the card. The stage being left is included: its
assessment is history now, and its findings travel as notes. Superseded deliverables stay on the
board as history, each with when and by which transition, and leave `{{deliverables}}`,
`{{deliverables.<kind>}}`, `nexus transit show` and `nexus transit deliverables`;
`nexus transit deliverables <card> --all` lists them, marked. Self and forward routes, advances, and
a move the visit cap refuses mark nothing.

**Preflight.** Probes run after the claim and before the workspace is provisioned, in the order
written. Each probe is tried up to 3 times, 2 s apart, and its result holds for the rest of that
tick. A probe that never passes stalls the card with
`preflight <probe> failed after 3 attempts: <reason>`, and nothing is provisioned or launched.

| Probe | Checks |
|---|---|
| `network` | a DNS lookup and a TCP connection to `github.com:443` |
| `registry` | an HTTPS GET of `https://github.com/murmur-nexus/murmur-artifacts`; any status below 500 passes |
| `credentials` | for a manifest with `inference.transport: process`, what `mur doctor --json` says of the harness its driver runs: `E-RUN-064` (logged out) or `E-RUN-006` (not installed) fails the probe. The probe passes with one warning when doctor gives no document or could not check the login (`W-RUN-013`), and when it reports nothing about the harness of a driver other than `murmur/driver-claude-code` and `murmur/driver-codex-cli`, or of a manifest that names no driver. Any other doctor finding never fails it. For an API driver (`murmur/driver-anthropic`, `murmur/driver-openai`): its key, as `credentials.<KEY>` in `~/.murmur/config.yaml` or the environment. A mur roster's `source:` members are each probed as a manifest; the first failure fails the probe, and the roster passes if any member was checked. An installed capsule, an installed roster member, or a manifest with no known driver, is not checked: the probe passes with one warning per stage |

**A team's report.** A mur roster's run is judged by its entry member's report. The driver finds
the store of the member marked `entry: true` in `roster.yaml`: a `source:` member's from its own
`murmur.yaml`, as for a manifest (`mur run --explain-scope --json --manifest=<member>/murmur.yaml`);
an installed member's from its `capsule` and `version`, with the roster's directory as mur's project
directory
(`mur run --explain-scope --json --capsule=<capsule> --capsule-version=<version> --workdir=<roster dir>`).
It reads it by the entry member's session id from the formation's readiness line. An entry member
whose capsule declares no tool-report store is judged by exit code, and fails under
`require_report` with mur's reason (`No report store for <capsule>@<version>: …`). An unquoted
`version: 1.0` in `roster.yaml` is read as written, `1.0`, as the preset reads one.
Loading a preset warns, and never refuses, about `require_report` only for a manifest that lists no
tool-report artifact.

---

## Tracks and exits

A stage runs one executor, nothing (`executor: null`), or **tracks**: one roster per track, in one
of two modes (`transit-patterns-analysis.md` T1).

```yaml
  - name: Measure
    executor: { type: roster, roster: { capsule: local/judge, version: 0.1.0 }, template: templates/brief.md }
    advance_on: executor_success
    on_outcome:
      success:  { to: Settle.keep }
      rejected: { to: Settle.revert }

  - name: Settle                       # branch: the card takes one track
    mode: branch
    tracks:
      - name: keep
        executor: { type: roster, roster: { manifest: capsules/keeper/murmur.yaml }, template: templates/brief.md }
        on_outcome: { success: { to: Panel } }
      - name: revert
        executor: { type: roster, roster: { manifest: capsules/reverter/murmur.yaml }, template: templates/brief.md }
        on_outcome: { success: { return_to: Propose } }
    advance_on: executor_success

  - name: Panel                        # fan_out: the card runs every track at once
    mode: fan_out
    workspace_provider: { type: none } # the reviews read the card and need no checkout
    tracks:
      - name: security
        executor: { type: roster, roster: { path: rosters/security }, template: templates/brief.md }
      - name: style
        executor: { type: roster, roster: { manifest: capsules/style/murmur.yaml }, template: templates/brief.md }
    advance_on: executor_success

  - name: Merge                        # joins Panel's tracks
    join: all
    executor: null
    advance_on: manual
```

**Stages and tracks**

- A stage holds exactly one of `executor` and `tracks`. Write `executor: null` for a stage where
  nothing runs.
- `tracks` needs `mode: branch` or `mode: fan_out` and at least two tracks; a stage with one track
  is a stage. `mode` and `default_track` belong only with `tracks`.
- A track has `name`, `executor` (`type: roster` or `type: script`, never null), and optionally
  `workspace_provider` and, in a branch stage only, `on_outcome`.
- Stage names are at most 64 characters, hold no `.`, `@` or control character, have no leading or
  trailing whitespace, are not all digits, and are unique ignoring case. Track names match
  `^[a-z][a-z0-9-]{0,31}$` and are unique within their stage.
- `join: all | any` is required on the stage right after a `fan_out` stage and refused everywhere
  else. A `fan_out` stage cannot be the last stage.
- `default_track` is only for a branch stage, and names one of its tracks. A branch stage needs it
  whenever a card can enter it without a named track: when it is the first stage, when the stage
  before it routes no `success` (its plain advance enters the branch stage), or when the stage before
  it is a `fan_out` (the join enters it). A `success` routed by `to:`, `return_to:` or `to_chosen:`
  names its place, so it does not need `default_track`.

**Addresses** name a place by name only: `Stage`, or `Stage.track`. This is also the form of the
board's lease key (ADR 0017 b).

- Stage numbers are refused, because they change when stages are reordered.
- `Stage.track` needs a branch stage with that track. A `fan_out` stage runs every track, so it is
  addressed as the stage.
- `Stage` alone, for a branch stage, means its `default_track`. With `keep_track: true` it means the
  track the card last ran there (below).

**Exits.** `on_outcome` sits on a stage, or on a track of a branch stage, where the track's entry for
an outcome overrides the stage's.

- Each outcome (`success`, `rejected`, `blocked`, `failed`) takes exactly one of four forms:
  `to: <address>`, `return_to: <address>`, `to_chosen: { by, allowed }` or `stall: true`. Anything
  else, two forms included, is refused with `an outcome takes exactly one of to: <address>,
  return_to: <address>, to_chosen: { by, allowed } or stall: true`. An outcome with no entry stalls
  (`success` follows `advance_on`), so `stall: false` is refused.
- `return_to` names a strictly earlier stage. `to` may name any stage, this one included.
- `success` routes only on a stage whose `advance_on` is `executor_success`, and cannot stall. On a
  `fan_out` stage it is not routed at all: success goes to the join. Both rules hold for
  `to_chosen` too.
- `to_chosen: { by: <deliverable kind>, allowed: [<address>, …] }` lets the run's own deliverable
  pick the next place from a list (below, "A stage that chooses the track"). It is refused when:
  - `by` is not a kind the stage `produces` (`to_chosen.by is "<by>", which stage "<stage>" does
    not produce; …`), or is not a non-empty string;
  - `allowed` is not a list of two or more addresses (with one, write `to:`);
  - an `allowed` entry does not resolve, by the address rules above;
  - two entries name the same place, written alike (`"Design" is listed twice`) or not
    (`"Build.frontier" and "Build" are both Build.frontier; list each place once`);
  - it sits on a `fan_out` stage's own `on_outcome`, for any outcome: a join has no one run's
    deliverable to choose from;
  - it is combined with another form.

  `allowed` entries may point anywhere, forward, back or to this stage; `return_to`'s
  strictly-earlier rule does not apply to them. A bare branch stage in `allowed` means its
  `default_track`, as for `to:`.
- `keep_track: true` goes with `return_to: <branch stage>`: `return_to: Build, keep_track: true`
  returns the card to `Build` on the track it last ran there. It is refused with any other form,
  with `return_to: Stage.track` (it names a track itself), on a stage that is not a branch stage,
  and as `keep_track: false` (omit it instead). It needs no `default_track`.
- `on_outcome` is refused on a stage where nothing runs and on any track running a script (and on
  the stage of such a track), because a script files no task report. A single-script stage takes
  only `rejected: { return_to: <earlier address> }`, with `keep_track` and `max_rounds` allowed:
  another outcome key is refused at `on_outcome.<key>` ("a script stage routes only rejected, its
  refusal (exit 99); …"), another form at `on_outcome.rejected.<form>` ("a script's refusal sends
  the card back: write rejected: { return_to: <earlier stage> }").
- An entry that routes back, or to this same stage, may add `max_rounds: <positive integer>` (null
  is no cap): `rejected: { return_to: Build, max_rounds: 3 }`. It is refused, at
  `on_outcome.<outcome>.max_rounds`, on a `stall: true` entry, on `success` in any form, on a
  `to:` that goes forward to a later stage, and on a `to_chosen` entry ("max_rounds caps an exit
  with one target; a to_chosen exit picks its target at run time, so it has no single trip to
  count"). It is allowed at stage level, on a branch track's own entry, on a `fan_out` stage's own
  exits, which its join takes, and beside `keep_track: true`.

**A mur roster takes any workspace (ADR 0022).** A stage or track whose roster is `{ path }`
launches with `mur run --roster --workdir <card workspace> --context <card conversation>`: its
entry member works in the card's workspace, as a single capsule does, and each other member in its
own directory under `~/.murmur/formations/`. Without a workspace the entry member works in the
roster's directory. `mur run --roster` takes `--workdir` and `--context` from mur 0.18.0; the mur
check refuses an older one before anything is dispatched.

### At run time

**A branch stage runs exactly one track.** The exit that moved the card in chooses it: `to:
Settle.keep` enters `keep`. A card that enters without naming a track, by a plain advance, a join, or
a route to the bare stage name, takes `default_track`. The track a card is on is read from its last
move into the stage; a person who re-points a card to another track by a manual move changes it.

**A fan-out stage runs every track at once, each under its own lease.** The lease key is the track's
address, `Panel.security`, so each track has its own fence, its own expiry and its own capsule
reservation against `max_concurrent_capsules`. No track ever holds the stage's own key. A track whose
lease expires before its run reports an end stalls the card, which then needs a person; nothing runs
the track again on its own, and a sibling that ends afterwards finds the card no longer idle. `concurrency` counts cards, not
tracks: a card already running a track in the stage may always start its other tracks.

**The join waits for every track, in both modes.** The card stays in the fan-out stage, `idle`,
until every track of its current visit has a result, even when one has already failed, and only the
write that records the last track's result moves it. `join: all` passes when every track succeeded;
`join: any` passes when at least one did, and never stops the others early. A join that passes
follows the fan-out stage's `advance_on`, as a single success would. A join that does not pass takes
the most severe outcome among its tracks, `failed` before `blocked` before `rejected`, and routes it
through the fan-out stage's `on_outcome`; with no entry for that outcome the card stalls in the
fan-out stage for a person. A single track's failure never stalls the card on its own.

**A track that cannot start stalls the card at once.** When a track's briefing, workspace or launch
fails, the card stalls with the reason, though its siblings may still be running. Their results are
then discarded when they end, because the card is no longer `idle`.

**Fan-out tracks that share a provider share the card's one workspace.** A provider gives one
workspace per card, whatever the stage or track, so two tracks with the same effective
`workspace_provider` work in the same directory at the same time. Tracks that write should not share
one: give each its own provider, or `none`.

**Every outcome is routed by the exit that applies.** That is the track's `on_outcome` for a branch
track, else the stage's. An exit may go to any stage or track, forward, back or to this same stage,
and each such move is recorded as a `routed` transition naming how it was written (`to` or
`return_to`). A `success` with no exit follows `advance_on`; any other outcome with no exit stalls.

**A chosen exit moves the card as `to:` the chosen address would.** The move goes through the same
visit cap, the same admission on a forward move and the same superseding on a backward move. Its
`routed` transition records `exit: to`, the chosen `toStage`/`toTrack`, and `chosenBy`, the id of the
deliverable that chose. Its `card-routed` event says `exit: "to_chosen"` and carries `chosenBy`
(`deliverableId`, `name`, `kind`, `uri`). A chosen forward move admission refuses leaves the card
`complete` with a `card-waiting` event carrying the same `exit` and `chosenBy`; when admission later
lets it, the card goes to the chosen place, and the file is not read again.

**A bad choice stalls the card in place, and never falls back.** No deliverable of kind `by`, more
than one, a file that cannot be read, no `Track:` line or more than one, an empty value, or a value
not in `allowed`: each stalls the card for a person with a reason that starts `to_chosen:`, names
the deliverable and lists the allowed addresses. Nothing falls back to the first allowed address or
to `default_track`. The stall is written with the run's result, and its lease is released as on any
other stall. For example:

```text
to_chosen: the success exit of "Triage" reads its address from plan deliverable "plan" (plan.md), which chose "Build", not an allowed address; allowed: Build.standard, Build.frontier. The run's result: Planned the change.
```

The exit's owner is the run's stage, or `Stage.track` when the run's branch track writes its own
entry for the outcome.

**`keep_track` reads the track at run time.** It is the track of the card's latest report at that
stage. When the card never ran a track there, or the current preset no longer has that track, the
card takes `default_track`. With no `default_track` either, it stalls where it is with a reason that
starts `keep_track:`. A plain `return_to: Build` still takes `default_track`, and `return_to:
Build.standard` still takes `standard`.

**Visits.** Each time a card enters a stage, by an advance, a route (a route to its own stage
included) or a move to another track, is one visit. Visits are counted from the card's transitions
and never stored. A run, its report and its lease belong to one visit. `max_visits` is the
operator's runaway guard on a stage, whatever sends the card there: when an automatic move would
enter a stage more times than it allows, the card stalls where it is, for a person, with the stage,
the count and the cap in its `card-stalled` event. A manual move is never capped. To cap a judge's
loop, use that judge's exit's `max_rounds` instead: two judges that both send work back to Build
would share Build's one `max_visits`, but each exit has its own `max_rounds`.

**Rounds.** A round is one routed move by one exit: a run at the exit's stage whose outcome took
that exit. An exit is known by where it is written and its outcome: a branch track's own entry has
its own count, while an entry a track inherits from its stage shares the stage's. Rounds are counted
from the card's transitions, which record the run's outcome on every routed move, and never stored.
They count on the card's current trip only. A person's `mv` or `restart` that lands the card
on the exit's target stage, or on an earlier stage, starts a new trip and resets that exit's count;
one that lands later than the target does not, so a forward move past the judge carries the count
along (`mv` refuses a move to the stage the card is in). `rerun`, `retry` and `resume` move nothing and reset nothing either. When an
exit would send the card once more after `max_rounds` rounds on this trip, the card stalls where it
is, for a person, with the reason
`max_rounds: the <outcome> exit of "<owner>" has sent the card to "<target>" <n> times on this trip; its max_rounds is <cap>. The run's result: <summary>`
and the `card-stalled` event's `cap` set to `{ exit, outcome, rounds, maxRounds, to }`. The round cap
is checked before the target's `max_visits`. Two judges that both return to Build, Review with
`max_rounds: 3` and Verify with `max_rounds: 2`, are counted apart: the card stalls on Review's
fourth rejection or Verify's third, whichever comes first. Moves recorded before the board was
upgraded to record the run's outcome count as no round. `nexus transit show` prints each capped
exit's rounds on this card.

The runtime never decides on its own that a loop is done: a loop ends when a capsule's outcome
routes the card out of it, or when a cap stalls it for a person.

**The result fence.** A run's result is applied only if the card is still exactly where the run
found it: the same stage, the same visit, the same track for a branch stage, `idle`, not archived,
and the run still holding its lease. Otherwise the result is discarded and the tick reports the run
`fenced-out`.

### A stage that chooses the track

A Triage stage can send common work to `Build.standard` and edge-heavy work to `Build.frontier`.
The four report outcomes do not change, and neither do tool-report and `mur`: only the preset and
the deliverable know about the choice.
The example uses two manifests for the two tracks. One manifest with a different `model:` on each
track's executor does the same, and the card's risk then picks the model (see "Model per stage and
track").

```yaml
deliverable_kinds:
  - { name: plan, label: Plan }

stages:
  - name: Triage
    executor:
      type: roster
      roster: { manifest: capsules/triage/murmur.yaml }
      template: templates/brief.md
      stage_intent: >
        Write plan.md with one line `Track: Build.standard` for common work or
        `Track: Build.frontier` for work with many edge cases, attach it as kind plan,
        and report success.
    advance_on: executor_success
    produces: [plan]
    on_outcome:
      success:
        to_chosen: { by: plan, allowed: [Build.standard, Build.frontier] }

  - name: Build
    mode: branch
    default_track: standard
    tracks:
      - name: standard
        executor: { type: roster, roster: { manifest: capsules/builder/murmur.yaml }, template: templates/brief.md }
      - name: frontier
        executor: { type: roster, roster: { manifest: capsules/careful-builder/murmur.yaml }, template: templates/brief.md }
    advance_on: executor_success
    # Or one manifest at two models (d3497c63): the triage then picks the model with the track.
    # tracks:
    #   - { name: standard, executor: { type: roster, roster: { manifest: capsules/builder/murmur.yaml }, template: templates/brief.md, model: sonnet } }
    #   - { name: frontier, executor: { type: roster, roster: { manifest: capsules/builder/murmur.yaml }, template: templates/brief.md, model: opus } }

  - name: Review
    executor: { type: roster, roster: { manifest: capsules/reviewer/murmur.yaml }, template: templates/brief.md }
    advance_on: executor_success
    on_outcome:
      rejected: { return_to: Build, keep_track: true }   # back to the track that built it

  - name: Done
    executor: null
    advance_on: manual
```

The Triage run attaches `plan.md` as kind `plan`:

````markdown
# Plan

The change touches one config file and has no edge cases worth a careful pass.

Track: Build.standard
````

**The `Track:` line.** Nexus reads the run's one deliverable of kind `by` as UTF-8 text and looks for
exactly one `Track:` line:

- outside fenced code: a line of three or more backticks or tildes, indented up to three spaces,
  opens a fence, which closes on a later line of at least as many of the same character with only
  whitespace after; an unclosed fence runs to the end of the file;
- indented up to three spaces, with the key `track:` in any case (`Track:`, `TRACK:`); `**Track:**`,
  `- Track:`, `Tracks:` and lines indented four spaces or more are not `Track:` lines;
- a `track:` key in YAML front matter counts;
- the value is trimmed, and one pair of backticks around it is stripped: `` Track: `Build.standard` ``
  reads `Build.standard`.

The value must equal one of the `allowed` entries exactly as the preset writes it, case included.
`Track: Build` does not choose `Build.frontier`, even though `Build` resolves there.

When Review rejects, `keep_track: true` returns the card to the track its latest Build report ran:
`standard` for a card Triage sent to `Build.standard`. Without `keep_track`, the return would land on
`default_track`.

---

## Authoring Rules

These are contracts on the preset author, not behaviours the runtime can enforce.

**0. File a report.** A roster's entry member should declare `murmur-tool-report` and call it before
exiting. *(Verified 2026-09-03, before `5e2b8f14` merged: the tool does not exist yet, and the gap is
wider than one artifact — `task_io` grants only `murmur:task-io/read`, so a capsule currently has no
write path at all. It has since shipped as murmur-artifacts card `5e2b8f14` (merged, PR #26),
configured through the `config:` block on the tool's entry in the capsule's `murmur.yaml`; there is
no `report:` manifest section. Murmur's own card for it was archived when the work moved there.)* Everything downstream — routing, deliverables, carried-back findings, the stall reason a
human reads, progress visibility — comes from it. A capsule that does not is not broken, but it
reduces the board to exit codes.

**1. Apply must be idempotent.** Leases can expire under network partition, so a stage may
execute twice for the same card (ADR 0010). The runtime helps — the workspace handle is
deterministic, so a re-run finds its own prior output and can short-circuit — but a stage that
touches an external system (opening a PR, sending a message, charging something) must key that
operation on `card_id` and stage.

**2. Reverse is the author's responsibility.** The executor is not AI. It does not reason about
whether cleanup is destructive. A poorly written reverse is a preset bug, not something the
runtime second-guesses.

**3. Deliverables are references, and should be good input.** There is no transformation layer
between stages. Where a stage should hand a *later* stage something to start from, attach a
deliverable of kind `brief` — it is surfaced prominently in that stage's briefing.

**4. Make a required output required.** The prototype's Design stage fails a run that writes no
release note, on the reasoning that *"an optional note goes unwritten and most changes then reach
the changelog saying nothing."* The generalisation: if a later stage needs it, put its kind in
`produces` with a `post_conditions` entry, and give the producer an explicit way to say "nothing here"
rather than leaving it blank. A blank is indistinguishable from a forgotten one.

---

## Card Movement

### Forward

- **`advance_on: executor_success`:** the task report's outcome was `success` (or, for a script
  executor, exit 0) *and* the stage's `post_conditions` passed → the card advances.
- **`advance_on: external_confirmation`:** the executor ran; the card enters `awaiting` and moves
  only when its `confirmed_by` domain event arrives.
- **`advance_on: manual`:** the card stays until a human moves it.
- **Manual:** `nexus transit mv <card> <stage>`, or a GUI drag.
- **Blocked if:** any of the seven ordered admission rules denies it — requires, required fields,
  dependencies, epic slots, stage slots, workspace budget, capacity, in that order. The card reports **one** reason:
  the first rule that denied it. Every rule is a restriction and none ever grants what another
  denied, which is what makes reporting the first correct rather than arbitrary.

### Skipping a stage: `skip_if`

A stage can be skipped for a card by a rule the preset states, so a stage with nothing to do for
that card does not run:

```yaml
card_fields:
  - { name: change, type: select, options: [code, proofs, docs] }
deliverable_kinds:
  - { name: proof-plan }
  - { name: code-plan }
stages:
  - name: Build
    executor: { type: roster, roster: { manifest: capsules/builder/murmur.yaml }, template: templates/build.md }
    advance_on: executor_success
    requires: [code-plan]
    skip_if:
      fields: { change: [proofs, docs] }   # the field's value is one of these
      has: [proof-plan]                    # the card holds a deliverable of each kind
      lacks: [code-plan]                   # the card holds no deliverable of any of these kinds
```

| Key | Holds when |
|---|---|
| `fields` | Each named field's value, trimmed, is exactly one of the listed values (case-sensitive). A single value may be written without a list; a number is read as its text (`3` is `"3"`). A field with no value matches nothing |
| `has` | The card holds a current deliverable of each listed kind |
| `lacks` | The card holds no current deliverable of any listed kind |
| `track` | Not a condition. A track of the next stage that a skipped card enters, instead of that stage's `default_track`. The next stage must be a `branch` stage that has a track by this name |

Every condition written must hold. A superseded deliverable is not held, and neither is one whose
local file is gone, as for `requires`. The rule reads only the board: field values and
deliverable rows, plus the gone-file check admission already makes.

**When it is checked.** When the driver is about to dispatch a card at the stage (a `fan_out`
card only while none of its tracks is running or has a result in this visit), and every time the
card comes back to the stage: a `restart` or backward `mv` brings it forward again and
the rule is evaluated afresh.

**What a skip does.** Nothing is claimed, provisioned, launched or spawned at the stage: no lease,
no `card-claimed`, no `workspace-entered`, no capsule, no script. The card moves to the next stage
in preset order (on a branch stage, the rule's `track`, else that stage's `default_track`) through that stage's normal entry
admission, as a success would move it. The move is recorded as the board's own move: an
`advanced` transition whose summary is `skipped by skip_if: <rule>`, and a `card-advanced` event
whose payload adds `skipRule` (the rule in words) and `skipIf` (`{ fields, has, lacks }` as
written, plus `track` only when the rule names one). A person has no skip command. The tick prints

```
bypassed   card 7  Build  skip_if: change is "proofs"; to Test
```

and `nexus transit logs` shows `card-advanced  Build → Test · skip_if change is "proofs"`. A
`bypassed` entry keeps `nexus transit run` ticking, so a chain of skipped stages completes, and
the closing `quiet` line counts it (`1 bypassed`).

**Choosing the track.** A rule's `track` picks the next stage's track for a skipped card, where a
run of the stage would have picked it from its result (for example a `to_chosen` exit reading the
report's `Track:` line). It is a key of the rule, not read from the card, so a bad name is refused
when the preset loads. It is not checked against the skipped stage's own `on_outcome` exits. The
rule text ends with it, so every line that prints the rule names the track: the tick line, the
log line, the transition summary, the `card-waiting` line and a `max_visits` stall reason.

```yaml
stages:
  - name: Build
    executor: { type: roster, roster: { manifest: capsules/builder/murmur.yaml }, template: templates/build.md }
    advance_on: executor_success
    skip_if:
      fields: { kind: proof-gap }
      track: careful            # a skipped card enters Prove on its careful track
  - name: Prove
    mode: branch
    default_track: standard
    tracks:
      - { name: standard, executor: { … } }
      - { name: careful,  executor: { … } }
```

```
bypassed   card 7  Build  skip_if: kind is "proof-gap"; enters track "careful"; to Prove.careful
```

`nexus transit logs` shows `card-advanced  Build → Prove.careful · skip_if kind is "proof-gap"; enters track "careful"`,
and the payload's `skipIf` has `track: "careful"`. A rule without `track` writes exactly what it
wrote before, with no `track` key in `skipIf`.

**When the next stage refuses entry** (its `requires` are not held, a slot is full, and so on),
the card stays `complete` in the skipped stage with a `card-waiting` event that also carries
`skipRule` and `skipIf`; the tick prints `bypassed … skip_if: <rule>; waits to enter <next>`
followed by the `waiting` line, and the promote pass moves the card once admission allows, onto
the track the `card-waiting` event's `to` names (`Prove.careful` for a rule with `track: careful`). A
move into a next stage at its `max_visits` stalls the card in the skipped stage, as promote does.

**The waiver.** The skipped stage's own `requires` and `requires_fields` are waived for any card
its rule holds for, at entry and at dispatch, wherever admission is asked (a run's result move,
promote, a person's forward `mv`, the `waiting` explanations). Its `post_conditions` never apply,
because nothing runs. Every other admission rule into the skipped stage applies, and the next
stage's `requires`, `requires_fields` and `post_conditions` apply as always. A move back past a
skipped stage runs no reverse there: it produced nothing.

**Refused when the preset loads:**

| Where | Message |
|---|---|
| `skip_if` not a mapping | `skip_if must be a mapping of fields, has and lacks; got …` |
| A key other than `fields`, `has`, `lacks`, `track` | `unknown key "x" (allowed: fields, has, lacks, track)` |
| `fields` not a mapping | `skip_if.fields must be a mapping of card field names to values; got …` |
| A field that is not declared | `"x" is not a declared card field (card_fields: …)` |
| A universal field | `"x" is a universal field every card has; skip_if names a card_fields entry` |
| A value that is not a string or number, or an empty list | `a skip_if field takes a value or a non-empty list of values (strings or numbers); got …` (in a list: `a skip_if field value is a string or a number; got …`) |
| A blank value | `a skip_if field value must not be blank; field "x"` |
| A `select` value not among its options | `"x" is not an option of select field "f" (options: …)` |
| An undeclared kind under `has` or `lacks` | `"k" is not a declared deliverable kind (deliverable_kinds: …)` |
| A kind listed twice | `kind "k" is listed twice` |
| A kind under both `has` and `lacks` | `"k" is under both has and lacks, so the rule never holds` |
| No condition at all (`track` is not one) | `skip_if needs at least one condition (fields, has or lacks); an empty rule would skip every card` |
| `skip_if.track` not a non-blank string | `skip_if.track names a track of the next stage; got …` |
| `skip_if.track` when the next stage has no tracks | `skip_if.track "careful" names a track of the next stage, and the next stage "Test" has no tracks` |
| `skip_if.track` when the next stage is `fan_out` | `skip_if.track "careful" names one track to enter, and the next stage "Prove" is fan_out: a card there runs every track` |
| `skip_if.track` that is not a track of the next stage | `skip_if.track "careful" is not a track of the next stage "Prove" (tracks: "standard", "rush")` |
| A stage where nothing runs | `skip_if is only for a stage that runs something; nothing runs at this stage, so there is nothing to skip` |
| `advance_on` other than `executor_success` | `skip_if moves the card on as a successful run would, so it is only for advance_on: executor_success; at a manual or external_confirmation stage a person or an outside event decides the move` |
| The last stage | `skip_if is on the last stage, so a skipped card would have nowhere to go` |
| A track | `unknown key "skip_if"` (a track takes `name`, `executor`, `workspace_provider`, `on_outcome`) |

Each `skip_if.track` refusal is on the skipping stage at field `skip_if.track`, for example
`preset.yaml:12: stage "Build", skip_if.track: skip_if.track "careful" is not a track of the next stage "Prove" (tracks: "standard", "rush")`.
The checks against the next stage are made only when that stage's own `tracks` and `mode` load;
otherwise that stage carries its own issues. On the last stage only the last-stage refusal is given.

### Backward

- Always initiated by a human, or by an explicitly authorized rule.
- Moving backward past a stage that produced output invokes that stage's executor `reverse` with
  the card's current field values.
- `confirmation_before_reverse: true` prompts first in an interactive client. In a
  non-interactive context, `reverse_unattended: false` refuses a reverse script rather than
  prompting.
- **Deliverables produced by reversed stages are cleared; authored fields are preserved.** This
  follows from the model rather than being a rule to remember: deliverables are claims about a run,
  authored fields are facts about the card. A card dragged back is *worked again*, not remembered as
  already handled. Stage notes addressed to the stage being returned to are kept — that is the point
  of them.
- **Which stages are reversed.** Only the stages after the target, up to and including the card's
  stage, that produced output on the card: a report at the stage, a deliverable it produced, or a
  run in flight there. The target itself is not reversed: it is worked again, and its own
  deliverables and the notes addressed to it stay.
- **A roster stage's reverse in 4a is the removal of its run claims.** No `reverse` task is sent to
  a roster's entry member in this build; the stage's deliverables are removed and nothing runs. A
  script stage runs its `reverse` script (`/bin/sh -c`, in the card's workspace when it has one,
  with the card's id, number, title, stage, epic and fields in its environment). A failing reverse
  script stalls the card where it is, and nothing is removed. As built (ee90cf0b), a stage with
  tracks is reversed per track that produced output, in track order: a script track runs its own
  `reverse` with `track` set, and a roster track's claims are removed.
- **A person's backward `mv` deletes; a routed return supersedes.** `mv`, `restart` and `rerun` remove
  the reversed stages' deliverables, superseded ones included, while an `on_outcome` return keeps
  them as history (see "When deliverables are superseded").

### Stalled

- Status `stalled` when the report's outcome routes there (`rejected`, `blocked`, `failed` — see
  `on_outcome`), when the executor exits non-zero or times out (a script past its `timeout_secs`
  is ended with its whole process group, and its reason says `timed out after <n>s`), when a `post_condition` fails, when
  a pre-flight probe fails, when `require_report` is set and no report was filed, or when an
  automatic move would pass a cap: the exit's `max_rounds` (reason `max_rounds: …`) or the target
  stage's `max_visits` (reason `max_visits: …`), checked in that order.
- A `card-stalled` event is appended with `needs_human = true`, carrying a reason **written for a
  human** — where a report exists, that is the capsule's own `summary`.
- The card stays in its stage. Other cards are unaffected.
- Recovery: **`retry`** (resume the stopped formation and continue), **`rerun`** (wipe this stage's
  work and start clean), a forward `mv`, `mv` backward, `restart`, `park`, `stop`. No automatic remediation.

### Awaiting

- Status `awaiting` when a stage with `advance_on: external_confirmation` has run and is waiting
  for its `confirmed_by` event.
- **This is not a stall and does not raise `needs_human`** — nothing is wrong and no human action
  is available.
- It becomes `needs_human` only when `confirmation_timeout` elapses, with a reason naming the event
  that never arrived, or when the stage's `confirm_check` keeps failing (below).

#### `confirm_check`

An `external_confirmation` stage may name a check: a shell line the driver runs on a schedule while
a card waits there, to see whether the outside thing has happened.

```yaml
  - name: Test
    advance_on: external_confirmation
    confirmed_by: pr-merged
    confirmation_timeout: 7d
    confirm_check:
      command: |              # required: a non-blank shell line
        …
      every: 5m               # optional duration (s, m, h, d), default 5m
      timeout_secs: 60        # optional positive integer, default 60
```

**The exit status is the whole contract.**

| Exit | Meaning | What the driver does |
|---|---|---|
| `0` | It happened | Records the stage's `confirmed_by` event on the card. The note is the command's first non-blank stdout line, trimmed and cut to 500 characters, or none. The same pass's settle confirms the card |
| `1` | Not yet | Nothing. Checks again after `every` |
| anything else, a signal, the timeout, a command that cannot start, or a workspace provider that cannot be made | The check failed | Checks again after `every`. Every third failure in a row raises a person |

A command that calls a tool must turn the tool's own failure into an exit other than 1: a tool
that exits 1 on an error would otherwise read as "not yet" forever.

**When it runs.** In each pass, after expired leases are cleared and before awaiting cards are
settled, for every card that is `awaiting`, not archived and not running, at a stage of the current
preset with a `confirm_check`, whose current wait has no confirmation yet. It runs at once for a card
it has not checked in this wait, then once `every` has passed since its last check. A pass that has
stopped dispatching (the first Ctrl-C) runs no check. The checks of one pass run in parallel.

**Where and with what.** Like a script executor's `apply`: `/bin/sh -c` on the host, in its own
process group, stdin from `/dev/null`, ended with its group at `timeout_secs`. The directory is the
card's workspace under its current stage's provider when that workspace is present, else the project
directory; a check never provisions a workspace. The environment is a script's: the driver's, then
`card_id`, `number`, `title`, `stage`, `epic`, each card field by name, then `workspace` (empty when
the check runs in none).

**The streak and the raise.** A failed check adds one to the card's failure streak; exit 0 or 1
resets it. When the streak reaches a multiple of three and the card has no open `needs_human` item,
the driver raises one in a single write, only if the card still waits at that stage. The reason
names the event, the stage, the card, the count and the last failure, and says how to record the
event by hand. The card stays `awaiting`, and the check keeps running. The streak lives in the
driver's memory: a restart, or a fresh `nexus transit tick`, counts from zero. A `run` ends once a
pass does nothing but check, so in practice only a daemon raises a person.

**A fact source, not a judge** (ADR 0012, ADR 0013). The check writes the same opaque `domain` event
`nexus transit event` writes, through the same board call. The runtime reads only the check's exit
status and never interprets the event: settling alone decides what it means, under every rule that
applies to a typed event (the next stage's `max_visits`, an admission hold, `confirmation_timeout`).
The check itself never moves, stalls or completes a card. `nexus transit event <name> --card <n>`
still records the event by hand.

#### As built (9fcc4f9b)

- `confirm_check` keys are `command`, `every` and `timeout_secs`; any other key, a `confirm_check` on
  a stage that does not advance on `external_confirmation`, and one on a track are refused.
- The tick order is reconcile (first tick only), reap, expire, **check**, settle, promote, dispatch.
  Each check that ran prints one line before settle's:

  ```
  checked    card 1  Test  "pr-merged": exit 0; recorded evt_… (merged: https://github.com/o/r/pull/7)
  checked    card 1  Test  "pr-merged": not yet (exit 1); next check in 5m
  checked    card 1  Test  "pr-merged": failed (exit 3: gh: not logged in), 3 in a row; next check in 5m; raised a person
  ```

  A `checked` line does not make a pass active: a `nexus transit run` whose only work is a waiting
  card ends after one pass.
- The recorded event is `domain` `<confirmed_by>`, payload `{ note, actor: <daemon id>, source:
  "confirm_check", stage }`. The raise is an `error` event with `needs_human`, payload `{ stage,
  confirmedBy, check: { command, failures: [{ at, failure }, …] } }` holding the streak's last three
  failures (`at` in epoch ms).
- `nexus transit status` says how often a waiting card is checked: `waits for a "pr-merged" event,
  checked every 5m by confirm_check; times out in …`.

#### As built (8cd17a6f)

- `confirm_check` also takes `on_failure` (see "Unblock commands"). The raise reason is
  `confirm_check for "<confirmed_by>" has failed <n> times in a row on card <number> in <stage>
  (last: <failure>); the card still waits, and the check runs every <every>.` followed by the tail
  ` Fix the check, or ` and the parts `run: <command>` (the check's `on_failure` commands then the
  stage's `unblock` commands, filled in), then `record the event by hand: nexus transit event
  <confirmed_by> --card <number>` unless either block hides `event`, joined by `; or `. With no
  block the reason is unchanged. The payload is unchanged.
- The needs list tells a check raise from other raises by its payload's `check` object, and rewrites
  what follows the reason's last ` Fix the check, or ` from the current preset, so a raise written
  before a command was hidden never offers it.

### Stale results

A card moved to a different stage while its run is still in flight does not have that run's results
applied. This is the same fencing token that protects against a partitioned daemon (CLI spec §6.2),
serving a second case: human intervention mid-run.

---

## Events

A preset may declare which **domain events** raise `needs_human`:

```yaml
domain_events:
  needs_human: [ci-result-failed, deploy-failed]
```

Domain events are opaque to the runtime — a capsule reports them, the board service carries and
indexes them, and nothing in the runtime interprets their meaning (ADR 0012). Execution events
(`formation-start`, `card-reported`, `card-stalled`, `lease-expired`, …) are canonical and always
emitted.

---

## Notify

A preset may name a shell command the driver runs when a card starts needing or waiting on a
person, so a board left under `nexus transit daemon` tells someone when a card stalls:

```yaml
notify:
  command: 'notify-send "Transit: card $number" "$reason"'
  on: [needs_human, waiting]     # optional; default [needs_human]
```

`command` is a non-blank string. `on` lists each of `needs_human`, `waiting` and `done` at most
once, and at least one when written; left out, it is `[needs_human]`.
`docs/content/reference/preset.md` ("`notify`") has a desktop and a Slack command
that work as written.

**The preset author is trusted like any code in the repository.** The command runs on the host,
outside any capsule, with the transit driver's own environment and credentials, `git` and `gh`
logins included. Nothing sandboxes it, as for a script stage.

**How it runs.** Through the script runner, `src/transit/run/script.ts`:

| | |
|---|---|
| Command | `/bin/sh -c <command>`, in its own process group, stdin `/dev/null` |
| Directory | the project directory |
| Bound | 30 s. At the bound, and when the shell exits, every process left in its group gets SIGTERM, then SIGKILL after 5 s |
| Output | stdout is discarded; the first stderr line is kept for a failure's warning |

**The environment** is the driver's, then these, each replacing a variable of its name. Card
fields are not added. Values reach the command only as environment variables, never spliced into
its text, so a title holding `$(…)` runs nothing.

| Variable | Value |
|---|---|
| `card_id` | the card's id |
| `number` | the card's number, in decimal |
| `title` | the card's title, verbatim |
| `stage` | the card's stage |
| `reason` | the text `nexus transit status` prints for the card, verbatim, newlines kept |
| `board` | the absolute project directory |
| `state` | the state entered: `needs_human`, `waiting` or `done` |

**The states, and what one entry is.** The command runs once when a card enters a listed state.
Each entry has a key, stored on its `card-notified` event; the same key again is the same entry.

| State | The card | `reason` | Key |
|---|---|---|---|
| `needs_human` | has an open needs-a-person item: a stall, a blocked or failed report, a confirmation timeout, a listed domain event | the item's reason | `needs_human:<event id of the raise that opened the item>`. A later raise while the item is open refreshes it and is not a new entry; a clear and a new raise is |
| `waiting` | is in `status`'s `waiting on a person` section: idle where a run moved it to a stage that runs nothing (not the first stage, not a terminal one), or `awaiting` its event | that section's detail line | `waiting:<transition id of the run's move>` for the first; `waiting:<event id of the latest card-awaiting>` for the second (`waiting:awaiting@<updated_at>` with none) |
| `done` | is not archived, is finished (at a terminal stage, or `complete` at the last stage), and a run, not a person, finished it | `reached "<stage>"` | `done:<id>` of the later of its latest transition and its latest `card-completed` event, the event on a tie; only an `advanced` or `routed` transition or a `card-completed` event counts |

A card a person placed (import, `mv`, `restart`, a reverse) is never `done`, so turning on `done`
does not announce a backlog of finished cards. A card `complete` in place at a stage that runs
something with `advance_on: manual` (`card-held`) is in neither `status`'s waiting section nor a
`waiting` notification.

**Once per entry.** Every attempt, failed or not, is recorded as a `card-notified` event
(payload `{ state, key, reason, ok, exitCode, signal, timedOut, firstError }`). What has been told
is folded from those events alone, so a restarted daemon, a second `tick`, and `run` repeat
nothing. Turning `notify` on, or adding a state to `on`, tells about every card already in a listed
state, once, at the next pass.

**Run, then record.** The event is written after the command ends. A driver killed while a command
runs may send that one notification again; that is the only way one repeats.

**A failure** (a non-zero exit, a signal, the bound, a shell that did not start) prints a `warning`
line and is not retried. It never stops a tick or a card.

**Who notifies.** `nexus transit tick`, `run` and `daemon` notify after every pass and after the
final drain, each notification a `notified` line. The driver lock makes them one per board. The
interventions (`retry`, `stop`, `mv`, …) do not notify; a card they stall is told about at the next
driver pass. The daemon picks up an edited `notify:` when it reloads the preset.

**With an operator on duty**, a needs_human entry is told as without one: the person has the item
at once (see "Operators on duty"). The key is `needs_human:<event id>`.

---

## Operators on duty

When an operator capsule is subscribed to the board (`nexus transit subscribe <door> --name <name>
--operator`), each raise of a card that needs a person is also sent to it as one `escalation`
task. The item is the person's at the same time, shows in `status`, `needs` and `notify` at once,
and the operator may act on it within its grant. Whoever resolves the item first resolves it for
both. Cards `waiting` on a person (an awaited event, a manual stage) wait by the preset's design
and send nothing.

---

## Operator

The optional `operator:` block states what an operator capsule may do on this board. Only
`nexus transit operator init` reads it: init writes the grant into the operator's `murmur.yaml`
(the `config:` of its board tool entry), `instructions.md` and `README.md`. The board tool then
enforces the manifest's grant as it enforces any grant. `tick`, `run`, `daemon`, `serve` and the
board tool never read the block; an edited block takes effect when init runs again and the capsule
restarts.

```yaml
operator:                        # optional
  verbs: [read, retry, rerun, park, resolve, restart, add, dep, log add]
  protect: [Review]              # added to the stages a person gates
```

| Key | Default | What it holds |
|---|---|---|
| `verbs` | `read, retry, rerun, park, resolve, log add` (the reference grant) | board tool verb names and the groups `read`, `act` and `author`; a non-empty list |
| `protect` | none | stages of this preset added to the protected ones |

`verbs` and `protect` follow the board tool's own grant rules, so a block that
loads is a grant the board tool accepts. A key not listed, a value that is not a mapping, or a
`protect` entry that names no stage of this preset is a preset error naming it.

**Protected stages stay protected.** The written `protect` is always every stage a person gates
(`advance_on: manual` or `external_confirmation`, except the last stage), plus the block's stages,
in preset order. The block cannot remove one.

**Where init takes the grant from.** The preset's `operator:` block; without it, the grant in the
operator's existing `murmur.yaml`; for a new operator, the reference grant. With the block, a
`murmur.yaml` init wrote is replaced with the preset's grant. A `murmur.yaml` a person changed is
kept only while its grant is the preset's (verbs and protect as sets); otherwise init refuses, names both grants, and writes nothing.

---

## Minimum nexus

`min_nexus_version` names the oldest nexus whose drivers may run the board: a quoted
`MAJOR.MINOR.PATCH`, with no leading zeros and no pre-release part. An unquoted `0.2` or `1`
reads as a number and is refused (`must be a version written as a quoted string, such as
"0.2.0"`), as is a string of another form (`must be MAJOR.MINOR.PATCH, such as "0.2.0"`).
Absent, the board runs on any nexus.

Loading the preset never compares it: the structural rules check only its form. The
comparison is the drivers', with semver precedence, so a pre-release nexus (`1.0.0-rc.1`) is
older than its release (`1.0.0`).

| Who | When the running nexus is older |
|---|---|
| `tick`, `run`, `daemon` at start | Refuse after the preset loads, before the `mur` check and before the board is opened: one line on stderr naming the version needed, the preset and `npm install -g @murmur-nexus/nexus-cli@<min>`; exit 1. No lease, no run, no commit |
| A running `daemon` that takes up an edited preset | Does not take it up: says so on stderr once, dispatches nothing new, lets runs in flight end and be judged, releases the board and exits 1. An edit whose mur check fails pauses first, as any mur refusal does; the version refusal comes when the paused daemon would take the preset up |
| `status`, `show`, `log`, `history` and the other read commands | Unaffected: an older nexus still shows the board |

A nexus from before the field refuses a preset that sets it as an unknown key, without naming
the version. Setting it therefore stops older nexuses either way; only a nexus that knows the
field says which one to install.

## Pinned mur

`mur_version` names the mur release the board runs on: a quoted `MAJOR.MINOR.PATCH`, with no
leading zeros and no pre-release part. An unquoted `0.11` reads as a number and is refused
(`must be a version written as a quoted string, such as "0.11.0"`), as is a string of another form
(`must be MAJOR.MINOR.PATCH, such as "0.11.0"`). Absent, any mur is accepted.

It is checked for form and recorded; no command installs or compares it. Whether a mur can run a
capsule is what readiness (`mur doctor --json`) decides, and `tick`, `run` and `daemon` behave the same with or without the
field.

## Board start command

`start_command` names the board's own start: a non-empty shell command, such as
`bash .nexus/transit/scripts/board.sh start`. An empty string, a number or a list is refused
(`must be a non-empty string, a shell command run in the board's folder, …`). Absent, the board has
none.

Only `nexus transit target provision` reads it, each time it starts the board's daemon:

1. It runs the command with `/bin/sh -c` in the board's folder, with a stand-in `nexus` first on
   `PATH`. The command's stdout and stderr are appended to `.nexus/transit/board/daemon.log`.
2. When the command runs `nexus transit daemon --project <this board>` (or with no `--project`, from
   the board's folder), the stand-in records the environment at that point and exits.
3. Provision starts the real daemon itself, with that environment, minus the stand-in's folder on
   `PATH`. The command's own daemon flags (`--interval`, `--max-capsules`) are not used; provision
   passes the board's preset and the target's `max_capsules` as it does without the field.

The names of the variables the command set or changed, the shell's own `_`, `PWD`, `OLDPWD` and
`SHLVL` left out, are reported as `daemon.env` and kept in `target.json` as `daemonEnv`. No value is
printed or stored. A command that exits, is killed, runs past 1 hour, finishes without reaching the
daemon, or names another board starts no daemon and becomes a `daemon` hand-over item with code
`start-command`. `tick`, `run` and `daemon` never read the field.

## Host check

`host_check` names one read-only check of the host: `{ command, timeout_secs? }`. `command` is a
non-blank shell line; `timeout_secs` is an integer from 1 to 600 (default 120), so the check fits
inside a `command` target's default `timeout_secs` of 900, which also covers the install. Absent or
`null`, the board has none. Each of these is one issue at its own path, and the message shows the
mapping form: a value that is not a mapping (a bare string included), a missing or blank
`command`, a `timeout_secs` that is not an integer from 1 to 600, and an unknown key.

Only `nexus transit target provision` reads it, after the install steps and readiness, each time it
runs:

1. It runs the command with `/bin/sh -c` in the board's folder, stdin `/dev/null`, in a process
   group of its own that is ended when the shell exits and at `timeout_secs` (SIGTERM, then SIGKILL
   after 5 s). Its stdout and stderr go to `.nexus/transit/board/host-check/output.log` (0600 in a
   0700 folder), replaced on each run.
2. The environment is the board's: the one the `start_command` built when provision starts the
   daemon (`env: "start-command"`), else the target's (`"target"`); with a live daemon, that
   daemon's `/proc/<pid>/environ` (`"daemon"`), else the target's. The start command never runs
   while a daemon lives; a start command that fails leaves the check `not-run`.
3. Exit 0 passes. Anything else (an exit, a signal, the time limit) is a `host-check` hand-over item
   (code `host-check`, or `host-check-timeout` at the limit), and provision starts no daemon; a live
   daemon is left running.

The document's `hostCheck` and `target.json`'s `hostCheck` carry the result: the last 40 non-blank
output lines, each cleaned of control sequences, cut to 500 characters, with `--set` values,
credential values and URL user info replaced. `status` shows the record's and never runs the check.
`tick`, `run`, `daemon`, `teardown`, `preset install` and `prove` never read the field.

The check must only look at the host: no installs, no file changes, nothing meant to outlive it. A
process that calls `setsid` to leave the group is beyond what nexus ends.

## Commit identity

Every commit a board causes carries one author and a co-author line. The top-level key
`commit_identity` sets them.

| `commit_identity` | Author | Co-author line |
|---|---|---|
| absent, or `{}` | The project checkout's `user.name` and `user.email`, as `git config` reads them in the project directory (the global config counts); Nexus's own when the checkout has no complete identity | `Co-authored-by: Nexus by Murmur <332479982+nexus-by-murmur@users.noreply.github.com>` |
| `{ author: "Name <email>" }` | That person | As the default |
| `{ co_author: "Name <email>" }` | As the default | That person's line |
| `{ co_author: false }` | As the default or `author` | None |
| `false` | Transit sets none, writes no clone config of its own and rewrites nothing; the clone copies the checkout's `user.name`/`user.email` | None |

The co-author's address is the no-reply email of the real `nexus-by-murmur` GitHub account,
so GitHub credits that account without it being a member of the repository.

A person is written `Name <email>`. The name is non-empty and at most 100 characters; the email
is at most 254, with exactly one `@` and text on both sides and no whitespace; neither may hold
`<`, `>`, `"`, `'`, `` ` ``, `\` or a control character. These refusals are exact:

| Value | Message |
|---|---|
| `true`, a string, a number, a list | `commit_identity must be false or a mapping { author?, co_author? }; got <value>` |
| the empty key (`null`) | `commit_identity is empty: leave the key out for the defaults, or write false to switch it off` |
| an `author` that is not a person | `commit_identity.author must be "Name <email>", such as "Ada Lovelace <ada@example.com>"; got <value>` |
| a `co_author` that is neither a person nor `false` | `commit_identity.co_author must be "Name <email>" or false; got <value>` |

The identity is resolved at the start of every tick, so a preset reload or a change to the
checkout's git config counts from the next tick on.

### What is enforced and what is asked for

| Commit or action | Author / committer | Co-author trailer |
|---|---|---|
| Capsule `git commit` in a git-clone workspace | Clone config. Enforced after the run unless the commit reached origin during it. | `{{commit_identity}}` asks for it. Enforced after the run on the same terms. |
| Capsule commit pushed through tool-github within the same run | Clone config, unless the capsule passed `-c`/`--author` | Only if the capsule wrote it |
| Script `git commit` / `git rebase` | `GIT_AUTHOR_*` / `GIT_COMMITTER_*` | Added after the run unless pushed within it |
| nexus `commit_deliverables` commit | The identity | Added |
| Merge by a script | The token owner | `$TRANSIT_CO_AUTHOR` in the merge message |
| Merge by tool-github | The token owner | The manifest's `merge_trailer` (preset load warns when it differs) |
| git-worktree workspaces | The person's own checkout config | `{{commit_identity}}` and script variables only |

- **Clone config.** Each `git-clone` workspace's `user.name` and `user.email` are set to the
  author when it is made (also again from origin, from its shelf, or for `fetch: every_run`) and
  before every run of a clone that is already there, once its trust check passes.
- **The after-run rewrite.** After every run (capsule or script) that `stop` did not end, and
  before a retried push, Transit makes every commit on the card's branch that is not yet on the
  remote carry the author as author and committer and the trailer in its message. It runs
  before the `push: stage` push, so that push goes out aligned.
- **Script variables.** `apply`, `reverse` and `confirm_check` get `GIT_AUTHOR_NAME`,
  `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME` and `GIT_COMMITTER_EMAIL` set to the author, and
  `TRANSIT_CO_AUTHOR` set to the trailer line when there is a co-author. No card field can
  replace them. With `commit_identity: false` the `GIT_*` variables are left as the driver's
  environment has them, and `TRANSIT_CO_AUTHOR` is never set.
- **`{{commit_identity}}`** in a briefing template tells the capsule how to commit, so no
  instruction file needs an email address. In a git-clone workspace it says the clone's config
  already names the author; elsewhere it gives the `git -c user.name=… -c user.email=… commit`
  form. With a co-author it asks for the trailer as the message's last paragraph, passed as the
  last `-m`. With `commit_identity: false` it reads `This board sets no commit identity: commit
  as the workspace's git config says.`
- **The tool-github warning.** A preset loads with a warning (field `commit_identity`) when a
  capsule manifest's `murmur/tool-github` entry has `allow_merge: true` and its
  `merge_trailer` is missing, differs from the board's co-author line, or is set while the board
  has no co-author. Transit never rewrites the manifest.

### The rewrite's rules

- Never rewritten: a commit reachable from the workspace's base (the shallow boundary for a
  shallow clone), from any `refs/remotes/*` in the clone, or from the card's branch as the
  remote holds it now. Transit reads that tip with the host's own git (`git ls-remote`) before
  rewriting, so a commit already on origin, whether Transit's own push or a capsule's
  tool-github put it there, keeps its hash, and the board's next push stays a fast-forward. When
  the remote cannot be read, nothing is rewritten and the card gets a `commits-not-rewritten`
  event and a warning; a checkout with no origin at all skips that read.
- Trees are never changed, and the working tree, the index and untracked files are never
  touched. The branch moves with `git update-ref` against its old tip; HEAD must be on it.
- Each rewritten commit keeps its own author and committer dates, so the same input always
  gives the same hashes: a rerun that resets to a commit from before the rewrite gets the same
  hashes again after its run. A commit that already conforms and whose parents did not change
  keeps its hash.
- Only the tree, the parents, the author, the committer and the message are kept. Other headers
  (`gpgsig`, `encoding`, `mergetag`) are dropped, so a signed commit loses its signature.
- A capsule's own `Co-authored-by` lines stay; the board's line joins the same trailer block.
- A rewrite is recorded as a `commits-rewritten` event (`stage`, `branch`, `from`, `to`,
  `rewritten`, `author`, `trailer`) and a `rewrote` tick line. A rewrite that could not be made
  is a `commits-not-rewritten` event (`stage`, `branch`, `pending`, `reason`) and a warning,
  written once per streak of the same reason. Neither changes the verdict, the report, the
  deliverables, the route or the push.

The pull request's opener and the author of the squash or merge commit GitHub makes are the
GitHub token's owner. Nexus does not offer an account of its own; bind that account's token to
make it the opener.

A preset that tells stages apart by author name, or keeps commit hashes from inside a run,
sets `commit_identity: false` (`runtime-rust-sdlc` does).

## Proving a preset

A preset can prove itself before it runs real work. `nexus transit prove <preset>` runs the
preset's own test project and canary cards on a throwaway board in a private temporary folder,
with the real tick engine, and reports what they exercised: every stage and track, every outcome of
every address that runs something, every loop and forward exit, every cap and every gate, each
`exercised` or `not exercised`. Without `--live` no capsule runs, `mur` is never called, no
credential is read and nothing outside the temporary folder is written; everything the run made
is removed at the end (`--out <dir>` keeps the report and evidence, `--keep` keeps the folder).

The proving folder is `proving/` beside the preset file (`PROVING_DIR`):

```
<preset dir>/proving/
  README.md     optional, for people
  project/      optional: the test project, copied whole except a top-level .git
  cards/        required: one canary per *.toml file not starting with "."; the file stem is the canary's name
  fixtures/     optional: files steers copy into workspaces
```

The run makes the test project a git repository on `main` with a bare origin beside it, both in
the temporary folder, and points every workspace provider there: a `tmpdir` root, a `git-clone`'s
`repo`, `base` and `origin`, a `git-worktree`'s `repo` and `base`. A stage whose run a canary
steers runs no capsule; a script stage runs its real script unless steered; a person's steps go
through `nexus transit mv` and `nexus transit event`. The preset's `notify`, `confirm_check`
commands, preflight probes, operators and subscribers never run: a card waits at an
`external_confirmation` stage until a person step records its event.

`<preset>` is a preset file, a folder holding `preset.yaml`, or a preset package: its folder, its
`package.yaml` or its preset file. Any other file inside a package folder is refused ("name the
package folder"); a `package.yaml` that does not read as a preset package is ignored. A package's
parameters resolve as `--set <name>=<value>` (repeatable), then `default_from` (git read in the
current folder), then `default` (for a parameter with `auto:`, `auto`, worked out on this host as
an install here would). Nothing is asked and no recorded install is read. Every missing,
wrong or undeclared value is refused in one refusal, one line per parameter, before anything is
created. `--set` on a plain preset is refused.

Every run works from a copy of the preset's folder at `<temporary folder>/preset/`. The copy leaves
out `.git` at any depth and the board's own paths (`board/`, `docs/`, `operators/`,
`scripts/crd_*/`, `.preset-install.json`, `.operator-init.json`). It keeps every `.murmur/` project
store byte for byte, never rendered. A package's copy is its rendered files plus those stores. The
copy's preset file has `budget` removed from every `workspace_provider` (board, stage, track). The
engine runs with no machine file, host facts or cgroups, so neither workspace budgets nor this
machine's capacity (`--max-capsules`, memory, CPU, other boards' slots)
holds a canary back. The source folder is only read; reports and refusals name its paths. A roster
or template outside the source folder is refused before the temporary folder exists. The report
gains a `parameters` section (JSON `package`, null for a plain preset). The gates section has no
workspace-budget row. A `never` handover says that budgets and capacity hold no canary back.

A canary is a card file (see `card-file-format.md`: `title`, `epic`, `stage`, `position`,
`[fields]`) with two differences: `id` is refused, because the run mints a `crd_` id for each copy,
and `depends_on` names other canaries by name. A canary with no `stage` starts in the preset's first
stage. Every canary file has a `[canary]` table:

| Key | Type | Meaning |
|---|---|---|
| `kind` | `"steered"` \| `"planted"` \| `"control"` | Required. A planted canary carries a defect its judge should catch; a control is clean work the judge should pass. |
| `about` | string | Optional; shown in the report. |
| `judge` | address | Required for planted and control, refused for steered. A capsule address (stage, or `Stage.track`) of the preset. It is the only address of that canary that runs a real capsule, and only with `--live`. |
| `defect` | string | Required for planted, refused otherwise: what was planted. |
| `caught_by` | array of outcomes | Planted and control only. Default `["rejected"]`. Must not contain `success`. |
| `[canary.expect]` | `{ stage?, status? }` | Optional. `stage` is a stage name; `status` is one of idle, awaiting, stalled, complete or parked. Met when the card ends there. |
| `[[canary.steer]]` | table | One steer (below). |
| `[[canary.person]]` | table | One person step (below). |

A **steer** stands in for one capsule or script run:

| Key | Meaning |
|---|---|
| `at` | A runnable address. A stage whose executor is null is refused. |
| `outcome` | `success`, `rejected`, `blocked` or `failed`. A script address takes only `success` or `failed`. |
| `summary` | Optional; default `canary <name>: steered <outcome>`. |
| `write` | Optional `{ "<workspace path>" = "<fixtures path>" }`. The fixture is copied to the workspace path before the run ends. In both paths `{number}` is replaced by the card number and `{card_id}` by the card id. Both are relative; `..` and absolute paths are refused, and the fixture must exist under `fixtures/`. |
| `files` | Optional `{ "<workspace path>" = "<content>" }`. Each file is written with that content after `write`. The path takes the same placeholders, is relative with no `..`, and must not also be a `write` path; the content must be a string. |
| `patch` | Optional `"<fixtures path>"`: a unified diff applied with `git apply` in the workspace after `files`. The path takes the same placeholders and rules as a `write` fixture. A patch that deletes, renames or copies a file (`deleted file mode`, `+++ /dev/null`, `rename from/to`, `copy from/to`) is refused. |
| `commit` | Optional non-blank message (same placeholders). The paths the steer's `files` and `patch` name, less any the workspace's git ignore rules match (`git check-ignore --no-index`, so tracked or not; the person's global excludes file is not read), are committed on the card's branch through the git-clone provider, as the preset's `commit_identity`, before the run ends; `post_conditions`, `commit_deliverables`, the identity rewrite and the push then apply as after a real run. A `write` copy is never committed. Needs `files` or `patch` (`[[canary.steer]] <n> commit needs something to commit: files or patch (a write copy is never committed)`). Refused at load when a `files` path, or a path added by a patch whose name has no placeholder, is git-ignored in `proving/project/` (its `.gitignore` files plus `.nexus/`), one problem per path. Refused at load unless `at` works in a `git-clone` workspace. A refusal at run time (HEAD off the card branch, an untrusted clone, a patch that does not apply) stalls the card with `steer commit refused: <reason>`. Files already as on the branch commit nothing. |
| `deliverables` | Optional `[{ kind, uri, name? }]`. `uri` takes the same placeholders. `kind` must be one of the preset's `deliverable_kinds` when it declares any. |
| `notes_for` | Optional `[{ stage, body }]`. |

A steer's commit, or its finding nothing new, writes a `steer-committed` event on the proving
board (`stage`, `canary`, `outcome` `committed` or `unchanged`, `commit`, `paths` (at most 20,
sorted), `pathCount`, `leftOut` (the paths that steer wrote and did not commit, at most 20, sorted),
`leftOutCount`, `subject`). The commit message itself is the steer's own. Each canary's report entry
lists every path its committing steers left out once, as `left out: <path> (git-ignored)` or
`left out: <path> (copied by write, not named in files or patch)`, and as `leftOut: [{ path,
reason: "git-ignored" | "write" }]` in `report.json`; it never changes `met`.

The k-th run of a card at an address uses the k-th steer written for that address, in file order;
past the last one, the last repeats. A capsule address a canary does not steer ends its run with no
report, and the canary is unmet (`no steer for <address> (run <k>)`).

A **person step** is what a person does where the board waits for one:

| Key | Meaning |
|---|---|
| `at` | A stage name. |
| `move` | An address: `nexus transit mv <card> <address> --yes`. |
| `event` | A domain event name: `nexus transit event <name> --card <card>`. |

Exactly one of `move` and `event` is required. A card's person steps apply in file order, each
once, and only while the board is quiet: step `i` applies when the steps before it have been
applied, the card is at `at`, not running, and idle, stalled, complete or awaiting.

Every canary file is checked before anything is created; each problem is printed as
`<file>: <problem>` and the command exits 1. With `--live`, each planted and control canary runs
`--repeat <n>` times (default 1, at most `PROVE_MAX_REPEAT`, 20); its judge's real capsule runs
once per copy, and any later launch for that copy is refused, stalling the card with
`the run did not start: nexus transit prove: the judge's verdict is measured; this canary stops here`.
For each judge the report gives how many planted defects it caught, missed or left inconclusive,
its catch rate (caught / (caught + missed)) and its controls' false alarms, with each verdict's
summary and an excerpt of its deliverables. A verdict counts only when the judge's capsule itself
reported it; a run with no report of its own, or one the deadline stopped, is inconclusive. A judge
verdict never changes the exit code.

The research preset ships the first proving folder, `research/proving/`: 8 steered canaries,
3 planted defects for its Edit judge and 1 control.

## Preset Portability

**Full preset** — executor references (roster references or script bodies) are included. Import
and run immediately.

**Structural preset** — `executor: null` throughout, or roster references absent. Stage
definitions, card schema, workspace provider, and behavioural settings are shared; the importer
assigns their own executors.

Murmur ships full starter presets for common use cases. A user exporting a board chooses whether
to include or strip executor assignments.

**Starter presets are pure sugar.** Applying one writes ordinary values and then has no further
existence — nothing records which preset was used, and every value stays individually editable
afterwards. The prototype states this explicitly about its flow presets and it is worth keeping as a
constraint: a preset that leaves a trace becomes a mode, and modes have to be reasoned about
forever. Its three (Manual, Serialised epics, Free flow) are good starting shapes to ship.

```
nexus transit preset export [--structural] > preset.yaml
nexus transit preset import preset.yaml
```

Importing a preset does not disturb cards already running: new stage configuration applies only to
cards entering a stage after the import.

### As shipped (e56c55a8)

A full preset ships in `presets/transit/`, a directory holding the preset file, its capsule
manifests and its briefing templates. Paths resolve against the preset file, so an operator copies
the whole directory into `<project>/.nexus/transit/`; `docs/content/how-to/shipped-presets.md` says what
to install.

| Preset | Files |
|---|---|
| Research Pipeline | `research/preset.yaml` (see "Non-coding boards") |

### Preset packages (607c272b)

`nexus transit preset install <source>` installs a preset folder into `<project>/.nexus/transit/`
(see `docs/content/reference/cli.md`, "Installing a preset", and `docs/content/reference/preset.md`,
"Preset packages"). An optional `package.yaml` beside the preset file declares the package's name,
version, parameters and credentials; `{{ param.<name> }}` in any package file is filled in at install,
and `{{ credential.<name> }}` with the variable the board reads that credential from
(`--credential <name>=<VARIABLE>`, else the recorded one, else the package's default). Its optional
`requires` names the lowest `mur` and nexus the package installs with, each as `">=MAJOR.MINOR.PATCH"`:
`preset install` and `target provision` refuse a lower one before they write anything, comparing
MAJOR.MINOR.PATCH alone, so a `-dev` build counts as its release. `min_nexus_version` and `mur_version`
in the preset file are separate and unchanged by it. A second
shipped preset, `runtime-rust-sdlc/`, is such a package, and a nexus run from its
repository reads `presets/transit/` as the library `preset install <name>` names. The npm package holds
no presets.

The install writes `.nexus/transit/.preset-install.json`: the package, its version, the values
given, each credential's variable name (never a value) and a sha256 per placed file. This is the one trace a preset leaves, and it is read only by
`nexus transit preset install`, to keep values across versions and to refresh only the files it
wrote. No driver, read command, readiness check or board reads it, so the board's behaviour is still
fully determined by the files on disk and every value stays individually editable. `preset export`
and `preset import` above are not built.

What presets needed and the runtime did not have:

- the tick ran no `script` executor when the first presets shipped. It runs a script stage's
  `apply` since b9c5077b, and research's Publish is a script since 9d604ed6;
- nothing watched for a merge when the first presets shipped. Since 9fcc4f9b a stage can have a
  `confirm_check`, such as one that runs `gh pr list --repo owner/name --head "transit/$card_id"` on the host
  and exits 0 on a merge, 1 while a pull request is open, 2 when every one was closed unmerged or
  there is none, and 3 when `gh` fails, so a merge moves the card on within one interval with no
  event typed;
- a `git-worktree` workspace is still not a git repository inside a capsule with a shell (the main
  checkout's `.git` is outside its sandbox, and the two-prefix filesystem allowlist has no
  implementation). `git-clone` (since 9d604ed6) is the provider for such a
  board: each card's clone, made by Transit on `transit/<card id>`, has its `.git` inside the workspace;
- a required card field could only be checked by the stage's own run reporting `blocked`. Since
  d1a3016d a stage can set `requires_fields`, such as `requires_fields: [commit_type]`, so a card
  without the field waits at admission and no run is spent on it.

---

## Non-coding boards

Nothing above is coding-specific. A research pipeline is the same file with different content:

```yaml
version: 2
name: "Research Pipeline"
mode: transit

workspace_provider: { type: tmpdir, budget: 20 }
max_concurrent_capsules: 8

card_fields:
  - { name: question, type: text, label: "Research question" }

deliverable_kinds:
  - { name: source-set,  label: "Gathered sources" }
  - { name: synthesis,   label: "Synthesis" }
  - { name: assessment,  label: "Editorial assessment" }
  - { name: artifact,    label: "Published output" }

stages:
  - { name: Requests, executor: null, advance_on: manual }
  - name: Gather
    executor:
      type: roster
      roster: { manifest: capsules/research-agent/murmur.yaml }  # a single capsule: it gets the tmpdir
      template: templates/briefing.md
      stage_intent: "Gather and cite sources that bear on the research question."
    advance_on: executor_success
    concurrency: 4
    produces: [source-set]
    require_report: true
    post_conditions:
      - { deliverable_kind: source-set, non_empty: true, sections: [Findings, Sources] }
  - name: Synthesize
    executor:
      type: roster
      roster: { manifest: capsules/writer-agent/murmur.yaml }
      template: templates/briefing.md
      stage_intent: "Write a synthesis from the gathered sources."
    advance_on: executor_success
    requires: [source-set]
    produces: [synthesis]
  - name: Edit
    executor:
      type: roster
      roster: { manifest: capsules/editor-agent/murmur.yaml }
      template: templates/briefing.md
      stage_intent: "Assess the synthesis. If it does not hold up, say why and to whom."
    advance_on: executor_success
    requires: [synthesis]
    produces: [assessment]
    on_outcome:
      rejected: { return_to: Synthesize }
  - name: Approve
    executor: null              # a human advances it
    advance_on: manual
    requires: [assessment]
  - name: Publish
    executor: { type: script, apply: "…", reverse: "…" }
    advance_on: executor_success
    produces: [artifact]
  - { name: Done, executor: null, advance_on: manual }
```

Note what carried over unchanged from the coding preset: task reports, outcome routing, carried-back
findings, deliverable kinds, post-conditions, briefings, stage and epic slots, workspace budgets,
ordered admission, `advance_on`. The Edit stage is a *judging* stage in a research pipeline —
possible only because there is no reviewer concept in the runtime to be coding-shaped.

Every mechanism the prototype proved on a coding pipeline is expressible here without a runtime
change, which is the claim ADR 0012 makes and this is the cheapest available test of it.

If a future runtime change to support a board like this requires the word "branch", "commit",
"PR", or "repo", it belongs in a workspace provider, a capsule, or a preset instead (ADR 0012).

### As shipped (e56c55a8)

This board ships as `presets/transit/research/preset.yaml`, with `capsules/research-agent`,
`capsules/writer-agent`, `capsules/editor-agent` and one briefing, `templates/briefing.md`. It is the
example above with these differences:

| Where | Shipped |
|---|---|
| Top level | a `description` |
| Gather, Synthesize, Edit | `timeout_secs` (Gather and Synthesize 900, Edit 600), and a `stage_intent` that starts with the sentence above and then names the file to write and the kind to attach it as |
| Synthesize | `require_report: true`, a `synthesis` non-empty post-condition, `max_visits: 3` |
| Edit | `require_report: true` |
| Publish | since 9d604ed6, the example's `script` executor: `apply` writes `published/card-<n>.md` from the synthesis (with the title, the question and the gathered sources), `reverse` removes it, `timeout_secs: 60`. It files no report and attaches no deliverable |

Gather's capsule reaches `en.wikipedia.org` and `export.arxiv.org` with `curl`; mur grants it
the host's TLS trust store because it declares `network.allow`. Its manifest carries a
commented-out Tavily entry for open-web search.

The runtime gaps these presets ran into are listed under "Preset Portability", "As shipped
(e56c55a8)".

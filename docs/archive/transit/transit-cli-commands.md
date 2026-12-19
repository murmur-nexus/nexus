# Transit CLI: Command Surface Exploration

> **Archived 2026-12-14 — history, not current.** An exploration of the Transit command surface that was never applied to the CLI spec. See [the archive](../README.md).

**Status:** Exploration. Not applied to `nexus-transit-cli-spec.md` §9 yet. Once settled, it replaces §9.
**Date:** 2026-09-27
**Builds on:** `transit-patterns-analysis.md` (board, stage, track, card) and CLI spec §9 (status, triage, retry versus rerun, attach versus resume).
**Example board:** the coding pipeline in `transit-views-mockup.html`: 1 Intake, 2 Design, 3 Build (fan out: backend, frontend, tests), 4 Review (decision), 5 Ship (branch: merge, hotfix), 6 Done.

---

## 1. Goal

A developer should be able to run, inspect, steer and diagnose a board entirely from the terminal. The CLI is not a reduced GUI. Its product is still the same as in the spec: you do not watch, you are told when a human is needed, you fix that one thing and leave.

---

## 2. Principles

1. **Everything has an address.** Stage by number or name (`3`, `build`). Track after a dot (`3.frontend`). Card by number (`47` or `#47`). A card on a track after `@` (`47@3.frontend`). Every command that targets a place takes an address.
2. **One verb, every level.** A verb works on a card and, where it makes sense, on a card's track: `retry 47` retries every failed track, `retry 47@3.frontend` retries one. No per-level variants of commands.
3. **Verbs for cards, nouns for the rest.** Card actions are frequent, so they are top-level verbs (`mv`, `retry`). Less frequent objects get a noun group: `stage`, `preset`, `daemon`, `board`.
4. **The CLI changes state, not configuration.** The preset file is the truth. Stage settings are edited in the file (by hand, by an agent, or by the GUI designer). The CLI validates, diffs and applies it with an impact preview. Operational switches such as pausing a stage are state, not configuration.
5. **Reads never change anything.** Commands that change state say exactly what they will change before they do it (existing spec rule).
6. **One line answers.** Every "why" has one plain-language reason, following the ordered admission rules. `status` stays the primary read.
7. **Machine-readable everywhere.** Every read command takes `--json`, so scripts and agents use the same surface as people.

---

## 3. Command map

### Orientation: what is going on

| Command | Answers |
|---|---|
| `status` | Only what needs a human. Unchanged from the spec |
| `triage` | Walk that queue interactively. Unchanged, now shows the track |
| `flow` | The whole board in one screen: every stage and track with counts per status, and the exits. The text version of the hybrid view |
| `ls [--stage 3] [--track 3.frontend] [--status stalled] [--human]` | One line per card, per track when fanned out |
| `watch [address]` | Live event stream, optionally for one card or stage |

### A card: what happened and why

| Command | Answers |
|---|---|
| `show 47` | Fields, current stage and tracks, deliverables, dependencies, last report per track |
| `why 47` | Why it is not moving, in one line: the first admission rule that denies it, a join still waiting, or the report's own summary |
| `history 47` | Every transition: stage, track, outcome, actor, time, visit count |
| `logs 47[@3.frontend] [-f]` | The live or last run's output |
| `trace 47[@3.frontend]` | Opens the Murmur session trace behind that run (`mur trace show`) |
| `deliverables 47 [--all]` | What each stage and track produced, by kind and version, with URIs, the recorded hash and commit; `--all` adds the versions a return superseded or a later run replaced, marked |
| `deliverables 47 --show <kind> [--at <n>]` | One version's content exactly as recorded: from git when a commit holds it, else from the file while unchanged |
| `notes 47` | Findings carried back to stages (`notes_for`) |
| `cost 47` | Tokens and time spent, per stage and track, summed from traces |

### A card: act on it

| Command | Does |
|---|---|
| `add "title" [--field k=v] [--at 1]` | Create a card. Import from TOML stays for batches |
| `edit 47` | Edit authored fields in `$EDITOR`. Applied at the next stage boundary |
| `mv 47 4` / `mv 47 5.hotfix` | Manual move. Backward runs `reverse`, as today |
| `retry 47[@track]` | Continue the stopped run (resume) |
| `rerun 47[@track]` | Wipe this stage's work and start clean |
| `stop 47[@track]` | Kill the in-flight run |
| `skip`, `park`, `unpark`, `resolve`, `clear`, `archive`, `delete` | As in the spec |
| `decide 47 urgent` | Force a decision stage's exit, as a human verdict. Recorded as a manual transition |
| `approve 47` | Advance a card waiting on `advance_on: manual` |
| `confirm 47 deploy-confirmed` | Emit the domain event an awaiting card waits for, by hand |
| `answer 47 "use staging"` | Reply to a capsule that paused with `request-input` |
| `dep add 47 --on 45`, `dep rm` | Card dependencies |
| `touches 47 src/cli.rs docs` / `--file <path>` / `--clear` | The repository paths the card declares it will change, the declaration a preset's `touch_lock` turns into a lock (as built, aa055b4d) |

> **As built (aa055b4d).** `nexus transit touches <card> (<path>... | --file <path> | --clear)
> [--project <dir>] [--preset <file>] [--reason <text>]` replaces the card's touch declaration in
> one commit (none when it is unchanged), and prints `updated   card <n>  <id>  (touches)` or
> `unchanged card <n>  <id>`, then `touches  <a>, <b>` or `touches  none`. Positional paths replace
> the whole declaration; `--file` reads one path per line (blank lines and `#` comments skipped),
> relative to the current directory; `--clear` empties it. Usage errors (exit 2, nothing written):
> no form given, `--clear` with paths or `--file`, paths with `--file`. Refused (exit 1, nothing
> written): an invalid entry, naming it and why (globs are not supported), an unknown or deleted
> card, an archived card (`card <n> is archived`). A card with a card file is allowed: the
> declaration is not card-file state. Notes: `note: the preset has no touch_lock, so this
> declaration holds nothing back`, and `note: #<m>, … also hold the touch lock on overlapping
> paths; cards already past <from> do not wait for each other` when the card is inside the span; a
> preset that does not load drops the notes and never refuses the write. `show` prints
> `touches  <entries>` after the `id` line (at most 10, then `and N more`), with ` · holds the
> touch lock` when the card is unfinished inside the span; every card's JSON carries `touches`;
> `history` and `diff` say `touches set to <a>, <b>` or `touches cleared`. `status` adds `waiting on
> locks` and `status --json` adds `waitingOnLocks` (CLI spec §7C, as built aa055b4d).

### Talk to the capsules

| Command | Does |
|---|---|
| `attach 47[@track]` | Chat REPL against the live run |
| `resume 47[@track]` | Replay and continue a finished run's session |
| `shell 47[@track]` | A shell in the card's workspace |

### Stages: operate

| Command | Does |
|---|---|
| `stage ls` | Every stage and track with its roster, mode, exits, concurrency and live counts |
| `stage show 4` | One stage's settings as resolved from the preset, plus its live state |
| `stage pause 3[.tests]` | Stop admitting new cards. Running cards finish. The GUI switch and this command are the same state |
| `stage resume 3[.tests]` | Admit again |
| `stage drain 3` | Pause, then report when the last running card leaves |
| `stage memory 3` | What a stage's stable context holds (T3). The ratchet's ledger lives here |

### Preset: change the shape

| Command | Does |
|---|---|
| `preset show` | The path as text: stages, tracks, exits (see §5) |
| `preset edit` | Open the preset file in `$EDITOR`, validate on save |
| `preset validate [file]` | Structure, `requires` against `produces`, every exit address resolvable, every roster installable |
| `preset diff [file]` | What would change, including impact on cards in flight: "2 cards in 3.tests, track removed, will move to 3" |
| `preset apply [file]` | Apply after showing the diff. Cards on a removed stage or track need an explicit destination |
| `preset export`, `preset import` | Portability, as in the preset spec |

### Metrics: how the flow performs

| Command | Shows |
|---|---|
| `stats [--since 7d]` | Board totals: throughput, lead time from first to terminal stage, stall rate, cost |
| `stats 4` | One stage: time running versus waiting (p50, p90), outcome split per exit (pass, urgent, reject), visit counts, top stall reasons, cost |
| `stats 3.frontend` | One track: the same, plus how often it was the last to finish a fan out |
| `stats --by track` | Compare tracks, for example which branch cards take |

All metrics come from two sources Transit already has: the event log (transitions, outcomes, waits) and Murmur traces (tokens and time per run). No new instrumentation.

### Runtime and boards

| Command | Does |
|---|---|
| `tick`, `run`, `daemon` | As in the spec |
| `daemon ls` | Daemons, their machines, labels (for placement), capsules running, ceilings |
| `board ls`, `board use <name>`, `board init --preset <file>` | Several boards per project, local and cloud |

---

## 4. Example: investigating a stuck card

```
$ nexus transit status
  #45  4 Review   needs human · rejected, visit 2
       "Pagination breaks when filters change mid-scroll."

$ nexus transit why 45
  Waiting on a human: Review rejected it twice. Its exit sends it back to 3 Build.

$ nexus transit history 45
  3.backend   success   api-agent      12m   visit 1
  3.frontend  success   ui-agent       18m   visit 1
  3.tests     success   test-agent      6m   visit 1
  4           rejected  review-agent    4m   visit 1  ↩ 3
  3.frontend  success   ui-agent        9m   visit 2
  4           rejected  review-agent    3m   visit 2  → needs human

$ nexus transit resume 45@4          # talk to the reviewer
$ nexus transit rerun 45@3.frontend  # or send only the frontend track back, clean
```

---

## 5. Example: reading the shape

```
$ nexus transit flow
  1 Intake    ●1 idle
  2 Design    ●1 running
  3 Build     fan out, join all
      backend   ●1 done
      frontend  ●1 running
      tests     ●1 queued
  4 Review    ●1 needs human       pass → 5.merge · urgent → 5.hotfix · reject ↩ 3
  5 Ship      branch
      merge     ○
      hotfix    ●1 awaiting
  6 Done      ●1 complete

$ nexus transit stats 4 --since 30d
  4 Review   38 cards · running p50 4m · waiting p50 11m
  exits      pass 61% · urgent 8% · reject 31%
  visits     1: 26 · 2: 9 · 3+: 3
  stalls     4 · top reason: "missing test for edge case" (3)
  cost       2.1M tokens · 55k per card
```

---

## 6. What changes against spec §9

| Change | Why |
|---|---|
| Added the address syntax, and `[@track]` on run-level verbs | Fan out and branch tracks need per-track control |
| Added `flow`, `why`, `history`, `trace`, `notes`, `cost` | Investigation without the GUI |
| Added `decide`, `approve`, `confirm`, `answer` | Every place a card can wait on a human now has a verb |
| Added `stage` and `preset` groups | Operating stages and changing the shape, with configuration kept in the file |
| Added `stats` | Flow metrics from the event log and traces |
| Added `daemon ls`, `board` group | Placement and several boards |
| Kept `status`, `triage`, retry versus rerun, attach versus resume | Already right |

No TUI board. `flow` is a static print, refreshed with `--watch`. This keeps the spec's position that the CLI's product is status, not visualization.

---

## 7. Open questions

1. Should `decide` be allowed on any stage, or only on stages declared as decisions?
2. Should `preset apply` refuse when cards are in flight on changed stages, or offer to drain them first?
3. Is `stage pause` persisted in the board (survives restarts), and does it show in `status`?
4. Should `answer` also appear inside `triage`, so a capsule's question arrives in the same queue as stalls?
5. Card numbers are per board. With several boards, is the board prefix needed (`coding/47`), or is `board use` enough?

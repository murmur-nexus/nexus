# Runs and reports

A **run** is one launch of a stage's capsule for one card. A run ends with a **report**: the
capsule's own verdict, filed through `murmur/tool-report`. Transit routes the card on that verdict,
not on the capsule's exit code.

| Outcome | Means | By default the card |
|---|---|---|
| `success` | The stage's work is done | Moves on, when the stage has `advance_on: executor_success` |
| `rejected` | The work handed to this stage does not pass | Stops for a person, or goes where `on_outcome` sends it |
| `blocked` | A person must fix something first | Stops for a person |
| `failed` | Anything else | Stops for a person |

A capsule that exits 0 and reports `rejected` stops its card. A stage with `require_report: true`
fails a run that files no report.

A run whose report cannot be found because of the `mur` on `$PATH` is `failed`, whatever
`require_report` says. That `mur` is missing, or its `mur version --json` does not list
`mur run --explain-scope --json` at the schema this nexus reads. The card's stall reason starts with
that `mur` and the schemas, the run's `ended` line reads `mur unreadable; failed`, and
`nexus transit logs` shows `mur unreadable`. `tick`, `run` and `daemon` check the `mur` before they
start, so this happens only when the `mur` changes under a running board
([what stops every stage](../reference/cli.md#what-stops-every-stage)).

## What a run did

Each capsule or team run records the capsule sessions it started, every member of a team included,
and where `mur` keeps each one's trace. `nexus transit show --json` lists them for each run; `mur` opens the trace.

| Command | Shows |
|---|---|
| `nexus transit cost [<card>]` | What each stage and track spent, for one card or the whole board: tokens and capsule time from those traces, wall time for every run including scripts, the average and the last run, and the time cards waited at each stage. `--by track,model` puts two tracks or two models on the same stage side by side ([cost](../reference/cli.md#what-runs-cost)) |

A trace lives in `mur`'s records under `~/.murmur/records`. If it has been removed, `cost` says so for that session.

## Sending work back

`on_outcome` routes an outcome to another stage, for example a review that sends rejected work back
to the stage that wrote it. The report's `notes_for` entries travel with the card and reach that
stage's next briefing, which carries only the newest note from each stage.

A script stage files no report, so it sends work back by its exit code: with
`on_outcome: { rejected: { return_to: Build } }`, its `apply` exiting 99 sends the card to Build, and
the last lines of the script's output reach Build's next briefing as the note. Any other failing
exit still stops the card for a person. See
[Sending a card back from a script stage](../reference/preset.md#sending-a-card-back-from-a-script-stage).

Every round stays on the card: `nexus transit show <card>` and `nexus transit logs <card>` list each stage's outcome, summary, attachments and notes, round by round.

Two settings stop a card that keeps going round, and the card then waits for a person:

| Setting | Stops the card when |
|---|---|
| `max_rounds` on an exit | That exit has sent the card back as many times as it allows. Each judge's exit keeps its own count |
| `max_visits` on a stage | The card would enter the stage too often, whichever judge sent it there |

See [Capping a judge's loop](../reference/preset.md#capping-a-judges-loop).

A run can also choose where its card goes next. With `to_chosen`, the run attaches a file whose
`Track:` line names one of the addresses the preset allows, such as `Build.standard` or
`Build.frontier`; a missing or unlisted value stops the card for a person. With `keep_track: true`,
a card sent back to a branch stage returns to the track it ran there. See
[Exits](../reference/preset.md#exits).

## When a card needs you

A card stops and waits for a person when a run reports `blocked` or `failed`, files no report, or
misses a required output. It also waits at a stage that runs nothing, such as an approval step.

| Command | Does |
|---|---|
| `nexus transit needs` | Lists everything that waits on you: stalled cards, cards waiting at a stage that moves on by hand or for an outside event, and items a capsule raised for a person, each with why and the commands that move it on. Also lists each stage whose capsule cannot start, with mur's fix and the cards it holds. `status` opens with the same list ([What needs you](../reference/cli.md#what-needs-you)) |
| `nexus transit resolve <card>` | Ends the card's needs-a-person item. A stalled card stays stalled: nothing runs it until you retry, move, park or restart it ([what next](../reference/cli.md#a-resolved-card-that-stays-stalled)) |
| `nexus transit retry <card>` | Continues the stopped run's session with the stage's work kept. When there is no conversation to continue, it says why and does what `rerun` does ([when a retry continues](../reference/cli.md#when-a-retry-continues-the-conversation)) |
| `nexus transit rerun <card>` | Removes the stage's work and runs it from the start. In a git workspace it keeps every earlier stage's commits, and the uncommitted files the card entered the stage with ([what a rerun resets](../reference/cli.md#what-mv-rerun-and-delete-do-to-the-cards-workspace)) |

A preset's [`notify`](../reference/preset.md#notify) runs a shell command when a card starts needing a person, so a board left
under `daemon` can tell you.

## When a run never reports an end

Transit never runs a card again on its own when its run was cut off. A person decides.

| What happened | What the card does |
|---|---|
| A `tick`, `run` or `daemon` was killed while a run was in flight | The next `tick`, `run` or `daemon` on the board stops the run, and the card stalls and needs a person |
| A run had not reported an end a minute after its stage's `timeout_secs` | The card stalls and needs a person. The run may still be going: `mur ps` lists it, and `mur stop <id>` ends it |
| A `nexus transit` command was killed while it held an idle card | After ten minutes the card is free, and the next pass runs it |
| The card had already stalled, been parked, or was awaiting an event | It keeps its status and its needs-a-person item |

`show`, `ls` and `status` call a card running only while it is idle and a run is in flight on it.
A stalled card left held by a killed `tick`, `run`, `daemon` or command does not read as running, and
`retry` and `park` work on it at once: they first stop the run it names, then act.

## See also

- [Transit preset](../reference/preset.md) for `on_outcome`, `max_rounds`, `require_report` and `max_visits`

# How to get started with Transit

Transit moves cards of work through a series of stages and runs a capsule at each stage that has
work to do. You describe the stages once, in a preset file, and Transit takes each card from stage
to stage, routing on what the capsule reports. This guide builds a three-stage board that drafts a
short poem and reviews it, runs one card through it from start to finish, and then leaves the board
running so that new cards are picked up on their own.

The terms used below (board, stage, card, briefing, report, deliverable) are explained in
[Transit boards](../concepts/transit.md).

The relevant manifest options are:

| Option | Controls |
|---|---|
| [inference.transport](https://docs.murmur.nexus/reference/manifest/#transport-process) | Whether the capsule calls a provider API or drives the `claude` CLI on your login |
| [inference.max_turns](https://docs.murmur.nexus/reference/manifest/#inference-max-turns) | How many model steps one stage run may take |
| [capabilities.env.allow](https://docs.murmur.nexus/reference/manifest/#field-capabilities) | Every environment variable the harness process may see |
| [capabilities.state](https://docs.murmur.nexus/reference/manifest/#state-store-name) | Where `murmur/tool-report` keeps the report Transit reads |
| [context.record_store](https://docs.murmur.nexus/reference/manifest/#field-context) | Where the capsule's conversation records are kept |

You need nexus [installed](../getting-started/install.md), and the `claude` CLI logged in
(`claude auth login`). The capsule in this guide runs on your Claude login, so it needs no API key.

The output below is from one real run. Your ids, paths and times will differ.

---

## Step 1 — create the stage capsule

Every file in this guide lives under one project folder, `poems/`. Transit reads everything from
`poems/.nexus/transit/`, and paths inside the preset resolve against that folder.

Create a `poems/.nexus/transit/capsules/poet/murmur.yaml` file:

```yaml
name: poet
version: "0.1.0"
runtime: capsule

artifacts:
  - name: murmur/driver-claude-code
    version: "{{ v.murmur_driver_claude_code }}"
    runtime: driver
  - name: murmur/tool-read
    version: "{{ v.murmur_tool_read }}"
    runtime: tool
  - name: murmur/tool-write
    version: "{{ v.murmur_tool_write }}"
    runtime: tool
  - name: murmur/tool-report
    version: "{{ v.murmur_tool_report }}"
    runtime: tool
    capabilities: { state: { store: poet } }

capabilities:
  env:
    allow: [HOME, PATH]

inference:
  transport: process
  model: sonnet
  max_turns: 20
  driver:
    artifact: murmur/driver-claude-code

context:
  record_store: poet
```

| Artifact | Why the stage needs it |
|---|---|
| `murmur/driver-claude-code` | Runs the `claude` CLI on your login |
| `murmur/tool-read` | Reads a file in the card's workspace |
| `murmur/tool-write` | Writes a file in the card's workspace |
| `murmur/tool-report` | Files the report Transit routes on. Without it, a run has no verdict |

Both stages of the board run this one capsule. What each stage asks of it comes from the briefing
in Step 3.

A stage runs a team, named in a roster folder. This board's team has one member, the poet. Create
a `poems/.nexus/transit/rosters/poet/roster.yaml` file:

```yaml
roster_version: 1
members:
  - name: poet
    source: ../../capsules/poet
    entry: true
```

| Key | What it does here |
|---|---|
| `source` | The member's capsule folder, relative to the roster folder |
| `entry: true` | The member that gets the briefing and files the report. A roster has exactly one |

A member may also set `model`, `effort` and `thinking`, which override the manifest's
`inference` for that stage.

## Step 2 — install the capsule's artifacts

From `poems/.nexus/transit/capsules/poet/`:

```bash
mur install
```

--8<-- "includes/mur-pull-info.md"

Then check the capsule:

```bash
mur doctor
```

```text
…
All checks passed.
```

## Step 3 — write the briefing template

Create a `poems/.nexus/transit/briefing.md` file. Transit fills each `{{ '{{…}}' }}` placeholder
and gives the result to the capsule as its task:

```markdown
# Your stage

You are one stage of a Transit board. Each stage is a fresh run that knows only this briefing
and what earlier stages left in the workspace.

## Card

{{ '{{card}}' }}

## What this stage does

{{ '{{stage_intent}}' }}

## Notes from other stages

{{ '{{notes}}' }}

## Deliverables so far

{{ '{{deliverables}}' }}

## Workspace

{{ '{{workspace}}' }}

Work only inside the workspace. Use `tool-read` to read a file and `tool-write` to write one.

When you are done, call `tool-report` `report` exactly once, as your last act, with an
`outcome` (`success`, `rejected`, `blocked` or `failed`), a one-line `summary`, and your
`deliverables`, each `{ name, kind, uri }` with `uri` relative to the workspace. Address a
`rejected` outcome's reason to the stage that must act on it with a `notes_for` entry
`{ stage, body }`.
```

| Placeholder | Filled with |
|---|---|
| `{{ '{{card}}' }}` | The card's number, title and fields |
| `{{ '{{stage_intent}}' }}` | The stage's `stage_intent` from the preset |
| `{{ '{{notes}}' }}` | Notes a later stage sent back to this one, then the card's log notes from `nexus transit log add` |
| `{{ '{{deliverables}}' }}` | The files earlier stages attached |
| `{{ '{{workspace}}' }}` | The card's workspace folder |
| `{{ '{{commit_identity}}' }}` | How to commit on the card's branch; see [`commit_identity`](../reference/preset.md#commit_identity) |

The last paragraph matters most: Transit moves the card on the outcome the capsule reports, not on
its exit code.

## Step 4 — write the preset

Create a `poems/.nexus/transit/preset.yaml` file:

```yaml
version: 2
name: "Poems"
description: "Draft a short poem, then review it."
mode: transit

workspace_provider: { type: tmpdir, budget: 4 }
max_concurrent_capsules: 2

card_fields:
  - { name: brief, type: text, label: "What the poem is about" }

deliverable_kinds:
  - { name: draft,      label: "Draft poem" }
  - { name: assessment, label: "Review" }

stages:
  - { name: Backlog, executor: null, advance_on: manual }

  - name: Draft
    executor:
      type: roster
      roster: { path: rosters/poet }
      template: briefing.md
      stage_intent: |
        Write the poem the card's brief asks for to draft.md and attach it as kind draft.
    advance_on: executor_success
    produces: [draft]
    require_report: true

  - name: Review
    executor:
      type: roster
      roster: { path: rosters/poet }
      template: briefing.md
      stage_intent: |
        Read draft.md and check it against the card's brief. Write review.md with your
        verdict and attach it as kind assessment. Report rejected, with a note for Draft,
        when the poem does not meet the brief.
    advance_on: executor_success
    requires: [draft]
    produces: [assessment]
    require_report: true
    on_outcome:
      rejected: { return_to: Draft }

  - { name: Done, executor: null, advance_on: manual }
```

The board is **Backlog** → **Draft** → **Review** → **Done**:

| Key | What it does here |
|---|---|
| `workspace_provider` | Gives each card its own temporary folder, kept until the card is archived or deleted. `budget` caps how many exist at once |
| `max_concurrent_capsules` | At most two capsules run at once. Transit also starts one only when the host has the memory and CPU for it ([How many capsules run at once](../concepts/transit.md#how-many-capsules-run-at-once)) |
| `card_fields` | The fields a card may carry. Here, `brief` |
| `deliverable_kinds` | The kinds of file stages may attach |
| `executor: null` | The stage runs nothing. Backlog and Done are where cards rest |
| `executor.roster.path` | The roster folder the stage runs, as a team of one |
| `executor.stage_intent` | What this stage asks of the capsule, placed into the briefing |
| `advance_on: executor_success` | Move the card to the next stage when the capsule reports `success` |
| `require_report: true` | A run that files no report fails, whatever its exit code |
| `requires` | Review admits a card only once it carries a `draft` |
| `on_outcome` | A `rejected` review sends the card back to Draft, with the reviewer's note |

Every key is listed in the [Transit preset reference](../reference/preset.md).

## Step 5 — add a card

A card is a TOML file named after its id. The id is `crd_` followed by a UUID v7 in lowercase
hex, without hyphens. See [Card files](../reference/card-files.md).

Create a `poems/.nexus/transit/cards/crd_019a5c3e8f0a7b2c9d4e5f6a7b8c9d0e.toml` file:

```toml
id = "crd_019a5c3e8f0a7b2c9d4e5f6a7b8c9d0e"
title = "A poem about a lighthouse"

[fields]
brief = "Three lines about a lighthouse keeper at night."
```

From `poems/`, import it. The first import creates the board:

```bash
nexus transit import
```

```text
created   card 1  crd_019a5c3e8f0a7b2c9d4e5f6a7b8c9d0e  /home/me/poems/.nexus/transit/cards/crd_019a5c3e8f0a7b2c9d4e5f6a7b8c9d0e.toml
fields: checked against the card_fields of /home/me/poems/.nexus/transit/preset.yaml
import: 1 created, 0 updated, 0 unchanged, 0 refused
```

```bash
nexus transit ls
```

```text
card 1  Backlog  idle  A poem about a lighthouse
```

The card has number `1`. Every command below takes that number. A card with no `stage` key starts
in `Backlog`.

## Step 6 — move the card and run the board

Backlog runs nothing, so the card stays there until you move it:

```bash
nexus transit mv 1 Draft
```

```text
card 1 moved from Backlog to Draft; it is idle there
```

Run the board until nothing is left to do:

```bash
nexus transit run
```

```text
dispatched card 1  Draft  frm_01a1981b94e87152a953cb421e5e80b5  started 14:02:07.118 UTC  launch 0.42s  fence 1  deadline 300s (mur)  context ctx_f0852137d475fba6c937917a105d2696  workspace /tmp/nexus-transit-workspaces/poems-3540ed706d33/crd_019a5c3e8f0a7b2c9d4e5f6a7b8c9d0e
ended      card 1  Draft  frm_01a1981b94e87152a953cb421e5e80b5 exit 0  reported success
advanced   card 1  Draft  to Review
dispatched card 1  Review  frm_01a1981bb3bf7062ac51a98ad6ab899e  started 14:02:31.904 UTC  launch 0.39s  fence 1  deadline 300s (mur)  context ctx_cac551ad1573c1e371547a10af7a0ec1  workspace /tmp/nexus-transit-workspaces/poems-3540ed706d33/crd_019a5c3e8f0a7b2c9d4e5f6a7b8c9d0e
ended      card 1  Review  frm_01a1981bb3bf7062ac51a98ad6ab899e exit 0  reported success
advanced   card 1  Review  to Done
quiet      2 dispatched, 2 advanced, 0 completed, 0 stalled
```

| Line | Means |
|---|---|
| `dispatched` | Transit launched the stage's team for the card with `mur run --roster`: the team's id, when the launch started (UTC) and how long `mur run` took to be ready, and the card's workspace |
| `ended … reported success` | The capsule exited and its report says `success` |
| `advanced` | The card moved to the next stage, where the next pass picks it up |
| `quiet` | Nothing is running and nothing is left to do, so `run` exits |

## Step 7 — read what the card produced

```bash
nexus transit show 1
```

```text
card 1  A poem about a lighthouse
stage    Done · idle · visit 1
id       crd_019a5c3e8f0a7b2c9d4e5f6a7b8c9d0e
run      none at Done
fields
  brief  Three lines about a lighthouse keeper at night.
depends on
  none
deliverables
  Draft  draft  draft  draft.md
  Review  assessment  review  review.md
last report
  Review · visit 1 · success · 2026-11-01 17:15 UTC · ses_01a1981bb3bf7062ac51a98ad6ab899e
  "Draft meets the brief: three lines, lighthouse keeper, night." — the capsule's own summary
recent events
  …
```

`deliverables` gives each file's full path in the card's workspace, numbered within its kind,
and under it the sha256 and size the file had when the stage attached it:

```bash
nexus transit deliverables 1
```

```text
Draft
  draft v1  draft  draft.md → /tmp/nexus-transit-workspaces/poems-3540ed706d33/crd_019a5c3e8f0a7b2c9d4e5f6a7b8c9d0e/draft.md
      sha256 a2918ab5f5d0 · 143 bytes · no commit: the workspace keeps no history
Review
  assessment v1  review  review.md → /tmp/nexus-transit-workspaces/poems-3540ed706d33/crd_019a5c3e8f0a7b2c9d4e5f6a7b8c9d0e/review.md
      sha256 95ddf69ceb76 · 62 bytes · no commit: the workspace keeps no history
```

A `tmpdir` workspace keeps no history, so once a later run overwrites `draft.md` the first
version is gone. See [Earlier versions of a deliverable](../reference/cli.md#earlier-versions-of-a-deliverable).

```bash
cat /tmp/nexus-transit-workspaces/poems-3540ed706d33/crd_019a5c3e8f0a7b2c9d4e5f6a7b8c9d0e/draft.md
```

```text
The keeper climbs the stairs through sleeping dark,
Trims the flame that holds the storm at bay,
And turns his steady light to guide each ark.
```

`nexus transit shell 1` opens a shell in that workspace, and `nexus transit logs 1` prints every
event on the card, oldest first.

## Step 8 — leave the board running

`run` stops when the board is quiet. `daemon` keeps passing over the board until you stop it, so a
card that arrives later is picked up on its own. Use two terminals in `poems/`.

In the first, start the daemon:

```bash
nexus transit daemon
```

In the second, watch the cards folder, so every card file written there is imported:

```bash
nexus transit import --watch
```

Now add a second card. Its `stage` key places it straight in Draft, so it needs no `mv`. Create a
`poems/.nexus/transit/cards/crd_019a5c3e8f0b7c3d8e5f6a7b8c9d0e1f.toml` file:

```toml
id = "crd_019a5c3e8f0b7c3d8e5f6a7b8c9d0e1f"
title = "A poem about a harbour"
stage = "Draft"

[fields]
brief = "Three lines about a harbour at dawn."
```

The watcher imports it, and the daemon runs it through Draft and Review:

```text
dispatched card 2  Draft  frm_01a197d28d0c7e219ba66b7106813d73  started 14:10:52.316 UTC  launch 0.44s  …
ended      card 2  Draft  frm_01a197d28d0c7e219ba66b7106813d73 exit 0  reported success
advanced   card 2  Draft  to Review
dispatched card 2  Review  frm_01a197d2b3367b039462edacb956d43d  started 14:11:15.027 UTC  launch 0.41s  …
ended      card 2  Review  frm_01a197d2b3367b039462edacb956d43d exit 0  reported success
advanced   card 2  Review  to Done
```

While the daemon runs, ask what needs you:

```bash
nexus transit status
```

```text
nothing needs you
```

When a run reports `blocked` or `failed`, or files no report, its card stops where it is and
`status` lists it under `needs you` with the reason and the commands that move it on.
`nexus transit needs` prints that list alone. See
[Runs and reports](../concepts/runs-and-reports.md).

Press Ctrl+C in each terminal to stop. The daemon waits for any run in flight to end before it
exits.

---

## Summary

| Feature / setting | How it works |
|---|---|
| Board | A project folder with `.nexus/transit/preset.yaml`. Paths in the preset resolve against its folder |
| Stage capsule | A capsule manifest, the one member of a roster folder the preset names under `executor.roster.path`. It declares `murmur/tool-report` so it can report a verdict |
| Briefing | The template under `executor.template`, filled with `{{ '{{card}}' }}`, `{{ '{{stage_intent}}' }}`, `{{ '{{notes}}' }}`, `{{ '{{deliverables}}' }}` and `{{ '{{workspace}}' }}` |
| Card | A TOML file named `<id>.toml` in `.nexus/transit/cards/`, read by `nexus transit import` |
| Moving a card | `nexus transit mv <card> <stage>` moves it by hand. A stage with `advance_on: executor_success` moves it on when the capsule reports `success` |
| Routing | `on_outcome` sends a card elsewhere on another outcome, such as `rejected: { return_to: Draft }` |
| Running | `nexus transit run` passes over the board until it is quiet. `nexus transit daemon` keeps going until Ctrl+C |
| Results | `nexus transit show`, `deliverables`, `logs` and `shell` read a card and its workspace |
| Cards that need you | `nexus transit needs` lists them, each with why and the commands that move it on; `status` opens with the same list |

# How to run an operator capsule

!!! note "The relay comes from murmur-artifacts"
    The operator capsule reaches the board through `murmur/tool-transit-board-relay`, the board
    tool's relay, published from murmur-artifacts. When your registry has no
    `murmur/tool-transit-board-relay`, `nexus transit operator init` refuses, names it, shows mur's
    own error and writes nothing.

An **operator capsule** watches a [Transit](../concepts/transit.md) board for you. Each card that
starts needing a person is offered to it first. It reads the card, repairs what it can in the
card's clone, records every repair in the board's log and retries once. When it cannot fix the
card, it asks you one clear question, and the card reaches you as it would without it. Every
reply it gives ends with what needs you, each with the command that moves it on.
`nexus transit operator init` writes a ready one into your project; this article runs it.

The relevant manifest options are:

| Option | Controls |
|---|---|
| [artifacts](https://docs.murmur.nexus/reference/manifest/#field-artifacts) | The driver, and the board tool's relay with its grant |
| [network.authentication](https://docs.murmur.nexus/reference/manifest/#field-network) | A door that needs a bearer token |
| [capabilities](https://docs.murmur.nexus/reference/manifest/#field-capabilities) | The programs its shell may run, and on `claude-subscription` what Claude Code's harness reaches |
| [lifecycle.task_acceptance](https://docs.murmur.nexus/reference/manifest/#lifecycle-task-acceptance) | Taking one task after another, queued |
| [lifecycle.after_task](https://docs.murmur.nexus/reference/manifest/#lifecycle-after-task) | Staying up between tasks |

---

## Step 1 — write the operator capsule

In the project that holds the board, run:

```console
$ nexus transit operator init --name ops
wrote     /srv/shop/.nexus/transit/operators/ops/murmur.yaml
wrote     /srv/shop/.nexus/transit/operators/ops/instructions.md
wrote     /srv/shop/.nexus/transit/operators/ops/README.md
versions: murmur/driver-anthropic 0.9.0, murmur/hook-compact 0.13.0, murmur/tool-transit-board-relay 0.1.0
grant: the reference grant (a new operator)
verbs: status, needs, ls, show, deliverables, logs, log, history, retry, rerun, park, resolve, log add
protected stages: Review, Merge
nothing was started and nothing was subscribed. To run it, on this host:
  1. nexus transit serve --port 47391 --project /srv/shop
  2. mur config set -g credentials.NEXUS_TRANSIT_TOOL_KEY "$(cat /home/me/.nexus/transit/tool.key)"
  3. cd /srv/shop/.nexus/transit/operators/ops && mur install
  4. mur run --workdir /srv/shop-clones
  5. nexus transit subscribe <door> --name ops --operator --events escalation --project /srv/shop
  6. nexus transit subscribers --project /srv/shop
The same steps, and how to attach from another machine and stop it, are in /srv/shop/.nexus/transit/operators/ops/README.md.
```

It writes three files into `.nexus/transit/operators/<name>/`, and starts nothing:

| File | What it holds |
|---|---|
| `murmur.yaml` | A standing capsule on the model `--model` picks, holding the relay with this board's grant. On `anthropic` and `openai` it sets `inference.thinking: enabled`. On `claude-subscription` it also grants what Claude Code's harness needs: `capabilities.harness.paths` (`~/.claude`, read-write) and `capabilities.network.allow` (`api.anthropic.com`), and lists `CLAUDE_CODE_OAUTH_TOKEN` in `capabilities.env.allow`. Every version is the one `mur install` picked |
| `instructions.md` | The capsule's system prompt: first the rule to end every reply with what the `needs` verb lists, each item with its commands (an `unready` item with its stages, why and fixes), or the single line `nothing needs you`; then each verb its grant holds and what it does to a card, the protected stages and the move rule that fits the grant, then the procedure: read the board, repair in the card's clone, log every repair, never card board maintenance, retry once, otherwise ask one question. When the grant holds `add`, its line names the preset's first stage as where new cards start |
| `README.md` | The steps below with this board's values filled in, the grant, the versions mur pinned and the protected stages |

| Flag | What it sets |
|---|---|
| `--name <n>` | The folder and the subscriber name. Default `operator` |
| `--model <choice>` | `anthropic` (the default), `openai` or `claude-subscription` |
| `--tool-port <n>` | The port `serve` listens on, 1 to 65535. Default: a port from 40000 to 49999 fixed for this project |
| `--preset <file>` | The preset whose gated stages are protected, whose [`operator:`](../reference/preset.md#operator) block sets the grant, and whose workspaces are the capsule's work folder |

The grant comes from the preset's [`operator:`](../reference/preset.md#operator) block when it has
one (see [Step 8](#step-8-change-its-authority-or-refresh-it)). Without it, a new operator gets the
reference grant: `read`, `retry`, `rerun`, `park`, `resolve` and `log add`, and no verb that moves
a card, and from then on init reads the grant from the operator's own `murmur.yaml`. Either way,
every stage a person gates (`advance_on: manual` or `external_confirmation`, except the last stage)
is listed under `protect`.

## Step 2 — serve the board tool

Leave `serve` running in its own terminal:

```bash
nexus transit serve --port 47391 --project /srv/shop
```

If the port is taken, `serve` says `port 47391 on 127.0.0.1 is already in use`. Run
`nexus transit operator init` again with `--tool-port <n>` and a free port.

## Step 3 — store the board tool's key

`serve` made its key on first start. Store it as a mur credential, once:

```bash
mur config set -g credentials.NEXUS_TRANSIT_TOOL_KEY "$(cat /home/me/.nexus/transit/tool.key)"
```

## Step 4 — install and start the capsule

Install the pinned versions in the operator folder:

```bash
cd /srv/shop/.nexus/transit/operators/ops
mur install
```

--8<-- "includes/mur-pull-info.md"

On `claude-subscription` the capsule needs a Claude Code login on this host (`claude auth login`), or
`CLAUDE_CODE_OAUTH_TOKEN` exported in the shell that runs `mur run`, holding a
[setup token](../reference/cli.md#claude-code-with-a-setup-token).

Start it with the folder that holds the cards' clones as its work folder, and leave it running:

```console
$ mur run --workdir /srv/shop-clones
murmur: url localhost:52222
murmur: auth bearer (mur token ses_019ed2af53da75c2aefee84ee10c34af)
session: ses_019ed2af53da75c2aefee84ee10c34af
```

The capsule's shell runs `git`, `cat`, `ls`, `head`, `tail`, `wc`, `grep`, `find`, `sed` and `diff`
and writes only inside its work folder. The README names that folder: the base of a `git-clone`
or `git-worktree` provider, or the root of a `tmpdir` one. A preset with no workspace gives no
`--workdir`, and the capsule can then repair no clone. On a `git-worktree` workspace git cannot run
inside the capsule, because a worktree's `.git` lies outside the folder.

## Step 5 — subscribe it as an operator

Use the door `mur run` printed (`mur ps` shows it too):

```bash
nexus transit subscribe localhost:52222 --name ops --operator --events escalation --project /srv/shop
nexus transit subscribers --project /srv/shop
```

Run `subscribe` again after every restart: the door's port changes, and registering the name again
keeps its pending deliveries. Set `network.internal_port` in `murmur.yaml` for a door that keeps
its port.

With `--operator`, each raise of a card that needs a person is also sent to the capsule as one
`escalation` task. The card is yours at the same time, and whoever resolves the item first
resolves it for both. Subscribed without `--operator`, with `--events needs_human`, the capsule gets the
same event as any subscriber. The board tool cannot subscribe its own capsule. See
[Operators](../reference/cli.md#operators).

## Step 6 — attach from another machine

The door listens on 127.0.0.1 only. Tunnel to it, then talk to it with its door token:

```bash
ssh -N -L 52222:127.0.0.1:52222 shop-host
MURMUR_DOOR_TOKEN="$(ssh shop-host mur token ses_019ed2af53da75c2aefee84ee10c34af)" nexus --url localhost:52222
```

`nexus --url` from another machine shows only the tasks it sends. To watch every task the capsule
takes, its repairs included:

```bash
MURMUR_DOOR_TOKEN="$(ssh shop-host mur token ses_019ed2af53da75c2aefee84ee10c34af)" mur watch --url localhost:52222
```

On the board's host, every write the capsule made, with its reason:

```bash
nexus transit log --actor capsule --project /srv/shop
```

## Step 7 — stop it

```bash
mur stop ses_019ed2af53da75c2aefee84ee10c34af
nexus transit unsubscribe ops --project /srv/shop
```

Then Ctrl+C the `serve` terminal.

## Step 8 — change its authority, or refresh it

Set the grant in the preset's [`operator:`](../reference/preset.md#operator) block. For example,
to let the operator restart a conflicted card and add and link cards:

```yaml
operator:
  verbs: [read, retry, rerun, park, resolve, restart, add, dep, log add]
```

Run `nexus transit operator init` again and restart the capsule (`mur stop`, `mur run`,
`subscribe` again). init replaces the `murmur.yaml` it wrote with the new grant and prints what
changed:

```console
$ nexus transit operator init --name ops
refreshed /srv/shop/.nexus/transit/operators/ops/murmur.yaml
refreshed /srv/shop/.nexus/transit/operators/ops/instructions.md
refreshed /srv/shop/.nexus/transit/operators/ops/README.md
versions: murmur/driver-anthropic 0.9.0, murmur/hook-compact 0.13.0, murmur/tool-transit-board-relay 0.1.0
grant: the preset's operator: block in /srv/shop/.nexus/transit/preset.yaml
verbs: status, needs, ls, show, deliverables, logs, log, history, restart, retry, rerun, park, resolve, add, dep, log add
protected stages: Review, Merge
changed since the last init: verbs added restart, add, dep
```

The stages a person gates stay protected whatever the block says. With `add` granted, a new card
lands in the first stage even when that stage is protected, and waits there for a person to move it
on. With the block, a `murmur.yaml`
you changed by hand is kept only while it holds the same grant; when it holds another, init names
both grants and writes nothing until you make them the same or move `murmur.yaml` away.

### Without an `operator:` block

Edit `config.verbs` and `config.protect` of the `murmur/tool-transit-board-relay` entry in
`murmur.yaml`. The verbs and groups are listed under
[The board tool](../reference/cli.md#the-board-tool). The stages in `protect` stay with a person
even when you grant `mv`, `restart`, `event` or `add`. With `add` granted, the capsule can propose
work: a new card lands in the first stage even when that stage is protected, and waits there for a
person to move it on. For example, to let the capsule act on and author cards:

```yaml
    config:
      board: "/srv/shop"
      verbs: [read, act, author, "log add"]
      protect: ["Review", "Merge"]
```

Then run `nexus transit operator init` again, so `instructions.md` and `README.md` describe the new
grant, and restart the capsule (`mur stop`, `mur run`, `subscribe` again). init reads the grant
from your `murmur.yaml`, keeps that file, and prints every verb the grant holds and what changed:

```console
$ nexus transit operator init --name ops
kept      /srv/shop/.nexus/transit/operators/ops/murmur.yaml (changed since operator init wrote it); the fresh copy is /srv/shop/.nexus/transit/operators/ops/murmur.yaml.new — compare with diff
refreshed /srv/shop/.nexus/transit/operators/ops/instructions.md
refreshed /srv/shop/.nexus/transit/operators/ops/README.md
versions: murmur/driver-anthropic 0.9.0, murmur/hook-compact 0.13.0, murmur/tool-transit-board-relay 0.1.0
grant: read from /srv/shop/.nexus/transit/operators/ops/murmur.yaml
verbs: status, needs, ls, show, deliverables, logs, log, history, mv, retry, rerun, skip, park, resolve, stop, event, archive, add, edit, dep, log add
protected stages: Review, Merge
changed since the last init: verbs added mv, skip, stop, event, archive, add, edit, dep
```

`murmur.yaml.new` carries your grant, so `diff murmur.yaml murmur.yaml.new` shows only what init
owns, such as the pinned versions and the harness grant. A `murmur.yaml` init cannot read a grant
from is refused, and nothing is written: fix it, or move it away to start again from the reference
grant. When a kept `murmur.yaml` still declares `murmur/skill-transit-operator`, which no release
publishes, or lacks the harness grant its `claude-subscription` driver needs, init prints a `note:`
saying what to copy from `murmur.yaml.new`; it never edits your file.

Every other file is placed the same way: a file you have not changed is refreshed, and a file you
changed is kept, with the fresh copy written beside it as `<file>.new`.

## Summary

| Feature / setting | How it works |
|---|---|
| `nexus transit operator init` | Writes `murmur.yaml`, `instructions.md` and `README.md` into `.nexus/transit/operators/<name>/`; starts nothing |
| Versions | The ones `mur install` picks; nothing is written when one does not resolve |
| Grant | The preset's `operator:` block; without one, `read`, `retry`, `rerun`, `park`, `resolve`, `log add` for a new operator and afterwards the grant in the operator's `murmur.yaml`. Every stage a person gates is protected |
| `--operator --events escalation` | Sends the capsule a task for each raise of a card that needs a person |
| `--workdir` | The folder holding the cards' clones, where the capsule repairs |
| `.operator-init.json` | Records what init wrote and the grant it described, so a run again never overwrites a file you changed and reports what changed in the grant |

# ops: an operator capsule for this board

Written by `nexus transit operator init`. Run it again to refresh these files; see [Refresh](#refresh).

## What this is

A standing capsule that operates the Transit board at `/srv/shop`: it is offered each card that starts needing a person, repairs what it can in the card's clone, logs every repair and retries once, and otherwise asks you one clear question. Its grant:

| Verb | What it lets the capsule do |
|---|---|
| `read` | Read the board: `status`, `needs`, `ls`, `show`, `deliverables`, `logs`, `log`, `history`. Changes nothing |
| `retry` | Continue a card's stopped session at its stage; reruns the stage when the session is gone |
| `rerun` | Remove the stage's deliverables, notes and workspace changes, so the next tick runs it from the start |
| `park` | Stop anything from running the card until a retry |
| `resolve` | End the card's needs-a-person item; the card stays where it is |
| `log add` | Record something done outside a board command, such as a repair in a card's clone |

Protected stages: `Review` and `Merge`. A person gates them, and no move the capsule makes may take a card into, forward out of or past one.

The versions mur pinned:

| Artifact | Version |
|---|---|
| `murmur/driver-anthropic` | `0.26.0` |
| `murmur/hook-compact` | `0.13.0` |
| `murmur/tool-transit-board-relay` | `0.1.0` |

Nothing runs until you start it on the host where this board's daemon (`nexus transit run`) runs.

## Prerequisites

- `mur` on PATH.
- `ANTHROPIC_API_KEY` exported in the shell that runs `mur run`.
- `murmur/tool-transit-board-relay` installable: it is the board tool's relay, published from murmur-artifacts.

## Start

Run these on this host, in order.

1. Serve the board tool, and leave it running in its own terminal. If the port is taken, `serve` says `port 47391 on 127.0.0.1 is already in use`: run `nexus transit operator init --name ops --project /srv/shop --tool-port <n>` again with a free port.

   ```bash
   nexus transit serve --port 47391 --project /srv/shop
   ```

2. Store `serve`'s key as a mur credential, once, after `serve` has made the key. The key is never printed.

   ```bash
   mur config set -g credentials.NEXUS_TRANSIT_TOOL_KEY "$(cat /home/me/.nexus/transit/tool.key)"
   ```

3. Install exactly the versions pinned above into this folder.

   ```bash
   cd /srv/shop/.nexus/transit/operators/ops && mur install
   ```

4. In this folder, start the capsule with the cards' clones as its work folder, and leave it running. It prints its door, its session id and that the door needs a token.

   ```bash
   mur run --workdir /srv/shop-clones
   ```

5. Subscribe its door as an operator. `<door>` is the address `mur run` printed (`mur ps` shows it too). Run this again after every restart: the door's port changes, and registering the name again keeps its pending deliveries. For a door that keeps its port, set `network.internal_port` in murmur.yaml.

   ```bash
   nexus transit subscribe <door> --name ops --operator --events escalation --project /srv/shop
   ```

6. Check the subscription: the capsule is listed with its door and the kind `escalation`.

   ```bash
   nexus transit subscribers --project /srv/shop
   ```

## Why --operator

With `--operator --events escalation`, this capsule is sent one task for each card that starts needing a person, and it can `retry`, `rerun`, `park` or `resolve` that item. The person has the same item at the same time, in `nexus transit status`, `nexus transit needs` and the preset's notify command: nothing is claimed, and no time runs out. Whoever acts first closes it.

To get every needs-a-person event, not only these, subscribe it without `--operator`:

```bash
nexus transit subscribe <door> --name ops --events needs_human --project /srv/shop
```

The board tool cannot subscribe its own capsule: that stays with you.

## Attach from another machine

The capsule's door listens on 127.0.0.1 only. From another machine, tunnel to it over SSH. `<host>` is this host, `<door-port>` the port of the door `mur run` printed, and `<session>` the session id it printed (`mur ps` lists both):

```bash
ssh -N -L <door-port>:127.0.0.1:<door-port> <host>
```

Then, in another terminal there, talk to it or ask it something:

```bash
MURMUR_DOOR_TOKEN="$(ssh <host> mur token <session>)" nexus --url localhost:<door-port>
```

`nexus --url` from another machine shows only the tasks it sends. To watch every task the capsule takes, its repairs included:

```bash
MURMUR_DOOR_TOKEN="$(ssh <host> mur token <session>)" mur watch --url localhost:<door-port>
```

On this host, every write the capsule made, with its reason:

```bash
nexus transit log --actor capsule --project /srv/shop
```

## Stop

On this host, with the session id `mur run` printed:

```bash
mur stop <session>
nexus transit unsubscribe ops --project /srv/shop
```

Then Ctrl+C the `serve` terminal.

## Change its authority

Edit `config.verbs` and `config.protect` of the `murmur/tool-transit-board-relay` entry in murmur.yaml. `verbs` takes verb names, or the groups `read`, `act` and `author`; `log add` is granted by name alone. The stages in `protect` stay with a person even when you grant `mv`, `event` or `add`. Your own `nexus transit` commands are never held by a capsule's grant. Save murmur.yaml, then run operator init again (see [Refresh](#refresh)) so instructions.md and this README describe the new grant, and restart the capsule (`mur stop <session>`, `mur run`, `subscribe` again).

## Shell and work folder

The capsule's shell runs `git`, `cat`, `ls`, `head`, `tail`, `wc`, `grep`, `find`, `sed` and `diff`, and writes only inside its work folder.

Its work folder is `/srv/shop-clones` (git-clone: each card's clone is a folder under it). mur keeps the session's `.murmur/` folder there.

## Refresh

```bash
nexus transit operator init --name ops --project /srv/shop --tool-port 47391
```

Add `--preset <file>` if you gave one. Files you have not changed are refreshed. A file you changed is kept, and the fresh copy is written beside it as `<file>.new`: compare them with `diff <file> <file>.new`. The grant is always read from murmur.yaml, so instructions.md and this README describe the grant you wrote, and murmur.yaml.new carries it too: its diff shows only what init owns, such as the pinned versions and the harness grant.

## Write your own

Any capsule subscribed to this board is treated the same way. This one is a starting point: change its instructions.md and murmur.yaml as you like.

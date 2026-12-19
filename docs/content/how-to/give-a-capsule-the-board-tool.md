# How to give a capsule the board tool

!!! note "The relay comes from murmur-artifacts"
    A capsule calls the board tool through `murmur/tool-transit-board-relay`, a relay published from
    murmur-artifacts. The manifests below write its version as `<published version>`: use the
    version `mur install -g murmur/tool-transit-board-relay@<version>` installs. When your registry
    has no `murmur/tool-transit-board-relay`, `mur install` refuses it and no capsule can reach the
    tool.

The board tool lets a capsule act on a [Transit](../concepts/transit.md) board without a shell. The
capsule's manifest states which commands the capsule may run, verb by verb, and which stages it
must leave to a person. Every change it makes is recorded on the board under its own name, with
the reason it gave. Use it for an **operator capsule** that retries and repairs cards for you, or
for a **planning stage** that splits work into cards.

The relevant manifest options are:

| Option | Controls |
|---|---|
| [artifacts](https://docs.murmur.nexus/reference/manifest/#field-artifacts) | Declares the relay as one of the capsule's tools |
| [config](https://docs.murmur.nexus/reference/manifest/#artifact-config) | The grant: the board, the verbs and the protected stages |
| [gateway.endpoint](https://docs.murmur.nexus/reference/manifest/#artifact-gateway) | Where the relay's calls go: the port `serve` listens on |
| [gateway.api_key](https://docs.murmur.nexus/reference/manifest/#gateway-api-key) | The credential the runtime attaches to the relay's calls |

---

## Step 1 — serve the board tool

In the project that holds the board, start `serve` on a port of your choice and leave it running:

```console
$ nexus transit serve --port 47391 --project /srv/shop
serving the board tool for /srv/shop on http://127.0.0.1:47391
key: /home/me/.nexus/transit/tool.key
```

`serve` listens on `127.0.0.1` only. On first start it writes a key to `tool.key` beside the
machine file, readable by you alone, and reuses it after that. The key is never in the project, so
a capsule given the project or a clone of it cannot read it. `serve` prints one line per call:

```text
2026-11-07 12:00:04 UTC  capsule ops-1 session ses_019ed2af53da75c2aefee84ee10c34af via nexus transit retry  retry  ok
```

## Step 2 — store the key as a mur credential

Put the key in mur's global credentials under the name the manifests use, without printing it:

```bash
mur config set -g credentials.NEXUS_TRANSIT_TOOL_KEY "$(cat ~/.nexus/transit/tool.key)"
```

The runtime attaches the key to the relay's own calls and to nothing else. A model that also has a
shell can reach the port, but with no key it is refused with `401`.

## Step 3 — give an operator capsule its grant

Add the relay to the operator capsule's `murmur.yaml`. `config:` is the grant: the board the
capsule may act on, the verbs it holds, and the stages it must not move a card into, out of or
past:

```yaml
artifacts:
  - name: murmur/tool-transit-board-relay
    version: <published version>
    runtime: tool
    gateway:
      endpoint: http://127.0.0.1:47391
      api_key: ${NEXUS_TRANSIT_TOOL_KEY}
    config:
      board: /srv/shop
      verbs: [read, retry, rerun, park, resolve, "log add"]
      protect: [Merge]
```

| Key | What it holds |
|---|---|
| `board` | The project directory, as an absolute path. It must be the project `serve` serves |
| `verbs` | Verb names, or the groups `read`, `act` and `author`. `log add` is granted by name alone |
| `protect` | Optional. Stage names. `mv`, `restart`, `add` and an `event` that would confirm a wait cannot take a card into one, or forward out of or past one. `add` may still create a card in the preset's first stage when it is protected |

`mur run` prints the warning
[`W-SEC-030`](https://docs.murmur.nexus/reference/diagnostics/#w-sec-030) for this entry, because
spend limits do not cover the relay's gateway. The relay's calls go to `serve` on your own machine
and use no model tokens, so the warning needs no action.

To have this operator capsule written for you, with every version pinned and the commands that
start and subscribe it, see [How to run an operator capsule](run-an-operator-capsule.md).

The verbs and their fields are listed in the CLI reference, under
[The board tool](../reference/cli.md#the-board-tool). `help` is always allowed: it lists the verbs
the capsule holds and each verb's fields.

## Step 4 — give a planning stage only what it needs

A stage capsule that splits a card into smaller cards needs to read cards and add them, and
nothing else:

```yaml
artifacts:
  - name: murmur/tool-transit-board-relay
    version: <published version>
    runtime: tool
    gateway:
      endpoint: http://127.0.0.1:47391
      api_key: ${NEXUS_TRANSIT_TOOL_KEY}
    config:
      board: /srv/shop
      verbs: [ls, show, add, dep]
```

It can create cards and make one wait for another. It cannot move, retry or archive a card.

## Step 5 — see what the capsule did

Each write is recorded with the actor `capsule <name> session <ses_id> via nexus transit <command>`
and the capsule's reason. A write with no reason is refused. List what capsules did:

```console
$ nexus transit log --actor capsule
2026-11-07 12:00:04 UTC  capsule ops-1 session ses_019ed2af53da75c2aefee84ee10c34af via nexus transit retry  card 1 at Build  card-rerun  Build · was stalled · …  reason: flaky network
```

`nexus transit history` shows each such commit with the same author. Reads and refusals write
nothing on the board; only `serve`'s own lines show them.

A refused call changes nothing. When a person can still make the move, the message's last line
names the command to run:

```json
{"ok":false,"verb":"mv","effect":"none","error":{"code":"not-granted","message":"nexus transit tool: mv is not granted to capsule ops-1; granted: status, needs, ls, show, deliverables, logs, log, history, diff, trace, requests, retry\nto move it: a person runs nexus transit mv 1 Review"}}
```

A move into a protected stage answers `"code":"protected-stage"`, for example
`card 2 cannot leave Merge forward: Merge is a protected stage in this capsule's grant`, then
`to move it: a person runs nexus transit mv 2 Done`. Your own `nexus transit mv` is never held by a
capsule's grant. See [Who can make a refused move](../reference/cli.md#who-can-make-a-refused-move).

## Summary

| Feature / setting | How it works |
|---|---|
| `nexus transit serve --port <n>` | Serves one board's tool on `127.0.0.1:<n>` until Ctrl+C |
| `tool.key` | Made once beside the machine file, 0600; stored in mur as `credentials.NEXUS_TRANSIT_TOOL_KEY` |
| `gateway:` | Sends the relay's calls to `serve` with the key attached |
| `config.board` | The one board the capsule may act on |
| `config.verbs` | Verbs and groups the capsule holds; anything else is refused |
| `config.protect` | Stages a capsule's move may not enter, leave forward or pass; a capsule's `add` may still create a card in a protected first stage |
| `nexus transit log --actor capsule` | Every write a capsule made, with its reason |

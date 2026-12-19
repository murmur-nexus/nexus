# Trigger inbox

The trigger inbox is how a program that is not `nexus` asks a nexus window for a
[trigger](../concepts/sessions.md#waiting-for-a-command-to-succeed): it writes one small JSON file
into the work folder, and the window answers in another. A request can do what
[`nexus trigger`](cli.md#nexus-trigger) does in a shell, apart from `--project` and `-w`, and every
add waits for a person to type `/trigger approve <id>`.

This page is protocol version 1, for someone writing such a program.

## The folder

```
<work folder>/.nexus/triggers/inbox/
```

Only a nexus window open on the work folder reads the inbox. With no window open, nothing answers;
the [transit daemon](cli.md#triggers-the-daemon-runs) runs a folder's triggers but never reads its
inbox. A window never makes the inbox: the writer does.

## Who writes what

`<rid>` is 16 lowercase hex digits (`^[0-9a-f]{16}$`), chosen at random by the writer for each
request.

| File | Written by | Read and removed by |
|---|---|---|
| `.nexus/`, `.nexus/triggers/`, `.nexus/triggers/inbox/` | The writer, as real folders, when missing | — |
| `.nexus/triggers/.gitignore` holding `*` and a newline | The writer, only when absent (never replaced); also any `nexus trigger add` | — |
| `<rid>.tmp` | The writer, created exclusively | The writer, by renaming it |
| `<rid>.json`, the request | The writer, by renaming `<rid>.tmp` | A window, by renaming it to `<rid>.taken` |
| `<rid>.taken` | The window that took the request | That window, after reading it |
| `<rid>.answer.tmp` | The window, created exclusively | The window, by renaming it |
| `<rid>.answer.json`, the answer | The window, by renaming `<rid>.answer.tmp` | The writer, after reading it |

A window touches no other name in the folder.

## Order

Both sides write a whole file under a temporary name and then rename it, so the other side never
reads half a file.

| Step | Writer | Window |
|---|---|---|
| 1 | Write `<rid>.tmp` (create exclusively), and flush it | |
| 2 | Rename `<rid>.tmp` to `<rid>.json` | |
| 3 | | Rename `<rid>.json` to `<rid>.taken`. Of two windows, only the one whose rename succeeds goes on |
| 4 | | Read `<rid>.taken`, then remove it |
| 5 | | Write `<rid>.answer.tmp` (create exclusively), and flush it |
| 6 | | Rename `<rid>.answer.tmp` to `<rid>.answer.json` |
| 7 | Read `<rid>.answer.json`, then remove it | |

A window reads the inbox after each scan of the folder's triggers, about once a second, and takes
up to 8 requests a scan. A writer should wait at least 5 seconds for the answer.

When it stops waiting, the writer removes its own `<rid>.json` if that is still there. Once the
request is gone, a window may have taken it and recorded the trigger. A `list` request, or
`nexus trigger list`, tells whether it did.

## The request

A request is UTF-8 JSON, one object, with no byte order mark, at most 16384 bytes. It takes one of
two forms.

| Form | Body | Stands for |
|---|---|---|
| argv | `{ "v": 1, "argv": [<subcommand>, ...] }` | Exactly the words `nexus trigger` takes after `-w` is taken out, with `"--"` and the command as elements, or `"--until"` and the command |
| structured | `{ "v": 1, "op": <op>, ... }`, where `<op>` is `"add"`, `"list"`, `"show"` or `"cancel"` | The fields below, as the same flags |

```json
{ "v": 1, "op": "add", "until": "test -f /tmp/done", "every": "5s", "label": "done file" }
```

```json
{ "v": 1, "argv": ["add", "--every", "5s", "--label", "done file", "--", "test -f /tmp/done"] }
```

The two requests above make the same trigger.

### Structured fields

| Op | Field | Type | Flag |
|---|---|---|---|
| `add` | `until` | text | `--until`, or `-- <command>` |
| `add` | `every` | text | `--every` |
| `add` | `for` | text | `--for` |
| `add` | `label` | text | `--label` |
| `add` | `at` | text | `--at` |
| `add` | `cron` | text | `--cron` |
| `add` | `wake` | text | `--wake` |
| `add` | `scope` | text | `--scope` |
| `add` | `reaches` | text | `--reaches` |
| `add` | `onEvent` | text | `--on-event` |
| `add` | `card` | text | `--card` |
| `add` | `transitEvent` | text | `--transit-event` |
| `add` | `eventCard` | text | `--event-card` |
| `show` | `id` | text | `<id>` |
| `cancel` | `id` | text | `<id>` |
| `cancel` | `yes` | true or false | `--yes` when true |
| `list` | — | | |

Every field is optional; the add's rules, defaults and limits are those of
[`nexus trigger add`](cli.md#nexus-trigger). Durations are written as the shell writes them:
`"30s"`, `"5m"`, `"2h"`.

### Left out

| Flag | Why |
|---|---|
| `--project` | The window would open another board when the request arrives, before anyone approved anything, and answer with what it found. A capsule that needs another board runs `nexus trigger add --project` in its own shell, inside its containment |
| `-w`, `--workdir` | A request acts on the folder whose inbox it is in |

In the structured form `project` is an unknown field. In the argv form `--project` before any
`"--"` is answered with exit 2, and `-w` is an unknown option.

`approve`, `refuse` and `renew` are not structured ops. In the argv form they answer as the shell
does: exit 2 and where to do them, `approve t1 in the nexus window: /trigger approve t1`.

## The answer

```json
{"v":1,"exit":0,"out":["trigger t1 awaits approval: a person types /trigger approve t1 in a nexus window open on /home/me/project"],"err":[]}
```

The answer is one JSON object with exactly the keys `v`, `exit`, `out` and `err`, followed by a
newline. `out` and `err` are the lines `nexus trigger` would print to stdout and stderr.

| Exit | Meaning |
|---|---|
| 0 | Done |
| 1 | Refused: a limit, no such trigger, already ended, the folder busy, a cancel without `yes`, or a board refusal |
| 2 | Usage, malformed, or left out |

A cancel never asks: without `"yes": true` it answers exit 1 with
`cancel trigger t1 · <label>? nothing was cancelled; pass --yes to cancel it without a terminal`.

### Malformed requests

A request that cannot be read is answered exit 2 with one line,
`the trigger request cannot be read: <reason>`:

| Reason | When |
|---|---|
| `not UTF-8` | The bytes are not UTF-8 |
| `not JSON` | The text is not JSON, a byte order mark included |
| `not a JSON object` | The JSON is not an object |
| `v is not 1` | `v` is missing or not `1` |
| `give argv or op, not both` | Both forms at once |
| `no argv and no op` | Neither form |
| `argv is empty` | `argv` is `[]` |
| `argv is not a list of words` | `argv` is not a list, or holds something that is not text |
| `unknown op <name>` | `op` is not `add`, `list`, `show` or `cancel` |
| `unknown field <name>` | A key the form or op does not take |
| `<field> is not text` | A text field holds something else |
| `yes is not true or false` | `yes` holds something else |

`<name>` is given only when it is 1 to 32 ASCII letters; otherwise the reason ends at `op` or
`field`. No other part of a request is ever copied into an answer.

### Refused without an answer

A window removes these and answers nothing:

| What | Why |
|---|---|
| A request that is a link, a folder, a FIFO or any other file that is not a regular file | It is not a request |
| A request that has a second name (a hard link) | Another name could point at a file outside the folder |
| A request larger than 16384 bytes | Over the limit |
| A `<rid>.tmp`, `<rid>.json`, `<rid>.taken`, `<rid>.answer.tmp` or `<rid>.answer.json` last changed more than 60 seconds ago | A leftover: its writer has given up, so a stale request gets no answer |

## Limits

| Limit | Value |
|---|---|
| Request size | 16384 bytes |
| Leftover age | 60 seconds |
| Requests taken per scan | 8 |
| Triggers awaiting approval in a folder | 4; a fifth add answers exit 1 |
| Live triggers in a folder | 16 |

## What a request can do

Every add is written to the folder as a request awaiting approval, the same record
`nexus trigger add` writes, with `requested` by `inbox` in its history. It runs nothing until a
person types `/trigger approve <id>` in a nexus window; the window shows the approval block when
it sees the request. Nothing a request does reaches the capsule or the model: its answer goes only
to the answer file.

A window approves an add itself in two cases:

| Session | An add from this window's capsule |
|---|---|
| Unconfined, as mur reports it | Is always approved by the window. The capsule already runs as you and could approve its own request. `/config` shows `Trigger approval` as `unconfined` and the setting does not apply |
| Any other containment | Follows the `Trigger approval` setting in `/config` (`triggerApproval` in `~/.murmur/nexus-config.json`): `ask` waits for a person and is the default; `skip` approves it, so a contained capsule can start commands on this host |

The window approves only an add it took from its own capsule's inbox; a request another window or a
shell wrote still waits for a person. The answer to an approved add is
`trigger t1 added in <dir>: this nexus window approves it without asking, so it starts within a moment`,
and the window shows no approval block. The setting is read from your home folder, which a contained
capsule cannot write; it is not a manifest field.

## A folder swapped for a link

The work folder is the capsule's to write, so a request, an answer, or one of the folders above
can be replaced with a link at any moment.

| Platform | What the window does |
|---|---|
| Linux | It opens each folder without following a link and then acts only inside the folder it opened, through `/proc/self/fd`. Whatever is swapped in after that, nothing it reads, writes, renames or removes is outside the folder |
| Elsewhere | It checks each folder's identity just before and just after each step and stops when one changed. This narrows the race to the moment between a check and its step; it does not close it |

## Protocol data

The protocol as data, which a test holds the code to:

<!-- inbox-protocol-v1 -->
```json
{
  "v": 1,
  "folder": ".nexus/triggers/inbox",
  "rid": "^[0-9a-f]{16}$",
  "files": {
    "requestTmp": "<rid>.tmp",
    "request": "<rid>.json",
    "taken": "<rid>.taken",
    "answerTmp": "<rid>.answer.tmp",
    "answer": "<rid>.answer.json"
  },
  "limits": {
    "requestMaxBytes": 16384,
    "leftoverMaxAgeMs": 60000,
    "requestsPerScan": 8
  },
  "request": {
    "argv": ["v", "argv"],
    "ops": {
      "add": ["until", "every", "for", "label", "at", "cron", "wake", "scope", "reaches", "onEvent", "card", "transitEvent", "eventCard"],
      "list": [],
      "show": ["id"],
      "cancel": ["id", "yes"]
    },
    "leftOut": ["--project", "--workdir"]
  },
  "answer": ["v", "exit", "out", "err"],
  "exits": {
    "0": "done",
    "1": "refused",
    "2": "usage or malformed"
  }
}
```
<!-- /inbox-protocol-v1 -->

# CLI

## `nexus`

Opens a session with a capsule. With no `--manifest`, nexus uses `murmur.yaml` in the current
folder. If the folder has none, nexus opens the wizard, which writes one there.

The window needs a terminal. When stdin or stdout is not a terminal, nexus prints
`nexus: the nexus window needs a terminal, and stdin or stdout is not one; nothing was started` and
its help to stderr, then exits 2. It launches nothing and writes nothing. These still work without a
terminal:

| Command | Without a terminal |
|---|---|
| `nexus --help`, `nexus --version` | Print and exit 0 |
| `nexus --formation <frm_id>` | Prints the team's members and exits 0 |
| `nexus --resume` with no id | Prints the session list and exits 0 |
| `nexus attach` | Prints the running capsules and exits 0 |
| `nexus transit …`, `nexus trigger …`, `nexus slash …`, `nexus skills …` | Run as usual |

`transit`, `trigger`, `slash`, `skills` and `attach` are the only words nexus takes before its options. Any
other word, for example `nexus frob`, prints `nexus: unknown command "frob"` and the help to stderr,
then exits 2 without opening the window.

| Flag | Short | What it does |
|---|---|---|
| `--manifest <path>` | `-m` | The capsule's `murmur.yaml` |
| `--url <host:port>` | `-u` | Connect to a capsule that is already running instead of launching one |
| `--workdir <dir>` | `-w` | The folder mounted as the capsule's workspace. Default: the current folder |
| `--sealed` | | Local launch only: remove all network and exec capability. Refused for `transport: process` |
| `--unconfined` | | Local launch only: run the capsule as you, with your home folder, environment, the host filesystem and network, and `sudo`. See [Unconfined sessions](../concepts/sessions.md#unconfined-sessions) |
| `--continue` | `-c` | Continue this folder's newest session |
| `--resume [<id>]` | | Continue a session; with no id, pick one from a list that also shows running teams |
| `--formation <frm_id>` | | Open a running team's member list |
| `--version` | | Print the nexus version on one line, for example `0.3.0`. Wins over every other top-level flag |
| `--json` | | With `--version`: print one JSON object: `name`, `version`, `commit`, `dirty` and `sdk`, the bundled murmur-sdk-ts (`name`, `version`, `commit`, `dirty`). `dirty` is `true` when the tree it was built from had uncommitted changes. A `commit` is `null` when nexus was not built from a git checkout |
| `--help` | | Print help |

`--continue`, `--resume` and `--formation` cannot be combined with `--url`, or with each other.

`--unconfined` cannot be combined with `--url`, `--formation` or `--sealed`. With `--continue` or
`--resume` it is refused when the session is still running, since nexus would reattach to it
instead of launching. Each refusal prints one line and exits with status 1.

Before an unconfined launch, nexus adds `murmur/hook-command-guard` to the manifest's `artifacts:`
when it declares none, pinned by `mur install` and configured with the example rules from the hook's
README; an entry already declared is never changed. When the guard cannot be added, the launch stops
on the error screen and the manifest is unchanged. See
[Command guard](../concepts/sessions.md#command-guard).

| Variable | What it does |
|---|---|
| `MURMUR_DOOR_TOKEN` | The token `--url` presents to a capsule whose door requires one |
| `NEXUS_DEBUG_INPUT=1` | Logs every terminal read and decoded key to `$TMPDIR/nexus-debug-<pid>.log` |
| `NEXUS_DEBUG_RENDER=1` | Logs every frame's timing to the same file |
| `NEXUS_TRIGGER_KEY_FILE` | The key that seals the triggers you add and approve. Default: `~/.nexus/trigger-approval.key`. See [A trigger changed outside nexus](../concepts/sessions.md#a-trigger-changed-outside-nexus) |

## `nexus attach`

Lists the capsules running on this machine, or opens a window on one of them. It works from any
folder, and neither reads nor writes anything in the folder you run it in.

| Command | What it does |
|---|---|
| `nexus attach` | Prints one row per running capsule that is in no team, then the running teams. It opens nothing |
| `nexus attach <session>` | Opens a window on that capsule. See [A capsule started elsewhere](../concepts/sessions.md#a-capsule-started-elsewhere) |
| `nexus attach --help`, `-h` | Prints the usage |

### The list

```
@1  ses_…  coder@0.1.0  /home/me/project  2h ago  Fix the flaky login test
@3  ses_…  nightly@1.0.0  /srv/jobs  4d ago  unreachable: it has no door
```

Each row is the capsule's ordinal, session id, name, folder, age and first prompt, newest session
first. The ordinal counts every running capsule, team members included, so a team
member leaves a gap. The prompt is cut to 60 characters, or reads `(no recorded prompt)`.

| A row ends with | When |
|---|---|
| `unreachable: it has no door` | The capsule has no door to connect to, as a script capsule has none |
| `unreachable: mur could not confirm it is serving its session` | The capsule does not answer |

With no capsule to list, it prints `No capsule is running on this machine.`, or
`No capsule outside a team is running on this machine.` above the list of teams.

### Naming a session

`<session>` is what `mur watch` takes:

| Form | Names |
|---|---|
| `@1`, `@2`, … | The capsule at that ordinal |
| `ses_…`, the full id | That session |
| 4 or more characters from the end of a session id, in any case | The session whose id ends with them |

### Refusals

Each goes to stderr as `nexus attach: <message>`. A name that matches no capsule, or more than one,
is followed by one row per candidate.

| Message | When |
|---|---|
| `'<name>' is not a session name: use @1, a ses_ id, or its last 4 or more characters` | The name holds `/` or `:`, or ends in `.jsonl` |
| `'<name>' is not an ordinal: use @1, @2, …` | `@` is not followed by a whole number of 1 or more |
| `'<name>' is too short to name a session: give at least its last 4 characters` | Fewer than 4 characters |
| `'<name>' matches <n> running capsules: give more characters` | The suffix is shared |
| `'<name>' names no running capsule` | Nothing matches. The rows list every capsule that is in no team |
| `No capsule is running on this machine.` | Nothing is running |
| `<ses> is <member> of team <frm>. To watch or steer it: nexus --formation <frm>` | The session is a team member |
| `<ses> cannot be attached to: it has no door` | The capsule has no door |
| `<ses> cannot be attached to: it is not answering` | The capsule does not answer |
| `could not read what <ses> is working on: <reason>` | The capsule's door did not list its tasks |

When `mur` is missing or cannot list the running capsules, nexus says why and which `mur` it ran.

### Exit codes

| Code | When |
|---|---|
| `0` | The list was printed, the usage was asked for, or you left the window |
| `1` | A refusal above, or `mur` could not list |
| `2` | More than one name, an unknown option, or no terminal to open the window in |

## `nexus trigger`

Adds, lists, shows or cancels the
[triggers](../concepts/sessions.md#waiting-for-a-command-to-succeed) of a folder. It reads and
writes the folder's trigger files directly, so it works with no nexus window open. The capsule's
shell uses the same command. A program that cannot run `nexus` can send the same requests through
the [trigger inbox](trigger-inbox.md) to a nexus window open on the folder.

```
nexus trigger add [--every <d>] [--for <d>] [--label <text>] [<action>] [--scope project|session] [-w <dir>] --until <command>
nexus trigger add [--every <d>] [--for <d>] [--label <text>] [<action>] [--scope project|session] [-w <dir>] -- <command>
nexus trigger add [--for <d>] [--label <text>] [<action>] [--scope project|session] [-w <dir>] --every <d>
nexus trigger add [--for <d>] [--label <text>] [<action>] [--scope project|session] [-w <dir>] --cron "<expr>"
nexus trigger add [--label <text>] [<action>] [--scope project|session] [-w <dir>] --at <time>
nexus trigger add [--every <d>] [--for <d>] [--label <text>] [--project <dir>] [<action>] [-w <dir>] --card <card> --reaches <stage>
nexus trigger add [--every <d>] [--for <d>] [--label <text>] [--project <dir>] [<action>] [-w <dir>] [--card <card>] --on-event <name>
nexus trigger list              [-w <dir>]
nexus trigger show <id>         [-w <dir>]
nexus trigger cancel <id> [--yes] [-w <dir>]

<action> is --wake <prompt>, or --transit-event <name> [--event-card <card>] [--project <dir>]
```

| Subcommand | What it does |
|---|---|
| `add` | Writes a request. It runs nothing until a person types `/trigger approve <id>` in a nexus window open on the folder, and answers `trigger t1 awaits approval: a person types /trigger approve t1 in a nexus window open on <dir>` |
| `list` (also bare `nexus trigger`) | One line per trigger in the folder, with its scope and what runs it (below). An empty folder prints `no triggers in <dir>` |
| `show <id>` | One trigger's record and history |
| `cancel <id>` | Asks first, naming the trigger's label, then ends a live trigger. See [Cancelling from a shell](#cancelling-from-a-shell) |
| `approve <id>`, `refuse <id>`, `renew <id>` | Refused, exit 2, and nothing is written: `approve t1 in the nexus window: /trigger approve t1`, and the same for `refuse`; `renew t1 in a nexus window: /trigger renew t1` |

| Flag | Short | What it does |
|---|---|---|
| `--workdir <dir>` | `-w` | The folder whose triggers are read and written. Default: the current folder |
| `--every <d>` | | `add`: with a command, how often it runs: default `30s`, from `1s` to `1h`. With no command, a [clock](../concepts/sessions.md#triggers-on-a-clock) that fires every `<d>`, from `1m` to `24h`. With a board source, how often the board is read: default `30s`, from `5s` to `1h` |
| `--cron "<expr>"` | | `add`: a clock that fires at each minute a five-field cron expression matches, in local time |
| `--at <time>` | | `add`: a clock that fires once: `HH:MM`, `"YYYY-MM-DD HH:MM"`, `YYYY-MM-DDTHH:MM` or `+<d>`, at most 24 hours ahead |
| `--for <d>` | | `add`: how long it waits, counted from approval. A command: default `30m`, from `1s` to `24h`. `--every` with no command, `--cron` or a board source: default `8h`, from `1m` to `24h`. Refused with `--at` |
| `--wake <prompt>` | | `add`: each fire sends `<prompt>` to the capsule of the window that approves it. See [Waking the capsule](../concepts/sessions.md#waking-the-capsule). At most 4000 bytes |
| `--card <card> --reaches <stage>` | | `add`: a [board source](../concepts/sessions.md#waiting-for-a-transit-board) that fires once when the card is in `<stage>`, or has entered it since the trigger started |
| `--on-event <name>` | | `add`: a board source that fires once when a domain event `<name>` is recorded after the trigger started, on `--card` when given, else on any card |
| `--transit-event <name>` | | `add`: each fire [records the domain event](../concepts/sessions.md#recording-an-event-on-a-board) `<name>` on a card, as `nexus transit event` does by hand, acting as the person who approves it. Works with every source. Refused with `--wake` |
| `--event-card <card>` | | `add`: the card `--transit-event` records on. Default: `--card` |
| `--card <card>` | | `add`: the card a board source watches, and the default card of `--transit-event`. A card number, a `crd_` id or a legacy id |
| `--project <dir>` | | `add`: the board's project folder, for a board source or `--transit-event`. Relative to the current folder. Default: the `-w` folder |
| `--scope project\|session` | | `add`: `project` (the default) keeps running while any nexus window is open on the folder or a transit daemon runs for it; `session` ends with the window that approves it. See [Who runs a trigger](../concepts/sessions.md#who-runs-a-trigger) |
| `--label <text>` | | `add`: the name shown on the strip. Default: the command, the clock (`every 5m`, `at 17:00`, `cron <expr>`) or the board source (`card 4 reaches Review`, `"pr-merged" on card 3`, `"pr-merged" on any card`), cut to 40 characters; at most 80 |
| `--until <command>` | | `add`: the command, as one argument. `--until=<command>` works too. Give the command this way or after `--`, not both |
| `--yes` | | `cancel`: cancel without asking |
| `--help` | `-h` | Print usage |

`--until` takes the whole command as one argument. The arguments after `--` are joined with single
spaces. These two lines add the same trigger:

```
nexus trigger add --label "deploy finished" --every 30s --until 'test -f "/tmp/my file"' --for 30m
nexus trigger add --label "deploy finished" --every 30s --for 30m -- 'test -f "/tmp/my file"'
```

The value of `--every`, `--for`, `--label`, `--until`, `--at`, `--cron`, `--wake`, `--scope`,
`--card`, `--reaches`, `--on-event`, `--project`, `--transit-event` or `--event-card` is never read
as `-w`.

An `add` with a board source or `--transit-event` opens the board and loads its preset before it
writes anything, and answers with what the preset says the event can do on that card:

```
trigger t4 awaits approval: a person types /trigger approve t4 in a nexus window open on /home/me/project
it can confirm card 1's wait in Test and move it on to Done
```

`list` ends each live trigger's line with ` · <scope> · <what runs it>`:

```
t1  waiting  tick · every 1m · next 14:43 · ends 22:42 · 0 fires · project · paused: no nexus window is open on this folder and no transit daemon runs for it
t2  awaiting-approval  true · project · awaits approval in a nexus window: /trigger approve t2
t7 · unreadable: not TOML: <parser error> · not run
```

| Situation | The line ends with |
|---|---|
| A nexus window runs it | `run by a nexus window (pid 4123)`, with ` on <host>` when that is another host |
| The transit daemon runs it | `run by the transit daemon (pid 5521)`, with ` on <host>` likewise |
| A project trigger nothing runs | `paused: no nexus window is open on this folder and no transit daemon runs for it` |
| A session trigger whose window is gone | `paused: the window that owns it is gone; the next runner ends it` |
| Its file was edited outside nexus | `changed outside nexus · not run · approve again: /trigger approve t1` |
| A request | `awaits approval in a nexus window: /trigger approve t1` |
| A file nexus cannot read | The whole line is `t7 · unreadable: <reason> · not run`. The file is left as it is |

| Exit | When |
|---|---|
| 0 | Done |
| 1 | Refused: an unknown id (`no trigger t9 in <dir>`), a trigger already ended, an unreadable file, a limit reached, a `cancel` that cancelled nothing, a `-w` folder that does not exist, or a trigger folder that is a link. For a board source or `--transit-event`: no board at the project, a missing or broken preset, a card not on the board (`no card 9 on the board at <dir>`), or a `--reaches` stage the preset lacks. A refused `add` writes nothing |
| 2 | A usage error (an unknown subcommand, which prints `unknown trigger subcommand "<word>"` and the usage, the command given both with `--until` and after `--`, no source or two sources, a bad `--at` time, `--cron` expression or `--scope`, `--reaches` without `--card`, `--wake` with `--transit-event`, `--transit-event` with no card, `--card`, `--event-card` or `--project` with nothing to apply to, or an event name that is not lowercase letters, digits and `-`), or `approve`, `refuse` or `renew`. Nothing is written |

### Cancelling from a shell

| Where `cancel <id>` runs | What happens |
|---|---|
| At a terminal (stdin and stdout are terminals) | Prints `Cancel trigger t1 · <label>? [y/N] ` and reads a line. `y` or `yes`, in any case, cancels and prints `cancelled trigger t1 · <label>`. Anything else, or end of input, prints `nothing was cancelled; t1 keeps waiting` and exits 1 |
| Without a terminal (the capsule's shell, a script) | Cancels nothing. Prints `cancel trigger t1 · <label>? nothing was cancelled; pass --yes to cancel it without a terminal` and exits 1 |
| Either, with `--yes` | Cancels at once and exits 0 |

An unknown or already ended trigger is answered without asking: `no trigger t9 in <dir>` or
`t1 is already fired`, exit 1. A cancel ends the trigger in whichever window or daemon runs it, and
a window open on the folder shows it in its transcript as `cancelled trigger t1 · <label>`.

## `nexus transit`

Every `nexus transit` command takes `--project <dir>` (default: the current folder). Commands that
read the preset take `--preset <file>` (default: `<project>/.nexus/transit/preset.yaml`). `<card>`
is a card number, a `crd_` id or a legacy id.

A card's workspace is not a project. Run from inside one, or given one as `--project`, every
`nexus transit` command exits 1 with `<dir> is card <id>'s workspace, not a board's project` and
writes nothing there.

A usage error, such as an unknown flag or a missing argument, prints its reason and
`Run "nexus transit --help" for the full usage.` on stderr and exits 2. `nexus transit --help`
prints the full usage on stdout. Under `--json`, a read command prints its refusals as a JSON
error document instead ([Reading the board as JSON](#reading-the-board-as-json)).

Every command that changes the board takes `--reason <text>`: `import`, `add`, `edit`, `dep`,
`tick`, `run`, `event`, `retry`, `rerun`, `stop`, `park`, `resolve`,
`archive`, `delete`, `mv`, `restart`, `log add` and `board restore`. The reason is stored on every event the command writes,
shown at the end of its lines in [`log`](#the-boards-log), and added to its commits in `history`
as a `Reason: <text>` line. Blank text exits 2. `daemon` and the read commands take no
`--reason`.

### Cards in and out

| Command | What it does |
|---|---|
| `import [<path>...] [--watch]` | Reads card files into the board. Default path: `.nexus/transit/cards/`. `--watch` keeps importing new files |
| `add "<title>" [--field <name>=<value>]... [--epic <text>] [--stage <name>] [--depends-on <card>]... [--json]` | Creates a card in `--stage`; without it, in the preset's first stage, or in `Backlog` when the project has no preset. Creates the board when the project has none. See [below](#creating-and-changing-cards-by-command) |
| `edit <card> [--title <text>] [--epic <text>] [--field <name>=<value>]... [--unset <name>]...` | Changes the card's title, epic or fields. `--unset` removes a field |
| `dep add <card> --on <card>`, `dep rm <card> --on <card>` | Makes `<card>` wait for the `--on` card, or stops it waiting |
| `touches <card> (<path>... \| --file <path> \| --clear)` | Replaces the paths the card declares it will change, which a preset's [`touch_lock`](preset.md#holding-back-cards-that-change-the-same-files) turns into a lock. See [below](#declaring-the-files-a-card-changes) |

#### Creating and changing cards by command

`add`, `edit` and `dep` check what they are given exactly as an import checks a card file, and
refuse with the same message. `--field`, `--depends-on` and `--unset` repeat. A field is typed as
the preset's `card_fields` declare it:

| Field type | `--field` value |
|---|---|
| `number` | An integer or a decimal, such as `3` or `3.5` |
| `date` | `YYYY-MM-DD` |
| `select` | One of the field's options |
| `text`, `url`, `file` | The text after the first `=` |

```console
$ nexus transit add "Write the parser" --field commit_type=feat --depends-on 1
created   card 2  crd_01a1b40d7c2b7ab8a577167b3792b7af
fields: checked against the card_fields of /p/.nexus/transit/preset.yaml
$ nexus transit edit 2 --title "Write the lexer" --field commit_type=fix
updated   card 2  crd_01a1b40d7c2b7ab8a577167b3792b7af  (fields.commit_type, title)
fields: checked against the card_fields of /p/.nexus/transit/preset.yaml
$ nexus transit dep add 1 --on 2
nexus transit dep add: "depends_on" would close a cycle: card 1 → card 2 → card 1; a card cannot wait on itself
```

| Result | Output | Exit |
|---|---|---|
| A change | `created …` or `updated …` with what changed, then any `note:` lines | 0 |
| Nothing to change | `unchanged card <n>  <id>`, with a note saying why. Nothing is written | 0 |
| A refusal | `nexus transit <command>: <reason>` on stderr. Nothing is written | 1 |

`add` and `edit` end with a `fields:` line naming the preset the fields were checked against. With
no preset, fields are not checked and the line says so.

| Situation | What happens |
|---|---|
| The card is running | The change is written at once. The run in flight keeps what it was briefed with, and the card's next stage reads the new values. The command prints a note, and `show` prints `changed while running: <what> by <who> at <time>` until the run ends |
| The card has a file in `.nexus/transit/cards/` | `edit` and `dep` refuse it: the next import of the file would undo the change. Change the file instead. The `--on` card of `dep` may have a file |
| The new edge would close a cycle | Refused, naming the cycle. Card files get the same refusal ([Card files](card-files.md#dependencies)) |
| `--unset` names a field the card does not have | A note: `card <n> has no field "<name>"` |
| The card is archived | The change is written, and a note says it does not restore the card |

Each change is one commit in `history`, by `<user> via nexus transit <command>`. The card's events
in `logs` and `show` name the command and that person.

`edit --epic` cannot clear an epic: an empty epic is refused.

#### Declaring the files a card changes

`touches` sets the paths a card expects to change. Under the preset's
[`touch_lock`](preset.md#holding-back-cards-that-change-the-same-files), a card whose paths
overlap a card further along waits instead of running beside it.

| Form | Sets the declaration to |
|---|---|
| `touches <card> <path>...` | These paths, replacing what was there |
| `touches <card> --file <path>` | The paths in the file, one per line. Blank lines and lines starting with `#` are skipped. The file is read relative to the current directory |
| `touches <card> --clear` | Nothing: the card no longer holds or waits on the lock |

Each path is a file or directory from the repository root, and a directory covers everything
beneath it. Leading `./` and a trailing `/` are dropped, and the paths are stored sorted with
duplicates removed.

| Refused path | Example |
|---|---|
| Absolute | `/etc/passwd` |
| A `.` or `..` part, or an empty part | `../x`, `src//a.rs` |
| A glob | `src/*.rs`: name a file, or a directory that covers everything under it |
| Empty, or longer than 1024 bytes | `''` |

A declaration holds at most 500 paths.

```console
$ nexus transit touches 2 ./src/a.rs src/c.rs
updated   card 2  crd_01a1ffe87b857ff7a4bf47eb36933204  (touches)
touches  src/a.rs, src/c.rs
$ nexus transit touches 5 --clear
updated   card 5  crd_01a1ffe8b221777a950e155654332b90  (touches)
touches  none
```

| Result | Output | Exit |
|---|---|---|
| A change | `updated …  (touches)`, then the paths, then any `note:` lines | 0 |
| The same paths again | `unchanged card <n>  <id>`. Nothing is written | 0 |
| No paths, `--file` or `--clear`; `--clear` with paths or `--file`; paths with `--file` | A usage error. Nothing is written | 2 |
| A refused path or file line, an unknown or deleted card, or an archived card | `nexus transit touches: <reason>` on stderr, naming the path and why. Nothing is written | 1 |

| Note | When |
|---|---|
| `note: the preset has no touch_lock, so this declaration holds nothing back` | The preset sets no `touch_lock` |
| `note: #<n>, … also hold the touch lock on overlapping paths; cards already past <from> do not wait for each other` | The card is already inside the lock beside cards whose paths overlap |

`touches` works on a card that has a card file: the paths are kept on the board, never read from or
written to the file, and an import keeps them. Moving a card back, `rerun` and `retry`
keep them too. Each change is one commit in `history`, by `<user> via nexus transit touches`. `show` prints the paths on a
`touches` line, followed by ` · holds the touch lock` while the card holds it.

### Running the board

| Command | What it does |
|---|---|
| `tick` | One pass over the board, then waits for the runs it started |
| `run [--interval <secs>]` | Passes until nothing is running and nothing is left to do |
| `daemon [--interval <secs>]` | Passes until Ctrl+C, reloading the preset when its file changes, checking [readiness](#which-capsules-can-start-on-this-host) again after each reload and at least once a minute, pausing while the `mur` cannot run capsule stages at all, and stopping when an edited preset needs a [newer nexus](#the-nexus-version-check). Also runs the project's [triggers](#triggers-the-daemon-runs). Ctrl+C waits for runs in flight; a second Ctrl+C leaves them running |
| `doctor [--json]` | Whether each capsule the preset binds can start on this host. Never opens the board. See [below](#which-capsules-can-start-on-this-host) |

All three start a capsule run only when the host has the memory and CPU for it; see
[How many capsules run at once](../concepts/transit.md#how-many-capsules-run-at-once).

| `--max-capsules` | Effect |
|---|---|
| `auto` (the default) | No count ceiling: memory and CPU decide |
| `<n>` | Also at most `<n>` capsules running at once on this machine, counting every Transit driver you run here, on any board |

A card a limit holds back waits, and the driver prints one `waiting` line for it:

| Limit | Wait line |
|---|---|
| Memory | `capacity: memory: this run may need 1.7 GB; 0.9 GB is free after a 1 GiB reserve and what running capsules may still use; released when memory frees` |
| CPU | `capacity: cpu: running capsules are expected to use 4.0 cores and this run 2.0; this host allows 4 vCPUs × 1.25 = 5.0; released when a run on this machine ends` |
| Spacing | `capacity: spacing: a run of Work started 12 s ago, and runs of Work start at least 45 s apart (start_spacing_secs); held by #3 "<title>" (Work); released in 33 s` |

The memory wait's `released …` part depends on what holds it:

| Case | Release |
|---|---|
| The run's expected peak is measured, and other capsules run | `released when memory frees` |
| The run's expected peak is not measured yet (caps or `expected_memory`), and other capsules run | `released when memory frees, or once no capsule runs on this machine` |
| No capsule runs on the machine: the expected peak is measured, or memory is at or below the reserve | `released when memory used outside Transit frees, or capacity.memory_reserve is lowered` |

A run whose expected peak is not measured yet starts when no capsule runs on the machine and memory is
above the reserve, whatever it expects. Where the host reports no available memory (off Linux),
memory holds no card. A learned
spacing reads `(learned from <n> runs)` in place of `(start_spacing_secs)`. The driver prints a card's
memory, CPU or spacing wait again only when the limit holding it changes, not when its numbers do.

#### Triggers the daemon runs

`daemon` runs the project-scoped [triggers](../concepts/sessions.md#who-runs-a-trigger) in
`<project>/.nexus/triggers/` beside the board, so they keep checking and firing while no nexus
window is open. `tick` and `run` do not. The daemon never runs a session-scoped trigger or a
request nobody approved, and never wakes a capsule: a wake it fires waits in the trigger's file for
a window.

It prints one line for each thing a trigger does:

| When | Line |
|---|---|
| At start, when the folder exists | `triggers: watching <project>/.nexus/triggers` |
| A trigger fires | `trigger t3 · deploy finished: fired (check 9 exited 0)` |
| A fire records its board event | After the fired line: `trigger t3 · pr merged: recorded "pr-merged" on card 3 (evt_…)` |
| A fire cannot record its board event | After the fired line: `trigger t3 · pr merged: nothing was recorded: <message>` |
| A trigger reaches its deadline | `trigger t3 · deploy finished: reached its deadline` |
| A trigger's file was edited outside nexus | `trigger t3 · deploy finished: changed outside nexus, not run` |
| The trigger folder is a link, or the [approval key](../concepts/sessions.md#approving-a-trigger-from-the-capsule) is refused | `warning: no triggers are run: <reason>`, on stderr. The board runs as usual |

On Ctrl+C, once runs in flight have ended, it lets go of every trigger it runs, so the next nexus
window open on the project picks them up.

#### The nexus version check

When the preset sets [`min_nexus_version`](preset.md#min_nexus_version) above the version
`nexus --version` prints:

| Command | Then |
|---|---|
| `tick`, `run`, `daemon` | Exits 1 right after loading the preset, before the readiness check, with one line naming the version needed and the `npm install -g @murmur-nexus/nexus-cli@<version>` that installs it. Nothing is dispatched and nothing is written to the board |
| A running `daemon` that reloads an edited preset asking for it | Dispatches nothing new, lets runs in flight end and be judged, then exits 1 |

The read commands, such as `status` and `show`, work on any nexus.

#### Which capsules can start on this host

`mur doctor` decides whether a stage's team can start on this host. Nexus runs
`mur doctor --json` once in each roster folder the preset binds and acts on its verdict. Everything
doctor checks counts: a missing artifact, the WIT level, the host's declared needs, a variable the
capsule needs and this shell does not set, the process harness and its login, and a containment
floor this host cannot reach.

Doctor runs in the roster's folder, at most four at once, 60 s each, and checks every member,
`source:` and installed alike.

Every stage and track that runs a capsule gets that capsule's verdict:

| Verdict | When | Its cards |
|---|---|---|
| `ready` | Doctor's document says `ready`. Warnings are allowed | Claimed as usual |
| `refused` | Doctor's document says `refused` | Held at that stage or track |
| `unchecked` | Doctor gave no document: it did not finish in 60 s, exited with a status other than 0 or 1, or printed something nexus cannot read | Held at that stage or track |

##### Harness logins

A manifest with `inference.transport: process` runs a harness, such as the `claude` CLI, on a login
of its own. `mur doctor` asks the manifest's driver whether that harness is installed and logged in
as the user Transit runs as. Any login the driver accepts is enough:

| Driver | Harness | Ways to log in |
|---|---|---|
| `murmur/driver-claude-code` | `claude` | `claude auth login`, or a [setup token](#claude-code-with-a-setup-token) |
| `murmur/driver-codex-cli` | `codex` | `codex login` |

Each manifest is checked only for its own driver's login, so a board with no Claude Code capsule
never asks for a Claude login. Nexus adds findings with its own codes after doctor's:

| Finding | Severity | When |
|---|---|---|
| `nexus-login` | error | Doctor reports the harness of a driver in the table above logged out (`E-RUN-064`) or not installed (`E-RUN-006`). The message names every way to log in, and `Fix:` is the login command, or how to install the harness first |
| `nexus-login-unchecked` | warning | The manifest names a driver not in the table above, or no driver at all, and doctor reports nothing about its login. The verdict stays as it was |

###### Claude Code with a setup token

A host with no browser, or one that holds no Claude login, can run Claude Code capsules on a
long-lived token:

1. Run `claude setup-token` on a machine where you can sign in. It prints the token.
2. On the host that runs the board, export it: `export CLAUDE_CODE_OAUTH_TOKEN=<token>`.
3. List the name in each Claude Code capsule's manifest. `preset-runtime-rust-sdlc`'s manifests and the
   one [`operator init`](#writing-an-operator-capsule) writes for `claude-subscription` already
   list it:

    ```yaml
    capabilities:
      env:
        allow: [HOME, PATH, CLAUDE_CODE_OAUTH_TOKEN]
    ```

4. Run `nexus transit doctor` in that shell, then start the board from it. A `daemon` that was
   already running does not see the variable until you restart it.

A variable that is exported but not listed in `capabilities.env.allow` counts as logged out. `mur`
prints the warning `W-SEC-024` for each capsule that lists it, whether the variable is set or not:
while it is set, the capsule's tools can read the token. Doctor
does not test the token with Anthropic: a wrong or expired one is `ready`, and the first run that
uses it stalls its card with `E-RUN-033` and the API's error.

##### `nexus transit doctor`

`doctor` prints every verdict on this host and runs nothing on the board:

```console
$ nexus transit doctor
host build-01  mur /home/me/.cargo/bin/mur  (mur_version "0.11.0-dev")
Build  ready  roster rosters/build
Review  refused  roster rosters/review
    error E-RUN-008  murmur/tool-git@0.3.0 — missing
      Fix: mur install murmur/tool-git@0.3.0
1 ready, 1 refused, 0 unchecked of 2 capsule stages and tracks on build-01
```

Each block lists doctor's errors, then its warnings, with mur's code, message and `Fix:` text as
mur printed them. Nexus's [login findings](#harness-logins) follow doctor's, in the same form:

```console
$ nexus transit doctor
host build-01  mur /home/me/.cargo/bin/mur  (mur_version "0.16.0")
Build  ready  roster rosters/build
Verify  refused  roster rosters/verify
    error E-RUN-064  codex is not logged in for this user: codex is not signed in: run `codex login` as the user mur runs as
      Fix: log the harness in as this user on this host — the process driver's reason above says how
    error nexus-login  Codex (murmur/driver-codex-cli): not logged in as the user transit runs as; run `codex login`
      Fix: codex login
1 ready, 1 refused, 0 unchecked of 2 capsule stages and tracks on build-01
```

An `unchecked` block reads `<address>  unchecked  <capsule>: <why>`. A preset
with no capsule stage prints `no stage or track runs a capsule; nothing to check` and runs no `mur`.

When the preset lists [`uncommitted_deliverables`](preset.md#leaving-a-kind-uncommitted-on-purpose-uncommitted_deliverables),
`doctor` prints them first on stdout, one line per kind with its reason, even when the `mur` is
refused:

```text
deliverable kinds left uncommitted on purpose:
  spec  kept in the git-ignored .transit/ folder on purpose
```

| Exit | When |
|---|---|
| 0 | Every capsule is `ready` |
| 1 | A capsule is `refused` or `unchecked`, the `mur` itself is [refused](#what-stops-every-stage), or the preset does not load |
| 2 | A usage error |

`--json` prints one document:

| Key | Value |
|---|---|
| `host` | This host's name |
| `preset` | The preset file, absolute |
| `mur` | `{path, murVersion}`, or `null` when the `mur` is refused or no capsule is bound |
| `murRefusal` | The refusal's lines when the `mur` itself is refused, else `null`. `stages` is then `[]` |
| `verdict` | `ready` when every stage is ready, else `refused` |
| `stages[]` | One per stage and track that runs a capsule: `address`, `stage`, `track`, `capsule` (`kind`, `label`, `path`, `dir`), `verdict`, `errors`, `warnings`, `reason` (why it is `unchecked`, else `null`) |
| `uncommittedDeliverables` | The preset's `uncommitted_deliverables` as `[{kind, reason}]`, in preset order; `[]` when it lists none |

Each entry in `errors` and `warnings` is mur's finding as `mur doctor --json` printed it:
`severity`, `code`, `block`, `subject`, `message`, `fix`. Nexus's login findings follow in the
same shape, with `block` `login` and `subject` the harness (`claude-code`, `codex`), or the
driver for `nexus-login-unchecked`.

##### What the drivers do

`tick`, `run` and `daemon` run the same check after loading the preset and before opening the
board. They claim a card only when its next stage or track (its branch track, or each fan-out
track) is `ready`. Script stages and stages that run nothing are never held.

| Line | When |
|---|---|
| `unready    <address>  <capsule> is refused on <host>: <code> <message>` | At start, for each stage or track that is not ready (`is unchecked … : <why>` for unchecked). The refused capsule's block goes to stderr as `doctor` prints it |
| `ready      <address>  <capsule> on <host>` | A later check finds a held stage or track ready |
| `unready    card <n>  <address>  <capsule> is refused on <host>: <code> <message>` | A pass leaves the card unclaimed. Printed once per card until its reason changes |

`daemon` checks again right after each preset reload and at least once a minute, so a stage whose
capsule you fix releases its cards without a restart. A `run` whose only cards are held ends as
quiet.

[`needs`](#what-needs-you) lists every stage that is not ready, with mur's fix and the cards it holds, and
[`why <card>`](#why-a-card-is-not-moving) names what holds one card. The board's
[log](#the-boards-log) records each change of verdict, with the host:

```console
2026-11-08 14:02:07 UTC  tick dmn_… pid 4242  board  stage-readiness  Review · refused on build-01 · capsule roster rosters/review · E-RUN-008 murmur/tool-git@0.3.0 — missing  by dmn_…
2026-11-08 14:02:07 UTC  tick dmn_… pid 4242  board  preset-content-recorded  preset content 6f917196971f · on build-01 · 4 files  by dmn_…
```

| Entry | Written when |
|---|---|
| `stage-readiness` | A stage or track's verdict, capsule or list of errors differs from the newest entry for it, or that entry is from another host |
| `preset-content-recorded` | A driver takes up a preset whose content differs from the newest entry for this host. The digest covers the preset file, its briefing templates, the manifests and `roster.yaml` files it binds, and every file in each roster's `source:` member folders, less `.murmur/`, `workdir/` and `.git/` |

##### What stops every stage

Only a `mur` that cannot run capsule stages at all refuses the start, or pauses a running daemon.
A preset whose stages all run scripts, or nothing, needs no `mur` and is not checked.

| Fails when | The refusal says |
|---|---|
| There is no `mur` on `$PATH` | `There is no mur on $PATH.` and how to put one there |
| Its `mur version --json` does not list a command the capsule stages need ([below](#commands-a-capsule-stage-needs)) at the schema this nexus reads | The `mur`'s path and `mur_version`, the command, the schema it serves and the one nexus reads, the stages that need the command, and the same command line with another `mur` put first on `$PATH` |
| A stage runs a [team](preset.md#a-team-stage), and the `--workdir` or `--context` entry of its `mur run --help` does not say `With --roster` | `<mur> runs \`mur run --roster\` without --workdir, which a roster stage's lead needs for the card's work folder and conversation, for stage "<stage>".` and `Install mur 0.18.0 or later from <releases> and put it first on $PATH.` A preset with no team stage runs no `mur run --help` |
| Its `mur version --json` does not list `doctor --json` at schema 1 | The `mur`'s path and `mur_version`, that nexus reads `mur doctor --json` at schema 1, and where to get a `mur` that serves it |

A team launch that still meets such a `mur`, for instance one put first on `$PATH` after the check,
stalls its card with `the run did not start: this mur's \`mur run --roster\` takes no --workdir; a
roster stage needs mur 0.18.0 or later (https://github.com/murmur-nexus/murmur/releases)`.

At start, the command exits 1, and nothing is dispatched or written to the board. In a running
`daemon`:

- stdout gets `paused     the mur check failed; nothing is dispatched until it passes`, and the
  refusal goes to stderr once;
- nothing new is claimed or launched, script stages included. Runs already in flight end and are
  judged;
- the board records each capsule stage and track as `unchecked`, once, with the refusal as the reason,
  so [`needs`](#what-needs-you) lists them;
- the daemon checks again whenever the preset file changes, and at least once a minute;
- once a check passes, it prints `resumed    the mur check passed`, and dispatches again.

The daemon reads a `mur`'s list of commands once, the first time it checks that `mur`. After you
replace the `mur` binary at the same path, restart the daemon.

##### Commands a capsule stage needs

Every model stage runs a roster, and needs `mur run --roster --json`, `mur ps --json`, `mur token`,
`mur run --explain-scope --json` and `mur doctor --json`. Script stages need none.

Loading a preset runs no `mur`: a capsule `mur doctor` refuses holds only its own stages, and a
preset that does not load leaves a running daemon on the preset loaded before.

### Installing a preset

```
nexus transit preset install <source> [--project <dir>] [--set <name>=<value>]... [--credential <name>=<VARIABLE>]... [--yes] [--no-install]
```

`preset install` puts a preset package into `<project>/.nexus/transit/`, with the values of its
parameters filled in. It installs the artifacts each capsule pins, checks that the preset loads,
prints the [`doctor`](#nexus-transit-doctor) report and lists what is left to do. It never opens
the board, starts a daemon or writes a credential. A running daemon picks up the new preset as it
picks up any edit to it. The package format is in
[Preset packages](preset.md#preset-packages).

| Argument or flag | Effect |
|---|---|
| `<source>` | A folder (the package), a file inside one (its folder is the package), `<name>` / `<name>@<version>`: a package in the `presets/transit/` of a nexus run from its repository, or a [packed preset](#installing-a-packed-preset): a `<file>.mur.zip`, or `<scope>/<name>@<version>` as `mur install -g` stored it. The npm package holds no presets: clone `https://github.com/murmur-nexus/nexus` and give the folder, or install a packed one. `<presets>` in the examples is that clone's `presets/transit` folder |
| `--set <name>=<value>` | Gives a parameter's value. Repeatable. A [list](preset.md#parameters) takes its items separated by commas or spaces, and `--set <name>=` empties it |
| `--credential <name>=<VARIABLE>` | Names the variable this board reads a [credential](preset.md#credentials) from, such as `--credential github=GITHUB_TOKEN_FORGE`. Repeatable, once per credential |
| `--yes` | Asks nothing: every parameter with no other value takes its default |
| `--no-install` | Skips the artifacts. Run `mur install` in each capsule folder later |

```bash
nexus transit preset install <presets>/preset-runtime-rust-sdlc --set queue_depth=2
nexus transit preset install ./my-preset --project ~/src/app --yes
```

A package can name the lowest `mur` and nexus it needs. The install checks them before it asks for a
value or writes a file, also with `--no-install`. When one is too low, missing or cannot be read, it
refuses and exits 1:

```text
nexus transit preset install: preset-runtime-rust-sdlc 0.27.0 needs mur 0.18.0 or later and this one is 0.17.0.
nothing was written
```

To go on, put a later `mur` first on `$PATH`, or install a later nexus. What is compared is in
[The versions a package needs](preset.md#the-versions-a-package-needs).

#### Where each value comes from

The first source that gives a value wins:

1. `--set`
2. the value recorded by an earlier install of the same package
3. your answer, when stdin and stdout are a terminal and `--yes` is not given. The prompt shows the
   choices (for an integer, its range, such as `(a whole number from 100 to 800)`, ending in `, or
   auto` for a parameter that [takes `auto`](preset.md#sizing-a-limit-from-the-host-auto)) and the
   default in brackets; an empty answer takes the default. A wrong answer is asked
   again, three tries in all
4. the parameter's `default_from`: an environment variable, or the project's git origin, origin's
   default branch or `user.email`
5. the parameter's `default`; for a parameter that takes `auto`, `auto`, shown as `[auto]`

`--set <name>=auto` gives such a parameter back to the host. A recorded number stays until a
`--set` changes it.

A missing or wrong value, a `--set` naming a parameter the package does not declare, or a value
that cannot be written safely into a script or text file prints one line per problem, then
`nothing was written`, and exits 1:

```text
nexus transit preset install: parameter rustup_home: "/opt/rust" from --set does not contain toolchains (/opt/rust)
nexus transit preset install: parameter board_name: has no value and no default; give it with --set board_name=<value>
nexus transit preset install: parameter cpu_percent: "900" from --set is above the largest value 800
nothing was written
```

The same happens when the package itself is wrong, or when its preset does not load once the
values are filled in, names a capsule, template or roster member's `source:` folder outside the
package folder, or names one that
[`conditional_files`](preset.md#files-placed-only-for-some-values) leaves out under these values:

```text
nexus transit preset install: the preset names capsules/set2-http/planner/murmur.yaml (stage "Plan", roster) and 4 more files under capsules/set2-http/, which package.yaml places only when install_set2_http is true; to place them give --set install_set2_http=true, or change the value that makes the preset name them
nothing was written
```

A `path` value also goes through these two checks:

| Check | Applies to | Refused when |
|---|---|---|
| Home folder | A value recorded by an earlier install | It is that install's home folder or lies under it, and this install runs under another home folder (another machine or user) |
| Can be made | A `create: true` folder that does not exist, from any source | Its nearest existing parent is not a folder, or is not writable |

```text
nexus transit preset install: parameter vendor_dir: "/home/alice/.cache/rsdlc/vendor" from the recorded value is under /home/alice, the home folder of the install that recorded it, not this install's home folder /home/bob; give another with --set vendor_dir=<value> (the package's default: ~/.cache/rsdlc/vendor)
nexus transit preset install: parameter verify_dir: "/srv/cache/verify" from --set cannot be made: /srv is not writable
nothing was written
```

A recorded value is refused, never asked for, even at a terminal. `--set vendor_dir=~/.cache/rsdlc/vendor`
gives the package's default under this home folder. Under the same home folder, a `create: true`
folder that was deleted, such as a cleared cache, is made again.

#### Which variable each credential is read from

A package can declare [credentials](preset.md#credentials), such as `github`. Each board picks the
variable that holds one; the install writes that variable's name into the board's files, never its
value. The first source that gives a variable wins:

1. `--credential <name>=<VARIABLE>`
2. the variable recorded by an earlier install of this board
3. the credential's `default` in `package.yaml`

Nothing is asked at a terminal. Two boards on one machine can read two tokens:

```bash
nexus transit preset install <presets>/preset-runtime-rust-sdlc --project ~/src/app
nexus transit preset install <presets>/preset-runtime-rust-sdlc --project ~/src/forge-app --credential github=GITHUB_TOKEN_FORGE
```

The variable must be a name mur reads in a `${…}` reference: upper-case letters, digits and `_`,
not starting with a digit. A wrong variable, or a `--credential` naming a credential the package
does not declare, is refused before anything is written:

```text
nexus transit preset install: credential gitlab: the package declares no credential gitlab; it declares github
nexus transit preset install: credential github: "gh-token" from --credential is not a variable name mur reads: upper-case letters, digits and underscores, not starting with a digit
nothing was written
```

A variable counts as set when `credentials.<VARIABLE>` in `~/.murmur/config.yaml` or the
environment variable holds a non-blank value, the places mur reads it from. A credential that is
not set never stops the install and never changes its exit code: the `credentials` section says
`not set` and `left to do` gives the command to set it.

A credential with a [`when`](preset.md#credentials) is reported, checked and listed under `left to
do` only when the values select it, such as `anthropic` of `preset-runtime-rust-sdlc` with
`--set transport=set2-http`. Every credential is still written into the files that name it, and
recorded.

#### What it prints

```text
nexus transit preset install: preset-runtime-rust-sdlc 0.34.4 into /home/u/src/tally/.nexus/transit (first install)
parameters
  queue_depth   4                default
  rustup_home   /home/u/.rustup  default · this machine
  trunk         main             from origin HEAD
credentials
  github  GITHUB_TOKEN  default  not set
files
  wrote     preset.yaml
  wrote     scripts/machine.conf
  kept      scripts/board.conf (changed since the last install); the fresh copy is scripts/board.conf.new — compare with diff
git
  excluded  /.nexus/transit/.preset-install.local.json
  excluded  /.nexus/transit/scripts/machine.conf
  excluded  /.nexus/transit/scripts/machine.conf.new
  excluded  /.nexus/transit/**/.murmur/
artifacts
  done      roster .nexus/transit/rosters/plan: mur install --frozen in ../../capsules/set1-process/planner
readiness
  <the doctor report>
left to do
  - mur config set -g credentials.GITHUB_TOKEN <a token with Contents write on the origin repository, which the board reads and pushes to the trunk with (board.sh start checks a dry-run push)>   # credential github is not set
```

| Under | Lines |
|---|---|
| first line | The package, its version and the target, then `first install`, `upgrade from <version>` or `reinstall` |
| `parameters` | Each value, `none` for an empty [list](preset.md#parameters), and where it came from: `--set`, `recorded`, `answer`, `$<NAME>`, `from origin`, `from origin HEAD`, `from git user.email` or `default`, followed by `· this machine` for a [machine value](#values-that-belong-to-one-machine). An `auto` value shows what this host gave it: `auto, no limit` for `auto: cpu`, `auto, <bytes> from the host` for `auto: memory`, or `auto, <bytes>, the default: this host gives no memory figure`. `forgotten <name>` for a recorded value the new version no longer declares |
| `credentials` | Only when the package declares a credential. Each credential the values select (one with a [`when`](preset.md#credentials) only when it holds), its variable, where the variable came from (`--credential`, `recorded` or `default`) and `set` or `not set`. `forgotten <name>` for a recorded credential the new version no longer declares |
| `files` | One line per file (below), `created <dir>` for each folder a `create: true` path parameter made, then `not placed <path> (<n> files): placed only when <condition>` for each [`conditional_files`](preset.md#files-placed-only-for-some-values) entry these values leave out |
| `git` | The lines added to the repository's `.git/info/exclude` (`excluded  <line>`), or `nothing to exclude: <file> already holds every line`. `tracked   <path>` for each machine file git already tracks. `not a git repository: <dir>; nothing excluded` outside git, or one `warning:` line when git or the exclude file fails; neither changes the exit code |
| `artifacts` | Per roster: `done`, `failed` with the [error line](#install-error-line) of the command that failed, or `to do` with the reason. After a `failed` line whose output names a registry scope that mur refuses (`E-REG-018`), one more line: `the scope '<name>' is not allowed on this host: mur config scopes shows which file sets registry.scopes.allow`. For each `source:` member, `mur install --frozen in <source>` when its folder has a `murmur.lock`, `mur install in <source>` without one; for an installed member, `mur install -g <capsule>@<version>` |
| `readiness` | The preset's load warnings, then the [deliverable kinds check](#deliverable-kinds-a-capsule-can-file), then the `doctor` report |
| `left to do` | A `git -C <project> rm --cached -- <paths>` line when git tracks a machine file, then the package's own steps, a `mur config set -g credentials.<VARIABLE> <…>` command for each credential that is not set, one fix per manifest the kinds check warned about, then the `Fix:` line of each readiness error |

#### Deliverable kinds a capsule can file

A capsule files a stage's deliverables through `murmur/tool-report`. When its manifest's tool-report
entry lists `config.deliverables.kinds`, tool-report refuses a report naming any other kind. The
install checks the lead's manifest of every roster bound to a stage that lists `produces`, and
prints one warning per manifest and kind it cannot file, naming each stage and track that needs it:

```text
readiness
  warning: manifest .nexus/transit/capsules/planner/murmur.yaml cannot file deliverable kind "touch-list" (produced by stage "Plan"): its tool-report lists deliverables.kinds plan, so a report naming touch-list is refused
left to do
  - add touch-list to deliverables.kinds in the tool-report entry of .nexus/transit/capsules/planner/murmur.yaml
```

| The manifest's tool-report | Warning ends | `left to do` |
|---|---|---|
| Lists `deliverables.kinds` without the kind | `its tool-report lists deliverables.kinds <kinds>, so a report naming <kind> is refused` | `add <kinds> to deliverables.kinds in the tool-report entry of <manifest>` |
| Is not declared at all | `it declares no tool-report artifact` | `add a murmur/tool-report artifact to <manifest>` |
| Has a `deliverables.kinds` that is not a non-empty list of kind names | `its tool-report's deliverables.kinds is not a list of kind names, which tool-report refuses as config_invalid` | `fix deliverables.kinds in the tool-report entry of <manifest>: a list of kind names, <kinds> among them` |
| Has no `config:`, or no `deliverables.kinds` | Nothing: it accepts every kind | — |

A stage whose roster's lead is an installed capsule (`capsule:` and `version:`), or whose
`roster.yaml` cannot be read, gets an `unchecked:` line instead, because its tool-report entry is not
in a manifest file the board holds:

```text
unchecked: capsule demo/team@0.1.0 (stage "Ship", track "team"): transit reads tool-report kinds from a manifest file only
```

Neither the warnings nor the `unchecked:` lines change the exit code.

#### Files you changed are kept

Each file the package places is placed at the same path under `.nexus/transit/`: every file,
except those its [`conditional_files`](preset.md#files-placed-only-for-some-values) leave out under
this install's values. Nothing is deleted except an unchanged file a choice now leaves out.

| On disk | Outcome |
|---|---|
| No file | `wrote` |
| The same bytes | `unchanged` |
| The file as the last install wrote it; for a file git ignores, also as the last install on this machine wrote it | `refreshed`: replaced |
| Anything else: changed by you, no record of an earlier install, a symlink | `kept`: left alone, the fresh copy written beside it as `<file>.new` |
| A folder on the way is a symlink or not a folder | `blocked`: not placed |

A file the last install placed that this install does not place is dropped from the record:

| Why it is not placed | On disk | Outcome |
|---|---|---|
| `conditional_files` leaves it out under these values, such as after `--set install_set1_process=false` | The file as the last install wrote it | `removed`: deleted |
| `conditional_files` leaves it out | No file | `removed`: already gone |
| `conditional_files` leaves it out | Anything else: changed by you, a symlink, a folder, a blocked folder on the way | `left`: stays on disk |
| `conditional_files` leaves out a [machine file](#values-that-belong-to-one-machine) no install on this machine wrote (a clone with no `.preset-install.local.json`) | A file | `left`: stays on disk |
| The package no longer has it | Anything | `left`: stays on disk |

A machine file is compared with the sha256 in `.preset-install.local.json`, every other file with
the one in `.preset-install.json`. A file git ignores, such as a `CHANGELOG.md` your `.gitignore`
names, is compared with both. After another clone upgrades the package and you pull,
`.preset-install.json` holds the new sha256 but git leaves the file as it was, and the install
still refreshes it. A file git tracks is never treated as ignored, even when an ignore pattern
matches it.

An ignored file that `.preset-install.local.json` holds no sha256 for, such as one placed by an
earlier version of nexus, is kept on every install. Delete it, or move `<file>.new` over it, and
install again. That install records its sha256, and later installs refresh it.

```text
  removed   capsules/set1-process/builder/murmur.yaml (placed only when install_set1_process is true; deleted: it was as the last install wrote it)
  left      capsules/set1-process/planner/murmur.yaml (placed only when install_set1_process is true; changed since the last install, so it stays on disk, no longer recorded)
  left      capsules/set1-process/reviewer/murmur.yaml (placed only when install_set1_process is true; no install on this machine wrote it, so it stays on disk, no longer recorded)
```

Folders are never removed, so a capsule folder emptied this way stays, with any `.murmur/` store
mur made in it. A file the record does not hold is never deleted. A `left` file is no longer
recorded, so [`preset verify`](#verifying-an-installed-preset) lists it as `extra` until you delete
it.

Two files record the install. `preset install` reads both, and so does
[`preset verify`](#verifying-an-installed-preset); the board runs from the files on disk alone.

| File | In git | Holds |
|---|---|---|
| `.preset-install.json` | Committed with `.nexus/transit/` | The package and its version, the preset file, every value except the `path` values (an integer as a JSON number, and `"auto"` for a [parameter on `auto`](preset.md#sizing-a-limit-from-the-host-auto), never the number it gave), the variable each credential is read from (a name, never a value), the sha256 of each committed file as written, and the names of the `path` parameters (`machineParameters`) and the machine files |
| `.preset-install.local.json` | Listed in `.git/info/exclude` | This machine's own: the package folder installed from, the home folder `~` was expanded against, the `path` values, `auto`: the number each `auto` value gave on this machine, by name (only when there is one), and the sha256 of each machine file and each placed file git ignores, as written on this machine |

#### Values that belong to one machine

The value of a `path` parameter is a machine value: it belongs to the machine that installed it,
and no file the project commits holds it. So is an [`auto` value](preset.md#sizing-a-limit-from-the-host-auto):
each machine works it out from its own host when it installs, and `.preset-install.json` records
only `"auto"`. A number given instead of `auto` is not a machine value.

| File | What the install writes there | In git |
|---|---|---|
| The preset file (`preset.yaml`) | Every other value filled in; each `{{ '{{ param.<name> }}' }}` of a `path` parameter left as written. Every command that reads the preset fills those in from `.preset-install.local.json`. It may not use an `auto` parameter | Committed |
| Any other file that uses a `path` parameter, such as a capsule manifest that grants a toolchain folder, or a parameter whose value is `auto`: a *machine file* | Every value filled in | Listed in `.git/info/exclude` |
| Every other file | Every value filled in | Committed |

The install adds one line to the repository's `.git/info/exclude` for each of these, under
`.nexus/transit/`, and never edits a `.gitignore`:

- `.preset-install.local.json`
- each machine file, and its `<file>.new` fresh copy
- `**/.murmur/`, `**/murmur.nexus-launch.yaml`, `**/murmur.nexus-chat.yaml` and
  `**/*.nexus-model-*.yaml`

A line already in the file is not added again. In a project below the repository's root, each line
starts with the project's folder.

**Each other clone runs the install once.** Another machine, or another person on the same one,
runs the same command after cloning:

```bash
nexus transit preset install <presets>/preset-runtime-rust-sdlc --project ~/src/tally
```

It reuses the committed values (shown as `recorded`), gives each machine value from `--set`, an
answer at a terminal, `default_from` or `default`, works each `auto` value out on its own host, writes the machine files and
`.preset-install.local.json`, and leaves `git status` clean. Until then, every command that reads
the preset refuses with a line naming that command, and `preset verify` lists the machine files as
`missing`:

```text
/home/bob/src/tally/.nexus/transit/preset.yaml: (machine): this machine has no value for verify_dir; run nexus transit preset install preset-runtime-rust-sdlc --project /home/bob/src/tally
```

**A board with no `.preset-install.local.json` whose `.preset-install.json` holds the package
folder, the home folder and every value** keeps machine values in committed files. Install it again: every recorded value is kept,
machine values included, the preset file gets its `path` placeholders back, and both records are
written as above. When git already tracks a machine file, the `git` section lists it as `tracked`
and `left to do` starts with the command to stop tracking it:

```text
left to do
  - git -C /home/u/src/tally rm --cached -- .nexus/transit/capsules/set1-process/builder/murmur.yaml .nexus/transit/scripts/machine.conf
  - then commit; each other clone runs nexus transit preset install preset-runtime-rust-sdlc --project <dir> after pulling
```

Run it once and commit. The install never runs `git rm` itself. Pulling that commit removes the
machine files from another clone, and its own install writes them again for that machine.

#### Installing again

| Installed | Installing | Result |
|---|---|---|
| nothing | anything | First install |
| package P at a version | P at a newer version | Upgrade: recorded values are kept, only parameters new in this version are asked for or defaulted |
| P at a version | P at the same version, or either has no version | Reinstall: recorded values are kept; `--set` changes one |
| P at a version | P at an older version | Refused, naming both versions |
| P | another package | Refused. Remove `.nexus/transit/.preset-install.json` to install it anyway |

A recorded value that the new version's checks refuse is a wrong value: give another with `--set`.
A recorded credential variable is kept the same way; `--credential` changes it.

| Exit | When |
|---|---|
| 0 | Every file placed, every artifact installed (or `--no-install`), the preset loads and every capsule is ready. A credential that is not set or a deliverable kind warning does not change it |
| 1 | Refused before writing; or, after placing, a file `blocked`, an artifact install failed, the preset did not load, or a capsule is not ready |
| 2 | A usage error, including `--set` or `--credential` without `=`, or the same `--set` or `--credential` name twice |

#### Installing a packed preset

`preset install`, `preset needs` and `preset verify --package` take a packed preset as well as a
folder:

| Source | Where it is read |
|---|---|
| `<file>.mur.zip` | That file |
| `<scope>/<name>@<version>` | `~/.murmur/artifacts/<scope>/<name>/<version>/<name>-<version>.mur.zip`, where `mur install -g` stores it; else the same under `<project>/.murmur/artifacts/`. `mur install <file>` stores a local file under the scope `local` |

[`target provision`](#where-a-target-finds-a-preset) takes `<scope>/<name>@<version>` too, from the
first of the two paths only.

A bare `<name>[@<version>]` stays a package of `presets/transit/`. Before any value is filled, the
archive is checked whole, and refused when any check fails:

1. the `<name>-<version>.sha256` beside it, when there is one, holds its sha256;
2. every entry passes mur's rules: no absolute name, no `..`, no link, no two entries naming one
   path, no more than 500 MiB unpacked (or `MURMUR_MAX_ARTIFACT_DECOMPRESSED_BYTES`), stored or
   deflated only;
3. its `murmur.yaml` declares `runtime: preset`, and it holds `package.yaml`;
4. its `murmur.yaml` and `murmur-summary.json` are exactly what [`preset pack`](#packing-a-preset)
   makes of its other files. A summary without the key `stages` was packed by nexus 0.7 or 0.8, and is
   compared with what those make: an archive they packed still opens;
5. a store reference names the package and version the archive holds.

```text
nexus transit preset install: /home/u/dist/preset-runtime-rust-sdlc-0.34.4.mur.zip: murmur-summary.json does not match the package's files: line 34 is "        \"transport\": \"set3-http\"" in the archive, "        \"transport\": \"set2-http\"" from its files
nothing was written
```

A reference with no version is refused with the versions the stores hold; one that is in neither
store is refused naming both paths and the command that stores it: `mur install -g <folder>/<name>-<version>.mur.zip`
for the scope `local`, which mur fills only from files, else `mur install -g <reference>`. An accepted
archive installs exactly as its folder would, and nexus records the archive's path, so a later [`preset verify`](#verifying-an-installed-preset), `nexus transit
capacity` and a memory raise read the same archive again.

Every member folder ships its `murmur.lock`, so the artifact step runs `mur install --frozen` in
each. mur refuses a pin outside `registry.scopes.allow` in `~/.murmur/config.yaml`: that member is
reported `failed` with the scope, and the other members are pinned.

#### Verifying an installed preset

```
nexus transit preset verify [--project <dir>] [--package <source> [--set <name>=<value>]...] [--json]
```

`preset verify` says whether a board's `.nexus/transit/` still holds exactly the files
`preset install` put there. It compares every file the install wrote with the sha256 recorded for
it: a committed file with `.nexus/transit/.preset-install.json`, a
[machine file](#values-that-belong-to-one-machine) with `.preset-install.local.json`. With `--package`, it also renders a package as
`preset install <source> --yes` would for this board and compares every file with that render. It
writes nothing: no file, no record, no board state, no temporary folder. It never opens the board
or starts `mur`.

It also checks that each script stage and track of the installed preset has a valid
[`purpose`](preset.md#executors). A board without one keeps running: only `preset verify` and
[`preset pack`](#packing-a-preset) ask for it.

| Flag | Effect |
|---|---|
| `--project <dir>` | The project whose `.nexus/transit/` is checked. Default: the current folder |
| `--package <source>` | Also compare with this package: a folder, a file inside one, `<name>[@<version>]`, a `<file>.mur.zip` or `<scope>/<name>@<version>`, as `preset install` takes it. A packed preset is [checked whole](#installing-a-packed-preset) first |
| `--set <name>=<value>` | With `--package` only: the value to render a parameter with in place of the recorded one. Repeatable |
| `--json` | Print the result as one JSON document |

```text
nexus transit preset verify: /home/u/src/tally/.nexus/transit, installed from preset-runtime-rust-sdlc 0.8.0 (/home/u/pkgs/preset-runtime-rust-sdlc)
files
  same      capsules/planner/murmur.yaml
  changed   scripts/lib.sh
  missing   templates/briefing.md
  extra     capsules/planner/notes.md
  extra     scripts/board.conf.new (the fresh copy preset install wrote beside a changed file)
package /home/u/pkgs/preset-runtime-rust-sdlc-next (preset-runtime-rust-sdlc 0.8.1)
  same      capsules/planner/murmur.yaml
  differs   scripts/lib.sh
  missing   scripts/probe.sh
  not in package scripts/old.sh
differs: 1 changed, 1 missing, 2 extra; against the package 1 differs, 1 missing, 1 not in package
```

The first line names the package and version the record holds (`<name> with no version` when it
has none) and the folder this machine installed it from. On a clone that has not run
`preset install` yet, a second line names the install to run:

```text
this machine has no .preset-install.local.json, so its machine files are not installed here: run nexus transit preset install preset-runtime-rust-sdlc --project /home/bob/src/tally
```

Lines run in the order of the tables below, by
path within each. The `preset` section appears only when a script has no valid `purpose`, and the
`package` section only with `--package`. The last line is `matches: <n> files as installed` (with
`--package`, `… as installed and as in the package`), or `differs:` with the counts that are not zero.

Under `files`, each file is compared with the record:

| Outcome | On disk |
|---|---|
| `same` | The bytes the install recorded. A reinstall would leave it `unchanged` or `refreshed` |
| `changed` | Other bytes; or a symlink, folder or special file at its path; or a folder on the way that is a symlink or not a folder. A reinstall would keep it (`kept`) or not place it (`blocked`), except a file git ignores that is still as this machine's last install wrote it, which a reinstall refreshes (`refreshed`) |
| `missing` | Nothing at its path. A reinstall would write it |
| `extra` | A file the install did not write and the board does not own (list below), including the `<file>.new` fresh copies an install writes beside a changed file |

Only bytes are compared: a file whose executable bit was lost is still `same`. Without
`.preset-install.local.json`, a machine file has no recorded sha256: it is `missing` when absent and
`changed` when present.

Under `preset`, after `files`, each script stage or track without a valid `purpose` has one line, and
the last line ends with their count:

```text
preset
  refused   preset.yaml: stage "Ship", track "script": executor.purpose is missing; write one line, at most 120 characters, that says what the script does
differs: 1 script without a purpose
```

A preset file that is `missing` has no line here.

Under `package`, each file of the rendered package is compared with the file on disk:

| Outcome | On disk |
|---|---|
| `same` | The bytes the render holds |
| `differs` | Other bytes; or a symlink, folder or special file at its path; or a blocked folder on the way |
| `missing` | Nothing at its path |
| `not in package` | A file the record holds that the package no longer has |

These paths under `.nexus/transit/` are the board's or nexus's own and never `extra`:

- `.preset-install.json`, `.preset-install.local.json` and `.operator-init.json`
- `board/`, `docs/`, `operators/`, `cards/` and `scripts/crd_*/`
- anything in a `.git/` or `.murmur/` folder, at any depth
- `workspace-locations.json`
- `murmur.nexus-launch.yaml`, `murmur.nexus-chat.yaml` and `*.nexus-model-<hex>.yaml`, at any depth
- `.gitignore` at the top, when it holds exactly the text the board writes. A `.gitignore` with
  other text is `extra`, and a package that ships one has it recorded and compared like any file

`--package` renders the package with this board's values, and never asks. Only the files the
package places under those values are compared, as
[`conditional_files`](preset.md#files-placed-only-for-some-values) decide: a file it leaves out is
never `missing`, and a recorded file it leaves out is `not in package`.

| Placeholder | Filled with the first of |
|---|---|
| `{{ '{{ param.<name> }}' }}` | `--set`, the value the record holds, the parameter's `default_from`, its `default` |
| `{{ '{{ credential.<name> }}' }}` | The variable the record holds, the package's default. A credential's value is never read |

A capsule the package ships without a `murmur.lock` gets one when `preset install` (without
`--no-install`) runs `mur install` in its folder. The install did not write that
lock, so `preset verify` lists it as `extra`. To have a fresh install verify clean, ship each
capsule's `murmur.lock` in the package.

With `--json`, stdout holds one line whatever the exit, and stderr nothing:

```json
{"transitDir":"/home/u/src/tally/.nexus/transit","installed":{"package":"preset-runtime-rust-sdlc","version":"0.8.0","source":"/home/u/pkgs/preset-runtime-rust-sdlc"},"machine":{"recorded":true,"parameters":["rustup_home"],"files":["capsules/planner/murmur.yaml"]},"files":{"same":["capsules/planner/murmur.yaml"],"changed":["scripts/lib.sh"],"missing":[],"extra":[]},"presetProblems":[],"package":null,"matches":false,"exitCode":1}
```

| Key | Value |
|---|---|
| `transitDir` | `<project>/.nexus/transit`, absolute |
| `installed` | `package` and `version` (`null` when none) as `.preset-install.json` holds them, and `source`: the folder this machine installed from, `""` when not recorded |
| `machine` | `recorded`: whether this machine has its `.preset-install.local.json`; `parameters` and `files`: the machine parameters and machine files `.preset-install.json` names |
| `files` | `same`, `changed`, `missing` and `extra`, each a list of paths. `extra` includes the `.new` fresh copies, unmarked |
| `presetProblems` | The lines of the `preset` section, without `refused`. `[]` when every script has a valid `purpose` |
| `package` | `null` without `--package`; else `dir`, `name`, `version`, `same`, `differs`, `missing` and `notInPackage` |
| `matches` | `true` when the exit is 0 |
| `exitCode` | The exit code, 0 or 1 |

When there is nothing to compare with, `preset verify` refuses, lists no file and exits 3. Under
`--json` a refusal is one `{"error":{"code","message"}}` line on stdout:

| `code` | When |
|---|---|
| `workspace-project` | `--project` names a card's workspace |
| `no-install-record` | No project folder, or no `.nexus/transit/.preset-install.json`: the files were not placed by `preset install` |
| `bad-install-record` | The record is there but does not read |
| `bad-package` | The `--package` source does not resolve, its `package.yaml` does not read, or it does not render with this board's values (a new required parameter with no value, say), or a script stage or track of its preset has no valid `purpose`. Every problem is one line |
| `usage` | A usage error (exit 2) |

| Exit | When |
|---|---|
| 0 | Every recorded file `same`, nothing `extra`, a valid `purpose` on every script, and with `--package` every package file `same` and nothing `not in package` |
| 1 | Anything else that was compared |
| 2 | A usage error: an unknown flag, an argument, `--set` without `=` or with an empty name, the same `--set` name twice, `--set` without `--package` |
| 3 | Nothing to compare with: no record, a record that does not read, or a `--package` that does not read or render or whose preset has a script without a valid `purpose` |

#### What a preset package needs

```
nexus transit preset needs <source> [--set <name>=<value>]... --json
nexus transit preset needs <source> (--project <dir> | --repo <git url | absolute path>) [--set <name>=<value>]... --json
```

`preset needs` prints what a preset package needs as one JSON document, so another program can check
or provide it before an install. It lists the capsules, the network hosts and programs each one may
reach, the credentials they read, the harness logins they use, the system packages the project names,
the parameters still to be given, and those a first install needs a value for. It writes nothing and
asks nothing, and starts no process unless `--repo` is given. It reads no fact of this host: a
parameter on [`auto`](preset.md#sizing-a-limit-from-the-host-auto) takes its `default`.

| Argument or flag | Effect |
|---|---|
| `<source>` | The package, as [`preset install`](#installing-a-preset) takes it: a folder, a file inside one, `<name>[@<version>]`, a `<file>.mur.zip` or `<scope>/<name>@<version>`. A packed preset is [checked whole](#installing-a-packed-preset) first, and refused as install refuses it |
| `--set <name>=<value>` | Gives a parameter's value. Repeatable, once per parameter |
| `--project <dir>` | Uses the values the project in this folder [recorded](#what-the-project-recorded) |
| `--repo <git url \| absolute path>` | Uses the values the git repository has [committed](#what-the-project-recorded). Takes what [`target provision --repo`](#cloning-the-project-repo) takes. Not together with `--project` |
| `--json` | Required: JSON is the only form this command prints |

```bash
nexus transit preset needs <presets>/preset-runtime-rust-sdlc --set transport=set1-process --json
```

The document is one line. It is wrapped here. Three of the four capsules, four of the five rosters and 56
of the builder's 59 programs are left out:

```json
{"schema":4,
 "package":{"name":"preset-runtime-rust-sdlc","version":"0.34.4"},
 "capsules":[
  {"manifest":"capsules/set1-process/planner/murmur.yaml","installed":null,"driver":{"artifact":"murmur/driver-claude-code","version":"0.16.0"}}],
 "reach":{
  "rosters":[
   {"path":"rosters/build",
    "stages":[{"stage":"Build","track":null}],
    "members":[
     {"name":"builder","manifest":"capsules/set1-process/builder/murmur.yaml","installed":null,"readsLead":false,
      "network":["api.anthropic.com"],
      "programs":["bash","sh","{{ '{{ param.extra_programs }}' }}"],
      "templated":[{"value":"{{ '{{ param.extra_programs }}' }}","settings":["extra_programs"],"filled":[]}]}]}],
  "scriptCapsules":[]},
 "credentials":[
  {"name":"GITHUB_TOKEN","declaredAs":["github"],"manifests":[]}],
 "harnessLogins":[
  {"driver":"murmur/driver-claude-code","harness":"claude-code","tokenVariable":"CLAUDE_CODE_OAUTH_TOKEN","tokenNotAllowedIn":[]}],
 "systemPackages":[],
 "requires":{"mur":">=0.18.0","nexus":">=0.14.0"},
 "unresolved":[],
 "firstInstall":[
  {"parameter":"rustup_home","reason":"it must be a folder that exists and holds toolchains/; the default is $RUSTUP_HOME, else ~/.rustup; give another with --set rustup_home=<path>"}]}
```

| Key | Value |
|---|---|
| `schema` | `4`. A change of the document's shape changes this number |
| `package` | `name`, and `version`: `null` for a folder with no `package.yaml` |
| `capsules` | Each capsule the preset's stages and tracks name, in preset order, then each one under [`script_capsules`](preset.md#capsules-only-a-script-runs). Each is listed once |
| `reach` | [What the capsules may reach](#what-the-capsules-may-reach): `rosters`, one entry for each mur roster the preset's stages and tracks bind, in preset order, and `scriptCapsules`, one entry for each capsule under `script_capsules` |
| `credentials` | Each variable that `package.yaml` declares, or that a listed manifest reads in a `gateway.api_key`, sorted by name |
| `harnessLogins` | One entry per driver of the listed manifests with `inference.transport: process`, in capsule order |
| `systemPackages` | One entry per [`system_packages`](preset.md#parameters) parameter whose value holds a package, in `package.yaml` order. `[]` when none does |
| `requires` | `mur` and `nexus`: the lowest versions [the package needs](preset.md#the-versions-a-package-needs), as `package.yaml` writes them, such as `">=0.16.0"`. `null` for one it does not name. They are not compared with this machine |
| `unresolved` | The parameters with no value that decide something above, in `package.yaml` order |
| `firstInstall` | The parameters with [no value that works everywhere](#what-a-first-install-needs), in `package.yaml` order: `parameter`, its name, and `reason`, one sentence |

Each entry of `capsules`:

| Key | Value |
|---|---|
| `manifest` | The manifest's path in the package; `null` for an installed capsule |
| `installed` | `<scope>/<name>@<version>` for a capsule the preset or a mur roster names by version; `null` for a manifest |
| `driver` | The driver's `artifact` and its pinned `version` (`null` when none is pinned). `null` when the manifest names no driver, and for an installed capsule |

Nexus does not read a capsule listed as `installed`: its manifest is inside the artifact. The
credentials and the login it needs are not in the document.

Each entry of `credentials`:

| Key | Value |
|---|---|
| `name` | The variable, such as `GITHUB_TOKEN` |
| `declaredAs` | The names under [`credentials`](preset.md#credentials) in `package.yaml` read from this variable: the one the project recorded, with `--project` or `--repo`, else the credential's `default`. `--credential` can name another variable for these at install. A credential whose `when` does not hold is left out; one whose `when` names a parameter with no value is listed, and that parameter is in `unresolved` |
| `manifests` | The listed manifests with an `artifacts` entry whose `gateway.api_key` is `${NAME}`. Mur reads a variable in no other field, so a `${NAME}` elsewhere is not listed |

Each entry of `harnessLogins`:

| Key | Value |
|---|---|
| `driver` | The driver, without its version; `null` when the manifest names none |
| `harness` | The harness the driver runs: `claude-code` or `codex`. `null` for a driver whose login nexus does not know |
| `tokenVariable` | The variable a token can be given in, in place of a login; `null` when there is none |
| `tokenNotAllowedIn` | The manifests with this driver whose `capabilities.env.allow` does not list `tokenVariable` |

A token is enough when `tokenVariable` is set and `tokenNotAllowedIn` is empty. Otherwise the
harness must be logged in on the host. See
[Claude Code with a setup token](#claude-code-with-a-setup-token).

Each entry of `systemPackages`, such as
`{"system":"apt","parameter":"apt_packages","packages":["libseccomp-dev"]}`:

| Key | Value |
|---|---|
| `system` | The package manager the packages are for: `apt` |
| `parameter` | The parameter that holds them |
| `packages` | The package names, in the order the value gives them |

Nexus installs none of these packages. The program that prepares the machine installs them.

Each parameter takes the first value found:

1. `--set`
2. with `--project` or `--repo`, the value the project [recorded](#what-the-project-recorded)
3. the parameter's `default`

`default_from` is ignored, so give a value the install would take from it with `--set`. The file or
folder a path names is not looked at. Without `--project` or `--repo` the values of an earlier
install are ignored too, so the same package and flags print the same document on every machine. A
parameter with no value is named under `unresolved` when it decides:

- which capsule a stage, a track or a mur roster names
- whether a [`conditional_files`](preset.md#files-placed-only-for-some-values) entry is placed
- a listed manifest's driver, its version, `inference.transport` or `capabilities.env.allow`
- the `gateway.api_key` of an `artifacts` entry in a listed manifest
- an item of a listed manifest's `capabilities.network.allow` or `capabilities.shell.allow`
- a roster member's `reads_lead`

A capsule or a value that such a parameter chooses is left out, or `null`. Give the parameter with
`--set` to see it. A manifest under a `conditional_files` entry that is still undecided is listed.

A refusal prints one line per problem on stderr, and nothing on stdout. These are refused:

- a source, `package.yaml`, `--set` name or value that `preset install` refuses. A path must be
  absolute or start with `~/`, and nothing else about it is checked
- a value of a `system_packages` parameter that holds an item that is not a package name of its
  system, from `--set`, the record or the default
- a preset file that does not follow the preset rules once its parameters are filled in. While a
  parameter with no value is named in the preset file, only a `version` nexus does not read and a
  malformed `roster` are refused
- a manifest, mur roster, roster member's `source:` folder or briefing template outside the
  package, or left out by
  `conditional_files` under the values given
- a manifest or `roster.yaml` the package does not hold, or a manifest that is not a YAML mapping
- a manifest whose `capabilities.network.allow` or `capabilities.shell.allow` is not a list of names
- a `path` parameter that names a capsule, a driver or a driver's version, because the value
  belongs to one machine
- with `--project` or `--repo`, a [record](#what-the-project-recorded) that `preset install` refuses,
  a project folder that is not there, or a repository git cannot read

Exit 0 does not promise that `preset install` accepts the package. Only the install checks that each
briefing template exists, and that a path is right for this machine.

| Exit | When |
|---|---|
| 0 | The document is on stdout |
| 1 | Refused |
| 2 | A usage error: no `<source>` or more than one, an unknown flag, `--set` without `=` or with an empty name, the same `--set` name twice, `--project` together with `--repo`, a `--repo` that is not a git URL or an absolute or `~/` path or that holds a password, or no `--json` |

##### What a first install needs

`firstInstall` names each parameter an install can fail on when nobody gives it a value:

| Listed | Until | The reason says |
|---|---|---|
| A `path` with `exists` and without `create: true` | `--set` gives it. A recorded path belongs to one machine, so it does not count | Which folder or file must exist, what it must hold, the defaults, and its `--set` |
| Any other parameter with no `default` | `--set` or the project's record gives it | Where an install takes it from ([`default_from`](preset.md#parameters)) and when that fails, and its `--set` |

It looks at no folder, git origin or environment variable, so a parameter is listed also on a machine
where the install would find its value.

| List | A parameter is in it when | For `preset-runtime-rust-sdlc` |
|---|---|---|
| `unresolved` | It has no value here, and part of this document depends on it | `[]` |
| `firstInstall` | An install may not find a right value for it, whether or not this document depends on it | `rustup_home` |

##### What the capsules may reach

`reach` says which network hosts each capsule may reach and which programs it may run, for the
values given. The lists come from the package's files. An archive whose `murmur-summary.json` does
not match its files is refused.

Each entry of `rosters`:

| Key | Value |
|---|---|
| `path` | The roster's folder in the package |
| `stages` | Each stage and track that binds the roster, in preset order: `stage`, and `track`, which is `null` for a stage's own executor |
| `members` | The roster's members, in roster order |

Each member:

| Key | Value |
|---|---|
| `name` | The member's name |
| `manifest` | The manifest's path in the package; `null` for an installed capsule |
| `installed` | `<scope>/<name>@<version>` for a capsule the roster names by version; `null` for a manifest |
| `readsLead` | Whether the roster gives the member `reads_lead`. `null` when a parameter with no value decides it |
| `network` | The items of the manifest's `capabilities.network.allow`, as written and in its order. `[]` when it allows none, `null` when nexus does not know |
| `programs` | The items of `capabilities.shell.allow`, in the same way |
| `templated` | One entry for each different text that holds a template: the member's `reads_lead`, then the items of `network`, then those of `programs` |

`manifest` and `installed` are both `null` for a member whose capsule a parameter with no value
chooses. Its `network` and `programs` are `null` too.

Each entry of `scriptCapsules` has `manifest`, `network`, `programs` and `templated`, as a member has.
A capsule that [`conditional_files`](preset.md#files-placed-only-for-some-values) leaves out is not
listed.

Each entry of `templated`:

| Key | Value |
|---|---|
| `value` | The text as the package writes it, and as it stands in `network` or `programs` |
| `settings` | The parameters that fill it |
| `filled` | What the values given make of it, as a list: `["just","python3"]` for `--set extra_programs=just,python3`, `[]` for an empty list. `null` when a parameter in it has no value or is a `path`, which belongs to one machine |

A capsule can reach or run more than these lists show. Read its manifest for these:

| In the package | What the lists leave out |
|---|---|
| An installed capsule | Everything: its lists are `null`, because its manifest is inside the artifact, which nexus does not read |
| An artifact with a `gateway.endpoint` | The endpoint, which needs no entry in `network.allow` |
| A hook under `artifacts` with its own `capabilities.network.allow` | The hosts that hook may reach |
| `capabilities.network.unix_sockets: true` | The machine's local sockets |
| `capabilities.filesystem.workdir_exec: true` | Any program the capsule writes into its work folder |
| `capabilities.shell.interpreter_runtime` | Every program in the folders it names |
| `capabilities.spawn.allow` | The capsules it may start, and what each of those may reach |
| `inference.transport: process` | The harness, such as `claude`, which `harnessLogins` names |

##### What the project recorded

[`target provision --repo`](#cloning-the-project-repo) installs with the values the
repository has committed in `.nexus/transit/.preset-install.json`. Name the same repository to
`preset needs` to see what that board will need:

```bash
nexus transit preset needs <presets>/preset-runtime-rust-sdlc --repo https://github.com/acme/app.git --json
```

For a repository that recorded `transport=set2-http`, `credentials` lists `ANTHROPIC_API_KEY` and
`harnessLogins` is empty.

| Flag | Reads |
|---|---|
| `--project <dir>` | The record as it is in the folder, committed or not. Starts no process |
| `--repo <git url \| absolute path>` | The record committed at the repository's `HEAD`, which is its default branch on a host such as GitHub. A change you have not committed, or not pushed to the URL given, does not count |

With `--repo`, `git` reads the repository into a temporary folder that is removed again. It uses this
machine's git credentials, never asks for one, and has 45 seconds.

From the record, `preset needs` takes:

- the value of each parameter the package declares, except a `path`, which belongs to one machine.
  `.preset-install.local.json` is never read
- the variable of each [credential](preset.md#credentials) the package declares

A project with no record, a record that does not read, or an empty repository gives the
package's defaults. So does `--repo` on a repository whose `.nexus` or `.nexus/transit` is a
committed link: name a clone of it with `--project` instead.

| Refused | The line on stderr, after `nexus transit preset needs: ` |
|---|---|
| A recorded value the package does not accept | `parameter <name>: <value> from the recorded value <why>; give another with --set <name>=<value>` |
| A record of another package | `<package> is installed in <folder>, and <name> is another package; to install <name> anyway, remove <record> first` |
| A record of a newer version of the package | `<name> <recorded version> is installed; <version> is older` |
| A folder that is not there | `no project folder at <dir>` |
| A card's workspace | `<dir> is card <id>'s workspace, not a board's project; …`, which names where to run it instead |
| A repository git cannot read, or not in 45 seconds | `the repository <url> could not be read: <why>` |
| A committed record that is a link or a folder | `the repository <url>'s .nexus/transit/.preset-install.json is not a regular file` |

### Packing a preset

```
nexus transit preset pack <source> [--out <dir>]
```

`preset pack` makes one artifact of a preset package: `<out>/<name>-<version>.mur.zip`. `mur install`
stores the archive as it is and reads only its root `murmur.yaml`; nexus reads the rest when it
[installs it](#installing-a-packed-preset). The same package gives the same bytes.

| Argument or flag | Effect |
|---|---|
| `<source>` | A package folder, or `<name>[@<version>]` from `presets/transit/`. A packed preset or a store reference is a usage error |
| `--out <dir>` | The folder the archive is written to. It must exist. Default: the current folder |

```bash
nexus transit preset pack <presets>/preset-runtime-rust-sdlc --out dist
mur install -g dist/preset-runtime-rust-sdlc-0.34.4.mur.zip
nexus transit preset install local/preset-runtime-rust-sdlc@0.34.4 --project ~/src/app
```

```text
packed preset-runtime-rust-sdlc 0.34.4
  /home/u/dist/preset-runtime-rust-sdlc-0.34.4.mur.zip
  sha256:9d86afe177879e0cc3df622b1dfc584b264c7e014d91b89f148beb118f3604fa  57 files
```

What the archive holds is in [Packed presets](preset.md#packed-presets). Its
[`murmur-summary.json`](preset.md#murmur-summaryjson) alone says enough to describe the preset:

| Key | What a page can show from it |
|---|---|
| `stages` | The stages in order, and whether a team, a script or a person serves each |
| `templated_parameters` | Which settings fill each templated value |
| `scripts[].purpose` | What each script does, in one line |

Every key but `stages`, `templated_parameters` and `purpose` is the same in a summary packed by nexus
0.7 or 0.8. Those three are new keys, so `schema` stays `1`, and a reader that ignores unknown keys
still reads the file.

An archive packed by nexus 0.9.0 or later needs nexus 0.9.0 or later to install: an earlier one refuses
its summary.

A package that cannot be one artifact is refused, each problem on its own line after
`nexus transit preset pack: `, and nothing is written:

| Refused | Because |
|---|---|
| `package.yaml: name: <name> does not start with preset-; …` | A packed preset is named `preset-<name>` |
| `package.yaml: name: <name> <why>, by mur's artifact name rule` | The name holds a character other than `a-z`, `0-9` and `-`, starts or ends with `-`, or is longer than 100 characters |
| `package.yaml: version is required to pack` | The archive is named by its version |
| `murmur.yaml: the package holds a root murmur.yaml; …`, and the same for `murmur-summary.json` | Pack makes both |
| Any problem [`preset install`](#installing-a-preset) finds in the files | |
| `<preset file>: stage "<name>", track "<name>": executor.purpose <why>; write one line, at most 120 characters, that says what the script does` | A script stage or track whose [`purpose`](preset.md#executors) is missing, blank, not text, holds a line break or is longer than 120 characters. `preset install` does not ask for one |
| `<roster.yaml>: member <name>: the package holds no <folder>/murmur.lock; …` | Every capsule folder a roster or `script_capsules` names ships its `murmur.lock` |
| `<folder>/murmur.lock: artifacts: pins no '<artifact>', which <folder>/murmur.yaml artifacts[<i>] names; …` | The lock must pin every artifact without `source:` |
| `<folder>/murmur.lock: <artifact>: resolved_version <v> is not the version <w> that <folder>/murmur.yaml artifacts[<i>].version names; …` | The lock must pin it at the manifest's version |
| `<file>: <field>: holds a template (…); an artifact's <name or version> is written out, never filled at install` | A manifest's `name` or `version`, an artifact's `name` or `version` |
| `<roster.yaml>: members[<i>].<capsule or version>: holds a template (…); …` | A published member's `capsule` and `version` |
| `<preset file>: stages[<i>].executor.roster.path: holds a template (…); …` | A preset binds the same roster folders whatever its values |
| `<roster.yaml>: member <name>: source <path> lies outside the package; …` | |
| `<roster.yaml>: members[<i>].source: <setting> is used in a roster source path, so it must declare its values: make it a select` | Only a `select` or a `boolean` setting may choose a member's folder: the summary lists one variant per value |
| `<folder>/murmur.yaml: <pointer>: ${<NAME>} is read from the environment of whoever runs the capsule, and no credentials: entry of package.yaml declares it; …` | A capsule reads a key only through a [credential](preset.md#credentials), `{{ '${{{ credential.<name> }}}' }}` |

Exits 0 when it packed, 1 when it refused, 2 on a usage error.

### Proving a preset

```
nexus transit prove <preset> [--set <name>=<value>]... [--live] [--repeat <n>] [--deadline <secs>] [--out <dir>] [--keep] [--json]
```

`prove` runs a preset's own canary cards on a throwaway board in a private temporary folder and
reports what they exercised. The canaries live in the preset's proving set, `proving/` beside the
preset file or, for a package, `<package folder>.proving/` beside its folder, described in
[Proving a preset](preset.md#proving-a-preset). `prove` never opens a project's board and takes no
`--project`. It refuses a preset whose [`min_nexus_version`](preset.md#min_nexus_version) is newer
than the running nexus.

| Argument or flag | Effect |
|---|---|
| `<preset>` | What to prove. See the table below |
| `--set <name>=<value>` | Gives a [preset package](#installing-a-preset)'s parameter. Repeat it for each one. Refused on a preset that is not a package |
| `--live` | Also runs the planted and control canaries. Each one's judge stage runs its real capsule, once per copy |
| `--repeat <n>` | Runs each planted and control canary `n` times, 1 to 20. Needs `--live`. Copy 2 onwards is named `<canary>#<k>` |
| `--deadline <secs>` | The limit for the whole run. Default 1800. When it passes, live capsules are stopped, each unfinished canary gets a deadline problem, and the exit is 1 |
| `--out <dir>` | A new or empty folder that keeps `report.md` (the text report), `report.json` (the `--json` document) and `evidence/card-<n>-<canary>.md` for each card that ran: its moves, its reports and the content of each deliverable. A folder holding files is refused before anything runs |
| `--keep` | Leaves the temporary folder in place, board included. The last line is `kept <path>`. The board's project is `<path>/project` and its preset copy is in `<path>/preset/`. Commands run on it with `--project <path>/project --preset <path>/preset/<preset file>` find each card's clone in `<path>/clones/<card id>` |
| `--json` | Prints the report as one JSON document. A refusal before the run prints `{"error":{"code","message"}}` |

| `<preset>` names | What is proved |
|---|---|
| A preset file, or a folder holding `preset.yaml` | That preset. An installed preset that holds a proving set proves itself with `nexus transit prove .nexus/transit` |
| A preset package folder, its `package.yaml` or its preset file | The package, with its parameters filled in. Run it on the package's own folder, before it is installed. With `--live`, each judge's artifacts are installed in the run's copy first; see [Live judges on a package](#live-judges-on-a-package) |
| Any other file inside a package folder | Refused: `<file> is in the package <name>, whose preset is <preset>; name the package folder` |

A `package.yaml` that does not read as a preset package, such as another tool's, is ignored.

#### Proving a preset package

A package's parameters take their values the way `preset install` resolves them, in this order:

1. `--set <name>=<value>`
2. the parameter's `default_from`, with git read in the current folder
3. the parameter's `default`; for a parameter that [takes `auto`](preset.md#sizing-a-limit-from-the-host-auto),
   `auto`, worked out on this host as an install here would

Each credential is read from its `default` variable. Nothing is asked and no recorded install is
read. Every problem is refused together, before anything is created, one line per parameter:

```text
nexus transit prove: parameter board_name: has no value and no default; give it with --set board_name=<value>
nexus transit prove: parameter board_name: "Bad!" from --set does not match the pattern ^[a-z-]+$
nexus transit prove: parameter nope: the package declares no parameter nope; it declares board_name
nexus transit prove: parameter signoff: "maybe" from --set is not true or false
```

When the filled-in preset does not load, its problems name the package's own preset file, and the
last line reads `the preset <file> does not load once its parameters are filled in`.

The run copies every file of the package, whatever its
[`conditional_files`](preset.md#files-placed-only-for-some-values) say, so a canary can reach any
capsule the package ships.

An installed board holds a proving set only when the package has it inside, as `research` does. An
installed board of `preset-runtime-rust-sdlc` has no canaries: run `nexus transit prove` on its
package folder, `presets/transit/preset-runtime-rust-sdlc` in a clone of the nexus repository.

#### The copy the run works from

Every run works from a copy of the preset's folder inside its temporary folder, so the preset's
own folder is only read: no `murmur.lock`, no filled-in parameters and no edits are written there.
Paths in the report and in refusals name the preset's own folder.

| Part of the folder | In the copy |
|---|---|
| `.git`, at any depth | Left out |
| The board's own paths: `board/`, `docs/`, `operators/`, `scripts/crd_*/` and the install records | Left out |
| An installed preset file's [machine values](#values-that-belong-to-one-machine) | Filled in from this machine's `.preset-install.local.json`. Without it, the run is refused with the `(machine): this machine has no value for …` line that names the install to run |
| Every `.murmur/` project store | Kept byte for byte, so a `--live` judge finds the artifacts `preset install` put there |
| A package's files | Filled in with its parameter values |
| A package's proving set beside it, `<package folder>.proving/` | Copied beside the preset's copy as it is, less `.git`. No parameter is filled in |
| Every `budget` of a `workspace_provider`, at board, stage and track level | Removed |

Every roster and template the preset names must lie inside its folder. One outside it is refused,
naming the field and the path, before anything is created.

What runs during a proving run:

| Part of the preset | During `prove` |
|---|---|
| A capsule stage or track a canary steers | No capsule runs. The steer's files are written into the workspace, its `files` and `patch` paths [committed on the card's branch](preset.md#committing-a-steers-files) when the steer has `commit`, and its report is recorded |
| A script stage | Its real script runs on this host, in the card's workspace, unless a canary steers it |
| A judge stage, with `--live` | Its real capsule runs on your `mur` and model login, once per planted or control canary. On a package, its artifacts are installed in the run's copy first ([Live judges on a package](#live-judges-on-a-package)) |
| A stage where the board waits for a person | The canary's person steps run `nexus transit mv` and `nexus transit event` on the throwaway board |
| Workspaces | Created under the temporary folder. A `git-clone` or `git-worktree` provider uses a scratch repository and origin there, so nothing is fetched from or pushed to the preset's real remote |
| `notify`, `confirm_check`, preflight probes, operators, subscribers | Never run. A card at an `external_confirmation` stage waits for a person step's `event` |
| Workspace budgets and this machine's capacity | Hold no canary back. The run ignores each `workspace_provider` `budget`, `--max-capsules`, free memory, CPU and other boards' capsules, so it runs the same on a busy machine. The preset's own `max_concurrent_capsules` still applies on the throwaway board |

Without `--live`, `prove` runs no `mur`, reads no credential and writes nothing outside the
temporary folder (and `--out`). It removes the temporary folder, every workspace and every
briefing file it made, and prints `cleaned up <path>` last. With `--live`, the judge's `mur`
session records stay where mur keeps them, and `report.json` lists them under `cleanup.left`.

#### Live judges on a package

With `--live` on a preset package, the run installs the artifacts of each judge capsule in its
folder of the run's copy, before the first canary card is created. The judge then finds them in its
own project store. The package folder is only read.

| Judge capsule, bound at a planted or control canary's `judge` stage | Before the first canary |
|---|---|
| A manifest named `murmur.yaml` with a `murmur.lock` beside it | `mur install --frozen` in that folder of the copy |
| A manifest named `murmur.yaml` with no `murmur.lock` | `mur install` in that folder of the copy |
| A manifest with another name, such as `capsule/agent.yaml` | Refused: `mur install` reads only a `murmur.yaml` |
| An installed capsule (`capsule:` and `version:`) or a roster folder | Nothing. These install with `mur install -g`, into your own store, which a proving run never writes |

A capsule bound at several judge stages is installed once. Each install that succeeds prints one
line to stderr:

```text
prove: mur install in the run's copy of capsules/editor-agent: done
```

When an install fails, `mur` does not start, or the manifest has another name, the run stops
before any canary, removes the temporary folder (or keeps it under `--keep`) and exits 1. Every
judge capsule is tried first, so one refusal names them all. For each one that failed it names the
artifacts the copy lacks: the list `mur` printed when it printed one, else every artifact the
manifest declares, at the version its `murmur.lock` pins or else the manifest's. Install those into
your own store with the commands it prints, then run `prove` again:

```text
nexus transit prove: mur install in the run's copy of capsules/editor-agent failed: error[E-REG-006]: could not look up murmur/tool-report: …
nexus transit prove: capsules/editor-agent/murmur.yaml is missing murmur/driver-claude-code@0.11.0, murmur/tool-report@0.9.0, murmur/tool-read@0.5.0
nexus transit prove: install them where every project finds them, then run this prove again:
  mur install -g murmur/driver-claude-code@0.11.0
  mur install -g murmur/tool-report@0.9.0
  mur install -g murmur/tool-read@0.5.0
nexus transit prove: nothing ran; /home/u/research-pkg was not written
cleaned up /tmp/nexus-prove-QM14j2
```

`mur install` takes an artifact from your own store before asking its source, so the next run's
install needs no network. With `--json`, the same lines are the `message` of one
`{"error":{"code":"failed","message"}}` document. Ctrl-C during an install prints
`nexus transit prove: interrupted while installing artifacts; nothing ran` and exits 130.

A plain preset, including an installed board's `.nexus/transit`, gets no install: its capsule
folders already hold the project stores `preset install` put there, and the copy keeps them.

#### What it prints

```text
proving research-proof  /home/u/research-pkg/preset.yaml
canaries: 8 steered, 3 planted, 1 control; live: no; repeat: 1

parameters
  board_name  research-proof  --set

handovers
  person  Requests: moves cards 2, 3, 4, 5, 7, 8 to Gather
  person  Approve: moves cards 3, 5, 6 to Publish
  script  Publish: runs its apply script on this host
  live    Edit: not run (pass --live to run) capsules/editor-agent/murmur.yaml for 4 canaries; inference process, model sonnet
  never   notify, confirm_check, preflight probes, operators and subscribers do not run
  never   workspace budgets and this machine's capacity (--max-capsules, memory, CPU) hold no canary back

canaries
  not run  control-faithful  needs --live
  met      edit-before-synthesis      card 1  ended Edit idle
  met      editor-sends-back          card 3  ended Done idle
  ...

stages: 7 of 7 exercised
  exercised      Gather  entered 6, ran 6
  ...
outcomes: 8 of 14 exercised
  exercised      Edit rejected  4  → Synthesize (return_to, back)
  not exercised  Synthesize blocked  0  stall
  ...
loops: 1 of 1 exercised
forward exits: none in this preset
caps: 1 of 1 exercised
gates: 4 of 8 exercised
  exercised      Edit requires synthesis  held 1, passed 5
  not exercised  Approve requires assessment  held 0, passed 3
  ...

judges
  Edit: not measured: needs --live (3 planted, 1 control)

cleaned up /tmp/nexus-prove-tWYCkt
```

| Section | Lists |
|---|---|
| `parameters` | A package only: each parameter, its value and where the value came from (`--set`, `default`, or what `default_from` read). With `--json`, `package.parameters` is `[{name, value, source}]`, an integer parameter's `value` is a JSON number, and a list's is one string, its items separated by spaces |
| `handovers` | What the run did in place of a person (`person`), what ran for real on this host (`script`), which capsule a judge runs and on what model (`live`; `model opus (preset)` when the judge's executor sets [`model`](preset.md#choosing-the-model-for-a-stage-or-track)), and what never runs (`never`) |
| `canaries` | Each canary: `met`, `UNMET` with one `problem:` line per problem, or `not run  needs --live` for a planted or control canary without `--live`. Under it, one `left out: <path> (<reason>)` line per file a committing steer wrote and did not commit ([what a steer's commit takes](preset.md#committing-a-steers-files)); these never make a canary unmet |
| `stages` | Every stage and track, with how many cards entered it and how many runs it had |
| `outcomes` | Every outcome of every stage and track that runs something, how often it was reported, and where it leads. A script stage has only `success` and `failed` |
| `loops` | Every exit back to an earlier stage or to the same one (`on_outcome`, `return_to`, `to_chosen`), and how often it was taken |
| `forward exits` | Every exit that skips ahead |
| `caps` | Every `max_visits` and `max_rounds`, and how often a card reached it |
| `gates` | Every `requires`, `requires_fields`, `post_conditions`, manual stage (not the last), `external_confirmation`, `deps_must_reach_terminal`, `epic_slots` and `stage_slots`, with how often it held a card and let one pass. A gate is `exercised` only when it held a card |
| `judges` | Per judge stage, with `--live`: `caught <c> of <n> planted defects (<rate>); controls: <k> cleared, <f> false alarms`, then one line per verdict (`caught`, `missed`, `inconclusive`, `cleared` or `false alarm`) with its canary, card, outcome, summary and defect, and the first lines of each file the judge attached |

Each section header reads `<n> of <m> exercised`, where `<m>` counts every row of that section in
the preset.

A canary is `UNMET` when it did not go as written:

| Problem | Cause |
|---|---|
| `no steer for <address> (run <k>)` | The card ran at an address the canary does not steer; the run ends with no report |
| `the steer at <address> was never used` | The canary steers an address the card never reached |
| `the person step at <stage> (move) was never applied` | The card never settled at that stage, so the step had nothing to act on |
| `expected <stage> <status>, ended <stage> <status>` | The card ended somewhere other than its `[canary.expect]` |
| `the deadline (<n>s) passed while it was …` | `--deadline` passed first |
| `nexus transit mv refused: …` | A person step's command refused, with its first line |

A judge's verdict counts only when the judge's capsule itself sent a report: a run with no report,
or one the deadline stopped, is `inconclusive`. The catch rate is caught ÷ (caught + missed). After
its judge runs, a planted or control card stops: its next run does not start, and the card stalls
with `nexus transit prove: the judge's verdict is measured; this canary stops here`.

| Exit | When |
|---|---|
| 0 | Every canary that ran met its expectation. Judge verdicts never change the exit code |
| 1 | The preset, its proving folder, a canary file or `--out` was refused; a canary is `UNMET`; the deadline passed; or something failed while running or cleaning up |
| 2 | A usage error: no preset, more than one, a bad `--repeat` or `--deadline`, `--repeat` without `--live`, or `--set` without `=` or with the same name twice |
| 130 | Interrupted |

### Running a board on a named target

```
nexus transit target provision <target> --board <id> --preset <name>[@<version>]|<scope>/<name>@<version>
                               [--set <name>=<value>]... [--operator]
                               [--max-cards <n>|none] [--max-tokens <n>|none] [--repo <git url | path>]
nexus transit target set       <target> --board <id> --set <name>=<value>... [--reason <text>]
nexus transit target mv        <target> <card> <stage>[.<track>] --board <id> [--yes] [--dry-run]
                               [--reason <text>]
nexus transit target retry     <target> <card> --board <id> [--yes] [--from-main | --dry-run]
                               [--reason <text>]
nexus transit target status    <target> --board <id>
nexus transit target teardown  <target> --board <id>
```

`target` makes, steers, reads and removes a board on a named target: this host (`local`) or another host
reached by a command you set up, such as `ssh`. The caller names a board id and a preset
[the target holds](#where-a-target-finds-a-preset), and needs no credential: a remote target uses its own. Each verb prints one
JSON document on stdout. The board lives in `<boards_dir>/<id>/` on the target, so these commands
take no `--project`.

| Option | Verbs | Controls |
|---|---|---|
| `<target>` | all | A target in [`targets.yaml`](#targets). `local` always exists |
| `--board <id>` | all | The board's name, and its folder under `boards_dir`: lowercase letters, digits and `-`, starting with a letter or digit, at most 63 characters |
| `<card>` | `mv`, `retry` | The card: its number or its `crd_` id |
| `<stage>[.<track>]` | `mv` | Where the card goes |
| `--preset <name>[@<version>]` | `provision` | A preset package in the target's library, by its `package.yaml` name. A path is a usage error |
| `--preset <scope>/<name>@<version>` | `provision` | A packed preset in [the target's mur store](#where-a-target-finds-a-preset). The version is required |
| `--set <name>=<value>` | `provision`, `set` | A value for one of the package's parameters, as in [`preset install`](#installing-a-preset). Repeatable; `set` needs at least one. `target` never prints a `--set` value |
| `--operator` | `provision` | Also start the board's [operator](#operators) |
| `--max-cards <n>\|none` | `provision` | How many cards the board may start ([the board cap](#the-board-cap)). `none` removes the limit; left out, the limit stays as it is |
| `--max-tokens <n>\|none` | `provision` | How many input and output tokens the board's runs may spend before no new card starts |
| `--repo <git url \| path>` | `provision` | The project the board's folder is a clone of. Provision clones it when the folder is absent or empty; see [Cloning the project](#cloning-the-project-repo) |
| `--yes` | `mv`, `retry` | Agrees to what the command removes. These verbs have no terminal to ask at |
| `--dry-run` | `mv`, `retry` | Prints the plan and changes nothing |
| `--from-main` | `retry` | Starts the stage over from the current tip of the workspace's `start_point`, as [`retry --from-main`](#acting-on-a-card) does. Refused with `--dry-run` |
| `--reason <text>` | `set`, `mv`, `retry` | Why, kept with what the verb writes to [the board's log](#the-boards-log) |

#### Targets

Targets are set in `targets.yaml` beside the machine file: `~/.nexus/transit/targets.yaml`, or the
folder of `NEXUS_TRANSIT_MACHINE_FILE` when it is set. Without the file, the only target is `local`,
with every default.

```yaml
targets:
  local:
    type: local
    boards_dir: ~/boards
    presets: ~/presets/transit
    scopes: [murmur, acme]
    programs: true
    max_capsules: auto
  build-box:
    type: command
    command: [ssh, -T, -o, BatchMode=yes, build-box, nexus]
    env: { NEXUS_TRANSIT_MACHINE_FILE: /srv/nexus/machine.sqlite }
    timeout_secs: 900
```

| Key | Target type | Default | Meaning |
|---|---|---|---|
| `type` | both | required | `local` or `command` |
| `boards_dir` | `local` | `boards` beside the machine file | Boards are built in `<boards_dir>/<id>/` |
| `presets` | `local` | where [`preset install`](#installing-a-preset) looks up a name | The folder a `--preset <name>` is looked up in. Set it when nexus comes from npm, which holds no presets |
| `scopes` | `local` | no limit | The registry scopes a board here may need. A preset that needs another is refused with `scope-refused`, and nothing is written |
| `programs` | `local` | `false` | Readiness runs `mur doctor --json --programs` |
| `max_capsules` | `local` | none | Passed to the daemon as `--max-capsules` |
| `command` | `command` | required | The command that runs nexus on the other host, as a list of words. It is run directly, never through a shell, with `transit target <verb> local --request -` added |
| `env` | `command` | none | Values added to that command's environment |
| `timeout_secs` | `command` | `900` | The command is killed after this many seconds |

A path starting with `~/` is under your home folder; another relative path is relative to the file's
folder. A target name is lowercase letters, digits, `.`, `_` and `-`. A file that does not parse, an
unknown key or a value of the wrong type refuses with `bad-target-config`, naming the key.

A `command` target runs the same verb on the other host's own `local` target, which takes its
settings from that host's `targets.yaml`:

- The board id, preset, values, limits, card, stage and reason reach it as one JSON document on its
  stdin, never as command words.
- With `set`, `mv` and `retry` the document also names who ran the command, and the board's history
  there records that name.
- The other host's nexus must have the verb too. One without it answers `usage`, naming the verbs it
  has. One that takes no stored preset answers `bad-request` to `<scope>/<name>@<version>`.
- Its environment holds only `PATH`, `HOME`, `LANG`, `LC_ALL`, `TZ` and `TMPDIR` from yours, plus
  the target's `env`. No key, token or SSH agent socket in your environment reaches it.
- Its stderr is shown on yours, and its answer is printed with `"route": "command"`.

`--request -` is that receiving side, and is not for direct use. It is refused for a `command`
target, so a request is never passed on a second time.

#### Where a target finds a preset

| `--preset` | Read on the target from | Recorded as |
|---|---|---|
| `<name>[@<version>]` | `<presets>/<name>/`, the package folder in the target's library | `{"name": "<name>", "version": "<version>"}` |
| `<scope>/<name>@<version>` | `~/.murmur/artifacts/<scope>/<name>/<version>/<name>-<version>.mur.zip`, the packed preset in the mur store of the user nexus runs as there | `{"name": "<scope>/<name>", "version": "<version>"}` |

To bring a packed preset to a target, put the file [`preset pack`](#packing-a-preset) wrote on that
host and store it there, with mur 0.18.0 or later. mur files it under the scope `local`. Give the file
with its folder, `./` for the current one:

```bash
mur install -g ./preset-triage-1.2.0.mur.zip
```

Then provision a board from it, on that host or from another one:

```bash
nexus transit target provision build-box --board app --preset local/preset-triage@1.2.0
```

- For a `command` target the store is the other host's, never the caller's.
- The board's folder is never searched, so a repository cloned with `--repo` cannot supply the preset.
- The archive passes [every check of `preset install`](#installing-a-packed-preset), the `mur` and nexus it
  needs included, before any value is filled.
- The board keeps the recorded name: the two forms name different presets, and `provision` of a board
  that holds the other one refuses with `board-exists`.
- `target set` installs the same stored preset again, so keep the archive in the store.

#### What provision does

1. Refuses an id that was torn down (`board-archived`), or one that exists with another preset,
   version or `--set` value (`board-exists`; the message names what differs, never a value). When
   only `--set` values differ, the message gives the [`target set`](#changing-a-setting) command that
   changes them.
2. Refuses with `preset`, with nothing cloned, made or started, when:
    - the preset is not in the target's library or store, or cannot be read;
    - a stored preset fails [a check](#installing-a-packed-preset);
    - the target's `mur` or nexus is lower than [the package needs](preset.md#the-versions-a-package-needs).
3. Creates `<boards_dir>/<id>/`, or with `--repo` [clones the project](#cloning-the-project-repo)
   into it, and installs the preset package into it, as `preset install` does, without asking. A
   required value with no default and no `--set` refuses with `preset`, and the folder is removed
   (left empty when it was an empty folder before).
4. Hands over each registry scope the preset's capsules need that mur's allow list
   (`mur config scopes`) does not name, each artifact install that failed, and each
   [credential](preset.md#credentials) the package declares that is set neither in mur's global
   config nor in the environment. `provision` takes no `--credential`: each credential is read
   from [the variable an earlier install recorded, else the package's `default`](#which-variable-each-credential-is-read-from).
5. Creates the board, and writes [the board cap](#the-board-cap).
6. Runs `mur doctor --json` for each capsule the preset binds, and hands over each failed check.
7. When the preset names a [`host_check`](#checking-the-host-host_check), runs it on the target. A
   check that does not pass is handed over, and no daemon is started.
8. Starts `nexus transit daemon` in [a systemd unit of its own](#whether-the-daemon-outlives-provision),
   or in the background where the host has none, logging to `.nexus/transit/board/daemon.log`,
   unless a daemon already drives the board. When the preset names a `start_command`, the daemon
   gets [the environment that command builds](#starting-the-daemon-the-boards-own-way). Provision
   then checks that the daemon [took the board and stays up](#whether-the-daemon-outlives-provision).
9. With `--operator`, writes the operator with [`operator init`](#operators). Once
   `credentials.NEXUS_TRANSIT_TOOL_KEY` is in mur's global config, it starts `nexus transit serve`
   (logging to `.nexus/transit/board/serve.log`), installs and launches the operator capsule in the
   board's work folder (the one `operator init` names, where the cards' clones live), and
   subscribes it for escalations. Until then it hands over the command that stores the credential.

A failed readiness check, a missing scope or a missing credential never fails the board. The board
is built, its daemon runs, and the item is listed under `handOver` with `"state": "needs-person"`.
A failed [`host_check`](#checking-the-host-host_check) builds the board too, but holds its daemon
back until the check passes. Provision
never changes mur's config and never runs a login. Run each command on the host its `runOn` names,
then run the same `provision` again to carry on.

Running `provision` again with the same id, preset and values prints `"changes": []` and
`"retried": []` when there is nothing to do, and writes no file. It refuses with `preset` first when the
target still holds the board's package version, in its library or its store, and the target's `mur` or
nexus is lower than that package needs. When the target no longer holds the preset, `provision` still runs.
It then:

1. applies a new `--max-cards` or `--max-tokens`;
2. checks scopes again;
3. [runs again each artifact install that failed](#running-a-failed-install-again) the last time;
4. checks credentials and readiness again;
5. runs the preset's `host_check`, when it names one;
6. restarts a daemon that stopped;
7. adds `--operator`.

A preset with a `host_check` runs it on every `provision`, so `changes` always holds its
`ran the host check` line.

#### Changing a setting: `target set` { #changing-a-setting }

`target set` changes values of the board's preset parameters in place. The cards, their history and
deliverables, the cap and the preset's version stay as they are:

```bash
nexus transit target set build-box --board app --set transport=set2-http --reason "set1 is retired"
```

What it does:

1. Installs the board's own preset version again from [where the target found it](#where-a-target-finds-a-preset),
   with the named values changed and every other value kept. It refuses with `preset`, and writes nothing, when:
    - the package does not take a value;
    - the library holds another version of the package;
    - a stored preset's archive is gone from the store, or fails a check.
2. Records the change in the board's log, as you, such as
   `changed the setting transport with nexus transit target set`.
3. When step 1 changed a value or a file, runs the artifact install of each capsule the preset
   binds.
4. Goes on as a [repeat `provision`](#what-provision-does): scopes, credentials, readiness,
   `host_check`, and starting a daemon that stopped.

A later `provision` takes the new values as the board's own. `set` with the values the board already
has changes no file and adds no line to the log.

`changes` starts with what `set` changed:

| Line | When |
|---|---|
| `changed the setting <name>`, or `changed the settings <name>, <name>` | The value differs from the installed one |
| `updated the provision record for <name>` | The board's files already had the value, as after a `preset install` by hand, and the record `provision` compares with did not |
| `updated <files> in <folder>` | Files of the preset were written, refreshed or removed |
| `pinned the artifacts of <capsule> (<install command>)` | An artifact install finished |

A running daemon is never stopped. When the change takes effect depends on where the setting is
written:

| The setting is in | It takes effect |
|---|---|
| `preset.yaml` | On the daemon's next pass, for every run it starts from then on |
| A script or another file a run reads | The next time a run reads the file |
| Only a briefing template | When a daemon starts again. `handOver` holds a `restart` item |
| A file you edited | Once you merge the new copy beside it, `<file>.new`. `handOver` holds a `file-kept` item |
| What the board's [`start_command`](#starting-the-daemon-the-boards-own-way) puts in the daemon's environment | When the daemon starts again: a running daemon keeps the environment it started with. Stop it when no card is running, then run `provision` again |

#### Moving and retrying a card: `target mv`, `target retry` { #moving-and-retrying-a-card-on-a-target }

`target mv` and `target retry` run the board's own [`mv` and `retry`](#acting-on-a-card) on the
target:

```bash
nexus transit target mv build-box 1 Plan --board app
nexus transit target retry build-box 1 --board app --dry-run
```

- **Who acted:** the board's history names you, as `<user> via nexus transit target mv`.
- **Refusals:** what the board's command refuses is refused in the same words, with exit 1.
- **Removing work:** a `mv` or `retry` that removes something needs `--yes`. `--dry-run` shows what
  it would remove.
- **`reverse` scripts:** a backward `mv` over a stage that sets `reverse_unattended: false` is
  refused even with `--yes`. Run it at a terminal on the target.

The document's `card` holds the result:

| Key | Value |
|---|---|
| `id`, `number` | The card |
| `stage`, `status` | Where the card is when the command ends |
| `outcome` | `done`; `nothing` when there was nothing to do; `dry-run` with `--dry-run` |
| `by` | Who the board's history names |
| `lines` | What the board's command printed on stdout, one entry per line |
| `warnings` | What it printed on stderr, one entry per line |

`changes` holds `moved card <n> to <stage>` or `retried card <n> in <stage>` when `outcome` is
`done`, else nothing.

#### Running a failed install again

A repeat `provision`, or a `set`, runs the install again for each capsule whose install command failed
the last time it ran, in preset order, such as one refused with `E-REG-006` for an anonymous
registry request. A capsule whose install finished is installed again only when `set`
[changes a setting](#changing-a-setting). Each failed install it runs again is listed under `retried`:

| The install | `changes` | `retried` entry | `handOver` |
|---|---|---|---|
| Finishes | `pinned the artifacts of <capsule> (<install command>) on retry` | `"result": "done"` | Nothing for it; the board is `ready` once nothing else is handed over |
| Fails again | Nothing | `"result": "failed"`, with the [error line](#install-error-line) in `detail` | The same `install` item as the first run, or the `scope` item when mur refused a scope (`E-REG-018`) |

Two kinds of capsule are not tried again this way:

- A capsule no install command can run for, such as a manifest not named `murmur.yaml`. Its
  `install` item, with `command: null`, is listed again on every run.
- A capsule whose install finished but which `mur doctor` refuses. Its doctor checks are listed as
  `readiness` items, with mur's fix.

#### Cloning the project: `--repo`

`--repo` takes the project the board works on:

| Form | Example |
|---|---|
| A git url: `https`, `http`, `ssh`, `git` or `file` | `https://github.com/acme/app.git`, `file:///srv/git/app.git` |
| An scp-like address | `git@github.com:acme/app.git` |
| An absolute path, or a path under the target's home | `/srv/git/app.git`, `~/src/app` |

What provision does depends on what `<boards_dir>/<id>/` holds:

| The board's folder | What provision does |
|---|---|
| Absent or empty | Runs `git clone` with the target host's own git credentials. `changes` starts with `cloned <repo> into <folder>` |
| A clone whose `origin` is the same project | Uses it as it is, and changes none of its files |
| A clone of another project, a clone with no `origin`, or anything else | Refuses with `other-project`, naming the folder, what it holds and `--repo`. Nothing is written |

Two values name the same project when they differ only in scheme, user, the case of the host, or a
trailing `/` or `.git`: `git@github.com:acme/app.git` and `https://github.com/acme/app` are one
project. A `file://` url and a path name the same project when they lead to the same folder.

A clone that fails writes nothing and leaves the board's folder as it was: absent, or empty. Provision exits 0 with
`"state": "needs-person"` and one `clone` item under `handOver`. Its `why` is git's first line starting `fatal:` or `error:`, with
any user and password in a url shown as `***`, or `git exited <n> and printed no error line` when git
printed none. Its `command` is the `git clone` command to run on the target. Clone it there, then run the same `provision` again.

A url holding a password is refused, and so are an empty value, a relative path, a value starting
with `-`, a `<transport>::` address, another url scheme, a control character, and anything longer
than 4096 characters. From the command line each is a usage error.

The folder's check runs on every `provision` that gives `--repo`. `status` and `teardown` print the
`repo` the board was first provisioned with.

#### Starting the daemon the board's own way

A preset can name the board's own start in [`start_command`](preset.md#top-level-keys), such as
`bash .nexus/transit/scripts/board.sh start`. Each time provision starts the daemon, it first runs that
command in the board's folder, so the daemon gets every variable the board's own start sets, such
as `RUSTUP_HOME` and `CARGO_HOME`:

1. The command runs with `/bin/sh -c`, with a stand-in `nexus` first on `PATH`. Its output is
   appended to `.nexus/transit/board/daemon.log`.
2. When the command runs `nexus transit daemon` for this board, the stand-in takes the environment
   at that point.
3. Provision starts the real daemon with that environment. The command's own `--interval` and
   `--max-capsules` are not used: the target's `max_capsules` applies.

`changes` gains `the daemon has the environment of the board's start command, which sets <names>`
before the `started the daemon (pid <n>)` line. The same names are in `daemon.env`, which `provision` and
`status` print. A value is never printed or stored.

The command must start the daemon through the `nexus` found on `PATH`, within 1 hour. On a `command`
target, the target's own [`timeout_secs`](#targets), 900 by default, can end provision earlier: raise
it when the first start compiles a large project.

No daemon starts when the command:

- exits with an error
- runs past 1 hour
- finishes without starting the daemon
- starts a daemon for another folder

`handOver` then holds a `daemon` item with code `start-command`, naming what went wrong, and
`cd <folder> && <start_command>` as its `command`.

The command runs only when provision starts a daemon. While the daemon it started runs, provision
does not run it again.

#### Checking the host: `host_check`

A preset can name one [`host_check`](preset.md#host_check): a read-only shell line that says
whether the host can do the board's work. Provision runs it on the target after the install steps:

- in the board's folder, with `/bin/sh -c` and its input from `/dev/null`;
- with the board's environment, as `hostCheck.env` names it:

  | `env` | When | The environment |
  |---|---|---|
  | `start-command` | Provision starts the daemon, and the preset names a [`start_command`](#starting-the-daemon-the-boards-own-way) | The one that command built |
  | `target` | Provision starts the daemon, and the preset names no `start_command`; or a daemon already runs and its environment cannot be read | The target's own |
  | `daemon` | A daemon already drives the board | That daemon's own, from `/proc/<pid>/environ` |

- in a process group of its own, ended at the check's `timeout_secs`.

What provision does next:

| The check | `changes` | `handOver` | The daemon |
|---|---|---|---|
| Exits 0 | `ran the host check: passed` | Nothing | Started, as without a check |
| Exits non-zero, or is killed | `ran the host check: exited <n>` or `killed by <SIGNAL>` | A `host-check` item, code `host-check` | Not started |
| Runs past `timeout_secs` | `ran the host check: ran past <s> s` | A `host-check` item, code `host-check-timeout` | Not started. Every process the check started is ended |
| Is not run, because the `start_command` failed | Nothing | Only the `start-command` item | Not started |

A daemon that already drives the board is never stopped for a check: the check runs with its
environment, and a `host-check` item says `the daemon (pid <n>) still runs`.

The item's `why` names what the check did, its last output line, whether the daemon started, and
the log holding the check's whole output. Its `command` is `cd <folder> && <command>`. Fix what the
check names on the host `runOn` names, then run the same `provision` again: it runs the check again,
and starts the daemon once the check passes.

```json
{
  "kind": "host-check",
  "code": "host-check",
  "subject": null,
  "why": "the preset's host check exited 1 on build-1: missing: apt-get install libseccomp-dev; the daemon was not started; fix what it names, then run provision again (its whole output is in /srv/boards/b1/.nexus/transit/board/host-check/output.log on build-1)",
  "command": "cd /srv/boards/b1 && pkg-config --exists libseccomp || { echo 'missing: apt-get install libseccomp-dev'; exit 1; }",
  "runOn": "build-1"
}
```

The document's `hostCheck` holds the result:

| Key | Value |
|---|---|
| `command`, `timeoutSecs` | The check as the preset names it |
| `at`, `durationMs` | When it ran, in ms since the epoch, and how long it took |
| `verdict` | `passed`, `failed`, `timed-out` or `not-run` |
| `exitCode`, `signal` | How the check's shell ended; `null` when it did not run |
| `env` | `start-command`, `daemon` or `target`, from the table above; `null` when it did not run |
| `output` | The check's last 40 non-blank lines of stdout and stderr, in the order written, each cut to 500 characters |
| `truncated` | `true` when earlier lines were left out of `output` |
| `why` | `exited <n>`, `was killed by <SIGNAL>`, `ran past its limit of <s> s and was stopped`, or why it did not run; `null` when it passed |
| `log` | `.nexus/transit/board/host-check/output.log` in the board's folder on the target: the whole output of the last run, readable only by its owner |

In `output`, `command` and the item, `--set` values show as `<the --set value>`, the values of the
preset's credential variables as `<the value of VARIABLE>`, and the user and password in a URL as
`***`, as in `https://***@example.com/repo`. The log on
the target keeps the output as the check wrote it.

`status` prints the last result and never runs the check. A preset with no `host_check` gives
`"hostCheck": null` from every verb. On a `command` target, the check runs on the far host and its
lines come back in the document.

#### Whether the daemon outlives provision

On Linux, provision starts the daemon in a systemd user unit of its own, `nexus-transit-<id>`, in the
board's folder, with its output going to `.nexus/transit/board/daemon.log`.

| | |
|---|---|
| What it needs | systemd 250 or later, and a systemd user manager that outlives a logout: `loginctl enable-linger`, once per user on that host |
| What it gives | The daemon keeps running when the login or service that ran provision ends. Its capsules' memory is [measured](../concepts/transit.md#how-a-run-is-measured), so [`capacity`](#what-capacity-prints) counts their runs, and a run killed at its `auto` limit [teaches the board a higher one](#memory-limits-the-board-learns) |

Provision gives the daemon its variables through a file in `$XDG_RUNTIME_DIR` that only that user can
read, and deletes it once the daemon has started, so
`systemctl --user show nexus-transit-<id>.service` prints none of their values. The daemon is started
without these variables, and `changes` names each one:

- A variable whose name starts with a digit, or holds anything but letters, digits and `_`.
- A variable whose value holds a Unicode noncharacter, such as U+FFFF.

Do not restart the daemon with `systemctl --user restart`: it stops the daemon and does not start it
again, because the file is gone. Stop the daemon when no card is running (`kill <pid>`) and run
`provision` again.

Where a Linux host cannot run the unit, provision starts the daemon in a session and process group
of its own instead, with no terminal, and `handOver` holds a `no-own-unit` item. A capsule run that
stays in that daemon's control group is not measured, and its limits are not learned; a run that `mur`
gives [a scope of its own](../concepts/transit.md#how-a-run-is-measured) still is. The item's `why` gives
the reason:

| Reason | `command` |
|---|---|
| The host has no `systemctl`, `loginctl` or `systemd-run` | `null` |
| No systemd user manager answers | `loginctl enable-linger` |
| The user's systemd user manager ends at logout | `loginctl enable-linger` |
| A unit of that name already runs for another folder | `systemctl --user status nexus-transit-<id>.service` |
| Provision could not write the daemon's variables to a private file in `$XDG_RUNTIME_DIR` | `null` |
| systemd did not start the unit, as on a host with systemd 249 or earlier; `why` quotes its error | `null` |

Nexus never turns lingering on itself. Once the reason is dealt with, stop the daemon when no card is
running (`kill <pid>`) and run `provision` again. `status`, `mv` and `retry` repeat the item until
another daemon runs the board.

On macOS and Windows the daemon always starts in a session of its own, and there is no item.

Provision reports the daemon as running only once it has checked twice:

1. It waits up to 10 s for the daemon to take the board, and stops waiting as soon as the daemon
   exits.
2. Once the daemon has taken the board, it waits 2 s and looks again.

A daemon that exited before step 1 ended, or was gone at step 2, gives `"daemon": {"running": false, …}`,
`"state": "needs-person"` and a `daemon-exited` item under `handOver`. Its `why` ends with the last
line the daemon wrote to its log, such as
`the daemon (pid 51234) exited before it took the board: <last line>; what it said is in <log>`.

On Linux, every verb also reads the running daemon's control group and
prints it as `daemon.group`:

| Key | Value |
|---|---|
| `path` | The daemon's control group, from `/proc/<pid>/cgroup` |
| `unit` | The innermost systemd unit in `path` that ends in `.service` or `.scope`, or `null` |
| `shared` | `true` while the daemon is still in the control group of the `provision` that started it |
| `command` | When `shared`: the line that stops the daemon and starts it again under a systemd user unit of its own, `nexus-transit-<id>`. Otherwise `null` |

`daemon.group` is `null` when no daemon runs, and always `null` on macOS and Windows.

A daemon in its own unit has `"shared": false`. What a shared group means depends on its unit:

| Provision ran in | `unit` | What happens to the daemon | Hand-over |
|---|---|---|---|
| A systemd service, such as a `systemd-run` job or a unit of yours | `<name>.service` | systemd stops it when that service ends | A `shared-group` item beside the `no-own-unit` one |
| An ssh login, a terminal window or tmux | `session-<n>.scope`, `app-….scope`, `tmux-spawn-….scope` | It keeps running when that session ends, unless logind's `KillUserProcesses=yes` is set | The `no-own-unit` item, on Linux |

For a daemon that already runs in a shared group, `daemon.group.command` is the line that moves it
into a unit of its own. The `shared-group` item's `subject` is the shared unit, and its `command` is the
same line:

```
kill <pid> 2>/dev/null; while kill -0 <pid> 2>/dev/null; do sleep 1; done; systemd-run --user --unit=nexus-transit-<id> --collect --working-directory=<folder> -E PATH -E NEXUS_TRANSIT_MACHINE_FILE -- <daemon command>
```

- Run it from a terminal on the host `runOn` names, with the same `NEXUS_TRANSIT_MACHINE_FILE` (when
  you use one) as provision had. `-E` copies each named variable from that shell into the unit, where
  `systemctl --user show` prints it.
- `-E NEXUS_TRANSIT_MACHINE_FILE` is there only when provision's environment set it.
- For a board whose capsules sign in with a [setup token](#claude-code-with-a-setup-token), do not add
  the token to the line. With lingering on, stop the daemon when no card is running (`kill <pid>`) and
  run `provision` again, which keeps the token out of the unit.
- `<daemon command>` is `/bin/sh -c '<start_command>'` when the preset names a
  [`start_command`](#starting-the-daemon-the-boards-own-way), else the `nexus transit daemon` line
  provision starts.
- Run it when no card is running. It needs a systemd user manager, and to keep the unit running after
  you log out, `loginctl enable-linger`.

Once the daemon runs under its own unit, `status` shows `"shared": false` and drops both items. While
no daemon runs, `status` keeps listing the items the last `provision` found.

#### The board cap

`--max-cards` and `--max-tokens` set the board's cap. Once the board has started that many cards, or
its runs have spent that many input and output tokens as [`cost`](#what-runs-cost) adds them up, a
card that has never started waits for a person instead of starting:

- It gets one `card-capped` item, which [`needs`](#what-needs-you) lists with
  `nexus transit resolve <n>`. The tick prints
  `capped     card <n> at <stage>: the board's cap of <max> cards is reached (<used> used)`.
- `resolve` lets that card start, and the cap never holds it again.
- Raising a limit with `provision` resolves each held card that now fits, with the note
  `cap raised to <n> cards` (or `tokens`).
- A card that has started is never held, even when it goes back to an earlier stage.

The cap is kept in `.nexus/transit/board/cap.json` on that host, and every driver (`tick`, `run`,
`daemon`) reads it.

#### What teardown does

1. Stops the operator: unsubscribes it, then stops its capsule and `serve`.
2. Stops each running card with [`stop`](#acting-on-a-card).
3. Stops the daemon and waits up to 60 s for it to end. When it is still running, nothing is
   archived: `handOver` holds `kill <pid>`, and teardown carries on when run again.
4. When the daemon ran in [its own unit](#whether-the-daemon-outlives-provision), waits up to 10 s for
   the unit to end, then stops it. When the unit is still running after that, nothing is archived:
   `handOver` holds `systemctl --user stop nexus-transit-<id>.service`, and teardown carries on when
   run again.
5. Archives every card with [`archive`](#what-archive-does-to-the-cards-workspace), which releases
   its workspace.
6. Writes `torn down by nexus transit target teardown` to the [board's log](#the-boards-log).

The board's files stay on disk, and its id cannot be provisioned again. Teardown can run twice: the
second prints `"changes": []`. `status` of a torn-down board prints `"state": "archived"`.

#### What each verb prints

Each verb prints one JSON object, with these keys in this order:

| Key | Value |
|---|---|
| `schema` | `1` |
| `verb`, `target`, `board` | As asked |
| `route` | `local`, or `command` when the verb ran through a `command` target |
| `boardId` | The board's `brd_` id |
| `project` | The board's folder on the target |
| `repo` | The project the folder is a clone of, as `--repo` gave it, or `null` |
| `host` | The target host's name |
| `state` | `ready`, `needs-person` (when `handOver` is not empty) or `archived`. It does not count what `needsYou` lists, so it stays `ready` with a stalled card or an `unready` stage |
| `preset` | `{name, version}`. `name` is `<scope>/<name>` for [a stored preset](#where-a-target-finds-a-preset) |
| `parameters` | `[{name, source}]`, where each value came from: `set`, `recorded`, `default-from` or `default`. When this board's first provision cloned the repository, a `recorded` entry also has `value`, the value committed there: `{"name":"transport","source":"recorded","value":"set2-http"}`. The user name and password of a URL in it are hidden. A `path`, a value from any other source and a value recorded in a folder that was already there have no `value` |
| `changes` | What this run did, in order; `[]` when nothing |
| `retried` | `provision` and `set`: each install a repeat run [ran again](#running-a-failed-install-again), in preset order, as `{step, subject, what, result, detail}`: `step` is `install`, `subject` the capsule, `what` the install command, `result` `done` or `failed`, and `detail` the [error line](#install-error-line) when it failed, else `null`. `[]` on a first provision and for every other verb |
| `card` | `mv` and `retry`: [the card and what the board's command said](#moving-and-retrying-a-card-on-a-target), as `{id, number, stage, status, outcome, by, lines, warnings}`. Otherwise `null` |
| `daemon` | `{running, pid, env, group}`. `env` lists the names of the variables the preset's `start_command` set for the running daemon (`[]` without one), or `null` when provision did not start the daemon that runs. `group` is the daemon's [control group](#whether-the-daemon-outlives-provision), or `null` |
| `operator` | `{requested, state, running, name, door}`; `state` is `not-requested`, `waiting-for-person`, `running`, `failed` or `stopped` |
| `cap` | `{maxCards, maxTokens, cardsStarted, tokensUsed, held}` |
| `readiness` | `provision` and `set`: `{checked, verdict, failed, warnings, cgroup}`, each check `{capsule, code, block, subject, message, fix}` in mur's words. Otherwise `null` |
| `hostCheck` | `provision` and `set`: the result of the preset's [`host_check`](#checking-the-host-host_check). `status`, `mv` and `retry`: the last one. `null` from `teardown`, and when the preset names none |
| `handOver` | What a person must do: `[{kind, code, subject, why, command, runOn}]` |
| `stages` | `status`: `[{stage, cards, idle, running, awaiting, stalled}]` in preset order, archived cards left out. Otherwise `null` |
| `needsYou` | `status`: the `needsYou` of [`status --json`](#status-json), [`unready`](#stages-that-cannot-start) stages included. Otherwise `null` |
| `spend` | `status`: `{inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, runs, sessions, counted, notCounted}`, as [`cost`](#what-runs-cost) adds them up. Otherwise `null` |
| `lastProvision` | `status`: `{at, readiness, handOver}` as the last `provision` or `set` found them. Otherwise `null` |

| `handOver` kind | What is missing | `command` |
|---|---|---|
| `scope` | A registry scope mur's allow list does not name | `mur config set -g registry.scopes.allow <the scopes allowed now, plus the missing ones>` |
| `credential` | The operator's `NEXUS_TRANSIT_TOOL_KEY` | `mur config set -g credentials.NEXUS_TRANSIT_TOOL_KEY "$(cat <key file>)"` |
| `credential` | A credential the preset package declares | The `mur config set -g credentials.<VARIABLE> …` line [`preset install`](#installing-a-preset) prints for it, with any `--set` value shown as `<the --set value>` |
| `readiness` | A check `mur doctor --json` failed | mur's fix, or `null` when mur gives none |
| `install` | An artifact install that failed; its `why` holds the [error line](#install-error-line) | The install command, in the capsule's folder |
| `install` (code `file-kept`) | A changed setting is written in a file a person edited. The file was kept, and the new copy is beside it as `<file>.new`. Merge the two, remove the `.new` copy, then run `provision` again | `diff <file> <file>.new` |
| `install` (code `file-blocked`) | A changed setting is written in a file that could not be placed; its `why` names what is in the way | `null` |
| `daemon` | The daemon did not take the board within 10 s, or did not stop within 60 s, or its unit did not stop | `nexus transit daemon --project <dir>`, `kill <pid>`, or `systemctl --user stop nexus-transit-<id>.service` |
| `daemon` (code `daemon-exited`) | The daemon provision started [exited](#whether-the-daemon-outlives-provision) before it took the board, or 2 s after | `nexus transit daemon --project <dir>` |
| `daemon` (code `shared-group`) | The daemon is in the control group of the [systemd service that ran provision](#whether-the-daemon-outlives-provision), and stops when it ends | The `systemd-run --user` line of `daemon.group.command` |
| `daemon` (code `no-own-unit`) | The daemon runs, but [not in a systemd unit of its own](#whether-the-daemon-outlives-provision): a capsule run that shares its control group is not measured, and its limits are not learned. `subject` is its pid | `loginctl enable-linger`, `systemctl --user status nexus-transit-<id>.service` or `null`, by reason |
| `daemon` (code `start-command`) | The preset's `start_command` did not reach `nexus transit daemon` for this board | `cd <folder> && <start_command>` |
| `daemon` (code `restart`) | The running daemon still briefs capsules with a template's text from before a [changed setting](#changing-a-setting). Stop it when no card is running, then run `provision` or `set` again, which starts another | `kill <pid>` |
| `clone` | `git clone` of `--repo` failed | `git clone -- <repo> <folder>` |
| `host-check` (code `host-check`) | The preset's [`host_check`](#checking-the-host-host_check) exited non-zero or was killed | `cd <folder> && <command>` |
| `host-check` (code `host-check-timeout`) | The preset's `host_check` ran past its `timeout_secs` | `cd <folder> && <command>` |

| Exit | When |
|---|---|
| 0 | The verb did its work, including when it hands steps to a person |
| 1 | Refused or failed: stdout holds `{"error":{"code":…,"message":…}}`, and stderr the message |
| 2 | A usage error: the same document, with code `usage` |

| `code` | When |
|---|---|
| `usage` | An unknown verb or flag, a missing target, `--board`, `--preset`, card or stage, `set` without `--set`, `--dry-run` with `--from-main`, a bad board id, a path or a stored reference without a version as `--preset`, a limit that is not a positive whole number or `none`, or a `--repo` that is [refused](#cloning-the-project-repo) |
| `unknown-target` | No target of that name; the message lists the targets |
| `bad-target-config` | `targets.yaml` does not parse, or a key in it is unknown or of the wrong type |
| `bad-request` | The request on stdin is not one the verb takes, or `--request` was given for a `command` target |
| `board-exists` | `provision`: the id exists with another preset, version or `--set` value. [`target set`](#changing-a-setting) changes a value |
| `board-archived` | `provision`, `set`, `mv` or `retry` of an id that was torn down |
| `scope-refused` | The preset, or the preset with the values `set` was given, needs a registry scope the target's `scopes` does not list |
| `preset` | The preset is not in the target's library or store, could not be read or installed, fails [a check](#installing-a-packed-preset), refuses a `--set` value, or needs a [later `mur` or nexus](preset.md#the-versions-a-package-needs) than the target has |
| `other-project` | With `--repo`: the board's folder holds another project, a clone with no `origin`, or no git clone |
| `no-board` | Any verb but `provision` on an id that was never provisioned |
| `no-card` | `mv` or `retry` of a card the board does not have |
| `moved-out` | `set`, `mv` or `retry` on a board that was moved out with [`board backup --move`](#backing-up-and-moving-a-board) |
| `route-failed` | A `command` target printed no JSON document, could not start, or ran past `timeout_secs` |
| `failed` | Anything else, including what the board's `mv` or `retry` refuses with no code of its own |

##### An install's error line { #install-error-line }

An `install` item's `why` names the capsule, the command that failed and what it printed:

| The command | `why` |
|---|---|
| Printed an error line | `pinning the artifacts of <capsule>: <command> failed: <error line>` |
| Printed no error line | `pinning the artifacts of <capsule>: <command> exited <n> and printed no error line` |
| Did not start | `pinning the artifacts of <capsule>: <command> did not start: <reason>` |

The error line is the first `error[<code>]: …` line mur printed, on stderr and then stdout. Without
one, it is the first line starting `error:` or `fatal:`. A summary or `hint:` line printed after it is
never shown, and a line longer than 500 characters is cut short with `…`. The item's `code` is the
code in that line, else the first code anywhere in the command's output. `preset install`'s `failed`
line and a failed `retried` entry's `detail` carry the same error line, or `it exited <n> and printed
no error line`, or `it did not start: <reason>`.

### Looking at cards

| Command | What it does |
|---|---|
| `status [--json]` | [What needs you](#what-needs-you), as `needs` prints it; the idle cards whose dependencies hold them, under `waiting on dependencies`, each as `#<n> "<title>" (<stage>): dependencies: …` ([Waiting for dependencies](preset.md#waiting-for-dependencies)); the cards the [touch lock](preset.md#holding-back-cards-that-change-the-same-files) holds, under `waiting on locks`, each as `#<n> "<title>" (<stage>): touch-lock: …`, or `#<n> "<title>" (<stage>, to enter <next stage>): touch-lock: …` for a finished card waiting to move on; the cards waiting on capacity, under `waiting on capacity`, each as `#<n> "<title>" (<stage>): capacity: …`; the cards a script stage sent back, under [`sent back by a script`](#cards-sent-back-by-a-script); the cards in each [merge queue](preset.md#merge-queue), under `merge queue`, each as `<stage>  <position>  card <n>  <state>: <why>`; the cards running |
| `needs [--json]` | Everything that waits on a person, each with the commands that move it on. Writes nothing. See [below](#what-needs-you) |
| `capacity [--json]` | What the host can carry, what Transit holds of it, and what each stage's runs reached of their limits. Reads only. See [below](#what-capacity-prints) |
| `ls [--stage <name>] [--all] [--json]` | One line per card: number, stage, status, title. The status includes `held` for a card a [merge queue](preset.md#merge-queue-trunk) holds because its target fails its own check |
| `show <card> [--at <commit>] [--json]` | Everything about one card: its run, with its launch time and how long it ran or has been running, then its fields, dependencies, deliverables, last report and recent events. A git workspace's line names the commit it started from: `· base <commit> from <start_point> in <checkout>`, or `fetched from <url>` with [`fetch: true` or `every_run`](preset.md#starting-each-clone-from-origin) and for a clone made from the card's branch on origin with [`push: stage`](preset.md#keeping-each-cards-work-on-origin). On a board whose exits set `max_rounds`, a `rounds` line under `stage` gives each capped exit's count, such as `rounds   Review rejected: 2 of 3` ([Capping a judge's loop](preset.md#capping-a-judges-loop)). A card a run's deliverable sent to its stage with [`to_chosen`](preset.md#letting-a-run-choose-the-next-track) gets a `chosen` line under `stage`, after any `rounds` line: `chosen   Build.standard by plan "plan.md" · from Triage · <time>`, or `by deliverable <id> (removed)` once that deliverable no longer exists. A card resolved but still stalled gets a `resolved` line naming the commands that move it on. A stalled card lists the commands [`needs`](#what-needs-you) offers it, each as a `$` line with what it keeps and drops under it, then a `not offered:` line for each move `needs` leaves out. A running card whose title, epic, fields or dependencies changed since its run started gets a `changed while running` line. A card that [declares paths](#declaring-the-files-a-card-changes) gets a `touches` line under `id`, ending ` · holds the touch lock` while it holds the lock |
| `deliverables <card> [--kind <kind>] [--all] [--json]` | The files each stage attached, with their full paths, each numbered within its kind (`v1`, `v2`, …) with the hash and commit recorded when it was attached. `--all` adds the earlier versions. A card with a workspace gets a first line saying whether that workspace is there or was released, and by which stage ([the workspace line](#whether-a-cards-workspace-was-released)). See [below](#earlier-versions-of-a-deliverable) |
| `deliverables <card> --show <kind> [--at <n>]` | Prints one version of a deliverable exactly as it was attached: the newest current one, or version `<n>` from `--all`. See [below](#earlier-versions-of-a-deliverable) |
| `why <card> [--json]` | The one reason the card is not moving: finished, needs a person, running, held by a capsule that is not ready on a host, waiting on a person, or an admission wait. See [below](#why-a-card-is-not-moving) |
| `logs <card> [-f] [--json]` | The card's events, oldest first. `-f` follows them. `--json` prints each stored event whole, one JSON object per line |
| `cost [<card>] [--by <stage,track,model>] [--preset <file>] [--json]` | What runs spent per stage and track, or grouped by stage, track and model, for one card or the whole board: tokens with their basis, capsule time and wall time, script runs included, with the average and the last run of each, then the time cards waited at each stage. See [below](#what-runs-cost) |
| `shell <card>` | A shell in the card's workspace |
| `history [<card>] [--json]` | How the board, or a card, changed. Each change names its author: `<user> via nexus transit <command>`, or `<tick\|run\|daemon> dmn_<id> pid <pid>` for a driver |
| `log [--card <card>] [--actor <text>] [--limit <n>] [--at <commit>] [-f] [--json]` | How the board was operated: every event, from every card and the board itself, with who acted and why. See [below](#the-boards-log) |

`--json` on `status`, `needs`, `capacity`, `ls`, `show`, `deliverables`, `history`, `cost`, `why` and `subscribers` prints one JSON document
instead of the text, for a script or a capsule to read. See
[Reading the board as JSON](#reading-the-board-as-json).

#### What needs you

`nexus transit needs` lists every place on the board where only a person moves a card on, and every
stage whose [capsule cannot start](#stages-that-cannot-start), oldest first. `status` opens with the same list, and the board tool's [`needs` verb](#verbs) answers it to a capsule. Each item is a header
line, one line saying why it waits, and one `$` line per command that moves it on, in the order to
consider them. Under each command of a card item, a line says what that command keeps and what it
drops:

```console
$ nexus transit needs
needs you
card 3  Build  stalled  since 2026-11-15 21:36 UTC  Broken
    the build host is down
    $ nexus transit retry 3
      keeps everything if Build's session can be continued; else drops this visit's commits and deliverables at Build and starts a new conversation. Preview: nexus transit retry 3 --dry-run
    $ nexus transit mv 3 Approve
      drops nothing: keeps every commit, deliverable and Build's conversation; Approve runs next
    $ nexus transit park 3
      drops nothing: keeps every commit, deliverable and conversation; nothing runs the card until nexus transit retry 3
card 2  Ship  confirm  since 2026-11-15 21:36 UTC  Being shipped
    waits for a "shipped" event; no confirmation_timeout
    $ nexus transit event shipped --card 2
      drops nothing: records shipped on the card
    $ nexus transit mv 2 Done
      drops nothing: keeps every commit, deliverable and Ship's conversation; Done runs next
card 1  Approve  protected  since 2026-11-15 21:36 UTC  Ready for approval
    "Approve" runs nothing and moves on by hand; only a person moves it on: "Approve" is protected in the grant of operator ops
    $ nexus transit mv 1 Ship
      drops nothing: keeps every commit, deliverable and Approve's conversation; Ship runs next
```

With nothing waiting it prints the single line `nothing needs you`. Run the commands from the
board's project folder; none carries `--project`.

| Kind | What waits | Commands |
|---|---|---|
| `stalled` | A stalled card, whether its needs-a-person item is open or [already resolved](#a-resolved-card-that-stays-stalled) | `retry` (unless the stage runs nothing or the preset has no such stage), each forward `mv`, each [`restart`](#restart-on-a-stalled-card) at an earlier stage, `park` |
| `needs-person` | An open needs-a-person item on a card that is not stalled, awaiting or held, such as one a domain event raised or [the board cap](#the-board-cap) wrote | `resolve <n>` |
| `effect` | A card whose [effect](preset.md#measuring-a-cards-effect-effect-and-measure_effect) was missed or could not be measured. The card has gone on as its stage decided | The preset's `effect.unblock` commands, then `resolve <n>` |
| `confirm` | A card awaiting its stage's confirming event, or one whose stage no longer confirms | `event <name> --card <n>` when the stage names one, then the forward `mv` |
| `manual` | A card waiting to be moved on by hand: a run moved it to a stage that runs nothing, its stage finished with `advance_on: manual`, or a capsule created it in a first stage that runs nothing | The forward `mv` |
| `protected` | A `manual` card whose forward move enters, leaves or passes a stage an operator's grant protects. `why` names the stage and the operators | The forward `mv`, which only a person may run |
| `unready` | One or more stages or tracks whose capsule the drivers found `refused` or `unchecked`, with every card waiting there. See [Stages that cannot start](#stages-that-cannot-start) | `nexus transit doctor`, which checks again and changes nothing |

- **What each command keeps and drops:** see [the table below](#what-each-command-keeps-and-drops).
- **Preset commands:** a stage's [`unblock`](preset.md#unblock-commands) lists the board's own commands before the ones in the table, and its `hide` removes table entries; a failing `confirm_check`'s item also takes the check's `on_failure`.
- **Forward `mv`:** to the next stage. Into a branch stage it names the `default_track`, or one line per track when there is none. An item left with no command at all, such as a waiting card at the last stage, gets `resolve <n>`. A stage name that holds a space is single-quoted, so the line runs as printed: `nexus transit mv 4 'In Review'`.
- **Forward `mv` on a stalled card:** listed only when `mv` would accept it. A move `mv` would refuse is left out and printed as `not offered: <command>: card <n> cannot enter <stage>: <the wait>`, the line `mv` itself refuses with; a move the stage's `unblock` hides gets no line. The list checks `requires`, `requires_fields`, dependencies, epic slots and the touch lock. Only `mv` checks the workspace budget and whether a required deliverable's file is gone, so it can still refuse a move the list offers.
- **`restart` on a stalled card:** see [below](#restart-on-a-stalled-card).
- **Protected stages:** the `protect` lists of every operator folder's grant, `.nexus/transit/operators/<name>/murmur.yaml`, whoever asks. A board with no operator folder has no `protected` items.
- **Not listed:** parked and archived cards, running cards, a card awaiting an event that has already arrived, and cards a person put in the first stage.
- **No preset:** when the preset is missing or does not load, the list still holds needs-a-person items and resolved stalled cards, and ends with `some waits were not computed: <why>` in place of any waiting cards and `unready` stages. It never says `nothing needs you` then. `needs` still exits 0. A stalled card then shows `not offered: the forward mv: <why>`, as it does when the preset lacks the card's stage. Pass the board's preset with `--preset` to have the forward move named; on a board [`prove --keep`](#proving-a-preset) left, that is the file in `<path>/preset/`.

`needs` exits 0 whether or not anything is listed, 1 with no board in the project (it creates
none), and 2 on a usage error. `needs --json` prints the [same list as JSON](#needs-json).

##### Stages that cannot start

A stage whose capsule is not [ready](#which-capsules-can-start-on-this-host) claims no card. The list
shows it as an `unready` item, about stages instead of one card:

```console
$ nexus transit needs
needs you
stage Plan  unready  since 2026-12-19 09:00 UTC
    refused on host-a: E-RUN-008 murmur/tool-git@0.3.0 — missing
    Fix: mur install murmur/tool-git@0.3.0
    Plan  manifest plan/murmur.yaml  holds card 1
    $ nexus transit doctor
      checks every capsule again from this shell and changes nothing on the board; the item goes once a driver's next check finds the capsule ready (a running daemon checks at least once a minute)
```

Under the reason come mur's fixes, one `Fix:` line each, then one line per stage or track with its
capsule and the cards it holds.

- **One item per cause:** errors from one host with the same code and subject are one item, which names every stage they stop. With no subject, the message has to match too. One missing key that stops five capsules is one item; two missing keys are two. An `unchecked` capsule's cause is the reason it was not checked, and it has no `Fix:` line.
- **Held cards:** the idle cards whose next run is at that stage or track. A card that also waits on something else, such as a dependency, is named too. A stage with no card waiting is listed as `holds no card`.
- **Where it comes from:** the newest verdict a `tick`, `run` or `daemon` recorded for the stage, whichever host it ran on. `needs` runs no `mur`, so a board no driver has checked lists no `unready` item, and a driver that [cannot start](#what-stops-every-stage) adds none. A verdict for a capsule the stage no longer runs is left out.
- **When the text is out of date:** the item keeps the message and fixes first recorded while the capsule's error codes and subjects stay the same, and the first reason of an `unchecked` one. A `murmur.yaml` with a second mistake after you fix the first can still show the first. `nexus transit doctor` prints the current text.
- **When it goes:** once a driver's check finds the capsule ready. A running daemon checks at least once a minute, without a restart. With no daemon running, the next `tick` or `run` does it.

##### `restart` on a stalled card

The list offers `nexus transit restart <n> <stage>` for each earlier stage the card can start over
at without losing work, nearest stage first, after the forward `mv` and before `park`. `show <card>`
lists the same lines. A stage is offered when all of these hold:

1. It comes before the card's stage, and the card worked there in a `git-clone` or `git-worktree`
   workspace.
2. Nothing runs the card.
3. The card last entered that stage at the workspace's base, with no uncommitted files. The base
   is the commit the workspace was made at, or the one the latest `rerun --from-main`,
   `fetch: every_run` clone or `restart` put it at.
4. The workspace is on this host, unless no stage before that one worked in it.

A stage the card's stall reason names, as `nexus transit restart <n> <stage>`, is listed first,
before `retry`, when it is offered; otherwise it gets `not offered: nexus transit restart <n> <stage>: <why>`,
where `<why>` says what stops it. A script stage names one on its first stderr line; see
[Naming the stage to restart at](preset.md#naming-the-stage-to-restart-at). A stage's `unblock`
hides every `restart` line with `hide: [restart]`, beside at least one command of its own.

`restart` still checks the workspace when it runs, so it can refuse a line the list offers: a
shelved or foreign workspace, or a `reverse` script with
[`reverse_unattended: false`](#acting-on-a-card) run without a terminal.

##### What each command keeps and drops

The line under each command is worked out from the preset alone, so it names what the command can
drop rather than counting it. `<stage>` is the card's stage. For the exact count on this card, run
[`retry <card> --dry-run`](#previewing-a-retry).

| Command | Its line |
|---|---|
| `retry <n>` at a capsule stage | `keeps everything if <stage>'s session can be continued; else drops this visit's commits and deliverables at <stage> and starts a new conversation. Preview: nexus transit retry <n> --dry-run` |
| `retry <n>` at a script stage | `reruns <stage>'s script: drops this visit's commits and deliverables at <stage>; a script keeps no conversation. Preview: …` |
| `retry <n>` at a team stage | `keeps everything if the session of <stage>'s team lead can be continued; else drops this visit's commits and deliverables at <stage> and starts a new conversation. Preview: …` |
| `retry <n>` at a stage whose tracks mix those kinds | `continues <stage>'s session when it can; else drops this visit's commits and deliverables at <stage>. Preview: …` |
| `rerun <n>` | `drops this visit's commits and deliverables at <stage>; keeps earlier stages' commits, and <stage>'s conversation if mur still has it` |
| `retry <n> --from-main`, `rerun <n> --from-main` | `restarts <stage> from the current tip of its start point: drops this visit's commits and deliverables at <stage>; refuses if earlier stages' commits would go` |
| `mv <n> <later stage>` | `drops nothing: keeps every commit, deliverable and <stage>'s conversation; <later stage> runs next` |
| `mv <n> <later stage>` on a card stalled by its stage's `post_conditions` | `drops nothing: keeps every commit, deliverable and <stage>'s conversation; skips <stage>'s failed post_conditions, which nothing checks again; <later stage> runs next` |
| `mv <n> <later stage>` on any other stalled card at a stage with `post_conditions` | `drops nothing: keeps every commit, deliverable and <stage>'s conversation; skips <stage>'s post_conditions, which nothing checks; <later stage> runs next` |
| `mv <n> <earlier stage>` | `drops the commits and deliverables of every stage after <earlier stage>; keeps <earlier stage>'s own and earlier work` |
| `restart <n> <earlier stage>` | `drops the commits the start point's tip lacks and the deliverables of <earlier stage> and every stage after it; <earlier stage> starts over from that tip` |
| `park <n>` | `drops nothing: keeps every commit, deliverable and conversation; nothing runs the card until nexus transit retry <n>` |
| `resolve <n>` | `drops nothing: ends the needs-a-person item; the card stays where it is` |
| `event <name> --card <n>` | `drops nothing: records <name> on the card` |
| Anything else, such as a script from the stage's [`unblock`](preset.md#unblock-commands) | `a command of the preset; nexus cannot say what it keeps or drops` |

"This visit's commits and deliverables" reads "this visit's files and deliverables" when the stage's
`workspace_provider` is `tmpdir`, and "this visit's deliverables" when the stage
has no workspace. A `nexus transit` command from `unblock` gets its line from this table when it
names this card and carries no flag but `--yes` (and `--from-main` on `retry` and `rerun`).

#### Why a card is not moving

`why <card>` prints the card's line, then the first of these that holds it:

| Reason | Line |
|---|---|
| Archived, or at a finished stage | `archived <time>; nothing runs it`, or `finished at <stage>; nothing runs it` |
| It needs a person | `needs a person since <time>:`, then each line of the reason |
| It is in a [merge queue](preset.md#merge-queue) | `number <position> in the merge queue at <stage> (to <target>), <state>: <why>`. A card [held on a failing target](preset.md#merge-queue-trunk) has the state `held` |
| It is running | `running at <stage or track> since <time>`, one line per run |
| Its next stage or track runs a capsule that is not [ready](#which-capsules-can-start-on-this-host) | `held at <address>: <capsule> is refused on <host> (checked <time>)`, then mur doctor's first error, its `Fix:` line, and how many more errors there are |
| It waits on a person, such as an `awaiting` or gated card | `waiting on a person: <what for>` |
| Admission holds it | `waiting at <stage>: <the wait>` |
| Nothing | `nothing holds it; a running driver claims it at its next pass` for an idle card at a stage that runs something, else `nothing holds it that why can see; nexus transit show <n> has the rest` |

```console
$ nexus transit why 7
card 7  Review  idle  Check the release notes
held at Review: roster rosters/review is refused on build-01 (checked 2026-11-08 14:02 UTC)
    E-RUN-008: murmur/tool-git@0.3.0 — missing
    Fix: mur install murmur/tool-git@0.3.0
```

A held card's reason comes from what the drivers recorded on the board, so `why` runs no `mur` and
shows the host that checked. For an `unchecked` capsule, the line under `held at` says why doctor
gave no document. `why` writes nothing and exits 1 when the card or the board does not exist.
`--json` prints [`why --json`](#why-json).

#### Cards sent back by a script

`status` lists each card a [script stage's refusal](preset.md#sending-a-card-back-from-a-script-stage)
sent back, after `waiting on capacity` and before `running`, until the card moves on from that stage
or stops there for a person:

```text
sent back by a script
card 1  Build  from Verify  2026-12-08 19:43 UTC  Change a test
    checking
    tests/old.rs: a lasting test was changed
```

| Part | Shows |
|---|---|
| First line | The card's number, the stage it was sent back to, the script stage that refused it, when, and the title |
| Indented lines | The note the refusal left, one line each, or `no note: it was cleared` once it is gone |

A card that a [merge queue](preset.md#merge-queue) rejected is listed here too.

The section is left out when no card is listed. A capsule's `return_to` is not listed here.

#### What `capacity` prints

`nexus transit capacity [--project <dir>] [--preset <file>] [--json]` prints seven sections. It exits 0, 1
when there is no board or the preset does not load, and 2 on a usage error. It only reads: it never
creates the board, starts nothing and changes no limit. `--json` prints the figures of
`limits reached` alone, as [`capacity --json`](#capacity-json).

```
host
  memory  4.2 GB available of 17.2 GB; reserve 1 GiB (capacity.memory_reserve)
  cpu  4 vCPUs × 1.25 = 5.0 cores (capacity.cpu_factor)
  measurement  runs are measured from their cgroup; a run in its own Murmur scope is counted whole, the supervisor's helper processes included; mur's own launching process is not counted when it runs outside that scope
  a driver's --max-capsules number is its own and is not shown here

running
  #1 "Add login page" (Work)  holds 1.2 GB, may still use 2.0 GB, 2.0 cores, running 2m
  total  1 run hold 1.2 GB measured, may still use 2.0 GB, 2.0 cores expected

profiles
  Design  measured from 12 runs, each counted as its whole Murmur scope with the supervisor's helper processes: peak 0.7 GB, 0.2 cores, ramp 0 s, no spacing; mur's own launching process not counted in 12 runs (outside the scope, up to 45 MB)
  Work  caps (0 of 3 runs measured): 3 GiB, 2.0 cores
  Review  expected_memory (1 of 3 runs measured): 6 GiB, 1.0 cores

limits reached
  what mur recorded of each limit in the newest 20 runs of the stage's present capsule; a suggested limit is the largest peak × 1.5, rounded up; nothing is changed here
  Design  recorded in 10 of 12 runs
    workdir_max_bytes  10 runs: average 210 MB, largest 315 MB, limit 10 GiB, suggested 512 MiB
    cgroup_memory_bytes  10 runs: average 480 MB, largest 640 MB, limit 2 GiB, suggested 1 GiB
    cgroup_cpu_percent  10 runs: average 22%, largest 41%, limit 200%, suggested 100%; each figure is a run's average, so take the CPU limit to set from suggested limits
    cgroup_pids_max  10 runs: average 34, largest 62, limit 1024, suggested 96
  Work  no run yet
  Review  not recorded in 1 run

suggested limits
  a limit is the largest measured peak × 1.5, rounded up to the next 512 MiB or half a core; nothing is changed here
  Design  measured in 12 runs: peak 0.7 GB, 0.8 cores
    memory  1 GiB, based on 12 runs (now 2 GiB), lower than now: --set design_memory_bytes=1073741824
    cpu  1.5 cores, based on 12 runs (now 2.0 cores), lower than now: --set design_cpu_percent=150
  Work  no measured run yet, so nothing to suggest
  Review  measured in 1 run: peak 2.1 GB, 1.0 cores
    memory  3 GiB, based on 1 run (now 2 GiB, reached by a run): --set review_memory_bytes=3221225472
    cpu  1.5 cores, based on 1 run (now 1.0 cores, reached by a run): --set review_cpu_percent=150
  apply  nexus transit preset install /home/you/presets/demo --project /home/you/src/app --set review_memory_bytes=3221225472 --set review_cpu_percent=150

learned limits
  from .nexus/transit/learned-limits.json; delete it, or an entry, or --set the parameter, to undo
  Work  demo-builder  learned: 4 GiB after a run reached 2 GiB

waiting on capacity
  #2 "Fix signup" (Work): capacity: memory: this run may need 3.2 GB; 1.1 GB is free after a 1 GiB reserve and what running capsules may still use; released when memory frees, or once no capsule runs on this machine
```

| Section | What it shows |
|---|---|
| `host` | The host's available and total memory, the reserve set by `capacity.memory_reserve`, and the CPU budget: vCPUs × `capacity.cpu_factor`. Where the host reports no available memory, the memory line reads `memory  not checked: <reason>; <total> total; reserve …`, for example `not checked: no MemAvailable in /proc/meminfo (Transit reads available memory only on Linux)`. The `measurement` line says whether runs can be measured on this host, or why not: `unavailable: <reason>; expected peaks are each capsule's caps` |
| `running` | Every capsule run on this machine, on any board: what it holds now (`unknown` before its first reading), what it may still grow to, and its expected cores. Another board's run is named by its project folder and stage. A `total` line follows, or `(none)` |
| `profiles` | One line per stage address that runs something: `measured from <n> runs` with the expected peak, cores, ramp and spacing, `expected_memory (<m> of 3 runs measured)` with the stage's setting, or `caps (<m> of 3 runs measured)` with the caps it uses until then, how many measured runs were counted as their whole Murmur scope and what was left out of them (below), and the reason the last run was not measured |
| `limits reached` | For each stage address that runs a capsule: what `mur` recorded its runs reached of each limit, the limit they had and a suggested one ([below](#limits-reached)) |
| `suggested limits` | For each stage address that runs a capsule: the peaks of its measured runs, a suggested memory limit and CPU limit, and how to apply each ([below](#suggested-limits)) |
| `learned limits` | The memory limits the board raised and keeps, one line per stage address and capsule ([below](#memory-limits-the-board-learns)), or `(none)` |
| `waiting on capacity` | Each card the next pass would hold on a limit, with its wait line, or `(none)` |

A run that `mur` placed in a scope of its own is measured from that whole scope, Murmur's helper
processes included (see [How a run is measured](../concepts/transit.md#how-a-run-is-measured)).
What a measure counts:

| Process | Counted |
|---|---|
| Each capsule's own `mur`, its harness, its commands and Murmur's helpers, in the capsule's scope | Yes |
| The `mur` that launched the run, when it is outside those scopes, as under a daemon in its own unit | No. The line says so, with the most memory it held at a reading |
| The daemon, and other runs | Never |

A `profiles` line says which runs were counted whole:

| Line | Measured runs counted whole | Text added |
|---|---|---|
| `measured from <n> runs` | all of them | `, each counted as its whole Murmur scope with the supervisor's helper processes` before the colon |
| `measured from <n> runs` | `<k>` of them | `, <k> counted as their whole Murmur scope with the supervisor's helper processes` before the colon |
| `expected_memory …` or `caps …` | `<k>`, one or more | `; <k> measured runs counted as their whole Murmur scope with the supervisor's helper processes` (`1 measured run counted as its …` for one), before `; last unmeasured:` |
| any | none | nothing |

It also says what the measured runs left out, at the end of a `measured from <n> runs` line and before
`; last unmeasured:` on the others:

| Left out | Text added |
|---|---|
| Only the launching `mur`, in `<k>` runs | `; mur's own launching process not counted in <k> runs (outside the scope, up to <size> MB)` (`1 run` for one) |
| Up to `<n>` processes in one run | `; up to <n> processes of the run, mur's own launching one among them, not counted in <k> runs (outside the scope, up to <size> MB)` |
| Processes whose memory could not be read | The same, without `, up to <size> MB` |
| Nothing | nothing |

##### Limits reached

`mur` writes what a session reached of its limits at the end of the session's trace. When a run ends,
the board reads it for each member of the stage's roster and keeps it with the run. This section sums
the newest 20 runs of the capsule at each address. It is how to lower a limit that is set too high.

| Key | What its peak is |
|---|---|
| `workdir_max_bytes` | The largest size of the work folder and the run's own home and temporary folders together. It can be above the limit |
| `cgroup_memory_bytes` | The most memory the session held at once, cached files included. `0 MB` when the session ran no command |
| `cgroup_cpu_percent` | The session's CPU use in percent of one core, averaged over the whole session |
| `cgroup_pids_max` | The most processes and threads at once |

`cgroup_io_bytes_per_sec` is never recorded, because the kernel keeps no peak of it.

| Text | Meaning |
|---|---|
| `no run yet` | No run of the present capsule ended at this address. A changed manifest starts the count again |
| `not recorded in <n> runs` | None of the runs gave figures: the `mur` that ran them does not record them, nothing was measured (an unconfined session whose manifest sets none of these limits), the trace was removed (`trace_records: on_failure`), or an older nexus recorded the run |
| `recorded in <k> of <n> runs` | `<k>` of the runs gave figures. The key lines come from those |
| `<member>  recorded in <k> runs` | More than one member of the roster gave figures: each has its own lines, because each has its own limits. When only one gave figures, its lines carry no name; [`--json`](#capacity-json) names it |
| `<key>  not recorded` | No run measured this key. It is never shown as 0. On macOS, and in a session with no cgroup, the `cgroup_*` keys are not measured |
| `<k> runs: average <peak>, largest <peak>` | The runs that recorded the key, and the average and the largest of their peaks. A size is in MB or GB, `under 1 MB` when it is not zero |
| `limit <x>`, `limit <x> to <y>` | The limit the runs had, or the lowest and the highest when they differ |
| `no limit`, `limit <x>, none in <k> runs` | No run had a limit, or `<k>` of them had none |
| `suggested <x>` | The largest peak × 1.5, rounded up to a whole step |

| Limit | Step |
|---|---|
| `workdir_max_bytes`, `cgroup_memory_bytes` | 512 MiB |
| `cgroup_cpu_percent` | 50 |
| `cgroup_pids_max` | 32 |

A suggestion is at least one step. Nothing applies it: to use one, set the key under
`capabilities.resources` in the capsule's `murmur.yaml`, after several cards of different sizes.

Take a CPU limit from [`suggested limits`](#suggested-limits) instead, as the line says. A limit from an
average would slow the run at its busiest moments, and `suggested limits` has the peak.

Memory can differ between the two sections. `suggested limits` comes from nexus's own readings, which count
the whole run: every member, with each capsule's `mur`. `limits reached` comes from `mur`, one session at a
time. A run nexus could not measure can still have figures here.

When a trace is there and cannot be read, the run counts as not recorded, and ends as it would have. The
driver prints a warning, and writes a `limits-not-read` event on the card, which never needs a person:

```console
warning    stage Build  card 3: the limits run frm_01a18850c2ef71c18de83e8f1efe1cab reached at Build were not read for lead: its last line is not valid JSON (/home/you/.murmur/records/…/ses_01a18850c2ef71c18de83e8f1efe1cab/trace.jsonl)
```

`logs <card>` prints the event as `limits-not-read  Build · <run id> · lead · its last line is not valid JSON`.

| Reason | Cause |
|---|---|
| `its last line is not valid JSON` | The session was cut off while `mur` wrote the trace |
| `resources_used …` | `mur` wrote figures this nexus does not read. The reason names the key when it can |
| Any other | The error the system gave when nexus read the file |

##### Suggested limits

A suggestion appears after one measured run. It comes from the largest peak among the newest 20 runs
of the capsule at that address. [How a run is measured](../concepts/transit.md#how-a-run-is-measured)
says what a peak is.

| Text | Meaning |
|---|---|
| `based on <n> runs` | The measured runs the suggestion comes from. One small card says little about a large one, so lower a limit only after several |
| `now <limit>` | The limit in the capsule's manifest: `the same` when it equals the suggestion, `4 GiB, mur's default` or `no limit` when the manifest declares none. `auto, from the host` when the board's record holds `auto` for the parameter behind it ([below](#a-limit-on-auto)) |
| `reached by a run` | A run's peak was at least 95% of the present limit, so it may have needed more than was measured. The peak also counts `mur` itself, which the limit does not cover, so it can be above the limit |
| `lower than now` | The suggestion is below the present limit. A run that needs more memory than its limit is killed, and one that needs more CPU gets slower |
| `the most <parameter> allows`, `the least <parameter> allows` | The preset parameter's `max` or `min` set the value |
| `all this host has` | The host's vCPUs set the value |
| `set by <address>` | Another address uses the same setting, and its runs peaked higher |
| `cores from <k> of <n> runs` | Only `<k>` of the measured runs have a cores peak. The CPU suggestion comes from those |
| `cores on average (no peak recorded)` | The runs have no cores peak: they ended before a second reading, or an older nexus recorded them. No CPU limit is suggested from an average |

`--set <parameter>=<value>` names the [preset parameter](#installing-a-preset) behind the limit. The
`apply` line is the whole `preset install` command, with each `--set` that raises a limit. Add the
others by hand. When no suggestion raises a limit, the line ends in `, with the --set values you want`:
replace those words with your own `--set`. When the package it names is newer than the installed one,
the line says that it also upgrades the preset.

###### A limit on auto

A limit whose [parameter is on `auto`](preset.md#sizing-a-limit-from-the-host-auto) is sized from the
host, so its suggestion is for information only:

```
    memory  3 GiB, based on 1 run (now auto, from the host): for information only; build_memory_bytes is auto, so nothing needs setting
    cpu  2.5 cores, based on 1 run (now auto, from the host): for information only; build_cpu_percent is auto, so nothing needs setting
```

Such a line never says `lower than now`, and the `apply` line leaves it out; with every limit shown on
`auto`, there is no `apply` line. To hold a stage to the suggestion instead, give its number with
`--set`.

When no `--set` applies a limit, the line names the manifest and the key to edit, and the reason:

| Reason | Cause |
|---|---|
| `this preset was not installed from a package` | `.nexus/transit/` has no install record |
| `the package <name> it was installed from cannot be read here` | Neither the folder it was installed from nor the presets beside this nexus hold the package |
| `the package at <folder> is <version>, older than the installed <version>` | `preset install` refuses an older package |
| `the package does not hold this manifest` | The manifest is your own, or is outside `.nexus/transit/` |
| `this manifest was changed by hand, and an install keeps it` | `preset install` writes its own copy beside an edited file |
| `the package has no setting for it` | The package writes the limit as a fixed value, or declares none |

An installed capsule has no `now`, because its manifest cannot be read here: set the limits where that
capsule is written. A team of one member gets the suggestions of that member's capsule. A team of two
or more gets none, because its measured peak is the whole team's:

```
    Review: the measured peak is the whole formation's (2 members) and is not split among members; set each member's limits in its own murmur.yaml
```

Applying a limit changes the capsule's manifest, and a changed manifest starts a new profile. The
address then shows no measured run. Until 3 runs are measured, the scheduler expects the new limits, or
the stage's [`expected_memory`](preset.md#stage-keys) for memory when it sets one.

The [`--max-capsules`](#running-the-board) count belongs to the driver that was started with it,
so `capacity` and `status` do not apply it.

When the environment variable `NEXUS_TRANSIT_HOST_FACTS` names a JSON file
`{ "memAvailableBytes": <bytes>, "memTotalBytes": <bytes>, "vcpus": <n> }`, `tick`, `run`, `daemon`,
`status` and `capacity` use its figures in place of the host's, and `capacity` prints
`host facts from NEXUS_TRANSIT_HOST_FACTS <file>, not measured` at the top of `host`. With
`"memAvailableBytes": null`, memory is not checked, as on a host that reports no available memory, and
`capacity` prints `memory  not checked: NEXUS_TRANSIT_HOST_FACTS <file> gives no memAvailableBytes; …`.

##### Memory limits the board learns

When the kernel kills a capsule's command at a memory limit on [`auto`](preset.md#sizing-a-limit-from-the-host-auto),
the board raises the limit and keeps it ([When a run reaches its memory limit](../concepts/transit.md#when-a-run-reaches-its-memory-limit)).
Only a kill of the stage roster's lead raises its limit; a peer killed at its own limit raises nothing.
It keeps every raise in one file, `.nexus/transit/learned-limits.json`:

```json
{
  "schema": 1,
  "memory": {
    "Build": {
      "rsdlc-builder": { "limitBytes": 4294967296, "reachedBytes": 2147483648 }
    }
  }
}
```

| Key | What it holds |
|---|---|
| `schema` | `1` |
| `memory.<address>` | The stage address, `Stage` or `Stage.track` |
| `memory.<address>.<capsule>` | The `name:` in the manifest of the stage roster's lead |
| `limitBytes` | The learned limit, in bytes. The board only raises it |
| `reachedBytes` | The limit of the run the kernel killed, in bytes |

The file holds no host, path or time, so it means the same on any machine. Each `preset install`
adds `/.nexus/transit/learned-limits.json` to `.git/info/exclude`, so git leaves it out. `preset
install` never reads, writes or deletes it, and `preset verify` does not list it. A package may not
ship a file at that path. [`board backup`](#backing-up-and-moving-a-board) carries it. To start
another clone of the project at the same limits, copy the file into that clone's `.nexus/transit/`.

A run of a stage with a learned limit starts at it, as long as the limit's parameter is `auto`.
On a host whose total memory less `capacity.memory_reserve` is lower, the run starts at that
ceiling, and the `learned limits` line adds `; this host gives at most <size>, so runs here start
at <size>`. The learned limit applies to the lead's manifest, and only when every member of the
stage's roster is a `source:` member; a roster with an installed member is not raised. The run
reaches `mur` through a launch copy of the roster in a private folder (mode 0700) under the system
temp folder, `nexus-roster-<hash>/`, named by its contents and reused for the same contents. The
copy holds a rewritten `roster.yaml` and, for each member, a rewritten `murmur.yaml` beside links to
every other file of the member's folder, `.murmur/` included. Nothing in the project is written, and
the stage's profile is not started over. A member folder without the `murmur.lock` the copy links
stalls the card before launch, naming the member and the folder. Until three of the stage's runs are measured, the board counts a run as
needing the learned limit when it checks whether the run fits on the host.

To undo a learned limit, do one of these:

- delete the file, or the capsule's entry in it;
- give the parameter a number with `--set`: a learned limit never applies to a limit set with
  `--set`. `--set <name>=auto` makes it apply again.

`capacity` prints `not read: <why>` when the file is not valid JSON, has another `schema`, or holds
a value that is not a positive whole number of bytes. A driver then starts every run at its `auto`
limit, says so once in a `warning` line, and never overwrites the file.

Each raise writes a `memory-raised` event on the card, which never needs a person, and a line to
the driver's output:

```console
raised     card 3  Build  memory 2 GiB to 4 GiB, peak 2.0 GB, after the kernel killed a process at the limit; runs again; learned for next time
```

The line ends `its route stands` in place of `runs again` when the run passed or routed elsewhere.
`logs <card>` prints the event as `memory-raised  Build · memory 2 GiB to 4 GiB, peak 2.0 GB, seen
by cgroup; runs again; learned for next time`; `seen by` is `cgroup`, `trace` or `both`. The run's
`capsule-done` event records `memoryLimit`: `{ bytes, source, reached }`, where `source` is
`auto`, `learned`, `learned-capped`, `set`, `manifest` or `default`, and `reached` is `{ by,
oomKills, peakBytes }`, or `null` when the kernel killed nothing at the limit.

When the board does not raise the limit, a card that stalls gets one of these added to its reason.
A run that did not stall gets the same text as a `warning` line instead.

| Case | Added to the stall reason |
|---|---|
| Raised twice in this visit already | `; the run reached its memory limit of 8 GiB again (peak 7.9 GB); the board raised it twice in this visit (2 GiB → 4 GiB → 8 GiB) and raises it no further on its own, in case the stage leaks memory: nexus transit retry 3 runs it again at 8 GiB and allows two more raises` |
| At the host's ceiling | `; the run reached its memory limit of 8 GiB, all this host can give (9 GiB less capacity.memory_reserve 1 GiB): the project needs a machine with more memory` |
| The host's memory is not known | `; the run reached its memory limit of 2 GiB, and the host's memory is not known, so the board does not raise it` |
| The file could not be written | `; the run reached its memory limit of 2 GiB, and the learned limit could not be written to <file>: <why>` |
| Set with `--set` | `; the run reached its memory limit of 2 GiB (peak 2.0 GB) and the kernel killed a process in it; build_memory_bytes was set with --set, so the board leaves it: nexus transit preset install <package> --project <dir> --set build_memory_bytes=4294967296 raises it`. With no package to name: `… so the board leaves it: install the preset again with --set build_memory_bytes=4294967296` |
| Written in the manifest, or not declared | `; the run reached its memory limit of 2 GiB (peak 3.0 GB) and the kernel killed a process in it; set capabilities.resources.cgroup_memory_bytes: 4831838208 in .nexus/transit/capsules/builder/murmur.yaml` |

On a `fan_out` stage the board learns a raise but runs no track again, and every other case is a
`warning`: the join decides as before.

#### Whether a card's workspace was released

When the card has a workspace, or had one that was released, `deliverables` starts with a
`workspace` line. A card with more than one workspace gets one part per workspace on the same
line, separated by `; `.

| First line | Meaning |
|---|---|
| `workspace present · <path>` | The workspace is there |
| `workspace missing · <path>` | Nexus made the workspace, and its folder has since gone, for example deleted by hand |
| `workspace shelved · <path>` | Parking the card [put the workspace on its shelf](preset.md#parking-a-card-gives-its-clone-back) |
| `workspace foreign · <path>` | Something nexus did not make sits at that path |
| `workspace released at <stage> <time> · was <path>` | A stage with [`release_workspace`](preset.md#giving-a-finished-cards-workspace-back) gave the workspace back, or [parking the card](preset.md#parking-a-card-gives-its-clone-back) removed a workspace with nothing to shelve. `<stage>` is the stage the card was in at the time, not the one it is in now |
| `workspace released when archived at <stage> <time> · was <path>` | `archive` gave the workspace back |

A deliverable in a released workspace ends `(workspace released at <stage>)`. A deliverable whose
file is gone for any other reason ends `(missing)`.

```text
$ nexus transit deliverables 1
workspace released at Ship 2026-12-06 15:40 UTC · was /work/clones/crd_…
Build
  note v1  note  note.txt → /work/clones/crd_…/note.txt (workspace released at Ship)
      sha256 1f2e3d4c5b6a · 6 bytes · commit 37636d067376
```

A workspace reads `released` until nexus makes it again: when a move back, `restart`,
an unshelve or a restore from origin provisions it. A card with no workspace prints no
`workspace` line.

#### Earlier versions of a deliverable

A deliverable names a file in the card's workspace, and a later run can overwrite that file. So
when a stage attaches a file, nexus records its sha256 and size. On a `git-clone` or
`git-worktree` workspace it also records the file's git blob, and the commit when the workspace's
HEAD holds exactly those bytes. Nexus keeps no copy of the content on the board and never commits
to the card's branch for you: on a `tmpdir` workspace an overwritten version is gone, and on a git workspace a version
can be read back once a commit holds it, or once the card has entered a later stage with the file
still uncommitted (nexus saves those files when the card enters, see
[what a rerun resets](#what-mv-rerun-and-delete-do-to-the-cards-workspace)).

Each kind's records are numbered oldest first, and each has a state:

| State | Meaning | Listed by |
|---|---|---|
| `current` | What the card holds of that kind now | `deliverables`, `show` |
| `superseded` | A return to an earlier stage superseded it | `deliverables --all` |
| `replaced` | A later run of the same stage attached the same file again | `deliverables --all` |

```text
$ nexus transit deliverables 1 --all
workspace present · /work/clones/crd_…
Work
  record v1  record.md  record.md → /work/clones/crd_…/record.md (replaced by v2)
      sha256 70e19798870e · 11 bytes · commit 37636d067376 · the file now holds other content
  record v2  record.md  record.md → /work/clones/crd_…/record.md
      sha256 a8708facc1b2 · 11 bytes · commit 77c42ff228b8
```

The second line ends with `the file now holds other content` when the file no longer matches the
recorded sha256. Where `commit <id>` would be, it says why there is no commit:

| Commit part | Meaning |
|---|---|
| `commit <id>` | HEAD held these bytes when the stage attached the file |
| `not committed: HEAD holds other content at <path>` | The file was edited after its last commit. A later commit that picked up the edit still lets `--show` read it |
| `not committed: <path> is not in HEAD` | The file was never committed. If the card entered a later stage with these bytes, `--show` still reads them |
| `no commit: the workspace keeps no history` | A `tmpdir` workspace |

A file attached by an older nexus reads `content not recorded: attached before nexus kept content
hashes` in place of the whole line.

`deliverables <card> --show <kind> --at <n>` prints version `<n>`, and without `--at` the newest
current one. It looks for the recorded bytes in this order:

1. The recorded blob, in the card's workspace.
2. The recorded blob, in the repository the workspace was made from (the provider's `repo`). A
   `git-worktree` shares that repository's objects, so a committed version stays readable after
   the worktree is removed; a `git-clone`'s commits are there only once they reach it.
3. The file itself, while it still holds the recorded bytes.

The bytes must match the recorded sha256. The content goes to stdout, exactly as recorded when
stdout is a file or a pipe, so `> v1.md` saves it; on a terminal, escape sequences and control characters are removed.
Two header lines go to stderr, naming the version, its state, the sha256 and where the bytes were
read from. When none of the three holds the content, `--show` prints nothing to stdout, exits 1 and
says where it looked:

```text
nexus transit deliverables: card 1's record v1 was overwritten: /work/ws/crd_…/record.md now holds other content (sha256 a8708facc1b2, recorded 70e19798870e), and no commit holds what was recorded
```

To keep every version of a document, use a `git-clone` or `git-worktree` workspace and have the
stage commit it.

A plan that removes deliverables, such as a backward `mv`, prints one line per file and lists its
versions:

```text
  remove deliverable "record.md" (record, from Work): record.md — 2 versions: v2 current, v1 replaced
```

#### When a run started and how long it took to launch

Each capsule or team run records two launch marks: when Transit began spawning `mur run`, and
when `mur run` reported ready. The launch time is the gap between them. A run's end is recorded
too. They show up in four places:

| Where | What you see |
|---|---|
| `tick`, `run` and `daemon` output | `dispatched card 1  Build  frm_…  started 14:02:07.118 UTC  launch 0.42s  fence 1  …` |
| `show <card>` | `run      Build · team frm_… · stopped · launch 0.42s · ran 4m12s`, or `· running 1m05s` while the run is live |
| `logs <card>` | a `capsule-starting` line just before the spawn, and `· launch 0.42s` at the end of the `formation-start` line (`capsule-spawned` on a run a nexus before 0.6.0 started). A team's `capsule-starting` and `formation-start` lines end with one field per member, the lead first: `lead: model opus (roster), effort high (roster) · reviewer: model set by its capsule` |
| `logs <card> --json` | `startedAt`, `readyAt` and `launchMs` on `capsule-spawned` and `formation-start`; `endedAt` on `capsule-done`, `formation-stop` and `script-done`. Times are epoch milliseconds. A team's `capsule-starting` and `formation-start` carry `memberSettings`, one `{ name, entry, model, modelFrom, effort, effortFrom, thinking, thinkingFrom }` per member, where each `…From` is `roster`, `manifest` or null; `formation-start` also carries `workspace` and `contextId` |

Things to know when you read them:

- A pass prints its lines when it ends, so the `dispatched` line can appear after the capsule has
  started work. Its `started` time is when the launch actually began.
- A team gets its task when it is spawned, so its entry member can start work before `readyAt`.
- The `at` of a `capsule-spawned` or `formation-start` event is when the run's claim was
  recorded, which is after the run was ready. Use `readyAt` for the ready time.
- A launch that fails leaves `capsule-starting` followed by the `error` and `card-stalled` events,
  with no `formation-start`. `capsule-spawned` and `capsule-done` appear only on runs a nexus before
  0.6.0 started, as a single capsule.
- A script run has no launch marks: `show` prints only how long it ran, timed from
  `script-started`.
- A capsule or team run whose events carry no launch marks, such as one from an older nexus, shows
  `· launch not recorded` in `show`.

#### What runs cost

`cost` reports what runs spent, one row per stage or track, then a `total` row. With a card it
reports that card; with no card it reports the whole board, archived cards included. It runs no
`mur` and writes nothing.

```console
$ nexus transit cost
board  4 cards with runs, 8 runs
address                    runs  sessions    basis  input  output  cache read  cache write  capsule time  wall time
Plan                          4         4  harness  60000   13200      240000        12000         4m48s      5m02s
  per run                                           15000    3300       60000         3000         1m12s      1m15s
  last run (card 4 run 1)                           14000    3100       58000         2900         1m10s      1m13s
Seal                          4         0        -      0       0           0            0            0s      9m00s
  per run                                               0       0           0            0            0s      3m00s
  last run (card 3 run 2)                               0       0           0            0            0s      2m40s
total                         8         4  harness  60000   13200      240000        12000         4m48s     14m02s
  per card (3 finished)                             15333    3367       60667         3033         1m13s      4m16s  waited 22m10s
  last card (card 3)                                16000    3500       62000         3100         1m15s      3m57s  waited 25m00s
no end recorded: 1 run on card 4: left out of wall time, per run and last run; nexus transit cost <card> names each

waited: time at a stage while nothing ran there; terminal stages left out
stage   visits  waited  per visit
Intake       4   1h20m     20m00s
Plan         4   3m10s        48s
Seal         4   1m00s        15s
Ship         3   2h01m     40m20s
total       15   3h25m
```

| Option | Effect |
|---|---|
| none | Reports every card on the board, archived ones included |
| `<card>` | Reports that card alone. Two or more cards is a usage error, exit 2 |
| `--by <list>` | Groups the runs by any of `stage`, `track` and `model`, comma-separated, in the order given, instead of by address. See [Grouping by track and model](#cost-by) |
| `--preset <file>` | The preset `per card` and the waited table are worked out from. Default: `.nexus/transit/preset.yaml` |
| `--json` | Prints the whole report as one JSON document ([`cost --json`](#cost-json)) |

Every run counts: a capsule, a team, and a script. A script stage or track has a row of its own
with `sessions` 0, zero tokens, `capsule time` 0s and its wall time.

| Column | What it holds |
|---|---|
| `runs` | Runs at that stage or track |
| `sessions` | Capsule sessions the runs started. `<counted> of <recorded>` when some were not counted |
| `basis` | What kind of count the row's tokens are: `provider`, `harness` or `estimate` (see the [table below](#cost-basis)), `mixed` when the row adds more than one, `-` when it has no tokens (a script, or sessions not counted). A `mixed` row leaves its four token cells blank |
| `input`, `output` | The sum of each trace's `inference` lines, each read on its basis. Input never includes cache read or cache write |
| `cache read`, `cache write` | The sum of `cached_tokens` and `cache_write_tokens` over each trace's `inference` lines. A count the trace leaves out is 0 |
| `capsule time` | From the traces. A session's time is `session_end`'s `duration_ms`, or from its first line to its last when it has none. A run's time runs from its first session's start to its last session's end. 0s for a script |
| `wall time` | Each run from its start to its end, as the board recorded them, for capsule, team and script runs alike |

Under the rows above, `cost` adds:

| Row | Under | Holds |
|---|---|---|
| `per run` | Each stage or track | Each figure averaged over the runs there that have ended |
| `last run (card <n> run <m>)` | Each stage or track | The figures of the run there that ended last. One card's report names it `last run (run <m>)` |
| `per card (<n> finished)` | `total`, whole board only | Each figure averaged over the finished cards that have a run, every run of each card included, then the average time those cards waited |
| `last card (card <n>)` | `total`, whole board only | The figures of the finished card that finished last, and the time it waited |

A card counts as finished when it is archived, at a terminal stage, or complete at the last stage.

##### Token basis { #cost-basis }

A trace records tokens in one of three kinds of count, and `cost` never adds two kinds into one
cell. Each `inference` line of a trace is read on its own basis:

| Basis | Lines | `input` | `output` |
|---|---|---|---|
| `provider` | `tokens_basis: "actual"`, or any other line that carries both `input_tokens_actual` and `output_tokens_actual` | `input_tokens_actual`, the provider's count of the request without cache (for an `actual` line without it, `input_tokens` less `cached_tokens` and `cache_write_tokens`) | `output_tokens_actual`, else `output_tokens` |
| `harness` | A `process` capsule's lines: no `tokens_basis`, no `*_actual` counts, no `max_output_tokens` | `input_tokens`, the harness's own count | `output_tokens` |
| `estimate` | `tokens_basis: "estimate"`, or no `tokens_basis` with `max_output_tokens`, and no `*_actual` counts | `input_tokens`, mur's `cl100k` estimate of the request | `output_tokens`, the estimate of the response |

A run's basis is the one basis of all its lines; a row's is the one basis of all its runs. A row
whose runs hold more than one is `mixed`: its token cells are blank, and in the default table it is
named after the table:

```text
mixed: Build.quick adds token counts of different bases; nexus transit cost --by stage,track shows each part
```

When lines marked `estimate` are counted from their `*_actual` counts, a line after the table says
how many:

```text
provider: 2 inference lines marked estimate are counted from input_tokens_actual and output_tokens_actual
```

##### Grouping by track and model { #cost-by }

`--by` replaces the address table with one row per group of runs, so two tracks or two models on the
same stage read side by side. Give any of `stage`, `track` and `model`, alone or together:

| `--by` | One row per |
|---|---|
| `stage` | Stage, its tracks added together |
| `track` | Track name, across stages; `-` for runs at a stage with no tracks |
| `model` | Model the run used |
| `stage,track` | Stage and track: the same figures as the default table's addresses |
| `track,model`, `stage,track,model`, … | Each combination some run has |

The model is the one the board's log recorded when the run started: a team's lead's, from its
`roster.yaml` or its manifest. A run a nexus before 0.6.0 started as a single capsule shows the
model it recorded, else the one its trace names. Scripts, and a team whose lead's model is set in
neither file nexus can read, show `-`.

```console
$ nexus transit cost --by track,model
board  3 cards with runs, 7 runs
track                    model   runs  sessions     basis  input  output  cache read  cache write  capsule time  wall time
-                        sonnet     2         2   harness    400      60        4000          120           56s      1m00s
  per run                                                    200      30        2000           60           28s        30s
careful                  opus       2         2  provider   1203     464        5500         2586         1m56s      2m00s
  per run                                                    602     232        2750         1293           58s      1m00s
quick                    sonnet     2         2   harness     30    1713      174167         3496           46s        50s
  per run                                                     15     857       87084         1748           23s        25s
quick                    -          1         0         -      0       0           0            0            0s        10s
  per run                                                      0       0           0            0            0s        10s
total                               7         6     mixed                                                 3m38s      4m00s
  per card (2 finished)                                                                                   1m11s      1m20s  waited 37s
  last card (card 1)                                                                                      1m26s      1m30s  waited 30s
```

Each group has a `per run` row and no `last run` row. A group with no runs is not shown. A group
whose runs hold more than one basis is `mixed`, followed by one part row per basis, each with its
own runs, tokens, times and `per run`:

```console
$ nexus transit cost --by stage,track
board  1 card with runs, 4 runs
stage        track  runs  sessions     basis  input  output  cache read  cache write  capsule time  wall time
Plan         -         1         1   harness      1       2           3            4            8s        10s
  per run                                         1       2           3            4            8s        10s
Build        quick     3         2     mixed                                                   36s        50s
  harness              1         1   harness     10      20          30           40           18s        20s
    per run                                      10      20          30           40           18s        20s
  estimate             1         1  estimate    700      80           0            0           18s        20s
    per run                                     700      80           0            0           18s        20s
  none                 1         0         -      0       0           0            0            0s        10s
    per run                                       0       0           0            0            0s        10s
total                  4         3     mixed                                                   44s      1m00s
```

A run whose own sessions hold more than one basis, such as a team mixing `process` and `http`
members, cannot be split into parts: its group shows `mixed` with blank token cells, and
[`cost --json`](#cost-json) gives its tokens per basis.

| `--by` value | Exit |
|---|---|
| Anything but `stage`, `track` and `model`, comma-separated, or an empty value or item | 2 |
| The same name twice | 2 |

The waited table follows. For each stage it gives how many times cards stayed there and how long
they spent there while nothing ran: waiting on dependencies, holds, capacity, gates or a person.

- A stay begins when the card enters the stage and ends when it enters the next one. A move back to
  the same stage on another track begins a new stay; a stall does not.
- A card's current stay runs until now, or until the card was archived.
- A run still going counts as running until the stay ends.
- Terminal stages are left out.
- Waited time appears only in this table and in the `per card` and `last card` rows; no other figure
  includes it.

What `cost` cannot count is named after the table:

| Line | Means |
|---|---|
| `not counted:` | A session whose trace is gone, is unreadable, or whose records directory was not recorded, or a team run recorded by a nexus that did not record its members. It is left out of every sum. An unreadable trace has a line that is not valid JSON before the last, or no `session_start` first; a last line cut short, as a killed process leaves it, is skipped |
| `note:` | A session counted from a trace with no `session_end` |
| `no end recorded:` | A run that has no end on the board, because it is still running or was killed. It is left out of wall time, `per run` and `last run`; its tokens still count |

One card's report names each run on its own line. The whole board's report gives one line for each
kind, naming the cards; run `nexus transit cost <card>` to see the runs.

```console
$ nexus transit cost 12
card 12  Add retry to the uploader
address             runs  sessions    basis  input  output  cache read  cache write  capsule time  wall time
Plan                   2         2  harness  31000    6900      121000         6200         2m30s      2m34s
  per run                                    15500    3450       60500         3100         1m15s      1m17s
  last run (run 2)                           16000    3500       62000         3100         1m15s      1m17s
Seal                   1         0        -      0       0           0            0            0s      2m40s
  per run                                        0       0           0            0            0s      2m40s
  last run (run 3)                               0       0           0            0            0s      2m40s
Review                 1    2 of 3  harness  40981    5120      201004        30116         6m40s      6m52s
  per run                                    40981    5120      201004        30116         6m40s      6m52s
  last run (run 4)                           40981    5120      201004        30116         6m40s      6m52s
total                  4    4 of 5  harness  71981   12020      322004        36316         9m10s     12m06s
not counted: run 4 Review worker-b ses_01a4…: its trace is gone (/home/me/.murmur/records/…/ses_01a4…/trace.jsonl does not exist)

waited: time at a stage while nothing ran there; terminal stages left out
stage   visits  waited  per visit
Intake       1  25m00s     25m00s
Plan         2   1m10s        35s
Seal         1     12s        12s
Review       1     30s        30s
Ship         1  40m20s     40m20s
total        6   1h07m
```

When the preset is missing or does not load, the stage and track rows and `total` still print, and
one line takes the place of the `per card` rows and the waited table, such as
`per card and waited not worked out: no preset at <path>; name one with --preset`. The exit code
stays 0.

With no runs, a card's report prints `nothing to count: card <n> has no runs`, and the board's
prints `nothing to count: no card has a run`.

### The board's log

`log` lists every event the board stored, from every card and from the board itself, oldest first.
It is the place to see who retried, moved or repaired what, and why. `log add` records something
done outside a board command, such as resetting a clone or installing a missing program.

| Command | What it does |
|---|---|
| `log [--card <card>] [--actor <text>] [--limit <n>] [--at <commit>] [-f] [--json]` | Prints the log. Reads only |
| `log add "<what was done>" [--card <card>] [--reason <text>]` | Adds one entry, on `--card` or on the board. It moves nothing and changes no card. An entry on a card reaches that card's next briefing through [`{{ '{{notes}}' }}`](preset.md#how-notes-renders). Prints `logged <evt_id> on card <n>`, or `logged <evt_id>` |

```console
$ nexus transit retry 1 --yes --reason "flaky network"
$ nexus transit log add "reset clone to origin/main" --card 2 --reason "detached HEAD"
$ nexus transit log
2026-11-07 04:37:11 UTC  tick dmn_5e06… pid 1605102  card 1 at Build  card-stalled  Build · fence 1 · …  (needs a person)
2026-11-07 04:37:18 UTC  me via nexus transit retry  card 1 at Build  card-rerun  Build · was stalled · …  reason: flaky network
2026-11-07 04:37:44 UTC  me via nexus transit log add  card 2 at Review  logged: reset clone to origin/main  reason: detached HEAD
2026-11-07 04:37:45 UTC  me via nexus transit log add  board  logged: installed jq on the host
```

Each line is `<time>  <who>  <where>  <what>`, then `  reason: <text>` when the command was given
`--reason`:

| Part | What it shows |
|---|---|
| who | `<user> via nexus transit <command>` for a person's command, `<tick\|run\|daemon> dmn_<id> pid <pid>` for a driver. An event from before the board recorded who acted shows the actor the event itself names, or `(actor not recorded)` |
| where | `card <n>`, with ` at <stage or track>` when the event names one, or `board` |
| what | The line `logs` prints for the event, without its time. A `log add` entry reads `logged: <text>` |

| Option | Effect |
|---|---|
| `--card <card>` | Only that card's entries. A deleted card is found by its number or id |
| `--actor <text>` | Only entries whose actor contains `<text>`, such as `daemon` or `via nexus transit`. Case-sensitive |
| `--limit <n>` | The newest `<n>` entries, after `--card` and `--actor` |
| `--at <commit>` | The log as that commit held it. `<commit>` is 4 or more hex digits of a hash `history` prints. Not with `-f` |
| `-f` | Keeps printing new entries until Ctrl+C. With `--card`, it also stops once the card is deleted |
| `--json` | One JSON object per entry: the stored event as `logs --json` prints it, plus `number` (the card's, or `null`), `address` (the stage or track, or `null`) and `what` (the line's text). `actor` is the resolved actor |

The log is kept in the board's content file. It survives a restart of the daemon, `--at` reads
it from history, and a copy of `.nexus/transit/board/content.doltlite` carries it.

A `log add` entry is stored as a `log-entry` event: `logs <card>` lists it as
`log-entry  <text>`, and its commit in `history` reads `log (<who>): card <n> logged`.

| Refusal | Exit |
|---|---|
| `log add` without exactly one non-blank text (quote it), or with a blank `--reason` | 2 |
| `log add --card` naming a card that is not on the board, or a deleted card | 1 |
| `log` with an argument, a `--limit` that is not a positive integer, a `--at` that is not 4 or more hex digits, `--at` with `-f`, or an empty `--actor` | 2 |
| `log --card` naming no card, or `--at` naming no commit or several | 1 |

`log` and `log add` print their refusals as text on stderr, with or without `--json`.

### Backing up and moving a board

`board backup` writes a board to one folder, and `board restore` puts it back in a project folder
that has no board, on this machine or another, under any home folder. Use the pair to move a board
to another machine, or to keep a backup to restore after losing one.

| Command | What it does |
|---|---|
| `board backup <dir> [--move] [--reason <text>]` | Writes the board to `<dir>`, a new or empty folder. With `--move`, this copy of the board turns read only once the backup is written |
| `board restore <dir> [--reason <text>]` | Puts the backup in `<dir>` into the project, which must have no board |

To move a board, back it up with `--move`, take the folder to the new machine, check out the same
project there, and restore it:

```console
$ nexus transit board backup /mnt/usb/board-bk --move
backed up board brd_01a2781cf90c726a8d8544358fc099f0 from build1:/home/me/proj to /mnt/usb/board-bk
content    head 30f5c252, 13 commits
cards      3: 2 idle, 1 parked
work       card 2: 4 refs, HEAD 15ebd30d, uncommitted changes (from its shelf)
work       card 1: 4 refs, HEAD 776edabf (from its clone)
logs       2 cards' script logs (6 files)
process    2 files under .nexus/transit
stays      leases, subscribers, driver lock, chat holds, this host's workspaces
moved      this copy is now read only; restore the backup where the board should run: nexus transit board restore /mnt/usb/board-bk

$ nexus transit board restore /mnt/usb/board-bk        # on the new machine, in the project folder
restored board brd_01a2781cf90c726a8d8544358fc099f0 from build1:/home/me/proj (backed up 2026-12-15 05:11 UTC) into /home/you/proj
content    head 30f5c252, 13 commits
cards      3: 2 idle, 1 parked
work       card 2: shelved here; its next run rebuilds its clone at /home/you/proj-clones/crd_01a2781d010c72908740def930681ea5
work       card 1: shelved here; its next run rebuilds its clone at /home/you/proj-clones/crd_01a2781cf91f7587aaead967f8a618db
logs       2 cards' script logs (6 files)
process    1 written, 1 already here
stays      leases, subscribers, driver lock and chat holds stayed with build1:/home/me/proj
```

After the restore, `ls` and `show` report every card as before, `retry` on a parked card brings
back its clone with its commits and uncommitted changes, and `tick`, `run` or `daemon` drive the
board from its new home. Start them on the new machine only.

#### What a backup holds

| What | In the backup |
|---|---|
| Cards with their fields, reports, transitions and deliverable records, the board's history and its [log](#the-boards-log) | Yes |
| Script stages' logs and deliverable files | Yes |
| Files under `.nexus/transit/`: the preset, templates, capsules, scripts and card files | Yes. Restore writes the ones the project lacks |
| Each `git-clone` card's branches, commits and uncommitted changes, from its clone or from its [shelf](preset.md#parking-a-card-gives-its-clone-back) | Yes. Restore shelves them on the new machine, and the card's next run rebuilds its clone from them |
| Files the clone's `.gitignore` ignores | No |
| The clone of a card whose provider has [`fetch: every_run`](preset.md#a-new-clone-for-every-run-fetch-every_run) | No: its next run makes a new clone anyway |
| Subscribers | No: restore names them under `stays`; [`subscribe`](#sending-board-events-to-a-capsule) them again on the new machine |
| Running cards, chats and drivers | No: backup refuses while one runs |
| The manifests nexus writes beside a capsule's at launch, `.git/` and `.murmur/` folders, symlinks, and `workspace-locations.json` | No: backup prints each as a `left out` line |
| Credentials: git credentials, door tokens, the board tool key, `.murmur/` stores | No |

The backup folder and its files can be read only by you (modes `0700` and `0600`). Board history
keeps every event as it was written: an origin URL with a password in it, if an older nexus wrote
one into a `workspace-shelved` or `workspace-released` event, is still in the history the backup
carries.

#### When backup refuses

Backup checks everything before it writes. A refusal names the card and what to do, ends with
`nothing was backed up` on stderr, exits 1, and leaves `<dir>` and the board as they were.

| Situation | What to do |
|---|---|
| A card is running | Wait for it to finish, or `stop` it |
| A chat that `resume` of a nexus before 0.6.0 opened holds a card | End the chat |
| A `tick`, `run` or `daemon` drives the board | Stop it |
| A card's workspace is a `git-worktree` or `tmpdir` folder | Let the card finish, or `archive` it |
| A card's clone holds a stash, a merge in progress or a git config nexus does not trust | Apply or drop the stash, finish or abort the merge, or fix the config, in the clone |
| A card has clones under two `git-clone` providers | Archive the card, or remove one clone |
| A card's workspace was not made by this board | Move it away |
| `<dir>` is a file, is not empty, or is inside `.nexus/transit/` or a card's workspace | Name another folder |
| The board was already moved out | Restore the backup it was moved to |

#### The copy left behind by `--move`

`--move` writes `.nexus/transit/board/moved-out.json` on the old copy. From then on, every command
that writes there, and `tick`, `run` and `daemon`, exits 1 with:

```text
nexus transit log add: this board was moved out to the backup build1:/mnt/usb/board-bk on 2026-12-15 05:11 UTC, by me via nexus transit board backup; this copy is read only. Restore that backup where the board should run: nexus transit board restore /mnt/usb/board-bk
```

Under `--json`, and through the [board tool](#the-board-tool), the refusal's code is `moved-out`.
`status`, `needs`, `capacity`, `ls`, `show`, `why`, `deliverables`, `logs`, `history`, `log`,
`cost`, `subscribers`, `attach` and `shell` still run, and print the message up to `read only` as a
`note:` line on stderr, except under `--json`.

To keep using the old copy instead, for example when the move is abandoned before any restore,
delete `.nexus/transit/board/moved-out.json`.

#### Restoring

Restore checks everything before it writes. A refusal ends with `nothing was restored` on stderr,
exits 1, and leaves the project as it was:

| Refused when | Message names |
|---|---|
| The project folder does not exist, or is a card's workspace | The folder |
| `<dir>` is not a backup, or a file in it is missing, changed or added | The file |
| The backup was taken by a nexus with a newer board format | The format numbers: upgrade nexus here first |
| The project already has a board, including a moved-out copy | The board |
| A file under `.nexus/transit/` differs from the backup's | Up to 5 of the files, and how many more |
| The preset has no stage where a carried clone was made, or gives that stage another kind of workspace | The card and the stage |
| Something is already at a carried clone's place on this machine | The card and the path |

Restore then copies the board in and checks its head and commit count against the backup's,
writes the missing files, shelves each carried clone, and adds a `board-restored` entry to the
board's log:

```text
2026-12-15 05:11:42 UTC  me via nexus transit board restore  board  board-restored  from build1:/home/me/proj · moved out · backup /mnt/usb/board-bk · taken 2026-12-15 05:11:41 UTC · head 30f5c252, 13 commits
```

The entry reads `copied` instead of `moved out` for a backup taken without `--move`, and ends
`· restored <n> time(s) before` when the backup was restored before.

Each restore is recorded in the backup folder's `restored.json`. Restore warns on stderr, and
still exits 0, when another copy of the board may still be running:

| Backup | Warning |
|---|---|
| Taken without `--move` | `warning: <host>:<dir> was still this board's home when the backup was taken and may still be running it; run only one copy` |
| Restored before | `warning: this backup was already restored at <host>:<dir> on <time>; that copy may still be running`, one line for each earlier restore |

When the backup folder cannot be written, restore prints a `note:` that it could not record the
restore, and the next restore of that backup gives no warning for this one.

### Sending board events to a capsule

A capsule running on the board's host can subscribe to the board. `tick`, `run` and `daemon` then
send it one A2A task for each board event of the kinds it asked for. A capsule whose manifest sets
`lifecycle.task_acceptance: queue` and `lifecycle.after_task: sleep` stays up between tasks: it
wakes on each event, handles it, and sleeps again.

| Command | What it does |
|---|---|
| `subscribe <door> --name <name> [--operator] [--events <kind>,...]` | Registers the capsule at `<door>` as subscriber `<name>`. `--events` defaults to every kind below except `escalation`. `--operator` makes it an [operator](#operators) and adds `escalation` to its kinds. Registering a name again replaces its door and kinds and keeps its pending deliveries; without `--operator` it is no longer an operator |
| `unsubscribe <name>` | Removes the subscriber and drops its pending deliveries |
| `subscribers [--json]` | Lists each subscriber: its door and kinds, who registered it, what it has been sent, what is pending, and any run of failed deliveries. Reads only |

| Argument | Rule |
|---|---|
| `<door>` | The capsule's address as `mur ps` prints it (`localhost:40357`) or as a URL. It must be `http` or `https` on a loopback address (`127.0.0.1`, `localhost` or `[::1]`), with no path |
| `--name` | Required. 1 to 64 lowercase letters, digits, `.`, `_` or `-`, starting with a letter or digit |
| `--events` | A comma list of the kinds below. `escalation` needs `--operator` |

```console
$ nexus transit subscribe 127.0.0.1:47188 --name ops --events stalled,needs_human
subscribed ops: http://127.0.0.1:47188 (events: needs_human, stalled); events stored from now on are sent to it once a tick, run or daemon passes over the board
$ nexus transit tick
…
stalled    card 1  Build  the apply script of "Build" failed (exit 1): boom; …
$ nexus transit subscribers
ops  http://127.0.0.1:47188  events needs_human, stalled  since 2026-11-07 05:54 UTC by me via nexus transit subscribe
    delivered 2, last 2026-11-07 05:54 UTC (needs_human:evt_01a1b4924c5a7fa1830885b8e73a46d0, task tsk_2)
```

An operator's first line has `  operator` after the door. Further lines appear when they apply:

| Line | When |
|---|---|
| `    pending <n>, oldest <age>, next attempt in <s>s` | Deliveries are waiting |
| `    failing since <time>: <n> attempts; last error: <error>` | Deliveries are failing |

With none registered, `subscribers` prints `no subscribers`.

A subscription is kept with the board's state in `.nexus/transit/board/`, on this host. It is never
written to the preset, so starting or stopping a capsule changes no file you commit.
`subscribe` does not contact the door: a capsule that is not running yet gets its events once it
is.

#### Event kinds

| Kind | Sent when |
|---|---|
| `needs_human` | A card starts needing a person |
| `waiting` | A card starts waiting on a person: it awaits an outside event, or a run moved it into a later stage where nothing runs |
| `stalled` | A card stalls |
| `run_finished` | A run ends, with its outcome |
| `done` | A card completes, or moves into the last stage |
| `preset_reloaded` | `daemon` reloads its preset |
| `capacity_held` | A card starts waiting for the machine count, memory, CPU or spacing. Sent again only after the card moves, runs or a person acts on it |
| `escalation` | Operators only: a card's needs-a-person item, sent to each operator as one task for each raise, while you have the same item. See [Operators](#operators) |

One stored event can be two kinds: a stall is sent as `stalled`, then `needs_human`. A subscriber
receives only events stored after it registered.

#### What a capsule receives

Each task's text is a headline, a fenced `json` block holding the event on one line, and a closing
note:

````text
Transit stalled on card 1 at Build: the apply script of "Build" failed (exit 1): boom; …

```json
{"transitEvent":1,"id":"stalled:evt_01a1b4924c5a7fa1830885b8e73a46d0","kind":"stalled",…}
```

Transit sends each event at least once: an id you have already handled is a redelivery and needs nothing more.
````

| Key | Holds |
|---|---|
| `transitEvent` | `1` |
| `id` | `<kind>:<evt_id>`. The same event has the same id every time it is sent |
| `kind` | One of the kinds above |
| `board` | The board's project folder |
| `card` | `{cardId, number, title, stage}`, the stage when the event was queued; `null` for `preset_reloaded` |
| `address` | The stage or track the event happened at, or `null` |
| `reason` | The reason a person reads, such as the stall's |
| `outcome` | `success`, `rejected`, `blocked` or `failed` for `run_finished`; otherwise `null` |
| `logEntry` | `{eventId, kind, at}`: the [board log](#the-boards-log) entry the event comes from |

The text says only what happened. What the capsule does about it is up to its own instructions.

#### Delivery

| Behaviour | Detail |
|---|---|
| At least once | A delivery is done when the door accepts the task and does not reject it. Until then it is sent again, under the same `id` |
| In order | Each subscriber's events arrive in the order the board stored them. A delivery that keeps failing holds back the ones behind it |
| Retries | While the door is down, or rejects the task (a capsule whose queue is full), it is tried again after 1 s, then 2 s, 4 s and so on, at most 60 s apart |
| Never holds a pass | Sends run beside the passes. A slow or silent door delays no tick |
| Kept across restarts | Pending deliveries stay with the board. When a driver exits it gives sends in flight 3 s, and the next `tick`, `run` or `daemon` sends what is left |
| Door token | Read from `mur ps` for the capsule at that door. `MURMUR_DOOR_TOKEN` is not used |

When deliveries to a subscriber start failing, the driver prints one line and writes one
`subscriber-delivery-failed` entry to the board's log, however many retries follow. When a delivery
gets through again, it prints and logs `subscriber-delivery-recovered`:

```console
subscriber ops  failing: delivery to http://127.0.0.1:47123 failed: SendMessage failed: fetch failed; retrying with backoff
subscriber ops  recovered: delivered to http://127.0.0.1:47123 after failing for 15s
```

The board's log also shows `subscriber-registered` and `subscriber-removed`, with who ran the
command. Drivers write `preset-reloaded` on each reload, `card-capacity-held` when a card starts
waiting on the machine count, memory, CPU or spacing, `touch-waiting` when a card starts waiting for
the [touch lock](preset.md#which-waiting-card-gets-a-freed-lock) and no `card-waiting` entry says so, [`memory-raised`](#memory-limits-the-board-learns)
when they raise a capsule's memory limit, and [`limits-not-read`](#limits-reached) when they cannot read what
a run reached of its limits, whether or not anyone subscribes.

A preset's [`notify`](preset.md#top-level-keys) command runs as before, beside any subscribers.

| Refusal | Exit |
|---|---|
| `subscribe` with no door or several, no `--name`, a bad name, a door that is not on a loopback address, an unknown kind in `--events`, or `escalation` in `--events` without `--operator` | 2 |
| `unsubscribe` naming no subscriber on the board | 1 |
| No board in the project | 1 |

### Operators

An operator is a subscriber registered with `--operator`, usually a capsule that looks after the
board. It is sent one `escalation` task for each card that starts needing a person, and you have
the same item at the same time: in `status`, in `needs` and through `notify`. Nothing is claimed
and no time runs out, so whoever acts first closes the item. The operator acts with its own board
tool, within its grant; `retry`, `rerun`, `park` and `resolve` are the usual ones.

```console
$ nexus transit subscribe 127.0.0.1:47188 --name ops --operator
subscribed operator ops: http://127.0.0.1:47188 (events: needs_human, waiting, stalled, run_finished, done, preset_reloaded, capacity_held, escalation); events stored from now on are sent to it once a tick, run or daemon passes over the board; it is also sent each card that starts needing a person
```

`--operator` adds the `escalation` kind to the registration, and a subscriber that is not an
operator cannot ask for it. `subscribers` marks an operator. [Writing an operator
capsule](#writing-an-operator-capsule) makes the capsule itself.

### Reading the board as JSON

`status`, `needs`, `capacity`, `ls`, `show`, `deliverables`, `history`, `cost`, `why` and `subscribers` take `--json`. With it,
each prints exactly one JSON document on stdout, on one line, and never mixes it with text: an array
for `ls` and `subscribers`, an object for the others. Without `--json` they print the text.

These fields are stable; a new field may be added, and renaming or removing one is a breaking change.

| Rule | Detail |
|---|---|
| Times | Integer epoch milliseconds |
| Strings | The stored values, neither cut nor cleaned. JSON escapes control characters, so none reaches a terminal raw |
| Absent values | `null`. Every key listed here is always present, except `unready` on a [need](#needs-json) of another kind |
| `--help --json` | Prints the usage text and exits 0 |
| `deliverables --show` | Not with `--json`: the bytes are not JSON (a usage error) |
| `logs --json` | One stored event per line; `-f` keeps streaming. Its refusals are error documents, as below |

#### Errors

Under `--json`, a refusal of these sixteen commands, of `logs` or of [`add`](#add-json) prints one
object on stdout and nothing on stderr:

```json
{"error":{"code":"no-card","message":"nexus transit show: no card 9 on the board"}}
```

`message` is the refusal as the text prints it, without the `Run "nexus transit --help"` line. A
command is in JSON mode when `--json` comes before any `--`, even when the rest of its arguments do
not parse. The exit code is the same as without `--json`.

| `code` | Exit | When |
|---|---|---|
| `usage` | 2 | Arguments that do not parse, a wrong number of cards, a bad `--limit`, a commit that is not 4 or more hex digits, `deliverables --show` with `--json`, `logs --output` with `--json` |
| `workspace-project` | 1 | `--project` names a card's workspace |
| `no-board` | 1 | The project has no board |
| `board-unreadable` | 1 | The board could not be opened for another reason |
| `no-card` | 1 | No card with that number, id or legacy id |
| `no-commit` | 1 | A commit ref that matches no commit |
| `ambiguous-commit` | 1 | A commit ref that matches several commits |
| `not-at-commit` | 1 | `show --at`: the card did not exist at that commit |
| `protected-stage` | 1 | Through the [board tool](#the-board-tool): a move would take a card into a stage the capsule's grant protects, or forward out of or past one |
| `bad-grant` | 1 | Through the [board tool](#the-board-tool): the grant protects a stage the preset does not have, or (`add`) the preset does not load to check one |
| `unavailable` | 1 | Through the [board tool](#the-board-tool): this nexus has no command for the verb |
| `moved-out` | 1 | `add`, or a change through the [board tool](#the-board-tool), on a copy [moved out with `board backup --move`](#the-copy-left-behind-by-move) |
| `failed` | 1 | Anything else |

#### Shared shapes

| Shape | Keys |
|---|---|
| `CardJson` | `cardId`, `number`, `title`, `stage`, `status`, `running`, `archivedAt`, `epic`, `legacyId`, `position`, `dependsOn` (card ids), `touches` (the [declared paths](#declaring-the-files-a-card-changes), `[]` for none), `createdAt`, `updatedAt` |
| `RunIdJson` | `kind` (`session`, `formation` or `script`), `id` |
| `CommitJson` | `hash` (40 hex digits), `shortHash` (the 8 the text prints), `at`, `author`, `email`, `message` (every line) |
| `NeedsPersonJson` | `kind`, `name`, `reason` (every line), `since` (when the item opened), `raisedAt` (the latest raise), `eventId` (the latest raise), `sinceEventId` (the raise that opened it) |
| `DeliverableJson` | `deliverableId`, `producedBy`, `kind`, `name`, `uri`, `version`, `state` (`current`, `superseded` or `replaced`), `replacedBy` (a version), `at`, `supersededAt`, `supersededBy`, `reportId`, `content`: `{sha256, size, contentNote, gitBlob, gitCommit, commitNote}` |
| Events | The stored event whole, exactly as `logs --json` prints each one. `actor` is who wrote it and `actorReason` its command's `--reason`; both are `null` on events from before the board recorded them |

`track` sits beside `card`, never inside it. It is the track recorded for the card's current visit.
When none is recorded and the card is at a branch stage, it is that stage's `default_track`, but
only when the command read the preset (`ls` and `show` do when it loads; `status` does when a
section needed it). Otherwise it is `null`, which includes stages without tracks and fan-out
stages. It is the track `show`'s `stage` line prints.

#### `ls --json`

An array, in the text's order, one element per card: `{card: CardJson, track, needsPerson:
NeedsPersonJson | null, held}`. `held` is why a [merge queue](preset.md#merge-queue-trunk) holds the
card on a failing target, else `null`. No cards gives `[]`.

#### `needs --json`

One object: `{needs: [NeedJson], notComputed}`. It is the list `nexus transit needs` prints, in
the same order, and the same document `status --json` holds as `needsYou` and the board tool's
`needs` verb answers.

| Key | Holds |
|---|---|
| `needs` | Every point where only a person moves a card on, and every cause that stops a capsule stage, each a `NeedJson`. `[]` when there is none |
| `notComputed` | Why some waits were not worked out (the preset is missing or does not load), or `null`. With a value, waiting cards, cards a capsule created and `unready` stages are missing from `needs` |

| `NeedJson` key | Holds |
|---|---|
| `kind` | `stalled`, `needs-person`, `effect`, `confirm`, `manual`, `protected` or `unready`; see [What needs you](#what-needs-you) |
| `card` | `CardJson`, or `null` on an `unready` need, which names stages |
| `eventId` | The `evt_` id of the open needs-a-person item's latest raise; `null` when the item is not one (waiting cards, resolved stalled cards, cards a capsule created, `unready` stages) |
| `since` | When it started waiting: an item's opening, a waiting card's entry or wait, a resolved card's resolve, a created card's creation, the earliest `checkedAt` of an `unready` need's stages |
| `why` | One line saying why it waits, cleaned of control characters, no newline |
| `commands` | One or more complete `nexus transit …` command lines that move it on, in the order to consider them; none holds a placeholder, and a stage name with a space is single-quoted for a POSIX shell (`nexus transit mv 4 'In Review'`) |
| `effects` | One per command, in the same order: the line saying what it keeps and drops ([the table](#what-each-command-keeps-and-drops)), or what it does on an `unready` need |
| `notOffered` | `[{what, why}]`: on a `stalled` item, each forward `mv` the list leaves out because `mv` would refuse it (`what` the command, `why` the line `mv` refuses with), or one `{what: "the forward mv", why}` when the preset was not read or lacks the card's stage. `[]` on every other item |
| `unready` | What stops the stages, below. Only on a need of kind `unready`; every other need has no such key |

| `unready` key | Holds |
|---|---|
| `verdict` | `refused` or `unchecked` |
| `host` | The host the driver checked on |
| `code`, `block`, `subject` | Mur's, from the first stage's error. `subject` is `null` when mur names none. All three are `null` when the capsule is `unchecked`, or `refused` with no error named |
| `message` | Mur's message for the first stage, or why the capsule was not checked |
| `fixes` | Each distinct fix mur or nexus gives, as text for a person; `[]` when there is none |
| `stages` | `[{address, stage, track, capsule, checkedAt, cards}]` in preset order: `address` is the stage or `Stage.track`, `track` is `null` at a stage without tracks, `checkedAt` is when the verdict was recorded, and `cards` is the `CardJson` of each card held there, by number |

Order: `since` ascending, then `kind` in the order above, then card number.

#### `capacity --json`

One object with the one key `stages`: the figures of [`limits reached`](#limits-reached), and no other section
of `capacity`. It does not read the host.

```json
{"stages":{"Plan":{"limitsReached":{"runs":2,"recorded":2,"members":[{"member":"lead","recorded":2,"keys":{"workdir_max_bytes":{"runs":2,"averagePeak":209715200,"largestPeak":314572800,"lowestLimit":107374182400,"highestLimit":107374182400,"runsWithoutLimit":0,"suggestedLimit":536870912,"peakIs":"largest"}}}]}}}}
```

The example leaves out the three other keys.

| Key | Holds |
|---|---|
| `stages` | One key per stage address (`Stage` or `Stage.track`) that runs a capsule, in preset order. Each holds an object with the key `limitsReached` |
| `limitsReached.runs` | The ended runs read: the newest 20 at most of the stage's present capsule |
| `limitsReached.recorded` | Of `runs`, those with figures |
| `limitsReached.members` | One element per roster member with figures, or `[]` when no run has any |

| `members[]` key | Holds |
|---|---|
| `member` | The member's name in the roster, or `null` when the run did not record one |
| `recorded` | The runs with figures of this member |
| `keys` | One key per limit: always `workdir_max_bytes`, `cgroup_memory_bytes`, `cgroup_cpu_percent` and `cgroup_pids_max`, then any other `mur` recorded, by name |

| `keys.<limit>` key | Holds |
|---|---|
| `runs` | The runs that recorded this limit. `0` when none did: `runsWithoutLimit` is then `0`, and every other number `null` |
| `averagePeak` | The average of the runs' peaks, rounded to a whole number |
| `largestPeak` | The largest of the runs' peaks |
| `lowestLimit`, `highestLimit` | The lowest and the highest limit the runs had, or `null` when none had one |
| `runsWithoutLimit` | Of `runs`, those that had no limit |
| `suggestedLimit` | `largestPeak` × 1.5, rounded up to a whole [step](#limits-reached) |
| `peakIs` | `session-average` for `cgroup_cpu_percent`, whose peaks are averages over a session; `largest` for every other limit |

A key that ends in `_bytes` is in bytes, one that ends in `_percent` in percent of one core, and
`cgroup_pids_max` is a count.

#### `status --json`

| Key | Holds |
|---|---|
| `needsYou` | The `needs --json` document |
| `needsPerson` | `[{card, track, ...NeedsPersonJson}]`, the open needs-a-person items |
| `waitingOnPerson` | `{computed: true, cards: [...]}`, or `{computed: false, why}` when the preset could not be read. Each card: `card`, `track`, `kind` (`manual`, `awaiting` or `unconfirmable`), `since`, `detail` (the line the text prints under the card), `next` (the stage `mv` moves it to; `null` for `awaiting`), `confirmedBy`, `timeoutSecs`, `confirmedAt`, `checkEverySecs` (the last four `null` unless `awaiting`) |
| `resolved` | `[{card, track, since, moves, hint}]`: `moves` lists the commands that move the card on, `hint` is the line the text prints |
| `waitingOnDependencies` | `{computed: true, cards: [...]}`, or `{computed: false, why}`. Each card: `card`, `track`, `reason` (the wait as the text prints it), `rule` (`dependencies`), `summary`, `release`, `heldBy`: `[{cardId, number, title, stage, archived}]`, the dependencies still open |
| `waitingOnLocks` | `{computed: true, cards: [...]}`, or `{computed: false, why}`. Each card: `card`, `track`, `point` (`dispatch` for an idle card waiting to start in its stage, `enter` for a finished card waiting to move on), `to` (the stage it waits for), `reason` (the wait as the text prints it), `rule` (`touch-lock`), `summary`, `release`, `paths` (its paths that overlap), `heldBy`: `[{cardId, number, title, stage, archived}]`, the cards holding the lock, or those that have waited longer for it. `{computed: true, cards: []}` when the preset has no `touch_lock` |
| `waitingOnCapacity` | `{computed: true, cards: [...]}`, or `{computed: false, why}`. Each card: `card`, `track`, `reason` (the wait as the text prints it), `rule`, `summary`, `release`, `ceiling` (`stage`, `project`, `machine`, `memory`, `cpu`, `spacing` or `null`), `heldBy`: `[{cardId, number, title, stage, archived}]` |
| `running` | `[{card, address, since, ageMs, runId: RunIdJson \| null, output, progress}]`, by card number then address. `output` is a script's output file; `progress` is the text's progress words |
| `mergeQueue` | `[{card, stage, target, position, state, why}]`, head first; `state` is `testing`, `tested`, `waiting` or `held`. Absent when no card is in a merge queue |
| `sentBack` | `[{card, stage, from, at, scriptId, note}]`, by card number: the [cards a script sent back](#cards-sent-back-by-a-script). `stage` is where it was sent, `from` the script stage, `scriptId` the refusing run's id, `note` the note or `null` once it is gone. The last key |

`waitingOnDependencies`, `waitingOnLocks` and `waitingOnCapacity` are `{computed: false}` when the text prints `not computed`, and also when idle
cards (for `waitingOnLocks`, idle or finished cards) exist but the preset could not be read. The text prints nothing in that second case.

#### `show --json`

| Key | Holds |
|---|---|
| `card`, `track`, `visit` | `CardJson`, the track, the current visit to its stage |
| `rounds` | One per exit with `max_rounds` on the board: `{exit, outcome, to, used, maxRounds}`. `exit` is the stage, or `Stage.track` for a track's own exit. `[]` without a preset and with `--at` |
| `chosen` | `{to, from, at, deliverableId, kind, name, removed} \| null`: the [`to_chosen`](preset.md#letting-a-run-choose-the-next-track) move that brought the card into its stage. `kind` and `name` are `null`, and `removed` is `true`, when that deliverable has since been removed |
| `needsPerson` | `NeedsPersonJson \| null` |
| `resolved` | `{since, moves, hint} \| null`, for a card resolved but still stalled |
| `ways` | `[{command, effect}] \| null`: for a stalled card that is not archived or running, the commands `needs` offers it, each with what it keeps and drops. `null` for any other card, and with `--at` |
| `notOffered` | `[{what, why}] \| null`: what `needs` leaves out for that card, as `NeedJson.notOffered`. `null` exactly when `ways` is |
| `waiting` | Why admission holds the card, as the text's `waiting` line, or `null` |
| `workspace` | `{state, path, releasedAt, keptBranch, base} \| null`. `state` is `present`, `missing`, `foreign`, `released` or `shelved`; `keptBranch` is `{ref, commit, repo} \| null`; `base` is `{commit, startPoint, from, fetched} \| null`. A `shelved` workspace adds `shelvedAt` (epoch ms, or `null`) and `shelfStore`, the store's path |
| `runs` | One per run at the card's stage: `address`, `live`, `runId` (`RunIdJson \| null`), `state`, `words` (what the text prints after the run id), `resumable` (always `false`: no model stage is resumed), `workspace`, `output`, `contextId`, `timing`: `{startedAt, readyAt, endedAt}`, `members` (a team's `[{name, lead, sessionId, state, ended, reason}]`, else `null`), `problem` (the lines saying `mur` cannot list, else `null`), `sessions` (the capsule sessions the run started, as `{member, entry, sessionId, recordsDir, workdirRoot, capsule, version}`: `[]` for a script, `null` for a run not launched yet or a team recorded by a nexus that did not record its members), `model` and `modelFrom` (the model a team's lead, or a single capsule a nexus before 0.6.0 ran, started with, and `roster`, `manifest` or `preset` for where it came from; both `null` for a script, an installed capsule, a team whose lead has it set in neither `roster.yaml` nor a manifest nexus can read, a run from an older nexus and a run not launched yet), `effort` and `effortFrom`, `thinking` and `thinkingFrom` (the same for the [reasoning effort and thinking](preset.md#choosing-the-model-for-a-stage-or-track) it started with; also `null` when neither the preset, the roster nor the manifest set them) |
| `fields` | `[{name, type, value}]` |
| `dependencies` | `[CardJson]` |
| `deliverables` | The current ones, `[DeliverableJson]` |
| `hiddenDeliverables` | How many superseded or replaced ones `deliverables --all` adds |
| `notes` | `[{stage, originStage, body, at}]`, `body` every line |
| `lastReport` | `{reportId, stage, track, visit, outcome, at, runId, source, summary, noSummary, output} \| null`. `source` is `capsule` or `script`; `summary` is the capsule's own concluded summary, else `null`; `noSummary` says why there is none, else `null`; `output` is a script's output file |
| `recentEvents` | The last ten events, oldest first |
| `asOf`, `readOnly`, `deletedAt` | `null`, `false`, `null` |

With `--at <commit>`, `asOf` is that commit's `CommitJson`, `readOnly` is `true`, and `deletedAt`
is when the card was deleted, if it was. `workspace` and `waiting` are `null`, `runs` and `rounds`
are `[]`, and `card.running` is `false`.

A run's `state`:

| `state` | When |
|---|---|
| `starting` | The run has not launched yet |
| `running` | A script whose process group is running |
| `not-running` | A script whose lease is live but whose process group has ended |
| `ended` | A script that has ended, or a capsule `mur` reports ended |
| `stopped` | A released session |
| `working`, `waiting`, `idle`, `not-answering` | A listed capsule's state |
| `not-listed` | A capsule that `mur` no longer lists |
| `team` | A live team; `members` holds each member's state |
| `not-on-machine` | A team that is not running on this machine |
| `unknown` | `mur` cannot list the capsules on this machine |

#### `deliverables --json`

`{card: {cardId, number}, kind, all, workspaceReleased, workspaces, deliverables, hidden}`. `kind`
is `--kind`, else `null`; `all` is whether `--all` was given; `hidden` counts what `--all` would
add. Each of `deliverables` is a `DeliverableJson` plus `path` (the local file its uri names, else
`null`), `missing`, `otherContent` (the file now holds other bytes than were recorded) and
`workspaceReleased` (the release of the workspace `path` is in, else `null`). They come in the
text's order: grouped by producer, oldest first within a group.

| Key | Value |
|---|---|
| `workspaceReleased` | The card's latest standing release, `{stage, at, path, kind, archived}`, else `null`. `stage` is the stage the card was in when its workspace was released; `archived` is `true` for a release by `archive` |
| `workspaces` | `[{path, kind, state, released}]`: each workspace a provider of the preset holds for the card, or has released. `state` is `present`, `missing`, `shelved`, `foreign` or `released`; `released` is the release when `state` is `released`, else `null` |

The states mean what they mean on [the workspace line](#whether-a-cards-workspace-was-released).

#### `history --json`

`{card: {cardId, number} | null, uncommitted, commits: [CommitJson]}`, the commits newest first.
`card` is `null` for the whole board's history. `uncommitted` says changes wait for a commit. A
card with no commits gives `commits: []`.

#### `cost --json`

One document with the same keys for one card and for the whole board:
`{card, cards, addresses, total, perCard, waiting, runs, notCounted, notTimed, scriptRuns, groups}`.
`Figures` below is `{inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, timeMs, wallMs}`,
where `timeMs` is capsule time and `wallMs` wall time. A token part is
`{basis, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, lines, fromActualLines}`: the
tokens of one [basis](#cost-basis) (`provider`, `harness` or `estimate`), the `inference` lines summed,
and how many of them are lines marked `estimate` counted from their `*_actual` counts. A `basis` key
elsewhere is one of those, `mixed` or `none`. The plain token keys add every basis below them;
`basis` says whether they do.

| Key | Holds |
|---|---|
| `card` | `{cardId, number, title, stage}` for one card; `null` for the whole board |
| `cards` | How many cards have at least one run |
| `addresses` | One per stage or track, in the text's order: `{address, runs, sessions, counted, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, timeMs, wallMs, timed, basis, tokens, average, last}`. `tokens` is a token part per basis present. `timed` counts the runs with an end; `wallMs` sums theirs. `average` is `Figures`, `last` is `Figures` plus `{card, run, runId, endedAt}`; each is `null` when no run there has ended |
| `total` | The same totals over every stage and track, without `address`, `average` and `last` |
| `perCard` | `null` for one card. For the whole board, `{computed: true, finished, average, last}`: `average` is `Figures` plus `waitedMs`, `last` is `Figures` plus `{card, title, finishedAt, waitedMs}`, each `null` with no finished card. `{computed: false, why}` when the preset did not load |
| `waiting` | `{computed: true, stages, visits, waitedMs}`, with `stages` as `[{stage, visits, waitedMs, averageMs}]` in preset order, or `{computed: false, why}` when the preset did not load |
| `runs` | Every run, card by card, oldest first: `{card, run, address, kind, runId, startedAt, endedAt, timeMs, wallMs, stage, track, model, modelFrom, basis, tokens, sessions}`. `kind` is `session`, `formation` or `script`. `endedAt` and `wallMs` are `null` for a run with no end; `track` is `null` at a stage with no tracks; `model` is `null` when unknown, and `modelFrom` is `preset`, `manifest`, `trace` or `null`; `sessions` is `[]` for a script |
| `runs[].sessions` | `{member, entry, sessionId, recordsDir, status, ended, exitStatus, startedAt, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, timeMs, tokens, model, note}`. `status` is `counted`, `gone`, `unreadable` or `not-recorded`; every key from `ended` to `tokens` is `null` unless it is `counted`. `model` is the trace's model, or `null`. `note` says a counted trace has no `session_end` |
| `notCounted` | `[{card, run, address, runId, member, sessionId, reason}]`, one per session not counted. `member` and `sessionId` are `null` for a team whose members were not recorded |
| `notTimed` | `[{card, run, address, runId, startedAt}]`, one per run with no end |
| `scriptRuns` | How many of the runs are script runs |
| `groups` | `null` without `--by`. With it, `{by, rows}`: `by` the names given, in order, and one row per group in the text's order: `{key, runs, sessions, counted, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, timeMs, wallMs, timed, basis, tokens, average, parts}`. `key` holds exactly the names given, a track or model `null` where the text shows `-`. `average` is `Figures` or `null`. `parts` is `null` unless the group is `mixed` and its runs differ in basis; then one entry per run basis, with the row's keys other than `key` and `parts` |

`sessions` counts every session named, `counted` those summed.

#### `why --json`

An object: `{card: CardJson, reason}`. `reason.kind` says which reason holds the card, and the other
keys of `reason` depend on it:

| `kind` | Other keys |
|---|---|
| `archived` | `at` |
| `finished` | `stage` |
| `needs-person` | `since`, `reason` (every line) |
| `merge-queue` | `stage`, `target`, `position`, `state`, `why` |
| `running` | `runs`: `{address, since}` per run |
| `unready` | `holds`: one per held stage or track, `{address, capsule, host, verdict, checkedAt, errors, reason}`. `verdict` is `refused` or `unchecked`; `errors` are mur doctor's, each `{code, block, subject, message, fix}`; `reason` says why an `unchecked` capsule was not checked, else `null` |
| `waiting-on-person` | `detail` |
| `waiting` | `address`, `rule`, `summary`, `release`, `text` |
| `none` | `text` |

#### `subscribers --json`

An array, one object per subscriber by name, `[]` with none:

| Key | Holds |
|---|---|
| `name`, `door`, `events` | As registered. `door` is the normalised URL |
| `registeredAt`, `registeredBy` | When and by whom it was first registered |
| `cursor` | The id of the last board event looked at for it |
| `delivered`, `lastDelivery` | How many deliveries the door accepted, and the last as `{deliveryId, taskId, at}`, or `null` |
| `pending`, `oldestPendingAt`, `nextAttemptAt` | Deliveries waiting, when the oldest was queued, and when the next is tried |
| `failing` | `{since, attempts, lastError, lastFailedAt}` while deliveries are failing, else `null` |
| `operator` | Whether it is an [operator](#operators) |

#### `add --json`

`{card: CardJson, fields: [{name, type, value}], fieldsCheckedAgainst}`. `fieldsCheckedAgainst` is
the preset file the fields were checked against, or `null` when there is no preset. A refusal is an
[error document](#errors) with one of these codes beside the ones above:

| `code` | Exit | When |
|---|---|---|
| `preset` | 1 | The `--preset` file does not exist, or the preset does not load |
| A card file refusal reason, such as `undeclared-field`, `field-not-an-option`, `bad-value`, `reserved-field`, `unresolved-dependency` or `dependency-cycle` | 1 | The card a file holding the same values would get refused |

### Acting on a card

| Command | What it does |
|---|---|
| `mv <card> <stage>[.<track>] [--dry-run]` | Moves the card. With `--dry-run` it prints the plan and changes nothing. A backward move reverses each stage it passes that produced output, and resets a git workspace to before those stages ran. See [below](#what-mv-rerun-and-delete-do-to-the-cards-workspace) |
| `restart <card> <stage>[.<track>]` | Sends the card back to an earlier stage and starts it over there from the current tip of the workspace's `start_point`, discarding the commits that tip lacks, in one step. See [Sending a card back to start over from the current start point](#sending-a-card-back-to-start-over-from-the-current-start-point) |
| `retry <card> [--from-main \| --dry-run]` | Continues the stopped run's session; reruns the stage when there is no conversation to continue, and says why. See [When a retry continues the conversation](#when-a-retry-continues-the-conversation). With `--from-main` it never continues: it reruns the stage as `rerun --from-main` does. With `--dry-run` it prints what it would drop and changes nothing. See [Previewing a retry](#previewing-a-retry) |
| `rerun <card> [--from-main]` | Removes one visit of the stage's work, and only that stage's; the next pass runs it from the start. See [below](#what-mv-rerun-and-delete-do-to-the-cards-workspace). With `--from-main`, the stage starts over from the current tip of the workspace's `start_point`. See [Starting a stage over from the current start point](#starting-a-stage-over-from-the-current-start-point) |
| `stop <card>` | Ends the card's run. The card is left stalled |
| `park <card>` | Nothing runs the card until `retry`. The next pass shelves its `git-clone` workspace, freeing its `budget` place, and `retry` brings it back as it was. See [Parking a card gives its clone back](preset.md#parking-a-card-gives-its-clone-back) |
| `resolve <card> [--note <text>]` | Ends the card's needs-a-person item; the card stays where it is. On a stalled card the done line names the commands that move it on |
| `archive <card>` | Stops the card's runs, removes its workspace unless that would lose work, then archives it. On an archived card, removes the workspace it still has. See [below](#what-archive-does-to-the-cards-workspace) |
| `delete <card>` | Stops the card's runs, removes its workspaces, then deletes it; its history stays |
| `event <name> --card <card> [--note <text>]` | Records an outside event, such as `pr-merged`, on the card. A [trigger](../concepts/sessions.md#recording-an-event-on-a-board) can record it for you when a command succeeds or a card reaches a stage |

Commands that remove something say what they remove and ask first; without a terminal they need
`--yes`. A backward `mv` or a `restart` that would run the `reverse` script of a stage setting
`reverse_unattended: false` is refused without a terminal, `--yes` or not, and ends with the
command to run at one:

```text
nexus transit mv: card 1: this runs the reverse script of "Build", and stage "Build" sets reverse_unattended: false, so it runs only with a person at a terminal; nothing was changed. To run it without one, set reverse_unattended: true on "Build" in /path/to/.nexus/transit/preset.yaml.
to move it: a person runs nexus transit mv 1 Intake
```

A stage with no `reverse` script, such as a roster stage, is never locked: moving a card back out
of it without a terminal needs only `--yes`.


#### When a retry continues the conversation

`retry` continues the stopped run when all of these hold. Otherwise it reruns the stage, and the
`warning:` and `conversation:` lines say why.

| Needed | Why `retry` reruns the stage without it |
|---|---|
| The stage, or each track the card runs there, is a capsule or a team | A script keeps no session |
| The stopped run started a session, under the card's own conversation. A team's is its lead's | There is no session, or its conversation is one that cards at the stage shared. A team launched before nexus gave its lead the card's conversation: `its last run at <stage> was a team launched before nexus named its conversation` |
| The capsule's manifest sets `lifecycle.conversation: threaded`. A team's lead's, when it is a `source:` member | `its capsule keeps no conversation (<manifest> does not set lifecycle.conversation: threaded), so session <ses> cannot be continued`. `mur` is not asked |
| `mur` saved the conversation | `mur has no conversation <ctx>, which session <ses> ran under: the run was killed or failed before mur saved one, its capsule did not set lifecycle.conversation: threaded when it ran, or the conversation was removed since` |

When nexus cannot read the setting, as for an installed capsule or a team's installed lead, `mur`'s
answer decides. The next tick launches the team again under the same conversation, and the lead
continues it. When `mur`
cannot be asked, `retry` refuses and changes nothing.

The card has one conversation at each stage, or at each track. A `rerun`, and a card that comes back to the
stage, run under that same conversation, so a threaded capsule also sees its earlier turns there, and
that run uses more input tokens. After a `rerun` those turns can describe work the `rerun` removed.

A stage with tracks that all run continues only when every track's run can. The first track that cannot
is the one the line names.

With `inference.transport: process` the harness, such as Claude Code, holds the conversation, and
`mur` keeps the harness's session id. When the harness has lost the conversation, the run fails with
`E-RUN-036`, and every later retry and rerun fails the same way. To start over:

1. Delete the `harness-session.json` the error names.
2. Run `nexus transit retry <n>`. It reruns the stage, which removes this visit's work; add `--dry-run`
   first to see what goes.

#### Previewing a retry

`nexus transit retry <card> --dry-run` plans the retry exactly as `retry` does and prints the plan,
then three lines, and changes nothing: no board write, no workspace reset, no question.

```text
$ nexus transit retry 1 --dry-run
warning: retry cannot continue card 1: its capsule keeps no conversation (/path/to/capsule/murmur.yaml does not set lifecycle.conversation: threaded), so session ses_… cannot be continued. It reruns "Work" from the start instead.
card 1 "Rate limits" — nexus transit retry will:
  remove deliverable "notes.md" (specification, from Work): notes.md
  reset workspace /path/to/clone to 35e0ae4c8b62… — where the card entered Work from Design: discard 1 changed path(s) and 1 commit(s) made since:
      commit c960a1213509 Work: half done
      half.txt
  set the card idle in Work
It keeps: the title, the epic, 0 field(s), 0 dependencies, and the card's history.
drops: 1 commit in the clone, 1 changed path, 1 deliverable
conversation: not continued: its capsule keeps no conversation (/path/to/capsule/murmur.yaml does not set lifecycle.conversation: threaded), so session ses_… cannot be continued
dry run: nothing was changed
```

| Line | Says |
|---|---|
| `drops:` | What the retry removes: commits in the clone and changed paths for a git workspace, files for any other, then deliverables and notes; or `nothing` |
| `conversation:` | `kept; the next run continues session <ses> under conversation <ctx>`, or `not continued: <why>` |
| `dry run: nothing was changed` | Always last |

When the clone holds no commit since the card entered the stage, the `drops:` line says so:
`drops: nothing; the clone holds no commit since card 1 entered Work`.

`retry` itself ends with the same facts once it has acted: a `dropped: …` line, and, when it reran the
stage, a `conversation: not continued: <why>` line.

```text
card 1 is idle in Work with this stage's work removed; the next tick runs it from the start
dropped: 1 commit in the clone, 1 changed path, 1 deliverable
conversation: not continued: its capsule keeps no conversation (/path/to/capsule/murmur.yaml does not set lifecycle.conversation: threaded), so session ses_… cannot be continued
```

`--dry-run` is refused (exit 2) with `--from-main`, because planning `--from-main` fetches into the
workspace; `retry <card> --from-main` prints its plan and asks before it acts. A card that `retry`
refuses, such as one a run holds, is refused the same way under `--dry-run`. `--yes` and `--reason`
are accepted and change nothing.

`nexus transit mv <card> <stage> --dry-run` previews a move the same way: the plan, then
`dry run: nothing was changed`, with no `drops:` or `conversation:` line.

```text
$ nexus transit mv 1 Build --dry-run
card 1 "One" — nexus transit mv will:
  move the card from Backlog to Build, idle
It keeps: the title, the epic, 0 field(s), 0 dependencies, and the card's history.
dry run: nothing was changed
```

#### What `mv`, `rerun` and `delete` do to the card's workspace

Each command discards from the card's workspace what it removes from the board, and nothing more:

| Command | Discards |
|---|---|
| `mv` backward | Every stage after the stage it moves to. That stage's own work stays, as its deliverables do |
| `restart` | The stage it moves to and every stage after it, reset to the current tip of `start_point` |
| `rerun`, and a `retry` that falls back to a rerun | One visit of the card's current stage ([which one](#which-visit-a-rerun-undoes)) |
| `delete` | Everything the card did |

A forward `mv` leaves the workspace as it is.

| Workspace (`workspace_provider`) | A backward `mv` resets it to | `rerun` resets it to | `delete` resets it to |
|---|---|---|---|
| `git-clone`, `git-worktree` | The commit the card was at when it first entered a stage after the target, on its latest pass beyond the target | The commit the card was at when it entered the stage on the visit the rerun undoes. With `--from-main`, the current tip of `start_point` | The commit the workspace was made from, or the one the last `rerun --from-main` chose |
| `tmpdir` | Left as it is | An empty folder | An empty folder |

A git reset keeps ignored files. The plan names the commit it resets to and the stage the card came
from, then lists each commit it drops with its subject, then each changed path. A card in Done moved
back to Work loses Review's commit and keeps Design's and Work's:

```text
$ nexus transit mv 2 Work
  ...
  remove deliverable "assessment" (assessment, from Review): transit/add-negate-a/Review-assessment.md
  reset workspace /path/to/clone to 326d1e1cc0e97054cef91f9e918829ea06fb6c91 — where the card entered Review from Work: discard 1 changed path(s) and 1 commit(s) made since:
      commit 80773a326b17 Review: Card 2: Add negate(a)
      PUBLISHED
  move the card from Done to Work, idle
```

When the card entered the stage with uncommitted files, nexus saved them at that moment, and the
plan of a rerun or a backward `mv` says it puts them back after the reset. It lists the first five,
and discards only what the undone stages changed:

```text
  reset workspace /path/to/clone to 35e0ae4c8b625c2a825421917bfec37cbd98940f — where the card entered Work from Design, then restore 2 uncommitted path(s) it entered with: notes.txt, spec.md; discard 1 changed path(s) and 1 commit(s) made since:
      commit c960a1213509 Work: first try
      scratch.txt
```

After the rerun, `git status` in the workspace reads as it did when the card entered the stage:
the same files modified, staged, deleted and untracked, with the same content. A file the current
stage changed further is listed as discarded and goes back to how the earlier stage left it.
`nexus transit logs <card>` ends the stage's `workspace-entered` line with
`<n> uncommitted path(s), saved as <id>`. Nexus keeps the saved files in the workspace's own git,
under `refs/worktree/transit/entry/`; deleting those refs makes a later rerun or backward `mv` refuse.

A card sent back to a stage, such as Review returning it to Work, enters it again: a rerun of that
visit keeps the first visit's commits and Review's.

A backward `mv` resets the workspace after the stages' reverse scripts have run, so it also
discards any file they leave behind.

When a stage was skipped, or a card was routed back and forth, the commit a backward `mv` resets to
is still where the card first entered a later stage on its latest pass. Commits made before that
pass stay, even when they came from a stage the move reverses.

##### Which visit a rerun undoes

| The card's current visit of the stage | What `rerun` undoes |
|---|---|
| Has run | That visit |
| Has not run, and a backward `mv` brought the card back | The visit the card had before that move, unless an earlier backward move past the stage already undid it |
| Has not run, and the card is back for another reason, such as Review sending it to Work with `return_to` | Nothing: the card is set idle, and no deliverable or commit is removed |

On a git workspace the rerun removes only that visit's deliverables; on a `tmpdir` workspace, or
a stage with no workspace, it removes every deliverable of the stage.

So `nexus transit mv 2 Work` from Done, then `nexus transit rerun 2`, leaves the clone at Design's
commit with the specification in place:

```text
$ nexus transit rerun 2
  remove deliverable "implementation-record" (implementation-record, from Work): transit/add-negate-a/Work-implementation-record.md
  reset workspace /path/to/clone to fb0c05d39c2637c1a42f12d00a2732b310b7f3ae — where the card entered Work from Design: discard 0 changed path(s) and 1 commit(s) made since:
      commit 326d1e1cc0e9 Work: Card 2: Add negate(a)
```

A running `daemon` dispatches a card moved back to an automatic stage at once. Once that run has
started, `rerun` undoes the new visit instead, back to where the card entered it. To redo the stage
from the earlier visit's start, run the `mv` and the `rerun` while no `daemon`, `run` or `tick` is
working the board.

##### When a reset refuses

On a git workspace, `rerun` and a backward `mv` refuse and change nothing when, for a visit they
would undo:

- the card entered the stage under an older nexus, which did not record the commit it entered at,
  or did not save the uncommitted files it entered with;
- the card entered the stage with uncommitted files nexus could not save (the `logs` line ends
  `not saved: <why>`, for example when the index had unmerged paths), or nexus would not run
  `git status` there to check (the workspace's git config was not safe to run);
- the workspace no longer holds the uncommitted files nexus saved; the refusal names the ref;
- the commit the card entered at no longer exists in the workspace.

##### Starting a stage over from the current start point

`nexus transit rerun <card> --from-main` resets the card's `git-clone` or `git-worktree` workspace
to the tip of the provider's `start_point` as it is now, instead of to where the card entered the
stage. Use it when the base branch has moved on, for example after other cards merged, and the stage
should run again on top of it. `nexus transit retry <card> --from-main` does the same and never
continues the session.

| Workspace (`workspace_provider`) | The tip `--from-main` resets to |
|---|---|
| `git-clone` with `fetch: true` or `fetch: every_run` | Origin's `start_point` branch, or the branch origin's `HEAD` names, fetched when you run the command |
| `git-clone` without `fetch`, `git-worktree` | What `start_point` names in the project's checkout when you run the command |

The plan and the done line name the full commit:

```text
$ nexus transit rerun 1 --from-main
card 1 "fm" — nexus transit rerun will:
  reset workspace /work/clones/crd_… to 007dd870a654cbed537d20ee5b3469627863b588 — the tip of HEAD now, read in /work/repo — and make it the workspace's base in place of 8eafa2848f70: discard 0 changed path(s) and 1 commit(s) HEAD does not contain:
      commit 3c1f0a9e27d4 Plan: half done
  set the card idle in Plan
...
card 1 is idle in Plan with this stage's work removed; its workspace /work/clones/crd_… starts from 007dd870a654cbed537d20ee5b3469627863b588, the tip of HEAD; the next tick runs it from the start
```

That commit becomes the workspace's base:

- a later `rerun` of the same visit, without the flag, resets to it;
- `delete` resets to it;
- `archive` does not count the start point's new commits as unpushed work.

`retry --from-main` prints
`warning: retry --from-main does not continue card <n>'s session: it reruns "<stage>" from <start_point> at <commit> instead.`
In `nexus transit logs <card>`, the `card-rerun` line gains `from main <start_point> <commit>`
(and `degraded from retry` for a retry), and a new `workspace-entered` line at that commit ends
`by rerun --from-main`.

Without `--from-main`, `rerun` and `retry` reset to where the card entered the stage, whatever the
start point has done since, so a rerun is reproducible. A stage whose provider sets
[`fetch: every_run`](preset.md#a-new-clone-for-every-run-fetch-every_run) is the exception: its
next run gets a new clone of origin's `start_point` whichever command sent it back.

`--from-main` refuses and changes nothing when:

- the card's branch holds commits from earlier stages that the start point does not contain. The
  refusal lists up to five; merge them into the start point first, or rerun without the flag;
- the card entered the stage with uncommitted files, which were made on the old commit;
- a run holds the card. `nexus transit stop <card>` ends it first;
- the stage has no `git-clone` or `git-worktree` workspace on this host: `tmpdir`, `none`, or a
  clone deleted from disk;
- a plain rerun would refuse for one of the reasons in [When a reset refuses](#when-a-reset-refuses);
- with `fetch: true`, origin cannot be fetched: `card <n>'s workspace <path> could not fetch start point "<start_point>" from <url>: <cause>: <what to do>; git said: <git's words>`.
  The cause is `no credentials`, `credential refused`, `wrong scope` or `no access`; see
  [When origin refuses a fetch](preset.md#when-origin-refuses-a-fetch). Without a known cause the
  message ends with git's words alone.

The fetch from origin uses your own git config and credentials, so a credential helper,
`url.<base>.insteadOf` or `core.sshCommand` you set applies: if a plain `git fetch` of origin works
in a terminal without a prompt, `--from-main` works on a private repository too. `restart` fetches
the same way. The fetched commits are kept in `<base>/.nexus-transit/fetch.git`; see
[Starting each clone from origin](preset.md#starting-each-clone-from-origin).

##### Sending a card back to start over from the current start point

`nexus transit restart <card> <stage>[.<track>]` sends the card back to an earlier stage and starts
that stage over on top of the current tip of the workspace's `start_point`. Use it when a card's
pull request no longer rebases on the current main and an earlier stage must redo the work. In one
step, with the card held the whole time, it:

1. runs the `reverse` script of each stage it passes and removes their deliverables, as a backward
   `mv` does. Notes stay;
2. resets the target stage's `git-clone` or `git-worktree` workspace to the current tip of
   `start_point`, read as [`--from-main`](#starting-a-stage-over-from-the-current-start-point) reads
   it, and makes that tip the workspace's base. Every commit and changed file the tip lacks is
   discarded;
3. leaves the card idle at the target, so the next tick runs it from the start.

A running `daemon` cannot start the stage on the old base in between: until the board is written the
card is still at its old stage, and once it is written the workspace already starts from the new tip.

The plan lists every commit and path it discards before it acts:

```text
$ nexus transit restart 1 Plan
card 1 "Rate limits" — nexus transit restart will:
  run the reverse script of "Ship" in /work/clones/crd_…; its output goes to /work/…/reverse-….log
  run the reverse script of "Build" in /work/clones/crd_…; its output goes to /work/…/reverse-….log
  remove deliverable "build-record" (doc, from Build): https://example.test/build-record
  remove deliverable "ship-record" (doc, from Ship): https://example.test/ship-record
  reset workspace /work/clones/crd_… to 5273c6ec8a58a39f64c4a05b314f23b4cdd87304 — the tip of main now, fetched from /work/origin.git — and make it the workspace's base in place of 1d1d282667ea: discard 0 changed path(s) and 2 commit(s) main does not contain:
      commit 94fa35fa5dde Build: the work
      commit 1f781c287338 Plan: the plan
  move the card from Ship to Plan, idle
It keeps: the title, the epic, 0 field(s), 0 dependencies, the notes for "Plan", and the card's history.
Nexus does not close or change the card's pull request; a reverse script of the preset or a person does that.
...
card 1 moved back from Ship to Plan and starts over from 5273c6ec8a58a39f64c4a05b314f23b4cdd87304, the tip of main; 2 commit(s) and 0 changed path(s) were discarded; the next tick runs Plan. Nexus did not close the card's pull request; a reverse script of the preset or a person does that.
```

Nexus never closes, reopens or edits a pull request. A preset that wants the old pull request closed
does it in a stage's `reverse` script, which `restart` runs; otherwise a person closes it.

In `nexus transit logs <card>` the restart is one `card-restarted` line naming the new base, the
base it replaced and the first three commits it discarded (`--json` holds all of them, up to 200,
and their count). `history` names the change `restarted`:

```text
card-restarted  Ship → Plan · from main main 5273c6ec8a58 (was 1d1d282667ea) · discarded 2 commit(s): 94fa35fa5dde Build: the work; 1f781c287338 Plan: the plan · removed 2 deliverable(s), 0 path(s) · reversed Ship, Build  by me via nexus transit restart
```

A workspace that is not on this host is not reset: the done line says the target's next run makes
it from the tip of `start_point` then. In every case the card's old branch is thrown away: a workspace made after the restart starts from `start_point`, not from a
branch [`keep_branch`](preset.md#giving-a-finished-cards-workspace-back) kept or the card's branch on
origin, until the card's branch is pushed again.

`restart` refuses, changes nothing, and names the command to run instead when:

| The card or target | Run instead |
|---|---|
| The target comes after the card's stage | `nexus transit mv <card> <stage>` |
| The target is the card's own stage | `nexus transit rerun <card> --from-main` |
| The target is another track of the card's own stage | `nexus transit mv <card> <stage>.<track>` |
| A run holds the card | `nexus transit stop <card>`, then `restart` again |
| The target stage has no workspace, or a `tmpdir` | `nexus transit mv <card> <stage>`, which moves it back without a reset |
| The workspace holds commits, or uncommitted files, from stages before the target that the tip lacks | `nexus transit restart <card> <first stage>`, the first stage that worked in that workspace, or `nexus transit mv <card> <stage>` when there is none before the target |
| An earlier stage worked in the workspace, and it is not on this host | The same as the row above |
| With `fetch: true`, origin cannot be fetched | Nothing; the refusal quotes git |

#### What `archive` does to the card's workspace

`archive` stops the card's runs, then removes each workspace the card has, unless removing it would
lose work. Its plan lists each workspace, and it asks first; without a terminal it needs `--yes`.
A card with no workspace is archived without asking.

| Workspace (`workspace_provider`) | Removed, unless |
|---|---|
| `git-clone` | it has uncommitted changes, or commits that neither a remote-tracking ref nor [`start_point`](preset.md#work-already-merged-into-start_point) holds |
| `git-worktree` | it has uncommitted changes, or is locked |
| `tmpdir` | never kept: the folder is removed with everything in it |

A removed workspace frees its place in the provider's `budget`, so a card waiting on the budget can
run. A kept workspace stays on disk and keeps its place in the `budget`. The card is archived either
way, and the output quotes why the workspace was kept:

```text
card 2 archived; its deliverables and notes stay
workspace /work/clones/crd_… kept: workspace /work/clones/crd_… has 1 unpushed commit(s) on transit/crd_… (1); push them, or reset the workspace and delete the refs that hold them, then tear it down again
it still holds a place in the git-clone workspace budget; once that is dealt with, nexus transit archive 2 tears it down
```

Once the work is pushed or discarded, run `nexus transit archive <card>` again. On an archived card
it removes the workspace it still has, and prints `card <n> is already archived` and a line per
workspace.

Any archived card's workspace on disk counts against the `budget`. That includes a card archived
because `import --watch` saw its card file deleted, which removes no workspace. `run`, `tick` and `show` name such a card in the wait:

```text
workspace-budget: the git-clone workspace provider holds 2 of 2 workspaces (budget); held by #2 "unpushed" (Done, archived), #3 "third" (Done); released when one of those workspaces is torn down
```

A [shelved](preset.md#parking-a-card-gives-its-clone-back) workspace stays in its store and holds
no `budget` place; `archive` lists it under what it keeps and prints
`workspace <path> stays shelved in <store>; it holds no place in the workspace budget`.

`show` on an archived card prints `workspace released <time> UTC · was <path>` once its workspace
is removed, or `workspace <path> · present · base <commit> … · kept when the card was archived`
while it is kept.

`archive` finds the card's workspace through the preset. When it reads no preset, it removes
nothing and says `no preset was read, so any workspace it has stays`. A preset file that exists but
does not load also prints its problems as `warning:` lines first.

#### A resolved card that stays stalled

Nothing runs a stalled card, so resolving its needs-a-person item leaves it where it is until a
person moves it on. [What needs you](#what-needs-you) lists such a card as `stalled`:

```text
card 1  Design  stalled  since 2026-11-03 16:33 UTC  First design card
    its needs-a-person item was resolved, but nothing runs a stalled card until a person moves it on
    $ nexus transit retry 1
      keeps everything if Design's session can be continued; else drops this visit's commits and deliverables at Design and starts a new conversation. Preview: nexus transit retry 1 --dry-run
    $ nexus transit mv 1 Work
      drops nothing: keeps every commit, deliverable and Design's conversation; Work runs next
    $ nexus transit park 1
      drops nothing: keeps every commit, deliverable and conversation; nothing runs the card until nexus transit retry 1
```

`show` gives the card a `resolved` line, then the same `$` lines with what each keeps and drops, and
`resolve` a done line naming the same moves:

| Command | In the hint |
|---|---|
| The stage's [`unblock`](preset.md#unblock-commands) commands | First, when the preset gives the stage an `unblock` |
| `retry <n>` | Unless the card's stage runs nothing, the preset has no such stage, or the stage's `unblock` hides `retry` |
| `mv <n> <next>` | Unless the stage's `unblock` hides `mv`. `<next>` is the next stage, on a branch stage's `default_track`. It reads `<stage>` at the last stage, before a branch stage with no `default_track`, when the preset has no such stage, when no preset could be read, and always in `resolve`'s done line |
| `restart <n> <stage>` | In `show`, as in [the needs list](#restart-on-a-stalled-card) |
| `park <n>` | Unless the stage's `unblock` hides them |

### Talking to a card's capsule

| Command | What it does |
|---|---|
| `attach <card> [--member <name>] [--track <name>]` | Watches the card's live run, with the messages sent to it above its replies. `s` then `y` steers; Ctrl+C leaves it running |
| `resume <card> [--track <name>]` | Refused on every model stage, with a line that points at `retry`; exits 1 |

Every model stage runs a team with `mur run --roster`, which takes no `--resume`, so there is no
session for a chat to reopen. `resume` prints why on stderr, exits 1, and writes nothing to the
board. `retry` continues the lead's conversation instead:

```text
card 6 ran as team frm_… at Review; mur run --roster takes no --resume, so there is no session to reopen. nexus transit retry 6 continues the lead's conversation
```

A run a nexus before 0.6.0 recorded as a single capsule's session gets the same answer, naming its
session: `card 6 ran session ses_… at Review, and every model stage now runs as a team; …`. A
script run is refused with `card <n>'s run at <Stage> was a script (<scr_…>): a script is not
resumed; nexus transit retry <n> runs it again`. `show` never offers `resume`.

`attach` on a card whose team is not running says `its team is not running, so there is nothing to
attach to`.

### The board tool

The board tool lets a capsule act on one board through verbs its manifest grants, without a shell.
[How to give a capsule the board tool](../how-to/give-a-capsule-the-board-tool.md) walks through it.

| Command | What it does |
|---|---|
| `serve --port <n> [--key-file <path>]` | Serves the board tool for the project on `127.0.0.1:<n>` until Ctrl+C or SIGTERM, then exits 0. `0` picks a free port. Prints `serving the board tool for <dir> on http://127.0.0.1:<port>` and `key: <path>`, then one line per call |

| Option | Effect |
|---|---|
| `--port <n>` | Required. An integer from 0 to 65535. A missing or bad value exits 2. A port in use exits 1 with `nexus transit serve: port <n> on 127.0.0.1 is already in use` |
| `--project <dir>` | The board served. A project with no board exits 1 with `nexus transit: no board in <dir>: <file> does not exist` |
| `--preset <file>` | Passed to every verb whose command reads the preset |
| `--key-file <path>` | Where the key is kept. Default: `tool.key` beside the machine file (`~/.nexus/transit/tool.key`, or beside `$NEXUS_TRANSIT_MACHINE_FILE`) |

The key is 32 random bytes as 64 hex digits. `serve` writes it with mode 0600 when the file is
missing, and reuses it when the file holds 64 hex digits. It never appears in an answer or a call
line. Each call line reads `<YYYY-MM-DD HH:MM:SS> UTC  <actor or ->  <verb or ->  ok|refused <code>`.

#### The grant

The grant is the `config:` block of the relay's entry in the capsule's manifest:

| Key | Required | Value |
|---|---|---|
| `board` | yes | The project directory, as an absolute path. It must resolve to the project `serve` serves |
| `verbs` | yes | A non-empty list of verb names, or the groups `read`, `act` and `author`, which stand for their verbs. `log add` belongs to no group |
| `protect` | no | A list of stage names |

Any other key is refused. `help` is
always allowed: its `result` is
`{board, verbs: [{verb, group, fields: {<name>: {type, required}}}], protect}`,
for the granted verbs in the order below.

Under `protect`, `mv`, `restart`, `add` (into `stage`, default the preset's first stage) and an `event` that would
confirm a card's wait are checked against the protected stages:

| Move | Under `protect` |
|---|---|
| Into a protected stage | Refused `protected-stage` |
| Forward out of, or past, a protected stage | Refused `protected-stage` |
| Backward, or among the stages before a protected one | Allowed |
| `add` into the preset's first stage when that stage is protected | Allowed. The capsule still cannot move the card forward out of it |

A person's own commands carry no protected stages.

#### Verbs

Each verb runs one `nexus transit` command for the served project, as named, with its options and
refusals. Read verbs answer the command's `--json` output. Fields are optional unless marked `!`.

| Verb | Group | Command | Fields |
|---|---|---|---|
| `status` | read | `status --json` | — |
| `needs` | read | `needs --json`: [what needs you](#what-needs-you), the same for every capsule | — |
| `ls` | read | `ls --json` | `stage`, `all` (bool) |
| `show` | read | `show <card> --json` | `card!`, `at` |
| `deliverables` | read | `deliverables <card> --json` | `card!`, `kind`, `all` (bool) |
| `logs` | read | `logs <card> --json`, one result per line | `card!`, `limit` |
| `log` | read | `log --json`, one result per line | `card`, `actor`, `limit`, `at` |
| `history` | read | `history [<card>] --json` | `card`, `limit` |
| `mv` | act | `mv <card> <to> --yes` | `card!`, `to!` (`<stage>[.<track>]`) |
| `restart` | act | `restart <card> <to> --yes` | `card!`, `to!` (`<stage>[.<track>]`) |
| `retry`, `rerun`, `stop`, `archive` | act | `<verb> <card> --yes` | `card!` |
| `park` | act | `park <card>` | `card!` |
| `resolve` | act | `resolve <card>` | `card!`, `note` |
| `event` | act | `event <name> --card <card>` | `name!`, `card!`, `note` |
| `add` | author | `add <title> --json` | `title!`, `epic`, `stage`, `dependsOn` (cards), `fields` (name to text or number) |
| `edit` | author | `edit <card>` | `card!`, `title`, `epic`, `fields`, `unset` (names) |
| `dep` | author | `dep <op> <card> --on <on>` | `op!` (`add` or `rm`), `card!`, `on!` |
| `log add` | — | `log add <what>` | `what!`, `card` |

| Field type | Accepts |
|---|---|
| card | A card number (JSON number), or a string holding a number, a `crd_` id or a legacy id. A string starting with `-` is refused |
| text | Non-blank, at most 4000 characters, no NUL |
| `limit`, `run` | An integer, 1 or more |
| cards (`dependsOn`) | A list of cards, or that list as JSON text, such as `"[1]"` |
| `fields` | An object of field name to text or number, naming at least one field, or that object as JSON text, such as `"{\"kind\":\"child\"}"` |
| names (`unset`) | A non-empty list of text names, or that list as JSON text, such as `"[\"notes\"]"` |

JSON text is decoded once and then checked like the list or object it holds. Text that is not
JSON, or that decodes to another shape, is refused as `bad-input` with a message naming the field,
and nothing is written.

Every act, author and `log add` verb needs a `reason`: non-blank text, trimmed, line breaks made
spaces, at most 1000 characters. Read verbs ignore it. Any key a verb does not list is refused, so
no input reaches `--project`, `--preset`, `-f`, `--output`, `--show` or a command that needs a
terminal. The tool answers no question: a command that would ask a person is refused, such as a
backward move that would run the `reverse` script of a stage with `reverse_unattended: false`.

#### The call

The relay calls `POST /v1/call` with `Authorization: Bearer <key>` and one JSON envelope:

```json
{"envelope":1,"capsule":"ops-1","session":"ses_019ed2af53da75c2aefee84ee10c34af","config":{"board":"/srv/shop","verbs":["read","retry"]},"input":{"verb":"retry","card":1,"reason":"flaky network"}}
```

| Key | Value |
|---|---|
| `envelope` | `1` |
| `capsule` | The capsule's name: a letter or digit, then up to 127 letters, digits, `.`, `_`, `/`, `@` or `-` |
| `session` | `ses_` and 32 lowercase hex digits |
| `config` | The grant, as the manifest states it |
| `input` | The model's input: `verb`, the verb's fields, and `reason` |

The answer is one JSON document, with status 200 (`logged` entries shortened here):

```json
{"ok":true,"verb":"retry","effect":"mutate","result":null,"output":"card 1 is idle in Build with this stage's work removed; the next tick runs it from the start","logged":[{"eventId":"evt_01a1b4a24cbe73c8931e692a1cb3b3ba","kind":"card-rerun","actor":"capsule ops-1 session ses_019ed2af53da75c2aefee84ee10c34af via nexus transit retry","actorReason":"flaky network","number":1,"address":"Build","what":"card-rerun  Build · was stalled · …"}]}
```

| Key | Value |
|---|---|
| `ok` | Whether the verb did what it was asked |
| `verb` | The verb, or `null` when the call was refused before one was known |
| `effect` | `read`, `mutate` (a write that succeeded) or `none` (a refusal) |
| `result` | The command's JSON document, or its JSON lines as an array; `null` for a verb that prints text |
| `output` | The command's text, trimmed, for a verb that prints text; else `null` |
| `logged` | For a write, every entry it added to [the board's log](#the-boards-log), in `log --json`'s shape; for a read, `[]` |
| `error` | On a refusal: `{code, message}`. `message` is one line for every refusal the tool makes itself, except that `not-granted` and `protected-stage` add a [`to move it:`](#who-can-make-a-refused-move) line |
| `exit` | On a refusal by the command: its exit code |

Every write acts as `capsule <capsule> session <session> via nexus transit <command>`, with
`<command>` such as `retry`, `dep add` or `log add`. That actor is on its events, its commits in
`history`, and its lines in `log`; the reason is on its events as `actorReason` and in its commits
as `Reason: <text>`. Reads and refusals write nothing on the board.

| `error.code` | When |
|---|---|
| `bad-envelope` | The body is not an object with `"envelope": 1` |
| `bad-identity` | `capsule` or `session` does not have the shape above |
| `bad-grant` | The grant is missing or malformed, or protects a stage the preset does not have |
| `wrong-board` | The grant's `board` is not the served project, or does not exist |
| `unknown-verb` | `input.verb` is not a verb |
| `not-granted` | The verb is not in the grant: `nexus transit tool: <verb> is not granted to capsule <name>; granted: <list>`, then `to move it: a person runs <command>` |
| `bad-input` | A field the verb does not take, a required field missing, or a value of the wrong shape |
| `no-reason` | A write verb with no `reason`, or a blank one |
| `unavailable` | This nexus has no command for the verb |
| `protected-stage` | The move would enter, leave forward or pass a protected stage. The message ends with `to move it: a person runs <command>` |
| Any [JSON error code](#errors), or an [`add --json`](#add-json) code | The command refused: its code and message |
| `failed` | The command refused with no code; `message` is its stderr |

Before the envelope is read, `serve` itself refuses with a status and `{"error":{"code","message"}}`:

| Status | `code` | When |
|---|---|---|
| 404 | `not-found` | A path other than `/v1/call` |
| 405 | `method` | A method other than `POST` |
| 401 | `unauthorized` | No `Authorization` header, or one that is not exactly `Bearer <key>` |
| 413 | `too-large` | A body over 1 MiB |
| 400 | `bad-envelope` | A body that is not JSON |

Calls run one at a time, in the order they arrive.

#### Who can make a refused move

A refusal that a person can get past ends with one more line, `to move it: a person runs <command>`,
naming the command to run from the board's project folder. A refusal no one can get past ends with
`to move it: no one can; <why>`. Under `--json` the line is the last line of `error.message`.

| Refusal | Last line |
|---|---|
| Board tool `protected-stage` | `to move it: a person runs nexus transit mv 1 Review` (the refused command) |
| Board tool `not-granted` | `to move it: a person runs <the refused command>` |

Other refusals end without this line.

#### The relay: `murmur/tool-transit-board-relay`

The relay is published from murmur-artifacts. It holds no key and knows no verb:

| Side | What it does |
|---|---|
| Kind | A WASM tool (`runtime: tool`). A native tool is given neither a gateway nor the capsule name and session id |
| Reads | `MURMUR_ARTIFACT_CONFIG` (the grant), `MURMUR_CAPSULE_NAME`, `MURMUR_SESSION_ID` and `MURMUR_GATEWAY_ENDPOINT` |
| Sends | The envelope above to `MURMUR_GATEWAY_ENDPOINT` + `/v1/call`, with the model's input as `input` and the parsed `MURMUR_ARTIFACT_CONFIG` (or `null` when unset) as `config` |
| Key | Its `upstream_auth` is `header: Authorization`, `value: "Bearer {key}"`; the capsule's runtime attaches the key from `gateway.api_key` |
| Returns | The answer body as the tool result; status passes when `ok` is `true`; `state_effect` is `read` for `effect: read` and `mutate` for `effect: mutate` |

### Writing an operator capsule

`nexus transit operator init` writes a ready operator capsule for the board and starts nothing.
[How to run an operator capsule](../how-to/run-an-operator-capsule.md) walks through running it.

```text
nexus transit operator init [--name <n>] [--project <dir>] [--preset <file>] [--model <choice>] [--tool-port <n>]
```

| Flag | Meaning |
|---|---|
| `--name <n>` | The folder `.nexus/transit/operators/<n>/` and the name the README subscribes. Default `operator`. 1 to 20 characters: lowercase letters, digits and hyphens, starting with a letter or digit |
| `--project <dir>` | The board's project. Default: the current folder |
| `--preset <file>` | The preset read for its gated stages, its workspaces, its [`operator:`](preset.md#operator) block. Default `<project>/.nexus/transit/preset.yaml`. Loaded without running `mur doctor` |
| `--model <choice>` | `anthropic` (default), `openai` or `claude-subscription`: the driver, and on `anthropic` and `openai` the model, `inference.thinking: enabled`, the gateway and `murmur/hook-compact` |
| `--tool-port <n>` | The port in the relay's `gateway.endpoint` and in the README's `serve --port`. An integer from 1 to 65535. Default: `40000 + (the first 8 hex digits of sha256(<project real path>) mod 10000)`, the same on every run |

It writes into `<project>/.nexus/transit/operators/<name>/`:

| File | What it holds |
|---|---|
| `murmur.yaml` | A standing capsule (`task_acceptance: queue`, `queue_depth: 8`, `after_task: sleep`, `conversation: threaded`) with a bearer-token door, `shell.allow` of `git`, `cat`, `ls`, `head`, `tail`, `wc`, `grep`, `find`, `sed` and `diff`, `murmur/tool-transit-board-relay` reaching `http://127.0.0.1:<tool-port>` with `api_key: ${NEXUS_TRANSIT_TOOL_KEY}`. On `claude-subscription`, also the harness grant Claude Code needs: `capabilities.harness.paths` (`~/.claude`, `read-write`) and `capabilities.network.allow` (`api.anthropic.com`), and `CLAUDE_CODE_OAUTH_TOKEN` in `capabilities.env.allow`, so a [setup token](#claude-code-with-a-setup-token) works in place of a login |
| `instructions.md` | The capsule's system prompt: each verb the grant holds with one line on what it does to a card, the protected stages and the move rule for the move verbs it holds (`mv`, `restart`, `event`, `add`), and the escalation procedure. When the grant holds `add`, its line names the preset's first stage as where new cards start and tells the capsule to always name a stage |
| `README.md` | The grant, the protected stages and the versions pinned; the commands that serve the board tool, store its key, install and start the capsule, subscribe and check it, attach from another machine, stop it and change its grant, with this board's values |
| `.operator-init.json` | The record of what init last wrote, and the grant it described: `{"operatorInit":1,"files":{"<file>":"sha256:<hex>",…},"grant":{"verbs":[…],"protect":[…]}}` |

The files describe one grant, the relay's `config:` (see [the grant](#the-grant)):

| Preset and operator folder | Grant |
|---|---|
| The preset has an [`operator:`](preset.md#operator) block, and the folder has no `murmur.yaml` or one init wrote and you have not changed | The block's grant: its `verbs` as written (default the reference verbs), `protect:` every stage a person gates plus the block's `protect`, in preset order |
| The preset has an `operator:` block, and you changed `murmur.yaml` | The block's grant, when your `murmur.yaml` holds the same grant (verbs and protect, each as a set); your file is kept. Otherwise init refuses (see below) |
| No `operator:` block, and no `murmur.yaml` yet (a new operator) | The reference grant: `board: <project real path>`, `verbs: [read, retry, rerun, park, resolve, "log add"]`, and `protect:` every stage whose `advance_on` is `manual` or `external_confirmation`, in preset order, except the last stage, which advances into nothing. `protect: []` when there is none |
| No `operator:` block, and a `murmur.yaml` (followed through a symlink) | The `config:` of its one `murmur/tool-transit-board-relay` entry, read as the board tool reads it. The fresh `murmur.yaml` keeps your `verbs` and `protect` as you wrote them, with `board: <project real path>` |

What `instructions.md` says about moves follows the move verbs the grant holds (`mv`, `restart`,
`event`, `add`) and its `protect`:

| Grant | `instructions.md` says |
|---|---|
| No move verb | The capsule has no move verb, and never asks a person to move a card for it |
| A move verb, stages protected | No move may take a card into, forward out of or past a protected stage; backward moves, and forward moves that neither enter nor pass one, are the capsule's. When the grant holds `add` and protects the first stage, one more sentence: `add` may place a new card there, and moving it forward out of that stage stays with a person |
| A move verb, nothing protected | The tool refuses none of its moves; it moves a card only when the card's state calls for it |

When the grant lacks any of `show`, `logs`, `log`, `log add`, `retry` or `rerun`, the escalation
procedure opens with a line telling the capsule to skip a step whose verb it does not hold.

The capsule's work folder, the README's `mur run --workdir`, is where the first workspace provider of a stage or track that runs work keeps
its workspaces: a `git-clone` or `git-worktree` provider's base, a `tmpdir` provider's root. A
preset with none gives a `mur run` with no `--workdir`. A provider that cannot be read prints
`note: could not find where <stage>'s workspaces live: <reason>` on stderr and is left out.

Every artifact version is the one `mur install <artifact>` picks: the driver, `murmur/hook-compact`
on `anthropic` and `openai`, then the relay. The operator folder gets no
`murmur.lock` or `.murmur/` from init; your own `mur install` there (README step 3) installs those
versions. init never runs a capsule, changes the board, makes the tool key, or registers a
subscriber.

Each file is placed by what is on disk:

| On disk | What init does | Line printed |
|---|---|---|
| Nothing | Writes it | `wrote     <path>` |
| The same bytes as the fresh copy | Leaves it | `unchanged <path>` |
| The bytes init last wrote, by the record | Replaces it | `refreshed <path>` |
| Anything else: changed, no record, a symlink, not a file | Keeps it, and writes the fresh copy to `<path>.new` | `kept      <path> (changed since operator init wrote it); the fresh copy is <path>.new — compare with diff` |

init deletes nothing, and never writes through a symlink. A kept file stays kept on later runs,
until you delete it or make it match the fresh copy. A kept `murmur.yaml`'s `murmur.yaml.new` carries
the grant from your `murmur.yaml`, so `diff murmur.yaml murmur.yaml.new` shows only what init owns,
such as the pinned versions and the harness grant.

After the file lines it prints, in order:

| Line | When |
|---|---|
| `versions: <artifact> <version>, …` | Always, in manifest order |
| `grant: the preset's operator: block in <preset>`, `grant: read from <operator folder>/murmur.yaml` or `grant: the reference grant (a new operator)` | Always |
| `verbs: <verb>, …` | Always: every verb the grant holds, groups expanded |
| `protected stages: <list>` (or `none`) | Always |
| `unchanged since the last init`, or `changed since the last init: verbs added …; verbs removed …; protect added …; protect removed …` (only the parts that changed) | When the folder already had a `murmur.yaml`; compared with the grant `.operator-init.json` recorded, else with the reference grant |
| `nothing was started and nothing was subscribed. To run it, on this host:`, the six numbered commands of the README's Start section, and the README's path | Always |

It exits 0. These notes go to stderr, and change nothing else:

| Cause | Note |
|---|---|
| The grant's `board` is not this project | `note: murmur.yaml grants the board <board>, not <project>; the board tool refuses every call until they match. The fresh murmur.yaml.new grants <project>.` |
| `protect` names a stage the preset lacks | `note: the capsule's grant protects "<stage>", which is not a stage of this board's preset; its stages are <stages>; the board tool refuses every move under this grant until murmur.yaml is fixed` |
| `murmur.yaml` was kept and declares `murmur/skill-transit-operator` | `note: murmur.yaml declares murmur/skill-transit-operator, which no release publishes, so mur install fails until that entry is removed; murmur.yaml.new has none` |
| `murmur.yaml` was kept, its driver runs on `transport: process`, and it lacks a `capabilities.harness.paths` or `capabilities.network.allow` entry that driver needs | `note: murmur.yaml was kept and lacks the harness grant its driver needs, so mur refuses its launch with E-CAP-021; copy capabilities.harness and capabilities.network from murmur.yaml.new` |

Refusals change nothing under `.nexus/transit/operators/` and print on stderr:

| Exit | Cause | Message |
|---|---|---|
| 2 | No subcommand, or one other than `init` | `nexus transit operator: the only subcommand is init`, then the usage hint |
| 2 | A bad `--name`, `--model` or `--tool-port` | `nexus transit operator init: --name "<n>": <reason>`, `… --model must be one of anthropic, openai, claude-subscription, got "<m>"`, `… --tool-port must be an integer from 1 to 65535, got "<n>"` |
| 1 | No board | `nexus transit: no board in <dir>: <content file> does not exist` |
| 1 | No preset | `nexus transit operator: no preset at <file>; write one there, or name another file with --preset` |
| 1 | A preset that does not load | `nexus transit operator: the preset <file> did not load`, then one line per problem |
| 1 | The operator folder is a file | `nexus transit operator: <path> exists and is not a directory; move it away, or pick another --name` |
| 1 | The operator's `murmur.yaml` cannot be read, does not parse, has no `artifacts:` list, declares the relay never or twice, or holds a grant the board tool refuses | `nexus transit operator: <path>/murmur.yaml <reason>`, then `fix it, or move it away to start again from the reference grant` (with an `operator:` block: `fix it, or move it away to write it from the preset`), then `nothing was written`; no `mur` runs |
| 1 | The preset has an `operator:` block, and you changed `murmur.yaml` to hold a different grant | `nexus transit operator: <path>/murmur.yaml was changed since operator init wrote it, and the grant it holds is not the preset's operator: block`, a `murmur.yaml:` and a `preset:` line each giving `verbs …; protect …`, then `make them the same (the relay's config: in murmur.yaml, or operator: in <preset>), or move murmur.yaml away to write it from the preset` and `nothing was written`; no `mur` runs |
| 1 | A required artifact does not resolve | ``nexus transit operator: could not resolve <artifact>: `mur install <artifact>` failed.``, mur's `error[<code>]` lines (or the last lines of its output), for `murmur/tool-transit-board-relay` a line saying the relay is published from murmur-artifacts, then `nothing was written` |

The last refusal comes before any file is written: the folder stays absent, or as it was.

# Sessions

A **session** is one run of a capsule. nexus opens one when it launches a capsule, and shows it on
the session screen: the capsule's name and model in the header, with the reasoning effort and
thinking when the manifest sets `inference.effort` and `inference.thinking`, the conversation,
and the input area.

## What a session is made of

| Part | Kept by | What it holds |
|---|---|---|
| The capsule process | `mur` | The running capsule. `mur ps` lists it |
| The conversation record | `mur` | Every message, under a conversation id (`ctx_…`) that continues across sessions |
| The session record | `mur` | The trace of the run, under a session id (`ses_…`). `mur trace show` reads it |
| The presentation cache | nexus, in `.murmur/nexus-history/` | How the transcript was drawn, which the record does not keep, and the turns still running when the last window left |

nexus keeps no list of capsules. What is running comes from `mur ps --json`, and what was said from
`mur`'s records.

## Commits the agent makes

nexus sends what you type to the capsule exactly as you typed it. Commit attribution is in the
capsule's `instructions.md`, in a "Commit attribution" section: when you ask the agent to commit,
every commit it makes ends its message with

```
Co-authored-by: Nexus by Murmur <nexus@murmur.nexus>
```

| The project | What nexus does |
|---|---|
| New, set up by the wizard | Writes the section into `instructions.md` |
| Has an `instructions.md` beside `murmur.yaml` with neither the heading nor the co-author line | Adds the section on the next launch and changes nothing else in the file |
| Has the heading, or the co-author line anywhere | Leaves the file alone, so your own wording stays |
| Has no `instructions.md` beside `murmur.yaml` | Creates none |

nexus edits the file named `instructions.md` beside `murmur.yaml`, whatever
`inference.system_prompt_file` names. A capsule nexus did not launch, such as one reached with
`--url` or a team member you steer, gets no attribution from nexus.

## A browser for the capsule

`murmur/tool-browser` lets the capsule open web pages and files in its work folder in a headless
Chrome, read them as text, click and type, read the console and failed requests, and save
screenshots. It drives a browser already installed on your machine. nexus offers the tool when it
finds one:

| Where | When |
|---|---|
| The first-run wizard | After the model question: `Give this capsule a browser?`, with **Yes** or **No** |
| `/config`, the **Browser tool** row | In a session launched or resumed from a local `murmur.yaml`. A `--url` or watch session has no row |

nexus checks two things when the wizard reaches that step or when `/config` opens, never at
launch:

1. The `mur` on `PATH` can run the tool: `mur version --json` lists the package `murmur:process`.
2. The machine has a browser a capsule can start:

| Platform | Offers | Looks in, in order | Granted as | Link in `~/.nexus/bin` |
|---|---|---|---|---|
| Linux | Chrome's headless shell (`chrome-headless-shell`) | `PATH`; Playwright's cache (`$PLAYWRIGHT_BROWSERS_PATH`, else `~/.cache/ms-playwright`); Puppeteer's cache (`~/.cache/puppeteer`). The newest build wins | `chromium` | `chromium`, to the headless shell |
| macOS | Google Chrome or Chromium on `PATH` as `chromium`, `chromium-browser`, `google-chrome` or `chrome` | `PATH` | that name | none |
| macOS | Google Chrome | `/Applications`, then `~/Applications` | `chrome` | `chrome`, to the app's binary |
| macOS | Chromium | `/Applications`, then `~/Applications` | `chromium` | `chromium`, to the app's binary |

When either check fails, nexus offers nothing and says what is missing. The wizard goes on when
you press Enter:

| What nexus found | What it says |
|---|---|
| A `mur` whose `mur version --json` does not list `murmur:process` | The browser tool needs a mur that lists it, and which browser it found, if any |
| On Linux, only full Google Chrome or Chromium, which do not start inside a contained capsule | Install Chrome's headless shell with `npx @puppeteer/browsers install chrome-headless-shell@stable --path ~/.cache/puppeteer` |
| On Linux, no browser | The same command |
| On macOS, no browser | Install Google Chrome with `brew install --cask google-chrome` or from <https://www.google.com/chrome/> |

`/config` offers the tool once both checks pass.

### What adding it writes

nexus installs the tool with `mur install murmur/tool-browser`, so mur picks the version and pins
it in `murmur.lock`. Then it adds:

- to `murmur.yaml`:
    - a `murmur/tool-browser` artifact entry at that version;
    - the browser's granted name (see the table above) in `capabilities.shell.allow`;
    - on Linux, an `interpreter_runtime` entry for that name with the browser's own folder,
      `/proc`, `/sys`, `/etc/fonts` and `/usr/share/fonts`. Chrome reads the GPU's details under
      `/sys`, and without it Chrome quits on a machine with a PCI graphics card;
    - under `capabilities.resources`, `memory_bytes: 274877906944`, `cgroup_pids_max: 1024` and
      `cgroup_memory_bytes: 4294967296`. A higher value already there is kept;
- to `instructions.md`, an "A browser" section before "Model";
- to `.gitignore`, a `/.tool-browser/` line at the end of its `# Nexus` section. The tool keeps
  each browser's profile, cookies included, and its screenshots in `.tool-browser/`;
- to `~/.nexus/bin`, the link the table above names, if any.

**No** in the wizard writes the same files as a wizard without this step.

`/config` adds the same lines to the project's existing `murmur.yaml`, `instructions.md` and
`.gitignore`, and changes no other line. A missing `.gitignore` is created with a `# Nexus`
section. The changes take effect at the next launch. `/config` changes nothing when
`capabilities.shell.allow` is missing from `murmur.yaml` or is not written one item per line.

A manifest that already declares a tool-browser under any scope, such as `local/tool-browser`,
counts as having the tool: nexus does not add `murmur/tool-browser` beside it.

When adding the tool fails, nexus says why, quoting mur's `error[…]` line, and `/config` offers it
again:

| What failed | The wizard | `/config` |
|---|---|---|
| `mur install`, or the registry could not be reached | Writes the capsule without the browser and opens the session with a `Browser tool not added` warning | Shows the reason on the row |
| A file that is not a link is in the way at `~/.nexus/bin/<name>` | The same; the file is left alone | The same |

### The Browser tool row in `/config`

| The row shows | It means | Left, Right, Space or Tab |
|---|---|---|
| `[off]  on`, `Found <browser> at <path>` | A browser was found | Adds the tool |
| `adding…` | `mur install` is running | Nothing |
| `[on]`, `takes effect at the next launch` | The tool was added | Nothing |
| `[on]`, `murmur.yaml declares <name>` | The manifest has a tool-browser already. To turn it off, remove it from `murmur.yaml` by hand | Nothing |
| `[off]  on`, with a reason | Adding failed | Tries again |
| `not found`, with the install command | No browser the capsule can start | Nothing |
| `not available`, with the reason | The `mur` on `PATH` does not list `murmur:process` | Nothing |

### `~/.nexus/bin` on `PATH`

When the manifest declares a tool-browser, `murmur/tool-browser` or `local/tool-browser` alike,
and `~/.nexus/bin` exists, nexus puts that folder first on `PATH` for that launch, contained or
`--unconfined`. Every other launch keeps `PATH` as it is. To run a manifest that relies on a link
there with `mur run`, put `~/.nexus/bin` first on `PATH` yourself.

`--sealed` removes `capabilities.shell`, so the capsule grants no browser and every browser call
answers that a browser must be granted.

### In the transcript

Each browser call is one row. Text taken from the page is cleaned of terminal control codes
before it is drawn.

| The call | The row |
|---|---|
| Opening a page, or reading it | `Read the page "<title>" — <url> (<n> lines)` |
| Clicking, typing, pressing, choosing, waiting, going back | `Went to <url>`, `Changed the page (+A -R lines)` or `No visible change`, with up to five changed lines and any dialog or console-error note |
| A screenshot | `Saved a screenshot: <path> (<w>x<h>, <n> KB)` |
| Reading the console | `Read <n> console messages`, adding `<m> errors` when there are any, with up to five of them |
| Reading failed requests | `<n> failed requests`, with up to five of them |
| An error | The whole message, wrapped |

The first row after the browser starts has a dim line naming the browser and whether Chrome's own
sandbox is on. While a browser call runs, the working line reads `Using the browser…`.

## Host folders

Host folders are lent to contained capsules in murmur's global config, under `host_paths:` in
`~/.murmur/config.yaml` (see murmur's
[config reference](https://docs.murmur.nexus/reference/config/#host-paths)). nexus never adds,
removes or widens one. Before it launches a capsule, it asks `mur run --explain-scope --json` which
host folders the launch gets, and the header lists them with their access on one line:

```
host paths: /home/me/.cargo (read-write), /home/me/.config/gh (read)
```

| What `mur` reports | What you see |
|---|---|
| No host folders | No `host paths:` line |
| An entry written `~/…` | It is listed, and works: `mur` expands it against your real home folder |
| An absolute entry | It is listed |
| An entry `mur` refuses | The launch stops with `mur`'s own `E-CFG-004` error, naming the entry |
| Nothing nexus can read | No line, and a `Host folders not read` warning. The launch goes ahead |

A `--url` or attached session has no `host paths:` line.

## Unconfined sessions

`nexus --unconfined` launches the capsule with no containment. Its commands, native tools and
harness run as you:

| The session reaches | |
|---|---|
| Home folder | Your real home folder, and with it your harness login |
| Environment | Your whole environment, credentials and tokens included |
| Filesystem and network | The whole host filesystem and network |
| Privilege | `sudo`, wherever your sudoers allows it |

Only the flag turns this on: no project file, `~/.murmur/nexus-config.json` setting or `/config`
entry does. The header says `scope: none` and shows no `host paths:` line, since the session
already reaches every folder. Capsules the session hands work to, such as delegated children, run
contained.

While the session runs, a red banner above the input reports the containment `mur` gives for the
session:

| `mur` reports | The banner says |
|---|---|
| Unconfined, after `--unconfined` | `UNCONFINED — mur reports this session runs as you: …` |
| Unconfined, without `--unconfined` | The same, adding `though nexus did not pass --unconfined`. This happens when murmur's own config sets `containment: unconfined`, or when `--resume` reattaches to a capsule launched with `--unconfined` |
| Contained, after `--unconfined` | `--unconfined was asked for, but mur reports this session contained` |
| Nothing, after `--unconfined` | `--unconfined was asked for, but mur did not report this session's containment`, with `mur`'s reason |

`mur` refuses the launch with `E-RUN-059` when the manifest or a murmur config file declares a
containment floor. The `murmur.yaml` nexus writes declares one:

```yaml
capabilities:
  containment: advisory
```

Delete the `containment:` line to run that capsule unconfined; nexus never removes it for you. A
`mur` whose `mur run` has no `--unconfined` refuses the launch too. Either refusal shows on the
error screen.

An unconfined session keeps its harness conversation under your real home folder. Resuming it
later without `--unconfined`, or resuming a contained session with it, may not find the
conversation.

### Command guard

`murmur/hook-command-guard` is a hook that refuses a shell command matching one of its rules, such
as `rm -rf`, a force push or `mkfs`, before the command runs. Before an unconfined launch, when the
manifest declares no `hook-command-guard` entry under any scope, nexus:

1. runs `mur install murmur/hook-command-guard` in the manifest's folder;
2. adds an entry to `artifacts:` at the version `mur` pinned in `murmur.lock`, with the
   [example rules from the hook's README](https://github.com/murmur-nexus/murmur-artifacts/blob/main/hooks/hook-command-guard/README.md#example-config)
   as its `config:`;
3. opens the session with a `Command guard added` notice naming the manifest.

The rules are yours from then on: edit them in that entry's `config:`, or write `config: {}` to
turn every rule off. Nexus never changes a `hook-command-guard` entry that is already declared.
Once declared, the guard also refuses commands in contained launches of that manifest.

If the guard cannot be added, the launch stops on the error screen and the manifest is unchanged.
That happens when:

- `mur install murmur/hook-command-guard` fails;
- `mur` cannot be started;
- the manifest has no `artifacts:` key, writes it as a `[ … ]` list, or does not parse.

What a refused command looks like depends on the capsule's transport:

| `inference.transport` | The transcript shows |
|---|---|
| `process` (subscription) | A `Refused by hook-command-guard` row where the call was, with the rule and the matched command. The command did not run and the turn goes on |
| `http` | Nothing for the refused call; the agent's reply is the only sign |

The guard stops accidents, not a determined agent: the
[Limits](https://github.com/murmur-nexus/murmur-artifacts/blob/main/hooks/hook-command-guard/README.md#limits)
section of the hook's README lists what it does not read.

## Images a tool returns

When a tool call returns an image, such as a screenshot, a dim line under the call's row shows it:

```
    ⎿ image · 1440x900 · 182 KB · ~/.nexus/attachments/9f2c1a3b….png
```

| The line ends with | Meaning |
|---|---|
| A path | The image is fetched and saved there |
| `fetching…` | nexus is fetching it from the capsule |
| `sha <first 8 hex>` | A resumed session's image, not fetched yet. Opening it fetches it |
| `not fetched: <reason>` | The fetch failed, for example `no longer served by the capsule` after the capsule restarted |

- Images appear only for capsules with `inference.transport: http`, on `mur` 0.9.0 or later. A
  `transport: process` capsule, such as the default Claude Code capsule, sends no images.
- nexus fetches each image from the capsule's door, for a capsule it launched and one reached with
  `--url` alike. It presents the same door token as the session, under the same rule: over https to
  any address, over http only to this machine.
- Images are kept in `~/.nexus/attachments/`, one file per image, named by its sha256. nexus
  deletes the oldest files when the folder passes 256 MB. An image larger than 50 MB is not fetched.

### Opening an image

Enter at an empty prompt opens the session's newest image. A click on an image line opens that
image. What opens depends on the terminal:

| Terminal | What opens |
|---|---|
| kitty, Ghostty | The image, drawn full-screen in nexus. Only PNG is drawn; any other format opens in the system viewer |
| iTerm2, WezTerm | The image, drawn full-screen in nexus |
| Any other | The system viewer: `open` on macOS, `xdg-open` on Linux when `DISPLAY` or `WAYLAND_DISPLAY` is set. With neither, such as over SSH, nexus says where the file is |

The first time an image is opened, nexus asks the terminal to name itself. It draws only when the
answer is one of the terminals above, so a terminal that cannot draw images is never sent image
escape codes. Inside tmux, nexus asks tmux instead. Drawing then needs `set -g allow-passthrough on`
in the tmux config, with tmux running in one of those terminals.

The full-screen view shows one image at a time. Its keys are in
[Keys and slash commands](../reference/keys-and-commands.md#image-viewer-keys).

### Safety checks

A computer-use tool call can carry a safety check. The capsule then holds the call until a person
answers, and nexus shows a panel in place of the input area:

```
safety check — the capsule waits for you before it runs this action
action: computer (call_1)
irrelevant_domain: The page is not the one the task named.
image · 1440x900 · 182 KB · ~/.nexus/attachments/9f2c1a3b….png

[y] allow  [n] refuse  [v] view screenshot
```

| Key | What it does |
|---|---|
| `y` | Allows the action: the capsule runs it |
| `n` | Refuses it: the capsule does not run it, and tells the agent |
| `v` | Opens the screenshot. `y` and `n` still answer from there |

- The panel has no way out other than an answer.
- The screenshot is the task's last image, else the session's. With none, the panel says
  `no screenshot yet`.
- The panel names the tool and its call id, not the call's arguments, because the capsule does not
  send them.
- When a [watched team member](../how-to/watch-team.md) is held by a safety check, the check shows
  in the transcript. Steer to answer it: `s`, then `y`, opens the panel.

## Waiting for a command to succeed

A **trigger** is a wait that nexus runs for you. It fires when a shell command exits 0, when a
clock comes due, or when a [Transit board](#waiting-for-a-transit-board) shows a card in a stage or
a domain event, and ends at its deadline. You add one with `/trigger add` in the window. The
capsule, or any other shell, adds one with `nexus trigger add`. The model is never asked whether
the wait is over.

A trigger is a file in the work folder, so it outlives the window that added it: closing nexus
pauses it, and the next nexus window on the folder, or a transit daemon for the project, carries on
with it. See [Who runs a trigger](#who-runs-a-trigger).

When a trigger fires it tells you in the transcript. Given `--wake <prompt>`, it also sends this
window's capsule a message: see [Waking the capsule](#waking-the-capsule). Given
`--transit-event <name>`, it records that event on a card instead: see
[Recording an event on a board](#recording-an-event-on-a-board). `/loop` adds a trigger
that wakes the capsule in one line: see [`/loop`](#loop).

```
/trigger add --every 5s --for 10m --label "done file" --until "test -f /tmp/done"
/trigger add --every 5s --for 10m --label "done file" -- test -f /tmp/done
```

Both lines add the same trigger. `--until` takes the command as one quoted word. After a standalone
` -- `, the rest of the line is the command exactly as typed, which suits a command that holds both
kinds of quote. Give the command one way, not both.

| Option | Default | Range | What it sets |
|---|---|---|---|
| `--every <d>` | `30s` | `1s` to `1h` | How often the command runs |
| `--for <d>` | `30m` | `1s` to `24h` | How long the trigger waits before it ends at its deadline |
| `--scope project\|session` | `project` | | Whether it keeps running after this window closes. See [Who runs a trigger](#who-runs-a-trigger) |
| `--label <text>` | The command, cut to 40 characters | Up to 80 characters | The name shown on the strip and in every notice |
| `--until <command>` or `-- <command>` | Required | Up to 4000 bytes | The command, run by `/bin/sh -c` |
| `--wake <prompt>` | None | Up to 4000 bytes, not empty | The message a fire sends the capsule. See [Waking the capsule](#waking-the-capsule) |

Durations are written `<n>s`, `<n>m` or `<n>h`. The full command reference is under
[`nexus trigger`](../reference/cli.md#nexus-trigger) and
[`/trigger`](../reference/keys-and-commands.md#slash-commands).

A command trigger fires once and ends. Its history records when the check that exited 0 was due to
start and when it finished.

### Triggers on a clock

A clock trigger runs no command. It fires when its time comes. Give exactly one source:

| Source | Fires | `--for` | Default label |
|---|---|---|---|
| `--every <d> -- <command>` | Once, when the command exits 0 (above) | `30m` by default, at most `24h` | the command |
| `--every <d>` with no command | Every `<d>`, from `1m` to `24h`. The first fire is one interval after the start | `8h` by default, `1m` to `24h` | `every <d>` |
| `--cron "<expr>"` | At each minute the expression matches, in your local time zone | `8h` by default, `1m` to `24h` | `cron <expr>` |
| `--at <time>` | Once, at that time | Refused: the trigger lasts until its time | `at <HH:MM>` |

```
/trigger add --at 17:00 --label standup
/trigger add --every 15m --for 2h --label "check queue"
/trigger add --cron "0 9 * * mon-fri" --for 24h
```

| `--at` takes | Means |
|---|---|
| `HH:MM` | The next time the local clock reads it, never now |
| `YYYY-MM-DD HH:MM` or `YYYY-MM-DDTHH:MM` | That local time |
| `+<d>` | That long from now |

The time must fall after now and at most 24 hours ahead.

`--cron` takes five fields: minute, hour, day of month, month, day of week.

- Each field takes `*`, numbers, ranges `a-b`, lists with `,` and steps with `/`.
- Months and days may be written `jan`–`dec` and `sun`–`sat`, in any case. Day of week `0` and `7`
  are both Sunday.
- When both day of month and day of week are restricted, a day matching either one matches:
  `0 0 1 * 0` fires on the 1st of each month and on every Sunday.
- Macros such as `@daily` and a seconds field are refused.
- The expression must come due before the deadline, or `add` is refused, naming both.
- When the clocks go back, a local time that occurs twice fires twice. A local time the clocks skip
  never fires.

How a clock fires:

- An `--every` or `--cron` trigger repeats. Each fire leaves it waiting, and it ends at its
  deadline (`◇ trigger reached its deadline · t1 <label> · fired 6 times`), on cancel, or when it
  wakes a capsule that has ended.
- An `--at` trigger fires once and ends.
- A trigger fires only for times due up to its deadline.
- Due times nobody reached fire **once**, for the latest of them, never once per missed time. That
  happens at most a minute after the machine wakes from a sleep, or as soon as a window or daemon
  picks up a trigger that nothing ran (see [Who runs a trigger](#who-runs-a-trigger)). The fire
  block says how late it is and how many due times it stands for:
  `late by 18m · 4 due times missed while no process ran it · fired once`.
- A trigger picked up after its deadline still fires once for the due times before the deadline,
  then ends. An `--at` time that came while nothing ran fires once, late, on return.
- If the deadline passed while the machine slept with the window open, and that time is more than
  a minute old, the trigger ends at its deadline without firing.

### Waiting for a Transit board

A board trigger reads a [Transit](transit.md) board every `--every` until a card is in a stage or
a domain event is recorded. It fires once, then ends.

```
/trigger add --card 4 --reaches Review
/trigger add --on-event pr-merged --card 3 --label "pr merged"
/trigger add --on-event deploy-failed --project ../app
```

| Source | Fires when | Default label |
|---|---|---|
| `--card <card> --reaches <stage>` | The card is in `<stage>` at a reading, or has entered it since the trigger started. A card that passes through the stage between two readings still fires it | `card 4 reaches Review` |
| `--on-event <name> --card <card>` | A domain event `<name>` is recorded on that card after the trigger started | `"pr-merged" on card 3` |
| `--on-event <name>` | A domain event `<name>` is recorded on any card after the trigger started | `"pr-merged" on any card` |

| Option | Default | Range | What it sets |
|---|---|---|---|
| `--every <d>` | `30s` | `5s` to `1h` | How often the board is read |
| `--for <d>` | `8h` | `1m` to `24h` | How long the trigger waits |
| `--project <dir>` | The work folder | | The board's project. In the window a relative path counts from the work folder; in a shell, from the current folder |
| `--card <card>` | | | A card number, a `crd_` id or a legacy id, as `nexus transit` takes them |

- A board source takes no command, `--at` or `--cron`.
- An event recorded before the trigger started never fires it. For a request sent from a shell,
  the trigger starts when you approve it.
- An event name is compared as text. Names are lowercase letters, digits and `-`, starting with a
  letter, the same rule `nexus transit event` holds a name to.
- Reading the board runs nothing on it and changes nothing.
- A card that is archived, or gone from the board, keeps the trigger waiting. The strip says
  `card 4 is archived` or `card 4 is no longer on the board`.
- A busy board is read again at the next interval, and that attempt does not count as a check. A
  board that cannot be read counts as a check that reads `could not read the board: <message>`, and
  the trigger keeps waiting.

`add` opens the board and loads its preset before it writes anything. It refuses, writes no trigger
and uses no id when:

- there is no board at the project;
- the preset is missing or does not load;
- the card is not on the board (`no card 9 on the board at <dir>`);
- `--reaches` names a stage the preset lacks
  (`"Revue" is not a stage of the preset <file>; its stages are Design, Work, Review, Done`).

What you see:

- The add answers `added trigger t3 · card 4 reaches Review · checks the board every 30s · ends 20:00`.
- Its strip row ends with the last reading: `⧖ t3 card 4 reaches Review · every 30s · ends 20:00 · 5 checks · card 4 is in Work`.
- When the card moves while the trigger waits, one dim line:
  `t3 card 4 reaches Review: card 4 is now in Test (was in Work)`. A reading that says the same
  adds nothing.
- The fire block says what fired: `card 4 · Fix login reached Review (check 5)`, or
  `"pr-merged" was recorded on card 3 (evt_…) by <actor>`.

### Recording an event on a board

`--transit-event <name>` makes a fire record the domain event `<name>` on a card. The fire records
exactly what `nexus transit event <name> --card <n>` records by hand, so the board does what it
does with any event:

- a card waiting in a stage whose `confirmed_by` is `<name>` moves on at the next tick, or the
  next pass of `nexus transit daemon`;
- a name listed under `domain_events.needs_human` in the [preset](../reference/preset.md#top-level-keys)
  raises a person on the card, which reaches `nexus transit status`, `nexus transit needs`, the
  preset's `notify:` command, the operators' escalation tasks and the board's subscriptions;
- any other name is recorded, and nothing else happens.

```
/trigger add --every 30s --until "gh pr view 7 --json state -q .state | grep -qx MERGED" --transit-event pr-merged --card 3 --label "pr merged"
/trigger add --card 4 --reaches Review --transit-event review-ready
/trigger add --at 18:00 --transit-event nightly-check --card 2
```

| Option | Default | What it sets |
|---|---|---|
| `--transit-event <name>` | | The event a fire records. Works with every source: a command, a clock or a board |
| `--event-card <card>` | `--card` | The card the event is recorded on |
| `--project <dir>` | The work folder | The board it is recorded on |

- `--transit-event` and `--wake` are refused together.
- A repeating clock records one event per fire.
- The event is recorded as you: the board's history names it `<user> via nexus trigger t3`, and
  its note is `trigger t3 · <label>: <what fired>`, such as
  ``trigger t1 · pr merged: check 3 of `test -f merged.flag` exited 0``. Use `--label` to put your own
  words into the note.
- A failed record is not retried. The fire still ends the trigger, and its block says, in amber,
  `nothing was recorded: <message>` and `record it by hand: nexus transit event pr-merged --card 3 --project /home/me/project`.
- The event is recorded before the fire is written. A process that stops between the two leaves
  the fire for the next runner, which records the event again. A second event changes nothing on
  the board: a card that already moved on says `nothing was waiting on it`, and an open
  needs-a-person item stays one item.

The add answers with the event and what the preset says it can do on that card:

```
added trigger t4 · pr merged · every 30s · ends 14:20 · records "pr-merged" on card 3
it can confirm card 3's wait in Test and move it on to Done
```

The second line is one of:

| Second line | When |
|---|---|
| `it can confirm card 3's wait in Test and move it on to Done` | A stage's `confirmed_by` names the event |
| `the preset lists "deploy-failed" under domain_events.needs_human: it raises a person on card 3` | `domain_events.needs_human` lists it |
| `nothing in the preset <file> names "x": no stage's confirmed_by and no domain_events.needs_human entry` | Neither does |

The strip row ends `→ pr-merged`, and `/trigger list` says `records "pr-merged" on card 3`. A fire
block adds the event command's own lines:

```
  ● trigger fired · t4 pr merged
    check 3 exited 0 · 10s after it started
    due 16:05:23 · ran 16:05:23
    recorded "pr-merged" on card 3 (evt_01a20513f34a7243b199329a62e92fe1)
    card 3 was waiting for it in Test; the next tick confirms it and moves it on to Done
```

To get a push when a card reaches a stage, list an event under `domain_events.needs_human` and
record it from a board trigger:

```yaml
domain_events:
  needs_human: [review-ready]
notify:
  command: notify-send "card $number needs you" "$reason"
  on: [needs_human]
```

```
nexus trigger add --card 4 --reaches Review --transit-event review-ready
```

### Waking the capsule

`--wake <prompt>` makes each fire send this window's capsule a message:

```
[trigger: <label>] <prompt>

t1 fired at 14:05:01 (due 14:05:00): fire 3, every 5m
```

The last line says what fired:

| Source | Last line ends with |
|---|---|
| A command | ``check 4 of `<command>` exited 0``, then `. Last output: <line>` when there is one |
| `--every` | `fire 3, every 5m` |
| `--cron` | `fire 3, cron 0 9 * * 1-5` |
| `--at` | `due at 17:00` |

What the wake does depends on what the capsule is doing when it fires:

| The capsule is | The wake |
|---|---|
| Idle | Starts a task. The transcript shows `[trigger: deploy] check the deploy · t1`, with a dim `fire 3 · due 14:05:00 · ran 14:05:01` under it |
| In the middle of a response | Waits until the response ends, then starts a task. One dim line says `t1 deploy: wake held until the capsule's response ends`, and the strip row adds `· wake held`. A message you send meanwhile goes first |
| Asking you a question | Answers it: `↳ [trigger: deploy] check the deploy · answered the capsule's question · t1` |
| Asking you a safety check | Waits until you answer it: `t1 deploy: wake held, the capsule is asking you a safety check`. A wake never allows or refuses a safety check |
| Refusing new messages (a full queue, or a manifest that takes none) | Sends nothing. A warning says so; a repeating trigger keeps running and tries again at its next fire |
| Ended | Sends nothing. See below |

- Wakes go to the capsule one at a time, in the order they fired.
- A repeating trigger that fires again while its earlier wake is still waiting replaces that wake,
  so a long response never leaves a pile of wakes behind it.
- `/trigger cancel` drops the trigger's wake if it is still waiting, so nothing reaches the
  capsule after the cancel. A wake that fired before the trigger reached its deadline is still sent.
- A wake is not added to your prompt history.
- A trigger that wakes the capsule shows its wake row instead of a `● trigger fired` block.
- `[trigger: <label>]` is a label, not proof of where a message came from. A line you type that
  starts with it is sent as your own message.

When the capsule has ended, a fire sends nothing. Every session-scoped trigger with `--wake` ends
cancelled. A project-scoped one keeps running, and its later fires wait in its file (see
[A wake fired while its capsule was away](#a-wake-fired-while-its-capsule-was-away)). Triggers
without `--wake` keep running. The wake's whole message is saved as the newest entry of this folder's prompt history: start nexus in the folder,
press ↑ and Enter to send it to a new capsule. nexus never launches a capsule for a trigger. You
are told in one of two places:

| Where | What it says |
|---|---|
| The error screen, when the capsule exited | A warning titled `A trigger could not wake the capsule` per wake not sent |
| The transcript, when the session screen stays up | `trigger t1 <label> fired, and nothing was sent: the capsule has ended (<reason>)`, then `Its message is saved: start nexus in this folder and press ↑ to send it to a new capsule.` |

#### A wake fired while its capsule was away

A trigger with `--wake` belongs to the conversation of the window that added or approved it. When
the transit daemon fires it, or a window running another conversation does, nothing is sent: the
message waits in the trigger's file, and a newer fire replaces an older one. The next window to
open on the folder takes it:

| The window that opens | What happens |
|---|---|
| Runs the conversation that asked (`nexus --resume` of it) | Sends the wake to the capsule, as above. The message says how late it is: `t1 fired at 13:23:10 (due 13:20:00), late by 18m, 4 due times missed: fire 1, every 5m` |
| Runs any other conversation | Sends nothing. A warning says `trigger t1 <label> fired (late by 2h), and nothing was sent: the capsule that asked is not running in this window`, then `Its message is saved: press ↑ to send it to this capsule.` |

### `/loop`

`/loop` adds a trigger that wakes the capsule, in one line, as you, with no approval:

```
/loop [--for <d>] [--label <text>] <interval> <prompt>
/loop [--for <d>] [--label <text>] <interval> until <command>: <prompt>
```

| Form | Same as | Interval | `--for` default | Cost |
|---|---|---|---|---|
| `/loop 5m say the time` | `/trigger add --every 5m --wake "say the time"` | `1m` to `24h` | `8h` | A model turn, and its tokens, on every fire |
| `/loop 30s until test -f /tmp/done: report it` | `/trigger add --every 30s --wake "report it" -- test -f /tmp/done` | `1s` to `1h` | `30m` | No model turn until the command exits 0, then one |

- Options come before the interval. Nothing after it is read as an option.
- In the `until` form the command runs up to the first `: ` (colon, then space) outside quotes.
  Everything after it is the prompt, exactly as typed.
- A `/name` inside the prompt is sent as text.
- The default label is `every <interval>`, or `until <command>` cut to 40 characters.
- A bad line answers what is wrong, followed by the usage, and adds nothing.

`/loop` answers with what the loop costs and how to stop it:

```
  t1 loops every 5m until 22:05 · each fire wakes the model (a turn, and its tokens) · cheaper: /loop 5m until <command>: <prompt> · stop: /trigger cancel t1
  t2 checks every 30s without the model and wakes it once · ends 14:30 · stop: /trigger cancel t2
```

Every loop is a trigger: `/trigger list` shows it and `/trigger cancel <id>` stops it. A loop is
session scoped: it ends when this window closes. `--scope project`, before the interval, keeps it
running after the window closes. In nexus,
`/loop` is always this command. A harness's own loop skill is reached only by its full name, such
as `/claude:loop`. `/loop` is not offered in a window that watches a team member.

### How a check runs

- The command runs on this host, as you, in the session's work folder, with the environment and
  credentials of whichever process runs it: this window, another nexus window, or the transit
  daemon. It runs outside the capsule, even when the capsule is contained.
- The first check runs as soon as the trigger starts. The next starts `--every` after the previous
  one started, or when it finished if it is still running. Two checks of one trigger never run at
  once.
- A check still running after 5 × `--every` or 60 seconds, whichever is longer, is killed and
  counts as exit 124. A command that cannot start counts as exit 127.
- No check starts once the deadline has come. A check running at the deadline is killed and not
  counted.
- Whatever a check starts is killed when the check ends.

### What you see

Each live trigger has one dim row above the prompt, below the quota line. At most three rows show,
then `+N more · /trigger list`. With no live trigger there is no row.

```
  ⧖ t1 done file · every 5s · ends 14:20 · 3 checks · last exit 1
  ⧖ t2 deploy finished · awaiting approval: /trigger approve t2
  ⧖ t3 every 5m · next 14:10 · ends 22:05 · 2 fires · wakes the model each fire
  ⧖ t4 standup · cron 0 9 * * 1-5 · next Mon 09:00 · ends Mon 13:00 · 0 fires
  ⧖ t5 at 17:00 · wakes the model
```

The strip shows every live trigger in the work folder, whoever runs it. A row's end says more:

| Row ends with | When |
|---|---|
| `wakes the model each fire`, `wakes the model once` or `wakes the model` | The trigger wakes the capsule |
| `wake held` | A wake waits for the capsule's response to end |
| `run by the daemon` or `run by another window` | Another process runs it |
| `paused` | Nothing runs it |
| `changed outside nexus` | Its file was edited; it does not run until you [approve it again](#a-trigger-changed-outside-nexus) |
| `renew: /trigger renew t1` | It is in its last stretch: at most 10 minutes or a fifth of its `--for`, whichever is less, is left. The row turns amber |

A check on its own adds nothing to the transcript. Only these do:

| When | What lands in the transcript |
|---|---|
| The command exits 0, a clock comes due, or a [board source](#waiting-for-a-transit-board) sees its card or event | `● trigger fired · t1 <label>`, then what fired and a dim `due 14:05:00 · ran 14:05:01`. A trigger with `--wake` shows its wake instead (see [Waking the capsule](#waking-the-capsule)). A trigger that fires once leaves the strip |
| The deadline comes first | `◇ trigger ended at its deadline without firing · t1 <label>`, then the number of checks, the last exit code and the last output line |
| A repeating clock reaches its deadline | `◇ trigger reached its deadline · t1 <label> · fired 6 times` |
| A check exits with a different code from the one before | One dim line: `t1 <label>: check 4 exited 127 (check 3 exited 1) · <last output>` |
| A board source's card moves, or its reading otherwise changes | One dim line: `t3 card 4 reaches Review: card 4 is now in Test (was in Work)` |
| A fire due while nothing ran, or during a sleep | The fire block adds `late by 18m · 4 due times missed while no process ran it · fired once` |
| A trigger enters its last stretch | Once: `t1 deploy finished ends at 14:20, in 9m · renew: /trigger renew t1` |
| A request arrives from a shell | The approval block (see below) |
| A trigger's file was changed outside nexus | The approval block, titled `trigger t1 was changed outside nexus: it does not run until you approve it again` |
| A shell or another window cancels a trigger | `cancelled trigger t1 · <label>`, then why when one is known: `cancelled trigger t1 · tick · its window is gone` |
| Another window or the daemon fires a trigger, or it reaches its deadline there | The same block as if this window had |

`/trigger show <id>` shows a trigger's scope and its whole history, which its file keeps across
windows. Each fire shows when it was due and when it ran, and each wake what became of it. A late
fire says by how much and how many due times it stands for:

```
    13:13 +1m  fired  due 13:13:11 · ran 13:13:11 · fire 1
    13:13 +1m  woke  started task tsk_01a204764bed7cb2a1e64847d408a96d
    13:14 +2m  fired  due 13:14:11 · ran 13:14:14 (3s late) · fire 2
    13:14 +2m  wake-held  the capsule's response is running
    14:42 +0s  claimed · nexus window pid 999652
    14:42 +14s  released · the window closed
    14:45 +2m 56s  claimed · nexus window pid 1000389
    14:45 +2m 56s  fired  due 14:44:23 · ran 14:45:19 (late by 1m 56s, 2 missed) · fire 1
```

An ended trigger's file is deleted 7 days after it ends.

### Renewing a trigger

```
/trigger renew t1 [--for <d>]
```

Moves the deadline to now plus `--for`, or plus the trigger's own `--for` when none is given, and
answers `renewed trigger t1 · deploy finished · ends 18:20`. `--for` takes the same range as at
`add`. It works only in a window, since the deadline is part of what you approved; from a shell,
`nexus trigger renew t1` prints `renew t1 in a nexus window: /trigger renew t1` and exits 2.

| Refused for | Answer |
|---|---|
| A trigger that has ended | `t1 is already fired; add it again` |
| A request | `t1 awaits approval; approve it first` |
| A trigger changed outside nexus | `t1 was changed outside nexus; approve it first: /trigger approve t1` |
| An `--at` trigger | `t1 fires at 17:00; an --at trigger has no deadline to renew` |

### Cancelling a trigger

`/trigger cancel t1` asks first, in the input's place, naming the trigger's label:

```
  Cancel trigger t1 · done file? y to cancel · any other key to keep it waiting
```

| You press | What happens |
|---|---|
| `y` | `cancelled trigger t1 · done file`. The running check is killed, no check runs after, and the row leaves the strip |
| Any other key | `trigger t1 · done file keeps waiting; nothing was cancelled` |

- Ctrl+C, Ctrl+L, Page Up/Down and the mouse wheel keep their usual meaning and leave the question
  open.
- When the capsule asks for input or a safety check while the question is open, its panel takes
  the input's place and nothing is cancelled.
- `/trigger cancel t1 --yes` cancels at once, without asking.
- From a shell, `nexus trigger cancel t1` asks `[y/N]` at a terminal and needs `--yes` without one;
  see [Cancelling from a shell](../reference/cli.md#cancelling-from-a-shell).

### Approving a trigger from the capsule

Every trigger that arrives through `nexus trigger add` or the
[trigger inbox](../reference/trigger-inbox.md) counts as the capsule's, since anything that
can write in the work folder can send one. It runs nothing until you type `/trigger approve <id>`
in the window. A red block shows what it asks:

```
  ⚠ trigger t1: something in the work folder asks to run a command on this host
    command: test -f /tmp/done
    folder:  /home/me/project
    checks every 5s for 10m from approval; unanswered, it lapses after 10m
    It runs on this host, as you, outside the capsule, with the environment of the nexus window or transit daemon that runs it.
    Nothing runs until you approve it.
    approve: /trigger approve t1
    refuse:  /trigger refuse t1
```

- The command is shown exactly as it will run. Newlines, tabs and other control characters are
  shown as `\n`, `\t` and `\xNN`; characters that reorder or hide text are shown as `\uNNNN`.
- A clock request is titled `trigger t1: something in the work folder asks for a trigger on a
  clock`, and shows its source (`every 5m`, `at 17:00`, or `cron 0 9 * * 1-5 (Europe/Amsterdam)`
  with the time zone).
- A request with `--wake` shows its prompt the same way, and what it costs:
  `wakes the capsule each time it fires; each wake is a model turn`, or `wakes the capsule once`.
- A board request is titled `trigger t1: something in the work folder asks to watch a Transit
  board`, and shows `source:  card 4 reaches Review on the board at <dir> · checks every 30s`.
- A request with `--transit-event` is titled `trigger t1: something in the work folder asks to
  record an event on a Transit board`. It shows the event, the card and the command it stands
  for, and what the preset says the event can do there:

  ```
  event:   records "pr-merged" on card 3 · Ship it, as you: nexus transit event pr-merged --card 3 --project /home/me/project
  That can confirm card 3's wait in Test and move it on to Done.
  ```

  Once approved, it records the event as you. The seal covers the card and the event, so a file
  whose card or event was changed afterwards does not run.
- Its deadline is counted from the approval. An `--at` request lapses at its time.
- A request nobody answers within its `--for` ends with
  `trigger t1 · <label> lapsed: nobody approved it within 10m; it never ran`.
- `/trigger approve` and `/trigger refuse` work while the capsule is busy with a turn.
- A request survives closing nexus, and an approval survives too: a request you approved runs in
  later windows without asking again.
- A `--scope session` request belongs to the window that approves it.
- A trigger you add with `/trigger add` starts at once, with no approval.

| Limit | Value |
|---|---|
| Live triggers in one work folder | 16 |
| Of those, waiting for approval | 4 |

#### A trigger changed outside nexus

When you add or approve a trigger, nexus seals its file with a key only your own processes read:
`~/.nexus/trigger-approval.key`, made on first need with mode 0600. `NEXUS_TRIGGER_KEY_FILE` names
another file. A file whose values no longer match the seal, because something edited it, never
runs. `/trigger list` says `changed outside nexus · not run · approve again: /trigger approve t1`,
each window shows its approval block once, and `/trigger approve t1` seals it again. Reformatting
the file without changing a value keeps the seal.

The seal proves you approved a file's values, not that they are the newest. Something that can
write the work folder can put back an earlier copy of a trigger's file, and that copy runs again
until its own deadline, even after you cancelled the trigger. `/trigger list` shows it as live, and
`/trigger cancel` ends it again.

A window offers no triggers, and `/trigger` answers `triggers are not offered in this window:
<reason>`, when:

- the key file is a link or not a regular file;
- the key file is readable or writable by group or others;
- the key file is inside the work folder, which the capsule can write;
- `.nexus` or `.nexus/triggers` in the work folder is a link or not a folder.

A capsule that can read the key file can approve its own requests. A contained capsule's home is
its own, not yours, and it reaches no file outside its work folder and granted paths. A capsule
launched `--unconfined` runs as you and can read the key, and so can a capsule on a host where
murmur limits only its environment and not its files.

### Who runs a trigger

A trigger lives in the work folder:

| File | What it is |
|---|---|
| `.nexus/triggers/t<n>.toml` | One trigger: its source, deadline, state and history. It records state, not settings: editing it makes the trigger [wait for your approval again](#a-trigger-changed-outside-nexus) |
| `.nexus/triggers/leases.sqlite` | Which process runs each trigger, and the next id |
| `.nexus/triggers/.gitignore` | `*`, so `git status` shows nothing there |

The folder is made by the first `add`; a window on a folder with no triggers writes nothing there.
Ids rise per folder and are never reused. A file nexus cannot read is listed as
`t7 · unreadable: <reason> · not run` and left as it is.

Every nexus window open on the folder, and `nexus transit daemon` for the project, runs its
triggers. Exactly one of them runs each trigger at a time; the first to reach it takes it. When
that process stops without letting go, another takes over within 30 seconds, and a fire is never
recorded twice. The board event of a `--transit-event` fire is the exception, and can be recorded
twice: see [Recording an event on a board](#recording-an-event-on-a-board). The scope says who may
run it:

| Scope | Default for | Who runs it | When its window closes |
|---|---|---|---|
| `project` | `/trigger add`, `nexus trigger add` | Any nexus window on the folder, or the [transit daemon](../reference/cli.md#triggers-the-daemon-runs) | It is let go and keeps its place, deadline and history. With nothing to run it, it is paused |
| `session` | `/loop` | Only the window that added or approved it | It ends: `cancelled`, `the window closed`. A session trigger whose window died is ended by the next window or daemon that sees it |

The first project trigger you add in a window adds one line:
`project triggers keep their place when this window closes: they run while a nexus window is open
on this folder or a transit daemon runs for it, and pause otherwise`.

`/trigger list` and `nexus trigger list` end each live line with the scope and what runs it:
`run by this window`, `run by a nexus window (pid 4123)`, `run by the transit daemon (pid 5521)`,
or `paused: no nexus window is open on this folder and no transit daemon runs for it`. The full
list of endings is under [`nexus trigger`](../reference/cli.md#nexus-trigger).

A daemon on another host runs the triggers in its own copy of the project folder.

#### When a window opens

A window that opens shows, once, what happened to the folder's triggers while no window showed
them: fires, deadlines, cancels and wakes not sent, oldest first, under one dim line,
`while no window showed this folder's triggers:`. A second window, or a reopen, does not show them
again. A trigger that is due when the window picks it up fires in that window, with its late line.

#### From a shell

`nexus trigger` reads and writes the folder given by `-w` (default: the current folder), so it
needs no window: `list` says what is paused, `add` leaves a request that waits for a window, and
`cancel` ends a trigger wherever it runs. See [`nexus trigger`](../reference/cli.md#nexus-trigger).

- A window runs triggers in its work folder, never in a window watching a team member.
- The capsule runs `nexus trigger add` from its shell like any other command, so its manifest's
  `capabilities.shell.allow` must name `nexus`. Under `--unconfined` it runs the `nexus` on your
  `PATH`.
- A program that cannot run `nexus` writes a JSON request into `.nexus/triggers/inbox/` instead,
  and the nexus window open on the folder answers it, about once a second. Its adds wait for
  `/trigger approve <id>` like any other. With no window open, nothing answers. See
  [Trigger inbox](../reference/trigger-inbox.md).

## Leaving and coming back

Leaving decides what becomes of the capsule:

| Leave with | The capsule | `nexus --resume` then |
|---|---|---|
| `q`, at an empty prompt | Keeps running on its own port | Reattaches to the same process |
| Ctrl+C twice | Is stopped | Launches a new capsule that continues the conversation |

`nexus --resume` lists one row per conversation, not per run, named by the session id that started
it. Resuming replays the conversation into the transcript and sends every new message under the
same conversation id. A session that ran no task has nothing to continue and is not listed.

A window that reattaches to a running capsule opens the conversation the capsule worked in most
recently, which can differ from the one the row is named for: a task the capsule was launched with
runs in a conversation of its own. nexus then says so, with the `nexus --resume <ctx_…>` that opens
the other. The window also shows the tasks other clients send, as
[an attached window](#a-capsule-started-elsewhere) does. Unlike that window, Ctrl+C twice there
stops the capsule.

### A turn still running when you leave

On a capsule with `inference.transport: process`, such as the default Claude Code capsule, murmur
keeps no conversation record, so nexus saves the turns it has open as it goes:

- at most once a second while a turn runs;
- at once when you press `q` or Ctrl+C, when a Transit chat hands back, and when nexus exits or
  its terminal is closed.

They go in `.murmur/nexus-history/<contextId>-open-turns.json`, which is removed once no turn is
open.

What the next `nexus --resume` or `nexus --continue` shows for such a turn:

| The capsule that ran it | What you see |
|---|---|
| Still running, so nexus reattaches | The whole turn, including what the capsule did while no window was open, and its answer. Turns queued behind it follow in order |
| Still running, but it no longer holds the turn's first steps | The same, plus `Some of what task <id> did while no window was open is no longer held by the capsule, so steps may be missing here.` |
| Ended, so nexus launches a new capsule | What nexus saw before you left, under `◌ interrupted:`, ending with the command that prints the capsule's own record: `mur trace show <ses_…> --workdir=<dir>` |

Either way the turn then stays in the scrollback of every later window. In the resume list, a
conversation's message count includes its open turns. On `inference.transport: http`, murmur's
record holds each turn once it finishes, and the open-turns file is not read.

### Two windows on one conversation

Two windows can be open on one conversation, through `nexus --resume`:

- windows that joined the same running capsule show the same messages and replies, in the order
  the capsule ran them, apart from the [cases below](#where-two-windows-differ);
- a window that launched its capsule shows its own turns, and those it picked up when it opened;
- the turns of both are saved, each once and in the order they finished;
- the next `nexus --resume` shows them all.

## A capsule started elsewhere

`nexus --url <host:port>` connects to a capsule that is already running, for example one started
with `mur run`. nexus replays its conversation when this folder holds a record of that session.
Leaving a `--url` window never stops the capsule.

`nexus attach <session>` opens a window on any running capsule of this machine, from any folder.
[`nexus attach`](../reference/cli.md#nexus-attach) lists them and says how to name one.

### What an attached window shows

- The window uses the capsule's own folder, as `mur ps` lists it. The header reads
  `scope: set when the capsule was launched`, since nexus reads no manifest for it.
- It continues the capsule's most recent conversation. What you type is sent at once, with no
  question first.
- A message another client sends appears as a message of yours does, directly above the reply to
  it, when the capsule starts on it. The reply appears as it happens.
- An answer anyone gives to a task's question appears the same way, yours included.
- `── task <id> · from another client ──` stands in place of the message when the window has none
  for the task: the message held no text and no image, the capsule no longer holds it, the runtime
  started the task itself, or `mur` sends no prompts. `mur` 0.18.0 and earlier send none.
- A question such a task asks opens as usual, and you can answer it.
- What you type waits in the queue until your own task starts, so it stands where it ran. Until
  the capsule has passed the window a first sent message, yours or another client's, and always with
  a `mur` that passes none, it waits only while another task of yours or another client's is running.
- It runs the [triggers](#who-runs-a-trigger) of the capsule's folder, as any window does.
- It never stops the capsule, however you leave, and never cancels another client's task.

#### Where two windows differ

| Case | The window that sent the message | The other windows |
|---|---|---|
| The message holds a credential the capsule knows | Shows what you typed | Show `[redacted]` in its place |
| A `/` command or skill sent the message | Shows the short command row | Show the full text |
| Another program cancels the message before it starts | Shows it as cancelled | Show nothing |
| The capsule refuses the message | Shows it marked `✗ refused: not delivered` | Show nothing |
| Sending fails without a refusal, such as on a lost connection | Keeps the message above the error, unless it was queued behind another turn | Show it only if the capsule received it |

Two windows that send a new capsule its first messages at the same moment can each show their own
first. Every later message is in order.

### Where its history comes from

The window shows the turns `mur` records for the conversation, and those nexus saved under
`.murmur/nexus-history/` in the capsule's folder. For a capsule working in a `workdir/` folder that
holds no history of the conversation, nexus uses the folder above. After these come the turns only
the capsule still holds. A turn another window has open is shown under its prompt.

A turn another client's message started is saved when the window has that message, under the
conversation the turn ran in. A turn without it is not saved. Two windows on one conversation keep
each other's saved turns.

| The window says | When |
|---|---|
| `This capsule has run no task yet, so there is no history. What you send starts a new conversation.` | The capsule has run no task |
| `No history of this conversation is saved in <folder>. What follows is only what the capsule still holds of its recent work.` | Nothing is recorded or saved, and turns have ended |
| `Part of this conversation is not saved in <folder>: <n> of its turns. Those the capsule still holds follow.` | Some ended turns are not saved |
| `The capsule keeps only its last 512 stream events, so earlier steps are missing here.` | The capsule has dropped events, and turns are unsaved or a task was running when you joined |
| `nexus could not read murmur's record of this conversation: <reason>` | `mur` could not show the record |

## See also

- [Resume a session](../how-to/resume-session.md)
- [CLI](../reference/cli.md) for every flag

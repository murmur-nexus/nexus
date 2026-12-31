# Keys and slash commands

## Session keys

| Key | What it does |
|---|---|
| Enter | Sends the prompt. At an empty prompt, opens the newest [image](../concepts/sessions.md#images-a-tool-returns) a tool returned |
| Click on an image line | Opens that image |
| Ctrl+J, or Shift+Enter where the terminal reports it | Starts a new line |
| Up / Down | Moves through the prompt's rows; on the first row or an empty prompt, brings back earlier prompts sent in this folder |
| Esc | Clears the input line. Ctrl+Z puts it back |
| Ctrl+Z / Ctrl+Y | Undo / redo the last edit of the input line |
| Page Up / Page Down, mouse wheel | Scroll the transcript |
| `q`, at an empty prompt | Detach: leave the capsule running. In a Transit chat (footer `[q] leave`) it leaves and the capsule stops. Like Ctrl+C it takes two presses: the first shows a notice and a second press within 3 seconds leaves |
| Ctrl+C | Cancels the task under way; when idle, twice stops the capsule. In an [attached window](#attached-windows) it never stops it |
| Ctrl+L | Repaints the screen |

With text in the prompt, `q` types like any other letter. To start a message with "q", type a
space first: the space is dropped from what is sent. `q` does nothing while `/config` or a
capsule's question is open.

The first `q` shows one of these notices:

| Window | Notice |
|---|---|
| A session | `Press q again to detach — the capsule keeps running` |
| A session, during a turn | `Press q again to leave — the capsule keeps working on this turn` |
| A Transit chat | `Press q again to leave — this stops the capsule` |
| A Transit chat, during a turn | `Press q again to leave — this stops the turn in progress` |
| Any window you launched and have said nothing in | `Press q again to leave — nothing was said, so nothing is left running` |

A pending Ctrl+C does not count as the first press, and Ctrl+C during a turn still cancels it.
[Leaving and coming back](../concepts/sessions.md#leaving-and-coming-back) says what the next
window shows for a turn you left.

## Attached windows

In a window `nexus attach` opened, the capsule is never stopped:

| Key | What it does |
|---|---|
| `q` twice, at an empty prompt | Leaves; the capsule keeps running |
| Ctrl+C | Discards your queued messages first. Then cancels the turn this window sent. With none, twice leaves, after `Press Ctrl+C again to leave — the capsule keeps running` |

An attached window never cancels a task another client sent.

A window that `--resume` or `--continue` reattached takes over the turns left
[unfinished](../concepts/sessions.md#a-turn-still-running-when-you-leave) on the capsule, and
Ctrl+C cancels those as its own, including a turn of a window that is still open. Other clients'
tasks it leaves alone. With no turn of its own, Ctrl+C twice stops the capsule.

## Team keys

| Key | Where | What it does |
|---|---|---|
| Up / Down, Tab / Shift+Tab | Member list | Move between members |
| Enter | Member list | Show the member's details |
| `w` | A running member | Watch its work |
| `s`, then `y` | A running member, or while watching | Steer: send it a message |
| Tab | While watching | Watch the next running member |
| Enter | While watching | Open the newest image the member's tools returned |
| Ctrl+C | While watching | Back to the member list |
| `x`, then `y` | Member list | Stop the team |

## Image viewer keys

The full-screen view of an image, in a terminal that draws images.

| Key | What it does |
|---|---|
| Left / Right | Show the session's older / newer image |
| `o` | Open the image in the system viewer |
| Esc, `q` or Enter | Back to the session |

## Safety check keys

The panel shown when a capsule holds a tool call for a
[safety check](../concepts/sessions.md#safety-checks). Every other key does nothing.

| Key | What it does |
|---|---|
| `y` | Allow the action |
| `n` | Refuse it |
| `v` | View the screenshot. `y` and `n` still answer from there |

## Slash commands

A line that starts with `/` is handled by nexus. Typing `/` opens a list of everything it reaches.

| Command | What it does |
|---|---|
| `/help` | Lists every command and skill `/` reaches, with each one's source |
| `/config` | Opens the settings panel: Up/Down choose a row, Left/Right, Space or Tab change it, Esc closes. A local session's last row, **Browser tool**, adds the [browser tool](../concepts/sessions.md#a-browser-for-the-capsule) |
| `/tasks` | Chooses among the work this session handed on to other capsules |
| `/loop [--for <d>] [--label <text>] [--scope session\|project] <interval> <prompt>` | Wakes the capsule with `<prompt>` every `<interval>` (`1m` to `24h`), for 8 hours by default. Each wake is a model turn. A loop ends with this window unless given `--scope project`. See [`/loop`](../concepts/sessions.md#loop) |
| `/loop [--for <d>] [--label <text>] [--scope session\|project] <interval> until <command>: <prompt>` | Runs `<command>` every `<interval>` (`1s` to `1h`) without the model, for 30 minutes by default, and wakes the capsule once when it exits 0 |
| `/trigger add [--every <d>] [--for <d>] [--label <text>] [--wake <prompt>] [--scope project\|session] --until "<command>"` or `… -- <command>` | Waits until `<command>` exits 0; it starts at once. `--scope project` (the default) keeps it running after this window closes; `session` ends it with the window. See [Waiting for a command to succeed](../concepts/sessions.md#waiting-for-a-command-to-succeed) and [Who runs a trigger](../concepts/sessions.md#who-runs-a-trigger) |
| `/trigger add [--for <d>] [--label <text>] [--wake <prompt>] [--scope project\|session] --every <d>` or `--cron "<expr>"` | Fires on a clock, again and again, until its deadline. See [Triggers on a clock](../concepts/sessions.md#triggers-on-a-clock) |
| `/trigger add [--label <text>] [--wake <prompt>] [--scope project\|session] --at <time>` | Fires once, at `<time>` |
| `/trigger add [--every <d>] [--for <d>] [--label <text>] [--project <dir>] [--wake <prompt>] --card <card> --reaches <stage>` | Reads a Transit board until the card is in `<stage>`, or has entered it since the trigger started, and fires once. See [Waiting for a Transit board](../concepts/sessions.md#waiting-for-a-transit-board) |
| `/trigger add [--every <d>] [--for <d>] [--label <text>] [--project <dir>] [--wake <prompt>] [--card <card>] --on-event <name>` | Reads a Transit board until a domain event `<name>` is recorded, on that card or on any card, and fires once |
| `/trigger add … --transit-event <name> [--event-card <card>] [--project <dir>]` | On any `add` in place of `--wake`: each fire records the domain event `<name>` on the card (default: `--card`), as `nexus transit event` does by hand. See [Recording an event on a board](../concepts/sessions.md#recording-an-event-on-a-board) |
| `/trigger list` or `/trigger` | One line per trigger in this window's work folder, with its scope and what runs it: live ones first, then ended ones, newest first. See [the `list` line](cli.md#nexus-trigger) |
| `/trigger show <id>` | The trigger's source, origin, wake prompt, deadline, state, checks or fires, next due time and history, with each fire's due and run times |
| `/trigger cancel <id>` | Asks `Cancel trigger t1 · <label>? y to cancel · any other key to keep it waiting` in the input's place. `y` ends the trigger and kills its running check; any other key keeps it waiting |
| `/trigger cancel <id> --yes` | Ends a live trigger at once, without asking |
| `/trigger renew <id> [--for <d>]` | Moves a live trigger's deadline to now plus `--for`, or plus its own `--for` when none is given. Refused for an ended trigger, a request, a trigger changed outside nexus, and an `--at` trigger |
| `/trigger approve <id>` | Starts a trigger sent from a shell; its deadline counts from now. Also approves again a trigger whose file was [changed outside nexus](../concepts/sessions.md#a-trigger-changed-outside-nexus) |
| `/trigger refuse <id>` | Ends a trigger sent from a shell without running it |
| `/<skill>` | Sends a skill to the capsule: a skill found on this machine, or a skill artifact the capsule's manifest declares |

nexus finds skills in `.nexus/skills/` and `~/.nexus/skills/`, and, when turned on in `/config`, in
the skill folders of Claude Code (on by default), `.agents`, Codex and pi.

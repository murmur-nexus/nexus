# How to resume a session

nexus keeps every conversation you have with a capsule, in `mur`'s records or in its own cache
under `.murmur/nexus-history/`, so you can leave a session and continue it later, in a new window
or after a restart. This guide leaves a session, finds it again and continues it. See [Sessions](../concepts/sessions.md) for what a session is.

---

## Step 1 — leave the session

In a running session, choose how to leave:

| Keys | The capsule | When to use it |
|---|---|---|
| `q`, at an empty prompt | Keeps running | You will be back soon, and want nothing restarted |
| Ctrl+C twice | Is stopped | You are done for now. The conversation is kept either way |

`q` takes two presses: the first shows `Press q again to detach — the capsule keeps running`
(or, while a turn is running, `Press q again to leave — the capsule keeps working on this
turn`), and the second, within 3 seconds, leaves.

## Step 2 — list this folder's sessions

From the same folder:

```bash
nexus --resume
```

The list shows one row per conversation, newest first: its session id, how long ago you were last
in it, how many messages it holds and the first thing you said. A row whose capsule is still
running is marked `● running`.

## Step 3 — continue one

Press Enter on a row.

| Row | What nexus does | Header |
|---|---|---|
| `● running` | Checks the capsule answers, then attaches to it | `↺ attached to session <id>` |
| Any other | Launches the capsule again under the same conversation and replays it | `↺ resumed session <id> · <N> messages` |

A turn that was still running when you left is picked up: with the capsule still running you see
everything it did meanwhile, and with the capsule stopped the turn shows as `◌ interrupted:` with a
`mur trace show` command for the full record. See
[A turn still running when you leave](../concepts/sessions.md#a-turn-still-running-when-you-leave).

To skip the list:

| Command | Continues |
|---|---|
| `nexus --continue` | The newest session |
| `nexus --resume <id>` | The session with that `ses_…` or `ctx_…` id |

## Step 4 — stop a detached capsule

A detached capsule keeps its port, memory and grants while it waits. To stop it without resuming,
press `x` twice on its row in `nexus --resume`.

---

## Summary

| Feature | How it works |
|---|---|
| Detach | `q` at an empty prompt, twice while a turn runs. The capsule keeps running |
| Stop | Ctrl+C twice, or `x` twice on its row in `nexus --resume` |
| List | `nexus --resume`, one row per conversation in this folder |
| Continue | Enter on a row, `nexus --continue`, or `nexus --resume <id>` |
| Remote capsule | `nexus --url <host:port>` replays the conversation when this folder holds its record |
| Capsule from another folder | `nexus attach` lists this machine's running capsules, and `nexus attach <session>` opens a window on one. See [`nexus attach`](../reference/cli.md#nexus-attach) |

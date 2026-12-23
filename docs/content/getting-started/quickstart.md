# Quickstart

This page holds a first conversation with a capsule, leaves it, and comes back to it.

## Step 1 — start nexus in an empty folder

```bash
mkdir hello && cd hello
nexus
```

With no `murmur.yaml` in the folder, nexus asks how the capsule should reach a model, then writes
a `murmur.yaml` for it, and an `instructions.md` holding what the agent is told:

| Answer | The capsule runs on | Needs |
|---|---|---|
| Subscription | The `claude` CLI, on the Claude subscription it is logged into | `claude` on `PATH`, logged in |
| API key | A provider's API, with `inference.thinking: enabled` | `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` exported, and `mur` 0.18.0 or later |

When nexus finds a browser the capsule can start, and the `mur` on `PATH` can run the browser
tool, it then asks `Give this capsule a browser?`.
**Yes** adds the browser tool; see [A browser for the capsule](../concepts/sessions.md#a-browser-for-the-capsule).

nexus installs every artifact the manifest names with `mur install`, so each version is one `mur`
chose. In a folder that already has a `murmur.yaml`, nexus skips these questions and launches that capsule.

## Step 2 — talk to it

The session screen opens. Type a message and press Enter. The live frame shows each tool call as
the capsule makes it, and the working line under it names the step in progress.

When the capsule asks a question, the input area is replaced by its question. Type the answer and
press Enter.

## Step 3 — leave

| Keys | What happens |
|---|---|
| `q`, at an empty prompt | Detaches. The capsule keeps running |
| Ctrl+C twice | Stops the capsule |

## Step 4 — come back

```bash
nexus --resume
```

The list shows this folder's sessions, newest first. Press Enter on one to continue it: its
conversation is replayed, and a capsule you detached from is reattached rather than restarted.
`nexus --continue` takes the newest session without showing the list.

## Next

- [Sessions](../concepts/sessions.md) explains what a session is and what resuming restores.
- [Get started with Transit](../how-to/get-started-transit.md) runs work through a board of capsules.

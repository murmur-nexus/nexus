# Overview

nexus is a command, `nexus`, with two ways to use it.

| Command | What it opens |
|---|---|
| `nexus` | A session with one capsule: the capsule in `murmur.yaml` in the current folder, or one nexus writes for you there on the first run |
| `nexus --resume` | A list of this folder's past sessions and the teams running on this machine, to continue or watch |
| `nexus transit <command>` | Transit: import cards, run the board, and see what needs you |

## What nexus builds on

| Piece | Role |
|---|---|
| [`mur`](https://docs.murmur.nexus/reference/cli/) | Runs, lists, stops and records capsules. nexus checks that this `mur` serves every command nexus needs, and stops with one message naming any it lacks |
| `murmur-sdk-ts` | The TypeScript client nexus uses to launch a capsule, stream a task and answer its questions |
| A capsule manifest, `murmur.yaml` | What the capsule is: its model, tools and grants. See [the manifest reference](https://docs.murmur.nexus/reference/manifest/) |

## Next

1. [Install](install.md) nexus.
2. Run the [Quickstart](quickstart.md) to talk to a first capsule.
3. Build a first board with [Get started with Transit](../how-to/get-started-transit.md).

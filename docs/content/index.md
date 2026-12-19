# nexus

**A terminal for Murmur capsules, and Transit, the board that moves work through them.**

## What is nexus?

nexus has two parts that share one command:

| Part | What you do with it |
|---|---|
| The terminal | Launch a [Murmur](https://docs.murmur.nexus) capsule, watch it work, answer its questions and hold a conversation with it. Watch and steer a team of capsules |
| Transit | Describe a pipeline of stages once, in a preset, and let `nexus transit` move cards of work through it, running a capsule at each stage and routing on what it reports |

nexus runs capsules with `mur` and talks to them through `murmur-sdk-ts`. It keeps no registry
of its own: what is running, and what each session said, comes from `mur`.

## Documentation

**Getting Started** installs nexus and holds a first conversation with a capsule.

**Concepts** explains sessions, teams, Transit boards, and how a run's report decides where a card
goes.

**How-to Guides** walks through common tasks, starting with a first Transit board.

**Reference** lists the commands, keys, preset keys and card file keys.

**Contributing** describes how to build, test and change nexus.

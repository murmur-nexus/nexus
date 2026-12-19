# Archive

**History, not current.** The documents in this folder describe designs that were cut from nexus
or never built as written. Nothing here describes what nexus does today. The current docs are the
docs site under `docs/content/`, the repository's README.md, the specs in `docs/transit/` (indexed by
[docs/transit/README.md](../transit/README.md)) and the decision records in `docs/adr/`. Each file
here opens with a line saying when it was archived and why; its text below that line is as it was.

| File | Path it had | Archived | Why |
|---|---|---|---|
| [adr/0021-board-tool-verbs-that-wait-for-a-person.md](adr/0021-board-tool-verbs-that-wait-for-a-person.md) | `docs/adr/0021-board-tool-verbs-that-wait-for-a-person.md` | 2026-12-14 | Its confirm request queue was removed on 2026-12-12 (commit 7489fcc); a granted board tool verb runs at once |
| [transit/phase-4a-transit-cli-core.md](transit/phase-4a-transit-cli-core.md) | `docs/transit/phase-4a-transit-cli-core.md` | 2026-12-14 | The Phase 4a slice plan the Transit CLI was first built from; several commands it plans were cut on 2026-12-12 |
| [transit/phase-4b-transit-distributed.md](transit/phase-4b-transit-distributed.md) | `docs/transit/phase-4b-transit-distributed.md` | 2026-12-14 | The Phase 4b slice plan; most of it was never built, and the board move and host preparation that were built were cut on 2026-12-12 |
| [transit/transit-cli-commands.md](transit/transit-cli-commands.md) | `docs/transit/transit-cli-commands.md` | 2026-12-14 | An exploration of the command surface, never applied to the CLI spec |
| [transit/transit-patterns-analysis.md](transit/transit-patterns-analysis.md) | `docs/transit/transit-patterns-analysis.md` | 2026-12-14 | An analysis of orchestration patterns against the 2026-09 specs; its proposals were never applied as written |

Inside these files, a path such as `nexus/docs/<x>` or `nexus/units-of-work-nexus/<x>` is the path
the file had in an unpublished planning folder, where it was copied from on 2026-10-24;
[docs/transit/README.md](../transit/README.md) ("Paths inside the copies") says where each is now.

Measured on 2026-12-14: `COMMANDS`, then in `src/transit/cli.ts`, held 56 `nexus transit` command names
at eba9622's parent, the commit before the cuts, and holds 41 now.

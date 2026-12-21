# Transit design

Transit's design set: the CLI spec, the preset spec, the card file format, the doltlite contract
and ADRs 0009–0020. The specs here and ADRs 0009–0016 in `docs/adr/` were copied on 2026-10-24 by
card 9f91005f from an unpublished planning folder, and the copies here are now the ones to edit.
ADR 0017 and later were written here.

The design history these were written from (the phase 4a and 4b slice text, the command surface
exploration, the patterns analysis and ADR 0021) is in
`docs/archive/`; its [README](../archive/README.md) lists each file. It is history: it describes
designs that were cut from nexus or never built as written.

## Files

Source paths are relative to that planning folder.

| File | Source | What it is |
|---|---|---|
| [nexus-transit-cli-spec.md](nexus-transit-cli-spec.md) | `docs/nexus-transit-cli-spec.md` | The leading design: runtime, data model, storage (§5, with D1–D8 in §5.5), leasing (§6), the tick, commands |
| [transit-preset-spec.md](transit-preset-spec.md) | `docs/transit-preset-spec.md` | The preset format: stages, rosters, fields, workspace providers, authoring rules. Subordinate to the CLI spec |
| [card-file-format.md](card-file-format.md) | — (written here, 2026-10-24) | The TOML card file `nexus transit import` reads: where files go, every field, what the board does with each |
| [card-sources.md](card-sources.md) | — (written here by card cf56781d) | Where a board takes its cards from: card files, `nexus transit add` and GitHub issues, and the cards that build it. A design, not built yet |
| [board-merge.md](board-merge.md) | — (written here by card a6bbbd46) | Merging a board copy that ran on another machine back into the local board: the tests that prove doltlite 0.51.4 can, the conflict rules, what a new card number breaks, and the send, lock and home design. A proposal, not built yet |
| [../adr/0009-transit-cli-leads-gui-is-a-client.md](../adr/0009-transit-cli-leads-gui-is-a-client.md) | `docs/adr/0009-transit-cli-leads-gui-is-a-client.md` | The CLI leads; the GUI's Transit Mode is a client |
| [../adr/0010-board-service-is-the-sole-board-state-interface.md](../adr/0010-board-service-is-the-sole-board-state-interface.md) | `docs/adr/0010-board-service-is-the-sole-board-state-interface.md` | The board service is the only interface to board state. Storage amended by ADR 0017 |
| [../adr/0011-blueprint-renamed-to-roster-every-stage-binds-a-roster.md](../adr/0011-blueprint-renamed-to-roster-every-stage-binds-a-roster.md) | `docs/adr/0011-blueprint-renamed-to-roster-every-stage-binds-a-roster.md` | A formation's declaration is a roster; every stage binds one. Launch path amended by ADR 0017 |
| [../adr/0012-domain-events-leave-the-core-workspace-provisioning-is-pluggable.md](../adr/0012-domain-events-leave-the-core-workspace-provisioning-is-pluggable.md) | `docs/adr/0012-domain-events-leave-the-core-workspace-provisioning-is-pluggable.md` | Domain events leave the canonical schema; workspace provisioning is pluggable. Amended by ADR 0017 |
| [../adr/0013-advance-on-replaces-pass-mode.md](../adr/0013-advance-on-replaces-pass-mode.md) | `docs/adr/0013-advance-on-replaces-pass-mode.md` | `advance_on` replaces `pass_mode` |
| [../adr/0014-card-files-are-a-one-way-inbound-authoring-surface.md](../adr/0014-card-files-are-a-one-way-inbound-authoring-surface.md) | `docs/adr/0014-card-files-are-a-one-way-inbound-authoring-surface.md` | Card files are one-way inbound, with a watcher |
| [../adr/0015-structured-task-report-and-deliverables.md](../adr/0015-structured-task-report-and-deliverables.md) | `docs/adr/0015-structured-task-report-and-deliverables.md` | The structured task report and deliverables. Amended by ADR 0017 |
| [../adr/0016-concurrency-is-counted-in-capsules.md](../adr/0016-concurrency-is-counted-in-capsules.md) | `docs/adr/0016-concurrency-is-counted-in-capsules.md` | Concurrency is counted in capsules, not cards. Amended by ADR 0017 |
| [../adr/0017-transit-4a-run-model.md](../adr/0017-transit-4a-run-model.md) | — (written here by card 9f91005f) | Transit 4a's run model: a fresh formation per card, leases on (card, track), what a stage names, how each stage runs on today's mur, and 4a's storage (e: content on doltlite with a commit per tick and per command write since card 27e5641c) |
| [../adr/0018-admission-by-host-resources.md](../adr/0018-admission-by-host-resources.md) | — (written here by card ad46b943) | Admission by what the host can carry: a stage starts when the host has room for it. Amends ADR 0016 |
| [../adr/0019-the-board-tool.md](../adr/0019-the-board-tool.md) | — (written here by card e1d8aa46) | The board tool: a capsule works its own board through granted verbs |
| [../adr/0020-nexus-ships-as-an-npm-package.md](../adr/0020-nexus-ships-as-an-npm-package.md) | — (written here by card 66f3207a) | nexus ships as an npm package, and a board names the oldest nexus it needs |
| [doltlite-contract.md](doltlite-contract.md) | — (written here by card cf9c861f) | Whether `@dolthub/doltlite` 0.51.4 keeps every acknowledged write beside `dolt_add`/`dolt_commit`/`dolt_gc`, against the 0.50.12 control, and the busy contract; `npm run test:doltlite` reproduces it. Its verdict is why board content is on doltlite (spec §5.2) |

## Paths inside the copies

The copies keep the paths they were written with. Inside them:

| Written as | Now means |
|---|---|
| `nexus/docs/<x>` | `docs/transit/<x>` for the specs, `docs/adr/<x>` for an ADR (`nexus/docs/adr/<x>`), or `docs/archive/transit/<x>` for `transit-patterns-analysis.md` and `transit-cli-commands.md` |
| `nexus/units-of-work-nexus/<x>` | `docs/archive/transit/<x>` for the two phase files copied here |
| `docs/transit/<x>` or `docs/adr/0021-…` in a file written here | `docs/archive/transit/<x>` or `docs/archive/adr/0021-…` for a file moved to the archive |

A referenced file that is not in the table above was not copied; see the next section.

## Referenced, not copied

All in the planning folder unless stated otherwise:

- `docs/nexus-cli-spec.md` — the Nexus CLI spec (conversation memory, attach)
- `docs/nexus-attach-roost-proxy-spec.md` — the roost attach proxy
- `docs/transit-views-mockup.html` — the views mockup (not prose, so not copied)
- `units-of-work-nexus/conventions.md` and the other phase files in `units-of-work-nexus/`
- `docs/adr/0001-…` to `docs/adr/0008-…` — the ADRs before Transit's
- `handover-transit-storage-and-phase2.md` — the 2026-10-05 handover that is the source of storage
  decisions D1–D8 and the seven spec defects, now folded into spec §5 (§5.5) and §6
- The doltlite storage spike report, at `~/doltlite-spike/playground/REPORT.md` (no longer on disk; [doltlite-contract.md](doltlite-contract.md) re-tests it)

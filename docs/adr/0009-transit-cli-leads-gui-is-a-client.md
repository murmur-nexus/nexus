# ADR 0009 — Transit CLI Leads; Nexus GUI's Transit Mode Is a Client

**Status:** Accepted
**Date:** 2026-09-02
**Amended:** 2026-12-14: `nexus transit triage` named below was removed from nexus (commit eba9622); the decision stands.

## Context

Transit was planned as a Mode inside Nexus GUI (`units-of-work-nexus` Phases 10–13), owning the
card model, stage scheduling, and executor dispatch inside a Tauri application. Board state was
implicitly the GUI's state.

Three requirements surfaced that this plan cannot satisfy:

1. **Terminal operation.** The pipeline must be manageable without a GUI — list stalled cards,
   read the error, resume the card's session, resolve, exit.
2. **Mobile operation, later.** Which forbids a client that reads local files or holds database
   credentials.
3. **Multiple VMs against one board.** Which forbids board state living inside any one client.

Each independently forces the same conclusion. The project has also already made this call once,
one layer down: `nexus-cli-spec.md` sequenced the CLI's conversation-memory and attach model
ahead of Nexus GUI's Dev Face specifically so the GUI would inherit a working mechanism rather
than re-solve it under Tauri.

## Decision

**Board state is a service. Every surface is a client.**

`nexus/docs/nexus-transit-cli-spec.md` becomes the authoritative specification for Transit's
runtime, data model, and execution semantics. Nexus GUI's Transit Mode is a client of that
specification — it renders and mutates board state through the board service's API, exactly as the
CLI does.

Transit CLI is built first. It is the cheapest surface that exercises the full runtime, and
building it first means the GUI inherits a working scheduler, card model, and event stream.

Additionally: **status, not visualization, is the CLI's product.** The CLI deliberately ships no
TUI board view. Its primary surfaces are `nexus transit status` (what needs a human) and
`nexus transit triage` (fix it and leave).

## Consequences

- `transit-preset-spec.md` and `units-of-work-nexus/phase-10`…`phase-13` are re-led by the CLI
  spec. Phases 10–13 change from "build Transit" to "build Transit's GUI client" — they consume
  the board service, card model, tick, and event stream rather than defining them.
- Phase 4 of `units-of-work-nexus`, reserved as "Nexus CLI × Transit" and left as a marker, is
  the slot the Transit CLI work occupies. GUI phase numbering (5–13) is unchanged, preserving the
  mapping to `roadmap-nexus.html`.
- The previously-scoped Phase 4 content (SWE-validated coding-capsule quality via `/swe`) is
  re-sequenced as a dependency of the *coding preset's quality*, not of the Transit runtime.
- Nexus GUI can no longer treat board state as local component state. Its Session Map remains
  UI-hint state (which card was last touched); card data comes from the board service.
- Transit becomes runnable in contexts the GUI plan excluded: CI, a git hook, a headless VM, a
  cron entry.
- **"Stage" replaces "Column" everywhere — including in the GUI.** `CONTEXT.md` marked Stage
  superseded by Column when Transit was a GUI Mode. That is reversed: the thing the runtime
  schedules, leases, and dispatches is a **stage**, and there is no second name for it.

  An earlier draft of this ADR kept "column" as GUI vocabulary for the same object. That was
  rejected: two names for one thing means every conversation, API surface, voice command, and
  element id has to pick a side, and the seam falls in a different place for each person. A
  kanban column is a *layout* — one way of drawing a set of stages, alongside a list, a table, or
  a terminal. The word describes the rendering, not the domain object, and using it for the domain
  object is what let coding-specific and GUI-specific assumptions leak into the runtime in the
  first place.

  Concretely: element ids become `transit-stage` (was `transit-column`), the UI Component is
  `KanbanStage` (was `KanbanColumn`), its header element is `stage-header`, and `moveCard`'s
  argument is `stage` — which also fixes a real mismatch, since the card's own field has always
  been `stage`. "Column" survives only where it means an actual table column (`sortBy(column,
  …)`, a database column) and in the `columns:` key of superseded v1 presets.

  Note this is a narrower rehabilitation than the original Fleet-era meaning: a stage is
  `(roster, task template, requirements)`, not "Transit's term for a Panel".
- One binary, not two: `nexus` is the chat REPL that exists today, `nexus transit` is the board.
  `mur` remains the runtime CLI beneath both. There is no separate `nexus-transit` binary.

## Related

- `nexus/docs/nexus-transit-cli-spec.md` — the specification this ADR adopts
- `nexus/docs/nexus-cli-spec.md` — the same sequencing principle, one layer down
- [0010-board-service-is-the-sole-board-state-interface.md](0010-board-service-is-the-sole-board-state-interface.md)
- ADR 0004, `0004-nexus-gui-as-os-modes-as-installable-apps.md` (not copied into this repository; see `docs/transit/README.md`, "Referenced, not copied") — Nexus stays open at the Mode layer; this ADR changes where a Mode's *state* lives, not that model

# ADR 0014 — Card Files Are a One-Way Inbound Authoring Surface, With a Watcher

**Status:** Accepted
**Date:** 2026-09-03
**Amended:** 2026-12-14: `nexus transit export` named below was removed from nexus (commit eba9622); the decision stands.

## Context

ADR 0010 moved board state into the board service and made per-card TOML an import/export format
rather than the storage. That was the right call for multi-VM and mobile, but it silently traded away
a workflow that is in daily use here and that the prototype Transit was designed from proves out:

> *"The app watches the card folder and picks up cards created, edited, or deleted by anything else —
> a script, an agent with shell access, a text editor — without a restart. A documented card file
> format is seeded into every project so external tools know what to write."* (§2)
>
> *"Cards are stored one file per card in the repository, with a documented format seeded into every
> project so an external agent can generate a whole backlog in one pass, complete with pre-wired
> dependencies between cards that do not exist in the app yet."* (§17)

The last clause is the one that matters: an agent can write a *batch* of interdependent cards in one
pass, referencing cards that do not exist yet, and the board resolves them. That is how a roadmap
becomes a board here, and requiring an explicit `nexus transit import` after every batch is friction
in the loop that matters most.

The prototype can do this because its card files **are** the storage. Ours are not, and cannot be
without giving up everything ADR 0010 bought. The question is whether the ergonomics can be recovered
without reintroducing a second source of truth.

## Decision

**Reclaim the watcher. Make it one-way, inbound only.**

1. **Card files are an authoring and seeding surface, never storage.** The board service is still the
   sole owner of board state (ADR 0010, unchanged).

2. **The watcher imports; it never exports.** Changes to `.nexus/transit/cards/*.toml` are picked up
   and applied to the board. The board service **never writes card files back.** A card advancing a
   stage does not rewrite its TOML.

   This is the load-bearing half of the decision. If the watcher were bidirectional, every scheduler
   write would re-trigger the watcher, and distinguishing "the scheduler did this" from "a human did
   this" would require change-origin tracking on every field. One-way makes the loop impossible by
   construction. Export stays an explicit command.

3. **Two transports, one importer:**

   | Mode | Who watches | Why |
   |---|---|---|
   | **Local** | The board service, directly | It runs on the machine that holds the repository |
   | **Cloud** | The **transit daemon** on each VM, pushing over the API | A hosted board service has no repository to watch; the daemon already has the checkout |

   Same import path, same validation, same idempotency. The daemon's card-sync is a distinct
   responsibility from its executor work and may be enabled independently — a VM may sync cards
   without running stages, or run stages without syncing.

4. **Import is an upsert keyed on the card's declared `id`.** Re-importing an unchanged file is a
   no-op. This is what makes a watcher safe when several VMs watch clones of the same repository, and
   what makes a re-run of a batch harmless.

5. **Unknown fields round-trip untouched.** The prototype's forward-compatibility rule — settings
   and card fields the app does not recognise are preserved when it reads and rewrites a file —
   applies to import and to `nexus transit export`. A card written by future tooling or by an external
   agent must survive a round trip without losing what we did not understand.

6. **Batch resolution.** A batch may reference cards that do not exist yet. Import resolves
   `depends_on` across the whole batch before committing any of it; unresolvable references after the
   batch are an error naming the missing card, not a silently dropped edge.

7. **Deletion is not destruction.** A card file disappearing archives the card; it does not delete
   board state, and it does not tear down a running formation. The prototype can treat deletion as
   authoritative because its files are the storage; ours are a projection, and an accidental
   `git clean` must not destroy a board.

## Consequences

- The seed-a-backlog-from-a-roadmap workflow works again without an explicit import step, in both
  local and cloud deployments.
- `nexus transit import` remains, for one-off imports from files outside the watched directory and
  for scripted use. The watcher is the same code path invoked on a filesystem event.
- The card file format must be documented and seeded into every project, as the prototype does. The
  existing `nexus-transit-create-card` skill is that documentation and should be updated to the
  `crd_` v7 identifier scheme and the `.nexus/transit/cards/` path.
- **Conflict:** two VMs may import divergent edits of the same card file. Resolution is
  last-write-wins with both writes recorded in the event log. A stricter rule (reject on stale
  version) is possible later; it is not worth the friction now, because card *files* are authored
  material and the fields the scheduler owns are not written to them.
- **Open:** whether a card whose file is edited while the card is mid-flight should have the edit
  applied immediately, deferred to the next stage boundary, or refused. The prototype does not answer
  this — its cards are edited in-app, not by a watcher, and its nearest rule is that archiving or
  deleting an in-flight card tears down its state first ("Teardown on let-go"). Deferring to
  the stage boundary is probably right, since it composes with fencing, but it needs use to confirm.
- The watcher must not import a partially written file. Debounce, and require a parse to succeed
  before applying — a half-written TOML from an agent's editor is a normal occurrence, not an error
  worth surfacing.

## Related

- [0010-board-service-is-the-sole-board-state-interface.md](0010-board-service-is-the-sole-board-state-interface.md) — unchanged; this ADR restores ergonomics without reopening it
- `claude-skills/nexus-transit-create-card/SKILL.md` — the seeded format

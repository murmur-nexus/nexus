# ADR 0016 — Concurrency Is Counted in Capsules, Not Cards

**Status:** Accepted
**Date:** 2026-09-03
**Amends:** the capacity model in `nexus-transit-cli-spec.md` §7C and `transit-preset-spec.md`.

## Context

The capacity model taken from the prototype Transit was designed from counts **cards**: a stage's
`concurrency` caps how many cards may run there, and a machine-level ceiling caps how many may run
across all stages. The prototype's reasoning for the second is exactly right and worth keeping:

> *"Each column's own limit is blind to the others, so several active columns each allowed one run
> will happily start several agents at once; this is the limit that actually reflects one machine's
> memory and cores."*

But the prototype runs **one agent per card**, so counting cards and counting agents are the same
thing there. Transit runs **a formation per card**, and a formation has one member or twenty. A
board with three stages at `concurrency: 1` may be running three capsules or thirty, and no
card-based ceiling can tell the difference. The limit that protects the machine has to count the
thing that consumes the machine.

A second difference: the prototype has one project open at a time ("Single active board"). Several
Transit projects run concurrently on one machine, so a project-level ceiling and a machine-level
ceiling are different questions with different owners — one is a user's choice about a board, the
other is self-protection by the process.

A third, which neither of the above surfaces: **a roster may spawn dynamically.** A formation's
declared member count is a lower bound, not its size. Admission control decides at claim time, when
the eventual size is not knowable.

## Decision

### 1. Three ceilings, two units

| Ceiling | Unit | Owner | Purpose |
|---|---|---|---|
| **Stage `concurrency`** | **Cards** | Preset | Pipeline shape — how much work is in flight at this step |
| **Project `max_concurrent_capsules`** | **Capsules** | Preset / project config | What this board is allowed to consume |
| **Machine `max_concurrent_capsules`** | **Capsules** | Daemon config | Self-protection, across every project on this machine |

Stage `concurrency` stays counted in cards deliberately: it expresses *pipeline* intent ("only two
implementations in flight"), which is a statement about work, not about resources. The two resource
ceilings count capsules, because capsules are what consume memory and cores.

Card-level overrides are **deferred**. Project and stage are enough until a case appears that they
cannot express.

### 2. Admission reserves the declared roster size

At claim time the board service reserves the roster's **declared member count** against both capsule
ceilings. This is an estimate, and it is the best one available before the formation exists.

### 3. Dynamic spawns are enforced at spawn, and **refused, not queued**

Admission alone cannot bound a formation that spawns dynamically, so the real ceiling is enforced
where spawns are authorised: **mur-roost refuses to approve a spawn that would exceed the budget**,
returning an error the requesting capsule can handle.

**Roost referees; it does not run anything** (`mur-roost/src/lib.rs:7`, verified 2026-09-03). It
approves or refuses, and the requester's own runtime launches. That does not weaken the ceiling —
an unapproved spawn does not happen — but it does mean the enforcement point is the approval, not a
process supervisor, and the wording throughout this ADR should be read that way.

**Refuse rather than queue, and the reason matters.** Queueing looks kinder and deadlocks: an entry
capsule holding the last slot, blocked waiting on a child that cannot start because the entry
capsule holds the last slot. Nothing in the system can break that cycle, because the resource is
held by the thing waiting for it. Refusing keeps the failure local — the entry capsule gets an error
and can retry, degrade, or report `blocked`.

> ✅ **This property already holds** (verified against source 2026-09-03). Roost refuses past
> `max_concurrent` with **403 `BoundRefusal::ConcurrencyReached`** (`mur-roost/src/lib.rs:439-448`),
> and `max_depth` is sealed into every approval, decrementing per level — so a capsule naming itself
> in `spawn.allow` terminates at zero. **The argument above did not need making; it needed citing.**
>
> **What is actually missing is scope, not enforcement.** `--max-concurrent` caps "children one
> session may hold live at once" (`lib.rs:99-101`) — it is **per parent session**. Twenty sibling
> formations, each within its own ceiling, can still exhaust the machine. The machine-wide ceiling
> this ADR assumes does not exist. **Carded 2026-09-03 as `1d92c4b7`** in Murmur's phase 2 (depends
> on `c30f9b45`, the same roost handlers).

The pairing matters: because admission already reserved the declared members, a formation never
*starts* unless its declared size fits. Only growth beyond the declaration can be refused, which
means a well-declared roster never sees a refusal at all.

## Consequences

- **A mur-roost requirement, but a narrower one than first stated.** Approval-time budget
  enforcement exists; what does not is a **machine-scoped** ceiling — roost's is per parent session.
  Carded as `1d92c4b7`. On Transit's critical path for any board using multi-member rosters.
- **The transit daemon launches formations; roost does not.** Every "spawn" in this ADR means
  "requests approval to spawn, then launches". A daemon running a roster whose members declare no
  `capabilities.spawn.allow` involves roost not at all.
  *(This ADR originally claimed the whole enforcement mechanism was missing. Corrected 2026-09-03
  against source: the refuse-not-queue behaviour it argues for at length was already built.)*
- Refusal must be **visible to the capsule as a handleable error**, not a silent failure or a hang.
  A roster whose entry member ignores a refused spawn will produce a formation that is quietly
  smaller than intended — that is the capsule author's bug, but the runtime must make it diagnosable.
- A capsule receiving a refusal has a good option available: report `blocked` (ADR 0015), which
  stalls the card with a reason a human can act on ("could not spawn: machine at capacity") rather
  than failing obscurely.
- `max_concurrent_runs` as previously specced on the daemon is renamed and re-based:
  `max_concurrent_capsules`, and it now has a project-level sibling.
- **Accounting is per-daemon, not global.** A project's capsule ceiling is enforced by the board
  service across all daemons serving it; the machine ceiling is local to one daemon. A project
  spanning three machines can therefore exceed any single machine's ceiling — which is correct, and
  worth stating because the two ceilings look similar and are not.
  - **Amended 2026-10-28 (card 6ee625b5).** The machine ceiling, `--max-capsules <n>` on
    `nexus transit tick|run|daemon`, is now counted across every Transit driver one user runs on
    the machine, not per daemon. Each driver registers its board's lease file and daemon id in
    `~/.nexus/transit/machine.sqlite` (overridden by `NEXUS_TRANSIT_MACHINE_FILE`), and every claim
    is counted and made under that file's write lock, then the lease file's. The count is the
    `capsules` of the live leases of every registered (lease file, daemon id): the leases are the
    claims, so release, expiry, seize and reconcile change it with no second record. Each driver
    enforces its own `<n>` against the shared count; a driver without the flag registers and counts
    but never refuses. The cross-machine point above still holds: the count sees only this
    machine's drivers, so a project spanning three machines can still exceed any one machine's
    ceiling.
- A formation's members must be attributable to a card and a project for either ceiling to be
  countable. `formation_id` on the lease plus `MURMUR_FORMATION_ID` on every capsule is the intended
  mechanism — **but nothing mints a `formation_id` yet.** `run.rs:755` still carries
  `TODO(formation)`: the environment variable is real and reaches hooks, the assignment is not
  built, and roost cannot do it since it neither spawns nor returns anything but an approval.
  **Both ceilings depend on this**, so it is a prerequisite rather than an assumption.

## Open

- **Whether stage `concurrency` should also be expressible in capsules.** A stage running a
  twenty-member roster at `concurrency: 2` is a very different load from one running a single-member
  roster at the same setting. Leaving it in cards keeps the pipeline meaning clean and pushes
  resource control to the two ceilings that exist for it — but a user may reasonably want to say "at
  most eight capsules in this stage". Deferred until asked for.
- **Reservation accuracy.** If dynamic formations turn out to be common, reserving the declared
  count will systematically under-reserve and the machine ceiling will do all the real work. Worth
  measuring before adding a smarter estimate.

## Related

- [0015-structured-task-report-and-deliverables.md](0015-structured-task-report-and-deliverables.md) — `blocked` as the outcome a refused spawn reports
- [0011-blueprint-renamed-to-roster-every-stage-binds-a-roster.md](0011-blueprint-renamed-to-roster-every-stage-binds-a-roster.md) — every stage binds a roster, which is why formation size is now always the relevant question
- `CONTEXT.md` → Formation (topology: static and dynamic), mur-roost

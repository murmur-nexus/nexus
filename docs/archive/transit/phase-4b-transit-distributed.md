# Nexus — Phase 4b: Transit CLI — Distributed, Notifications, Transit Cloud

> **Archived 2026-12-14 — history, not current.** The Phase 4b plan for distributed boards, notifications and Transit Cloud; most of it was never built as written, and the board move and host preparation that were built were cut on 2026-12-12. See [the archive](../README.md).

### Units of work

> *Status: Planned. Depends on: Phase 4a (Transit CLI Core), and — for cross-machine capsule
> addressing — capabilities mur-roost does not have. (Multi-member inspection on one machine moved
> to 4a.8.)
> Reference: `nexus/docs/nexus-transit-cli-spec.md` §4.2, §6, §8;
> ADR 0010.*

---

## Phase 4b — Distributed Transit

Phase 4a ships a complete single-machine Transit. This phase makes one board executable by many
machines and reachable from a phone. Nothing here changes the runtime semantics established in 4a
— by construction, since 4a already routes every operation through the board service and already
uses leases with a single daemon.

That is the point of the sequencing: if 4b requires changing 4a's model, 4a was built wrong.

### nexus-4b.0 — Multiple daemons, one board

- Given several transit daemons registered against one board service, each claims independently via
  the atomic claim (4a.3) and lost races are skipped silently — a lost race is normal operation,
  not an error to report
- Given `concurrency` is enforced by the board service at claim time, three daemons sharing a
  `concurrency: 2` stage still run at most two cards
- Given a daemon may serve several boards, it is configured with a list of board endpoints rather
  than a single one

Verify: run three daemons against one board with a `concurrency: 2` stage and twenty eligible
cards; confirm the stage never exceeds two running, that all twenty complete, and that no card is
executed twice.

### nexus-4b.1 — Partition behaviour and idempotent apply

- Given a daemon partitioned from the board service, its lease expires, the card returns to `idle`,
  and another daemon may claim it — while the original formation may still be running
- Given the original daemon returns, its report is **fenced out** by the stale `fence` value and
  discarded
- Given a stage may therefore execute twice, the deterministic workspace handle (4a.4) lets a
  re-run find its own prior output; a stage touching an external system must key that operation on
  `card_id` and stage

Verify: partition a daemon mid-execution, let its lease expire, allow a second daemon to claim and
complete the card, then restore the first; confirm its late report is rejected and the card's
state reflects only the second daemon's result.

### nexus-4b.2 — Cross-machine capsule addressing

- Given a capsule whose address is internal-only (container/pod IP, no ingress), clients reach the
  stream through roost's transport pass-through rather than directly. *(The daemon still launches —
  roost referees rather than running anything; what it would provide here is transport, and that
  proxy is unbuilt.)*
- Given the client protocol is identical either way, direct and roost-mediated attach are a
  transport swap, not a redesign

Verify: attach to a card running on a different VM and confirm the CLI's behaviour is
indistinguishable from the local case.

### nexus-4b.3 — Multi-member attach and inspection

> **`--member` moved to 4a.8** (card 32b58d52). On one machine it needs no roost: each formation
> member's running record names it (murmur `0ab18b0a`), and the SDK lists formations (`b803ce47`)
> and the entry member (`852d43e5`). What this slice still holds is the cross-machine case: members
> on another VM whose addresses are internal-only, and handles that must be re-resolved after a
> crash or respawn.
>
> *History.* Murmur card `21cc5a1a` (formation members, formerly "capsule roster") was archived
> 2026-09-01 as superseded: after D5 (`6f0b3d27`, murmur#105) roost has no job store of running
> capsules and `RegisterRequest` carries no address, so roost cannot report or re-resolve a
> `capsule_url`. That is why this slice was once "blocked pending design".
>
> **The Transit-side route** (spec §13.8): the board service records `formation_id` on the lease —
> minted by `mur run --roster` and printed on its formation line — and the daemon knows where it
> launched the formation, because the daemon *is* the launcher. So Transit can answer "which members
> are alive for this card, and where" from its own state for the cards it launched, without a
> general-purpose roost lookup. That would not serve the GUI Dev Face (Panels bound to formations
> Transit did not launch), which still needs the roost re-card.

- Given a working member lookup, `nexus transit attach <card> --member <name>`
  resolves a specific live member and `nexus transit show` lists formation members with liveness
- Given handles are re-resolved live on lookup, a client never caches a `capsule_url` that goes
  stale after a crash or respawn

Verify: attach to a non-entry member of a running multi-member formation, kill and let that member
respawn on a new port, and confirm re-attach resolves the new URL without a client restart.

### nexus-4b.3b — Card sync for cloud boards

> *Numbered after 4b.3 but **not blocked by it** — 4b.3 is blocked pending design, and this slice
> depends only on 4b.0 and Transit Cloud. Build it first.*

- Given a hosted board service has no repository to watch, the **transit daemon** on each VM runs
  the same card watcher and pushes imports over the API (ADR 0014) — same importer, same
  validation, different transport
- Given card sync is a distinct daemon responsibility from executor work, it may be enabled
  independently: a VM may sync cards without running stages, or run stages without syncing
- Given import is an upsert keyed on the declared `id`, several VMs watching clones of the same
  repository converge rather than duplicating
- Given two VMs import divergent edits of one card file, resolution is last-write-wins with both
  writes recorded in the event log — acceptable because card files carry *authored* material and
  the fields the scheduler owns are never written back to them
- Given a partially written file, the watcher debounces and requires a successful parse before
  applying — a half-written TOML from an agent's editor is normal, not an error worth surfacing

Verify: with two daemons on two VMs watching clones of one repository, write a batch of cards on
one; confirm they appear once on the cloud board, not twice, and that the second VM's watcher
treats them as a no-op.

### nexus-4b.4 — Notification transports

- Given the event log is the single source (4a.6), every transport is a subscription over it —
  `nexus transit watch` (long-poll/SSE from an `event_id` cursor), desktop notification via
  `nexus transit daemon --notify`, and webhook delivery
- Given a cursor, a client that was offline resumes from where it stopped rather than missing
  events or replaying everything

Verify: stop a watching client, stall two cards while it is down, restart it from its stored
cursor, and confirm it receives exactly the two missed events.

### nexus-4b.5 — Transit Cloud

- Given the same board service binary hosted by Murmur Nexus, how a board moves from local to
  cloud is **not settled** (spec §4.2, §5.5 defect 6): there are three SQL dialects (local SQLite,
  cloud Postgres/doltgres, MySQL), and the lease SQL already differs between them. The cloud
  storage is not yet designed
- Given authentication, board membership and per-daemon tokens gate access; how these relate to
  roost's own credential handling and the parked `roost.yaml` binding (card `fad78d19`) is an open
  question (spec §13.3). Note roost mints credentials through `SpawnAuthority`, generated **per
  process** — a token from a previous daemon verifies against nothing
- Given local boards remain the default, cloud is opt-in per board

Verify: promote a local board to Transit Cloud with active cards, point an existing daemon at the
new endpoint, and confirm in-flight cards complete without manual intervention.

### nexus-4b.6 — Mobile client

- Given the board service is the only interface to board state, a mobile client is an authenticated
  API client with no new architecture — it reads `needs_human`, shows the card and its error, and
  offers the same resolve/skip/park actions as `triage`
- Given push, it is a fan-out over the same subscription (4b.4)
- Given resume-a-session on mobile is a materially different UX problem, it is explicitly out of
  scope here — the phone triages and defers, it does not host a REPL

Verify: with the desktop closed, stall a card and confirm the phone receives push, shows the error,
and that resolving from the phone is reflected in `nexus transit status` on the desktop.

---

## ● Gate — Transit distributed

One board, many VMs, no double-execution under partition; notification reaches a phone; a board
moves to Transit Cloud without a rewrite.

---

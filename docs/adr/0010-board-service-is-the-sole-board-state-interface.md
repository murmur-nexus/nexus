# ADR 0010 — The Board Service Is the Sole Interface to Board State; Dolt Is Its Storage

**Status:** Accepted
**Date:** 2026-09-02
**Amended:** 2026-12-14: `nexus transit export` and the triage view named below were removed from nexus (commit eba9622); the decision stands.

## Context

ADR 0009 establishes that board state is a service with many clients. Two questions follow: what
may a client talk to, and what does the service store state in?

The naive local design — the CLI reads `.nexus/` files directly, and a hosted API exists only for
the cloud case — produces two divergent implementations of every board operation. The local one
gets exercised daily and the remote one rots, or vice versa. It also makes a mobile client
impossible, since a phone can neither read `.nexus/` nor safely hold database credentials.

On storage, Transit needs two properties that are normally mutually exclusive:

- **Git-shaped** — diffable, branchable, reviewable, part of the project's history. This is the
  property the existing per-card TOML layout has, and it is genuinely valuable: a
  roadmap change can be a diff, and an agent can seed a board by writing files.
- **Queryable over a network** — atomic multi-VM claims, indexed triage queries, authentication,
  and a subscription surface for notifications.

Files give the first and not the second. A conventional database gives the second and not the
first.

## Decision

**1. Clients never speak SQL.** Every read and write of board state goes through the board
service's HTTP API. No client — CLI, GUI, mobile, or transit daemon — holds database credentials
or reads board files directly. This holds from the first commit, in local mode as much as in
cloud mode.

**2. Local and cloud are the same code path.** Local mode is the same board service bound to
`127.0.0.1` with Dolt embedded under `.nexus/transit/dolt/`. Transit Cloud is the same service
hosted by Murmur Nexus with managed Dolt. Same binary, API, schema, and migrations. Local is not
a simplified mode.

**3. Dolt is the storage engine.** It is MySQL-compatible and its storage is a versioned,
branchable, diffable repository — it collapses the choice above rather than forcing it.

**4. Dolt is the index, not the store.** Cards, field values, stage definitions, transitions,
leases, and the event log live in Dolt. Capsule and formation *output artifacts* — diffs,
transcripts, generated files, logs — do not. They are held by reference. Cell-level versioning of
large blobs would bloat the repository and destroy the git-shaped property that motivated
choosing Dolt in the first place. A short capped `result_summary` on the transition row is the
bounded exception, so triage can render something without resolving references.

**5. Leases do not use Dolt's branch model.** Execution coordination lives on a single branch
under real transactions. Branching is for board *content* only. See ADR consequences below.

**6. The event log is part of the contract, from the first commit.** Every transition and
outcome appends an `events` row with a `needs_human` flag. Notification, mobile push, GUI live
update, and audit are all subscriptions over that one stream.

## Consequences

- A mobile client is possible without new architecture — it is an authenticated client of an API
  that already exists.
- Per-card TOML stops being the storage layer and becomes an **import/export format**, at
  `.nexus/transit/cards/<card_id>.toml` (older flat `.nexus/cards/<uuid>.toml` boards are migrated
  on import). The workflow of seeding a board by hand-writing TOML (per the
  `nexus-transit-create-card` skill) survives via `nexus transit import` / `export`, without
  keeping two sources of truth.
- Existing boards use UUID v4 filenames, contradicting `CONTEXT.md`'s UUID v7 rule for business
  identifiers. Import assigns a `crd_` v7 id and retains the v4 as `legacy_id`.
- Transit gains `crd_`, `brd_`, `evt_`, `dmn_` prefixes under the existing identifier scheme.
  Using v7 for `event_id` makes it lexicographically time-ordered, so the id is also the
  subscription cursor.
- The single-branch lease decision is deliberate and the alternative is dangerous: a
  branch-per-VM design would surface a double-claim as a *merge conflict after both daemons had
  already executed the card*, with two formations having done real external work. Mutual
  exclusion must fail at claim time, not at merge time.
- Because leases can expire under network partition, a stage may execute twice. **Stage apply
  must be idempotent** — an authoring rule, documented in the preset spec, and supported by
  deriving the workspace handle deterministically from `(card_id, stage)`.
- A single point of failure exists per board. Acceptable locally; an open question for Transit
  Cloud.
- **Validate first:** the lease pattern assumes MySQL-grade `UPDATE … WHERE` atomicity and
  isolation under concurrency on a Dolt single branch. This is load-bearing and unproven here. If
  it does not hold, leases move to a separate store and Dolt keeps only content.

## Related

- `nexus/docs/nexus-transit-cli-spec.md` §4–§8
- [0009-transit-cli-leads-gui-is-a-client.md](0009-transit-cli-leads-gui-is-a-client.md)
- `CONTEXT.md` → Identifier Scheme, Project (`.nexus/` layout)

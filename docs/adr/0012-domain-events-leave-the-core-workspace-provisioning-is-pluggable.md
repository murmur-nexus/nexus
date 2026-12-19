# ADR 0012 — Domain Events Leave the Canonical Schema; Workspace Provisioning Is Pluggable

**Status:** Accepted
**Date:** 2026-09-02

## Context

Transit is intended to run pipelines that are not coding pipelines. Whether it actually can is
not a matter of intent — it is a property of whether coding vocabulary has leaked into
runtime-level positions in the spec.

A falsifiable test was posed for this: **can the runtime spec be written without the word
"branch"?** If yes, git and GitHub are genuinely extensions. If no, Transit is a coding tool with
aspirations.

Auditing `CONTEXT.md` and `transit-preset-spec.md` for coding-domain vocabulary in runtime
positions found exactly three sites:

1. **`pr-merged`, `ci-result`, `coverage-updated` in the canonical event schema**
   (`CONTEXT.md` § Event Schema). Three of ten runtime-core events are coding-specific.
2. **Git worktrees as *the* workspace model**, with `<repo>-worktrees/<card_id>/` as a documented
   default (`CONTEXT.md` § Workspace). Assumes every board is a repository.
3. **`branch_strategy: feature-branch` and `branch` as an output field**
   (`transit-preset-spec.md`).

Site 3 is a false positive: `branch` there is a user-declared custom field of type `text` in an
example preset. The runtime never interprets it — a video pipeline would declare `render_uri` in
the same slot. That is the abstraction working correctly.

Sites 1 and 2 are real. Encouragingly, they are the *only* real ones: the card model,
`depends_on`, `pass_mode` (now `advance_on`, ADR 0013), input/output requirements, stalling, reversal, leasing, and the tick
are already domain-free.

## Decision

**1. The canonical event schema carries execution events only.**

- **Canonical:** `connection-ack`, `state-snapshot`, `formation-start`, `formation-stop`,
  `capsule-spawned`, `capsule-done`, `error`, plus Transit's own `card-created`, `card-claimed`,
  `card-advanced`, `card-stalled`, `card-reversed`, `lease-expired`.
- **Domain events:** everything a capsule reports that the runtime does not need to understand —
  `pr-merged`, `ci-result`, `coverage-updated`, `render-complete`, `dataset-published`. Carried as
  opaque `kind = 'domain'` rows with a `name` and a `payload`, routed and indexed but never
  interpreted. A preset may declare which domain event names set `needs_human`.

`pr-merged` is not a runtime concept. It is a thing a capsule observed. The runtime's obligation
is to carry it; it has no obligation to know what a pull request is.

**2. Workspace provisioning is a pluggable provider.**

The runtime needs one thing from a workspace: an isolated, addressable, mutable place to work,
provisioned for a card and releasable afterwards. Git worktrees are one implementation, not the
concept. Declared per stage (or per board with stage override):

```yaml
workspace_provider:
  type: git-worktree      # or: tmpdir | object-prefix | dolt-branch | none
  config: { … }
```

Contract — three operations and one opaque handle:

```
provision(card_id, stage) -> handle   # deterministic: same inputs, same handle
release(handle)                       # idempotent
describe(handle) -> uri               # what gets injected into the formation
```

| Provider | Provisions | Use case |
|---|---|---|
| `git-worktree` | Worktree at `<parent>/<repo>-worktrees/<card_id>/` | Coding |
| `tmpdir` | A scratch directory | Document / research |
| `object-prefix` | An `s3://`/`gs://` prefix | Cluster, media |
| `dolt-branch` | A branch of a Dolt database | Data pipelines |
| `none` | Nothing; formation runs stateless | Pure-inference stages |

The runtime deals only in handles. It never knows what a branch is.

**3. The standing check.** If a change to the runtime spec requires the word "branch", "commit",
"PR", or "repo", it belongs in a provider, a capsule, or a preset instead.

## Consequences

- **The branch test passes after these two changes.** GitHub becomes genuinely an extension: a
  set of capsules (open PR, read CI), a workspace provider (`git-worktree`), and a preset wiring
  them together. Nothing in the runtime imports it.
- `CONTEXT.md`'s Event Schema table is amended; the three coding events move to a domain-event
  example list. Consumers reading for `pr-merged` on the canonical stream must read the domain
  envelope instead.
- `CONTEXT.md`'s Workspace section is reframed: worktrees become the `git-worktree` provider's
  behaviour rather than Transit's model. The existing analysis of *where* worktrees should live
  (sibling directory, immunity to `git clean -fdx`, the filesystem allowlist pair) is preserved
  intact as that provider's configuration — it is good work and none of it is invalidated.
- `CONTEXT.md`'s **Project** definition — "typically mapped to one repository" — is corrected to
  *a board plus a workspace root*, where a repository is one kind of workspace root.
- The deterministic `provision(card_id, stage)` requirement is not incidental: it is what lets a
  re-run after lease expiry (ADR 0010) address the same workspace rather than a fresh one.
- `dolt-branch` is not filler — Transit's own storage supplies it. The abstraction therefore has
  two structurally different real implementations from day one, which is the actual test of
  whether it is real rather than a generalization of a single case.

## Related

- `nexus/docs/nexus-transit-cli-spec.md` §8.3, §10
- `CONTEXT.md` → Event Schema, Workspace, Project
- [0010-board-service-is-the-sole-board-state-interface.md](0010-board-service-is-the-sole-board-state-interface.md) — idempotency requirement this supports

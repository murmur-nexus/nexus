# ADR 0013 — `advance_on` Replaces `pass_mode`

**Status:** Accepted — `advance_on` stands. *(Two other mechanisms adopted in the same pass, the
output contract and the verdict, were superseded the same day by [ADR 0015](0015-structured-task-report-and-deliverables.md).
They were never part of this ADR's decision, but a reader arriving here from the prototype work
should know.)*
**Date:** 2026-09-03

## Context

`transit-preset-spec.md` gives each stage a boolean `pass_mode`: true means the card advances
automatically when the executor succeeds, false means a human moves it. Two values, and the
assumption behind them is that every stage either self-advances or waits for a person.

The prototype Transit was designed from exposes a third case its months of use have proven necessary. Its stages carry a **role**, and one of the four roles is **External**:

> *"Drives an outside system rather than an agent; has automation but never advances a card on its
> own."* (§5)

Its Test stage is the instance: it commits, refreshes, pushes and opens a pull request, then polls
until a human merges. It runs — it is not a manual stage — but it must not advance on its own
success. The prototype states the consequence as a hard rule: *"Merge is the only route to done. No
automated or manual advance can push a card into the final resting column; only a confirmed merged
pull request can."*

Our boolean cannot express this. `pass_mode: true` would advance the card the moment the pull request
opened; `pass_mode: false` would describe a stage that runs nothing and waits for a person, which is
not what Test is. Modelling it as either loses information the scheduler needs.

## Decision

**Replace `pass_mode` with `advance_on`**, a three-valued stage property:

| Value | Meaning |
|---|---|
| `executor_success` | The card advances when the run succeeds. (Was `pass_mode: true`.) *What "succeeds" means was rewritten by [ADR 0015](0015-structured-task-report-and-deliverables.md): the task report's outcome plus the stage's post-conditions, not an output contract.* |
| `external_confirmation` | The executor runs, then the card **waits**. It advances only when a nominated **domain event** arrives. |
| `manual` | The card stays until a human moves it. (Was `pass_mode: false`.) |

`external_confirmation` takes a `confirmed_by` field naming the domain event that releases the card:

```yaml
- name: Review
  executor: { type: roster, roster: "org/pr-agent@1.0.0" }
  advance_on: external_confirmation
  confirmed_by: pr-merged
```

Domain events are already opaque envelopes the runtime carries without interpreting (ADR 0012). This
reuses that mechanism rather than adding one: the runtime waits for an event *named* `pr-merged`
without knowing what a pull request is. A media pipeline waits on `render-accepted`; a data pipeline
on `dataset-published`.

**Migration.** `pass_mode` is a **v1 key only**. A `version: 1` preset is migrated at import —
`true` → `executor_success`, `false` → `manual` — and exports as v2. A `version: 2` preset
containing `pass_mode` **fails validation**; it is not accepted as an alias. A three-valued decision
should not be expressible two ways in the current format, and a v2 preset carrying the old key is
more likely a mistake than an intent.

**The role taxonomy is not adopted.** The prototype's Staging / Agent / External / Terminal classify
stages on a second axis alongside what the executor already says: Staging and Terminal are
`executor: null`, Agent is a roster executor. Only External was inexpressible, and `advance_on`
captures it. The stated justification for roles — *"a column never shows a control that does
nothing"* (§5) — is a settings-panel concern, and the CLI has no settings panel. A GUI wanting to
grey out irrelevant controls can derive that from `executor` and `advance_on` without a stored role.

## Consequences

- `pass_mode` disappears from `transit-preset-spec.md`, `CONTEXT.md`, the CLI spec, and the phase
  files. Every occurrence becomes `advance_on`.
- A stage with `advance_on: external_confirmation` is a new scheduler state: the card is `complete`
  for that stage but not eligible to move. It is **not** `stalled` — nothing is wrong — and it must
  not raise `needs_human`, because no human action is required until the outside system responds.
  `nexus transit status` shows it as awaiting confirmation, with the event name it is waiting for.
- A confirmation event that never arrives is indistinguishable from one that is merely slow. Stages
  using `external_confirmation` may declare a `confirmation_timeout`, after which the card stalls with
  "no `pr-merged` in 7 days" — which *is* a `needs_human` condition.
- The prototype's "merge is the only route to done" stops being a runtime rule and becomes
  configuration: a final stage with `advance_on: external_confirmation` and no manual override gives
  exactly that guarantee, for any domain's notion of confirmation.
- The board service, not the daemon, watches for confirmation events — the daemon's involvement with
  the card ends when its executor returns, and the wait may outlive any daemon.
- Preset validation: `confirmed_by` is required when `advance_on: external_confirmation`, and rejected
  otherwise.

## Related

- [0012-domain-events-leave-the-core-workspace-provisioning-is-pluggable.md](0012-domain-events-leave-the-core-workspace-provisioning-is-pluggable.md) — the domain-event mechanism this reuses
- `nexus/docs/transit-preset-spec.md` (Stage Settings, Card Movement)

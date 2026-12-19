# ADR 0015 — Structured Task Report and Deliverables

**Status:** Accepted
**Date:** 2026-09-03
**Supersedes:** the **output contract** and **verdict** mechanisms adopted in the 2026-09-03
prototype pass — specced in
`nexus-transit-cli-spec.md` §7A as then written — and the **prompt-link** (spec §7B.1
as then written). The output contract survives, demoted to an optional post-condition.
ADR 0013's `advance_on` is unaffected.
**Amends:** the card model in `nexus-transit-cli-spec.md` §5.3 — produced card fields become
deliverables.

## Context

The 2026-09-03 pass over the prototype Transit was designed from took two mechanisms from it: an **output contract** (a
stage's declared document must exist, be non-empty, and contain named sections) and a **verdict** (a
nominated field carrying a pass/fail value the runtime string-matches). Both were adopted because
the prototype proved that exit code 0 does not mean a run was good.

Both are wrong in the general case, for the same underlying reason: **they infer a capsule's
conclusion from the outside instead of asking it.**

- **The output contract makes document existence the definition of success.** That was correct for
  the prototype, which runs one agent per stage against a fixed seven-stage pipeline where every stage
  has exactly one known artifact. In a user-defined pipeline it is backwards: whether a file exists
  is at best one condition among several, not the meaning of "this stage is done".
- **The verdict hardcodes a reviewer.** It assumes a stage exists whose job is to judge, that its
  judgement lands in one nominated field, and that the runtime can match its values. A board with no
  review stage, with five of them, or with no notion of judgement at all fits none of that.

Meanwhile Transit already has something the prototype did not: **a formation with an entry member.**
The entry member is by definition the capsule that produces the formation's output. Asking it what
happened is available to us and was not available to the prototype.

The remaining gap is that a capsule's exit is currently unstructured — a reference to a result, plus
a process exit code. There is no way for a capsule to say *what it concluded* in a form a consumer
can act on.

## Decision

### 1. A generic, manifest-declared structured output tool

A Murmur **tool artifact** — provisionally `murmur-tool-report` — lets a capsule emit a structured
result before it exits. It is **not Transit-specific**: "what did this capsule conclude" is a
question any consumer may ask, and Fleet, CI, a parent capsule in a formation, or a human reading
`mur trace` all benefit from the same answer.

**The shape is declared in the capsule's own `murmur.yaml`**, in the same spirit as the `nexus:`
section: the manifest says what the capsule emits, the tool validates against that declaration at
call time, and a consumer reads the manifest to know what to expect.

**The gap is confirmed and wider than one tool** (verified against source 2026-09-03). The only
task-scoped grant is `capabilities.task_io.read` → `murmur:task-io/read`
(`runtime_manifest.rs:1039-1049`). **There is no write path at all**: today a capsule cannot file a
conclusion by any mechanism. `murmur-tool-test-report` exists but reports test results, not a
capsule's own verdict.

### 1a. Why a published artifact rather than a runtime-provided tool

A reviewing pass argued this should be a **runtime-provided tool** — the same treatment as
`delegate-task`, `share-file` and `fetch-peer-file` — on the grounds that *a capsule composed
without the ability to report is exactly the failure this slice exists to prevent.*

That objection is sound and the decision goes the other way, for two reasons:

1. **The runtime's tool surface should stay minimal.** A conclusion in *Transit's* vocabulary —
   `outcome`, `deliverables`, `notes_for` addressed to named stages — is pipeline vocabulary, not
   runtime vocabulary. Making it runtime-provided puts it in every capsule everywhere, including
   every capsule that will never run in a pipeline.
2. **A per-capsule declared shape wants a per-capsule declaration.** The manifest-declared schema is
   the point of the design; artifacts are the mechanism Murmur already has for "this capsule opts
   into this contract and declares how it satisfies it".

**The objection is answered by the board, not by the runtime.** `require_report: true` makes a
formation that exits without filing one `failed` regardless of exit code — so a board that depends
on reports says so, and a roster whose members cannot report fails that stage loudly rather than
silently degrading. Preset validation should go further and **warn at import** when a stage sets
`require_report` but no member of its roster declares the tool: that catches the composition error
at the moment it is made, which is what the objection actually asks for.

The cost accepted: a capsule genuinely can be composed without a report path, and a board that
forgets `require_report` will silently fall back to exit codes. If that turns out to be the common
mistake rather than the rare one, promoting the tool into the runtime is a small change and this
section is the argument to revisit.

```yaml
# murmur.yaml
tools:
  - murmur-tool-report@1.0.0

report:
  schema:
    outcome:      { type: enum, values: [success, rejected, blocked, failed], required: true }
    summary:      { type: text, required: true }
    deliverables: { type: list, item: deliverable }
    notes_for:    { type: list, item: stage-note }
    confidence:   { type: number, required: false }   # capsule-specific, ignored by Transit
```

Two calls:

- `report.complete({ … })` — filed once, before exit.
- `report.progress({ note })` — optional, repeatable. See §4.

**Naming note.** "Completion" and "structured output" both collide with established LLM vocabulary
(a completion is a model response; structured output is a decoding mode). `report` avoids both and
reads as a verb the capsule performs. This is a naming call, not a design one — the mechanism is
unaffected if it lands as `murmur-tool-completion`.

### 2. Outcome is a small closed vocabulary; routing is preset configuration

| Outcome | Meaning |
|---|---|
| `success` | The work was done |
| `rejected` | A judgement was reached and the answer is no |
| `blocked` | Cannot proceed; something the capsule cannot obtain is missing |
| `failed` | Attempted and could not complete |

Four values, all domain-free. **The runtime never interprets them beyond routing**, and routing is
declared per stage:

```yaml
on_outcome:
  rejected: { return_to: Work }
  blocked:  { stall: true }
```

Defaults when unconfigured: `success` follows the stage's `advance_on`; every other outcome stalls
with `needs_human` and the report's `summary` as the reason.

This is what replaces the verdict. There is no reviewer stage type, no nominated field, and no
value matching. A board with five judging stages configures five `on_outcome` blocks; a board with
none configures nothing.

**No report is itself a signal.** A stage may set `require_report: true`, in which case a formation
that exits without filing one is `failed` regardless of exit code. Without it, a missing report
falls back to the exit code, so capsules that do not declare the tool still work.

### 3. Deliverables replace produced card fields

A card carries two kinds of thing, and the distinction is now structural rather than a convention:

| | Written by | Cleared on backward move |
|---|---|---|
| **Authored fields** | A human or an agent authoring the card — title, labels, `epic`, source document | No — these are facts about the card |
| **Deliverables** | A stage, via its report — an open list of `{ name, kind, uri, produced_by }` | Yes — these are claims about a run |

This makes the prototype's *"run claims do not survive a backward move; card facts do"* fall out of
the model instead of needing to be stated and enforced separately.

Deliverables are **held by reference** — a workspace path, an object-store URI, an external URL.
Never inline payloads. A rendered video, a slice document, a dataset, and a pull request URL are all
the same shape.

**Deliverable kinds are a project-declared vocabulary.** A free-text name is too loose for a
consumer to gate on; a preset-declared typed field schema is the rigidity this ADR exists to remove.
The middle is a declared set of *categories*:

```yaml
# preset
deliverable_kinds:
  - { name: specification,        label: "Specification" }
  - { name: implementation-record, label: "Build record" }
  - { name: assessment,           label: "Assessment" }
  - { name: artifact,             label: "Produced artifact" }
  - { name: brief,                label: "Brief for a later stage" }
```

Stages declare `produces` and `requires` in terms of kinds, not names:

```yaml
- name: Work
  requires: [specification]
  produces: [implementation-record]
```

Murmur ships a **standard kind vocabulary** as a starting point that presets extend, so a kind means
the same thing across boards and a deliverable stays legible when a preset is shared.

**This buys an end-to-end preset check.** At import, for every stage's `requires`, some earlier stage
must declare a matching `produces` — so a preset whose stage 4 needs a specification nothing
produces is rejected at import rather than discovered by a stalled card weeks later. That check was
impossible with free-text names and is the main thing the kind vocabulary is for.

### 4. Progress is declared, never inferred

`report.progress({ note })` lets a capsule say it is alive and what it is doing.

The prototype established that **output volume is not a liveness signal**: *"an agent stuck waiting on
something keeps producing output and never looks idle"*. So
liveness cannot be derived from
stream activity, token counts, or tool-call frequency — a stuck capsule produces all of those. It
has to be *asserted*, and a stuck capsule does not assert it.

This turns "silent for 12 minutes" into "running 14m, last progress 20s ago: running integration
tests" — the difference between a card worth investigating and one worth leaving alone. The
wall-clock timeout stays as the backstop.

### 5. Output contracts survive, demoted

A stage may declare **post-conditions** checked *after* a successful report:

```yaml
require_report: true
post_conditions:
  - { deliverable_kind: specification, non_empty: true, sections: [Scope, Deliverables] }
```

They are no longer the definition of success — they are a guard against a capsule that reports
`success` having produced nothing. Dropping them entirely would reintroduce exactly the failure
the prototype found (an empty template passing), so they stay; making them primary is what this ADR
corrects.

## Consequences

- **A Murmur runtime dependency, not a Transit one.** `murmur-tool-report` is a new artifact in the
  Murmur monorepo, and the manifest gains a `report:` section. Transit is its first consumer, not its
  owner. **Carded 2026-09-03 as `8a3f61d0` in Murmur's phase 2** (depends on `8d3f6b71`). On
  Transit's critical path.
- **Preset validation should warn** when a stage sets `require_report` but no member of its roster
  declares the tool — see §1a. This is the mitigation for choosing an artifact over a
  runtime-provided tool, and without it the choice is worse than the alternative.
- **The `verdict` block is withdrawn.** `kind: verdict` disappears from the field model. Presets
  using it migrate to `on_outcome`.
- **`output_contract` becomes `post_conditions`** and is optional.
- `card_fields` splits into authored fields and a `deliverables` table; `card_stage_notes` is
  written from a report's `notes_for` rather than from a verdict handler.
- `input_requirements` / `output_requirements` become `requires` / `produces`, expressed in kinds.
- **Cost, accepted:** a deliverable's *payload* is unvalidated. The kind vocabulary tells a consumer
  what category of thing it is getting, not that its contents are well formed. `post_conditions`
  cover the cases worth checking; the rest is the price of not having a fixed field schema, which is
  the whole point.
- A capsule that declares no `report:` schema still works — it falls back to exit code, with no
  deliverables and no outcome. Adoption is incremental.
- **The prompt-link is superseded** by a related but different mechanism: see the briefing model in
  `nexus-transit-cli-spec.md` §7B. A deliverable of kind `brief` is surfaced prominently in the next
  stage's briefing; it does not replace the stage's template, because in a user-defined pipeline a
  stage cannot know what follows it.

## Related

- [0013-advance-on-replaces-pass-mode.md](0013-advance-on-replaces-pass-mode.md) — `advance_on` stands unchanged; this ADR revises the mechanisms that landed in the same pass, not that decision
- [0012-domain-events-leave-the-core-workspace-provisioning-is-pluggable.md](0012-domain-events-leave-the-core-workspace-provisioning-is-pluggable.md) — same principle applied one layer down: the runtime carries what a capsule reports without interpreting it
- [0016-concurrency-is-counted-in-capsules.md](0016-concurrency-is-counted-in-capsules.md)
- `CONTEXT.md` → Manifest (`nexus:` section), the precedent for manifest-declared shape

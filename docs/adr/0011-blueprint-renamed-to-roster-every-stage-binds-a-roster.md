# ADR 0011 — A Formation's Declaration Is a Roster; Every Stage Binds One

> **The filename still says "blueprint renamed to roster". The title no longer does, and neither
> should anything else.** There was no rename: `runtime: blueprint` never existed in Murmur, and
> "blueprint" is not a prior name that "roster" replaced — it is a word from a discarded plan.
> Writing "roster (was: blueprint)" keeps a ghost alive that nothing in the codebase ever knew
> about. **A formation's declaration is a roster. Full stop.** The filename is retained only so
> existing links resolve.

**Status:** Accepted — Transit-side conclusion stands. **Its claims about renaming anything *in the
Murmur runtime* are withdrawn** (verified against source 2026-09-03; see the correction in Context).
**Date:** 2026-09-02
**Amended:** 2026-12-14: the triage command named below was removed from nexus (commit eba9622); the decision stands.

## Context

Murmur's **planning documents** distinguish two things precisely:

- **Blueprint** — the declaration file for a formation. What a manifest is to a capsule, a
  blueprint is to a formation. Static, versioned, distributable (`runtime: blueprint`).
- **Formation** — the group of literal running capsules under one `formation_id`. Live.

That boundary is correct and worth preserving. "Blueprint", however, reads as an architectural
drawing — a picture of a structure — when the artifact's actual content is *a list of which
capsules are on the team and which one is the entry point*. "Roster" names that directly.

Separately, Transit's executor taxonomy carried a distinction that only existed because the two
things had different names: `capsule` (a single capsule by manifest) and `formation` (a group by
blueprint) were separate executor types, and `CONTEXT.md` deferred blueprint support in stage
slots to Transit v1.1+ while allowing single capsules in v1.0.0.

**A collision blocks the naive rename.** "Capsule roster" is already in use for a **planned**
mur-roost listing of running capsules per `formation_id` — `.nexus/roadmap/capsule-roster.md` and
card `21cc5a1a`. Renaming blueprint to roster without addressing this would make "roster" mean both
the static declaration and the live listing — precisely the conflation the blueprint/formation
boundary exists to prevent.

> ⚠️ **Correction, verified against source 2026-09-03.** This ADR was written from the planning
> documents and overstated their status as runtime fact. Specifically:
>
> - **`runtime: blueprint` never existed.** Murmur's closed set of `runtime:` values is
>   `tool | hook | driver | skill`. The word survives only in a *commented-out* beta-feature example
>   (`murmur-cli/src/beta.rs:13-16`), which reads "Blueprint file support in taskflow stage slots
>   (Fleet v1.1 preview)" — **Fleet and taskflow, not Transit**.
> - **`roster` appears zero times in the Murmur codebase.**
> - **"Capsule roster" was never a live roost listing.** Roost serves four routes — `POST /spawn`,
>   `POST /register`, `POST /deregister`, `GET /status/{session_id}` — and none of them lists
>   anything.
>
> **What this changes:** the collision was real but it was between **two planning documents**, not
> between a proposed name and a shipped runtime concept. Renaming a *planned* artifact type and a
> *planned* endpoint is naming things that do not yet exist — legitimate, and cheaper than renaming
> them later, but it is not a migration and nothing in the runtime had to change.
>
> **What this does not change:** the Transit-side decisions below. Roster as the declaration,
> members as the live thing, every stage binding a roster, and the collapse of the executor taxonomy
> all stand on their own reasoning and never depended on what Murmur had shipped.

## Decision

**1. A formation's declaration is a `roster`.** It names the formation's **members** and designates
the entry member. The planned artifact type is `runtime: roster`, and the planned flag is
`mur run --roster`.

This names unbuilt work. It is not a migration: `runtime: blueprint` never existed, no `--blueprint`
flag was ever written, and `roster` appears zero times in the codebase. **"Blueprint" is therefore
retired outright rather than recorded as a former name** — no "was: blueprint" parentheticals, no
deprecation alias, nothing to migrate. It survives in this document only as the account of why the
question came up.

**2. The planned mur-roost listing is named the formation members endpoint** (informally, "member
lookup"). It answers *who is alive right now in formation X, and at what URL*. It never returns a
roster. Note this endpoint **does not exist** — roost serves four routes and none lists capsules —
so this too names something unbuilt. The vocabulary settles as:

| Term | Layer | Meaning |
|---|---|---|
| **Roster** | Declaration | The versioned artifact naming a formation's members. Static. |
| **Formation** | Runtime | The group of running capsules under one `formation_id`. Live. |
| **Members** | Runtime | The individual capsules within a live formation. |

**3. Every stage binds a roster** — including a stage that runs one capsule, which binds a
single-member roster. Executor types collapse from three to two:

| Before | After |
|---|---|
| `capsule` — a single capsule by manifest | *(gone — a single-member roster)* |
| `formation` — a formation by blueprint | **`roster`** |
| `script` | **`script`** |

**4. Single-member rosters get no fast path.** They are resolved and launched by the same code
path as multi-member ones, with the same `formation_id` and event shape. A shortcut that skips
roster resolution for one member would leave the multi-member path as the untested one — exactly
backwards from where the complexity lives.

## Consequences

- `CONTEXT.md`'s "Transit v1.0.0 scope note" — blueprint support in stage slots deferred to
  v1.1+ — is **dissolved, not deferred.** There is no longer a second kind of thing to defer.
- The "Formation executor" item in `units-of-work-nexus/parked.md` is **unparked by
  construction** — it is no longer a separate executor to build. Its stated reasoning ("not
  required for Transit v1, which uses no formations") is withdrawn along with it.
- This inverts a stated sequencing assumption. `phase-13` claims *"Transit v1 uses no formations,
  so nothing in `units-of-work/v0.6.md` is required to reach this gate."* With rosters as the
  stage model that no longer holds.
- **The dependency is bounded, and does not push Transit behind all of v0.6.x.** Single-member
  roster execution, the card model, leases, the tick, triage, the event log, and the board
  service all ship without mur-roost — a daemon invokes `mur run` directly for any capsule declaring
  no `capabilities.spawn.allow`. What needs a capability mur-roost lacks is **multi-member
  observability**: `--member` selection in `nexus transit attach`, and formation member status in
  `nexus transit show`. Multi-member *execution* is not gated; multi-member *inspection* is.
- **Applied 2026-09-02** across the Murmur monorepo docs and board: `docs/murmur-registry-api.md`,
  `docs/murmur-runtime-phase-2-slices.md`, `docs/murmur-agent-loop-and-hooks.md`,
  `docs/murmur-pharmakon-framework.md`, `docs/murmur-architecture-decisions.md`,
  `concepts-split-prompt.md`, `runtime-capability-analysis.md`,
  `nexus/docs/nexus-attach-roost-proxy-spec.md`; `.nexus/roadmap/blueprint-system.md` (retitled
  **Roster system**), `.nexus/roadmap/capsule-roster.md` (retitled **Formation members**),
  `.nexus/roadmap/mur-new-formation.md`, `.nexus/roadmap/attach-proxy.md`; and cards
  `7d239766`, `422741c3`, `21cc5a1a`.
- **Roadmap doc filenames were deliberately left unchanged.** A card's `roadmap_doc_path` points at
  the file, so renaming `blueprint-system.md` → `roster-system.md` breaks the card unless both move
  together. The titles inside are renamed; move the files only alongside their cards. `roadmap.html`
  regenerates from the cards via `.nexus/scripts/gen_roadmap.py`.
- `nexus/roadmap-nexus.html` was subsequently rebuilt (v4) and reconciled against landed source
  (v5, 2026-09-03); it carries this ADR and its correction.
- ~~`mur run --blueprint` should be kept as a deprecated alias for at least one release rather than
  breaking outright.~~ **Withdrawn** — the flag was never implemented, so there is nothing to
  deprecate. Verified against source 2026-09-03.

## Related

- `nexus/docs/nexus-transit-cli-spec.md` §3
- `CONTEXT.md` → Roster, Formation, Formation Members, Roster File, Stage Executor, mur-roost
- ADR 0008, `0008-transit-executors-capsules-only-acp-as-provider.md` (not copied into this repository; see `docs/transit/README.md`, "Referenced, not copied") — its executor taxonomy reference (`capsule`, `formation`, `script`) becomes (`roster`, `script`). The ACP decision itself is unaffected: a roster's members are still capsules, and no executor type wraps an arbitrary external agent.

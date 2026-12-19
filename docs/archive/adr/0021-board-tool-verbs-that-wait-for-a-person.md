# ADR 0021 — Board Tool Verbs That Wait for a Person

> **Archived 2026-12-14 — history, not current.** The confirm request queue this ADR decided was removed from nexus (commit 7489fcc); a granted board tool verb runs at once. See [the archive](../README.md).

**Status:** Superseded on 2026-12-12: the confirm request queue was removed (commit 7489fcc); a granted verb runs at once.
**Date:** 2026-11-12
**Builds on:** ADR 0019 (the board tool), ADR 0010 (the board service). Card 7abd6b84.
**Repository name:** this ADR says `default-artifacts` where it was written. The repository is `murmur-nexus/murmur-artifacts` from mur 0.14.0; the ADR is left as written.

## Context

ADR 0019 gives a capsule one answer per verb: granted or not. A granted verb runs at once. That is
enough for a capsule that should repair what it can and leave the rest to a person. It is not
enough for an operator capsule that holds full control of a board but should use it only when a
person asks.

The board tool cannot tell who asked for a call. A call carries the capsule, its session and its
reason, and nothing about the conversation behind it. The operator also reads text other capsules
wrote: reports, deliverables, notes and log entries. Any of that text can steer it. Instructions
that say "only move a card when the person asks" are text too, and text is not a lock. So the lock
has to be outside the capsule: a person's approval, recorded on the board.

## Decision

1. **`confirm` is a third answer per verb.** A grant gains two optional keys:
   - `confirm`: verb names, or the groups `act` and `author`, each expanded.
   - `approve_within`: a duration (`^[1-9][0-9]*(s|m|h|d)$`, 60 s to 7 d, default `24h`).

   A confirmed verb does not run. The call becomes a numbered **request** on the board, and the tool
   answers `ok: true, pending: true` with the request's JSON. A verb that is granted and not
   confirmed runs at once, as before. A grant with neither key behaves exactly as before.

   The pending answer keeps `effect: "mutate"` and adds `pending: true`; it does not use a new
   `effect: "pending"`. The published relay `murmur/tool-transit-board-relay` (default-artifacts
   v0.38.0, `tools/tool-transit-board-relay/src/answer.rs`) sets the tool result's `state_effect`
   only for `effect` `read` or `mutate`, so a new value would reach the runtime as no effect at all.
   A request is a board write, so `mutate` is true of it. The body's `pending: true` is what tells
   the model that nothing ran yet.

2. **`confirm` names only verbs `verbs` grants, and never a read.** A confirmed verb that `verbs`
   does not grant is `bad-grant` (`confirm lists verbs that are also in verbs`). So is a read verb,
   or the group `read`: reads change nothing and always answer at once. `log add` may be confirmed.

3. **A request is events, not a table.** Five event kinds hold it: `request-opened`,
   `request-approved`, `request-denied`, `request-ran` and `request-expired`
   (`src/transit/board/events.ts`). Its state is their fold (`requestsOf` in
   `src/transit/board/requests.ts`): `open`, `approved`, `done`, `failed`, `denied` or `expired`.
   This needs no migration, and the board's log and history show every step. Requests are numbered
   board-wide, so `approve 4` names one request whatever card it is on. The number is counted inside
   the write that opens it.

4. **Only a person decides.**
   - No board tool verb approves or denies.
   - `nexus transit approve` and `deny` refuse a caller that named itself (`TransitCliIo.actor`),
     with `not-a-person`.
   - Request events never raise needs_human, so the escalation pass never offers one to an
     operator capsule.
   - No subscriber, operator or not, is sent a request event (`subscriptionEventsOf` returns `[]`
     for the five kinds).

   The capsule reads how its requests ended through the `requests` verb (its own requests only:
   the capsule name comes from the envelope) and through `log`.

5. **The command runs at approval, checked again.** At request time only the call's own checks run:
   envelope, identity, grant, board, verb, granted, input, and the card it names. `protect` and the
   command's own checks are not judged then. At `approve`, nexus parses the stored grant again,
   checks the verb and input again, and runs the stored command through the same `verbArgv` and the
   same in-process path the tool uses (`execVerb`): no terminal, `--yes`, every question answered no,
   the grant's `protect` applied. So a backward move past a `reverse_unattended: false` stage is
   refused at approval exactly as it would be from the tool. No input field reaches `--project`,
   `--preset` or `--capsule`.

   Amended by ab12ad13: the `reverse_unattended: false` refusal applies only when the move runs a reverse script; a backward move out of a stage with none goes through the board tool.

6. **A request remembers where its card was, and a verb that acts on the card there runs only while
   the card is still there.** The write that opens a carded request reads the card's position and
   stores it on `request-opened` as `position`: its stage, the track its latest entry named there,
   and which visit to that stage it is (`countVisits(…).current`). The board reads it; it never
   comes from the capsule's input. A cardless request stores `position: null`.

   The nine `act` verbs (`mv`, `retry`, `rerun`, `skip`, `park`, `resolve`, `stop`, `event`,
   `archive`) pin the position (`BoardToolVerb.pinsPosition`). They act on the card *where it is*:
   `skip 1` asked in Build means "skip Build", and run once the card is in Review it would skip
   Review, which no one approved. The person approving reads only `nexus transit skip 1`, which names
   no stage. `edit`, `dep` and a carded `log add` do not pin it: they change a card's fields or
   dependencies, or add a note, and mean the same at any stage. Their own checks still run at
   approval.

   At `approve`, the board session that writes `request-approved` also reads where the card is now
   (`decideRequest`'s `position`). For a pinning verb, if the stage, track or visit differs, the
   command does not run: one failed `request-ran` is recorded with code `card-moved` and a message
   naming both places (`card 1 moved from Build to Review since the request opened`, or
   `card 1 left Build and came back since the request opened (visit 1 when asked, visit 2 now)`),
   the request reads `failed`, and `approve` exits 1 with
   `… but nexus transit skip 1 refused: <message>`. A pinning request that stores no position
   (written before positions were stored, or cardless) is `request-invalid`: the capsule asks
   again. A card deleted since is not `card-moved`: the command runs and refuses with its own
   `no-card`. The request blocks in `status`, `triage` and `requests` show the stored place
   (`runs only while card 1 is still at Build`).

7. **The capsule acts, and the approver is named.** The approved command runs as
   `<capsule actor>, request <n> approved by <user>`, with the capsule's reason. That actor still
   contains the capsule's, so `log --actor "capsule ops-1"` finds what the capsule did. The
   `request-approved` and `request-ran` events are written by the person
   (`<user> via nexus transit approve`).

8. **At most once.** `decideRequest` reads the request's state and writes the decision in one board
   write, so two approvals cannot both run the command. The outcome is recorded once, and only on an
   approved request.

9. **Expiry is a fold, recorded by the driver.** Every read treats an undecided request past its
   `expiresAt` as `expired`. A driver pass (`tick`, `run`, `daemon`) records one `request-expired`
   event per such request, under the driver's name, so `log` shows it. An expired request is never
   approved: the capsule asks again.

10. **A refusal writes nothing.** A refusal at request time, at `approve` or at `deny` leaves the
    board's events and commits unchanged. The exceptions are refusals after approval: if the
    approved command itself refuses, or its card moved (`card-moved`), `approve` writes
    `request-approved` and one failed `request-ran`, the request reads `failed` with the refusal's
    code and message, and `approve` exits 1.

## Consequences

- An operator capsule can hold every verb it needs to control a board, with the verbs that change
  what a person cares about listed under `confirm`.
- `nexus transit status` and `triage` show the requests waiting for a person. `status --json` has
  `requests`.
- **Known limit:** approval uses the grant the capsule held when it asked, stored on the request.
  nexus never sees the capsule's current manifest, so a grant narrowed after the request does not
  narrow it. Deny the request instead.
- **Known limit:** nothing notifies a person of a new request. `status` and `triage` show it. A
  notify for requests is a follow-up.
- **Known limit:** `nexus transit operator init` still writes its grant without `confirm`. Its
  README's "Change its authority" section shows the full-control grant
  (`verbs: [read, act, author, "log add"]`, `confirm: [mv, skip, stop, archive, edit]`) for a
  person to copy.
- **Known limit:** the card's position is compared in the approving board session. The command
  opens its own session a moment later, so a move by another process in that gap is not caught.
  The command's own checks still apply to the card as it is then. Closing the gap means every act
  command checking an expected position inside its own write; that is a follow-up.
- **Known limit:** `triage` has no key that approves or denies a request. Triage walks the cards
  that need a person, and each key acts on the card in view through triage's own open board. A
  request is not a card item, and approving one runs a full board tool command, with its own board
  sessions, output and possible refusal, which `approve` prints in full. Triage instead shows every
  open request with its exact `nexus transit approve <n>` and `nexus transit deny <n>` lines.
  Request items in the triage walk are a follow-up.

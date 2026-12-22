# Merging a board that ran elsewhere

A board can lend some of its cards to a copy of itself on another machine, keep working on the rest,
and later take the copy's work back. This document is the design for that, and the proof that
doltlite can do the hard part.

**The merge works.** On `@dolthub/doltlite` 0.51.4, doltlite merges two copies of one board that
share history, conflicts included, as one commit with two parents. The tests that show it are
[`tests/transitBoard.merge.test.ts`](../../tests/transitBoard.merge.test.ts) (M1 to M13) and
[`tests/transitBoard.mergeBackup.test.ts`](../../tests/transitBoard.mergeBackup.test.ts) (M14). The
merge itself is a test helper, [`tests/support/boardMerge.ts`](../../tests/support/boardMerge.ts).

**nexus has no such command yet: this is a proposal.** Nothing under `src/` merges boards.

The results here come from those tests, run on 2026-12-20 with `@dolthub/doltlite` 0.51.4, Node
22.23.2, Linux 7.0 on x86_64 (8 cores), with scratch folders in `/tmp` on btrfs, and content schema
15. All 14 tests passed.

## Words

| Word | Meaning |
|---|---|
| Local board | The board in the project at home. It stays in use the whole time |
| Box | The other machine, and the copy of the board that runs there |
| Out | A card is out while the box owns it. Only the box may change it |
| Send | Make the box's copy and mark the cards that go out |
| Home | Bring the box's copy back and merge it into the local board |

## How the merge runs

`mergeBoardCopy(contentFile, { theirs, out, now, beforeCommit })` in the helper does this, in order:

1. Names the box's content file as the remote `box`, and fetches it as `box/main`.
2. Refuses `other-board` when the board IDs differ, `no-common-commit` when the copies share no
   commit of the board, and `uncommitted` when the local board has changes not in a commit.
3. Lists every card the box changed since the shared commit. It refuses `not-out` if one of them
   existed at the shared commit and is not in `out`. Cards the box created are fine.
4. Notes the local card IDs and both `next_number`s.
5. Starts `BEGIN IMMEDIATE`, then runs `dolt_merge('--no-ff', '--no-commit', 'box/main')`.
6. Refuses `unexpected-conflict` for anything the rules below do not cover.
7. Applies the rules in [question 2](#2-which-tables-conflict-and-how-is-each-one-resolved).
8. Clears doltlite's conflict and violation lists. Then it checks for itself that no number or
   legacy ID is used twice, that the dependencies have no loop (`dependency-cycle`), and that no row
   points at nothing.
9. Adds one `board-merged` event, later than every other event, and rebuilds `needs_human`.
10. Runs `dolt_commit`, then `COMMIT`.

Any error after step 5 rolls everything back. The remote is always removed.

## 1. Does doltlite 0.51.4 merge two copies of a board that share a commit?

Yes, conflicts included, as long as the merge is driven the way below.

| What we found | Test |
|---|---|
| Two copies that share history merge into one commit with two parents: the local head first, the box's head second | M1 |
| Merging the same copy again returns `Already up to date` and adds no commit | M1 |
| The box's file is not changed by the fetch or the merge. Its bytes are the same before and after | M1 |
| `dolt_merge('--no-ff', '--no-commit', …)` inside `BEGIN IMMEDIATE` leaves the merge open. `ROLLBACK` undoes it all | M10, M11 |
| A plain `dolt_merge('box/main')` that has no conflict commits at once. `ROLLBACK` does not undo it | M11 |
| With conflicts or violations the merge throws an error ending `then commit with dolt_commit.`, and stays open in the transaction | M3, M4, M11 |
| Deleting the rows of `dolt_constraint_violations_cards` fixes nothing. `dolt_commit` then commits two cards with one number, and `PRAGMA integrity_check` fails | M11 |
| Copies made by `nexus transit board backup` and `board restore` merge the same way | M14 |
| A merge followed by `collectGarbage()`, three times over, keeps working | M13 |

One finding was a surprise. **Two boards created in the same second share a commit.** doltlite starts
every file with a root commit, `Initialize data repository`, and two files created in the same second
get the same root. So `dolt_merge_base` finds a shared commit for two unrelated boards. That root has
no `board` table, so the merge treats a shared commit with no board in it as no shared history. Two
boards created in different seconds have no shared commit at all, and a merge throws
`no common ancestor found`. M7 shows both.

## 2. Which tables conflict, and how is each one resolved?

doltlite reports two kinds of trouble. A **conflict** is a row with the same key that both sides
changed. A **violation** is a row that breaks a unique index, such as two cards with number 4. The
table keeps the local row of a conflict, and both rows of a violation.

Every table in `CONTENT_MIGRATIONS`:

| Table | What can clash | Rule | Test |
|---|---|---|---|
| `board` | `next_number`, when the two sides created a different number of cards | Set `next_number` to one more than the highest number used, after renumbering, whether or not it conflicted | M2, M3 |
| `cards`, same card changed on both sides | A conflict on the row | Only an out card may change on the box. The box's row wins, whole. If the box deleted the card, it stays deleted | M4, M5 |
| `cards`, a number used twice | A violation of `UNIQUE (board_id, number)` when both sides created cards | The local card keeps its number. Each box card, in number order, gets the next free number, counting from the higher of the two `next_number`s | M2, M3 |
| `cards`, a legacy ID used twice | A violation of `cards_by_legacy_id` | The local card keeps it. The box's card loses it | M6 |
| `card_fields`, `card_stage_notes`, `card_unknown_keys` | A conflict when both sides set the same key of the same card | The card rule: the box's row wins for an out card | M4, for `card_fields` only |
| `card_deps` | No row conflict in practice. Two sides can each add one edge and make a loop | The card rule for a conflict. A loop is refused with `dependency-cycle` | M9 |
| `reports`, `transitions`, `deliverables` | Rows are added under new IDs, so both sides' rows are kept. A deliverable can conflict when both sides mark it superseded | The card rule | M1, for `transitions` only |
| `events` | Rows are added under new, time-ordered IDs, so both sides' rows are kept. Triggers refuse any UPDATE or DELETE | No rule is needed. A conflict here is refused with `unexpected-conflict` | M1 |
| `needs_human` | A conflict when both sides raise an item on the same card | Ignore both rows. Rebuild the table from every event, as `rebuildNeedsHumanRows` does | M4 |
| `run_profiles` | Rows are added under new IDs, so both sides' rows are kept | No rule is needed. A conflict here is refused with `unexpected-conflict` | — |

Also refused, with `unexpected-conflict`: any schema conflict, and a violation in any table but
`cards`.

A change on the box to a card that was not out is refused before the merge starts, with `not-out` and
the card's ID (M8). The conflict rules never see it.

## 3. What breaks when a card's number changes?

A card's ID never changes, and a local card never changes number. Only a card the box created can get
a new number.

These use a card's ID, so a new number is safe: dependencies, reports, deliverables, events, the
card's git branch, its workspace folder, `scripts/<card id>/`, leases and chat holds.

These use the number:

| Where | What happens when it changes |
|---|---|
| Numbers people typed, wrote down or put in chat, and commands such as `nexus transit mv 4` | They now mean the local card 4 |
| `presets/transit/preset-runtime-rust-sdlc/scripts/route.sh` | A split writes its children's numbers to `.nexus/transit-run/seals/<card id>.children` and looks them up by number later. After a renumber it watches the wrong cards. It also writes the field `parent=<number>` and the epic `card-<number>` |
| `observe.sh` in the same preset | Names its evidence folder by number |
| `{{ card.number }}` in presets, `$number` in scripts, `NEXUS_TRANSIT_CARD_NUMBER`, and briefing titles | New runs get the new number. Text already written keeps the old one |
| Board commit messages (`card 4 created`) and event payloads such as `card-deleted` | They cannot change. After a merge, two commits can both say `card 4 created` |
| Old versions of a card (`cardAt`) | Show the number the card had then. M12 shows the box's commit still says 4 |
| The comment at the top of a card file (`src/transit/cards/serialize.ts`) | Is out of date until the file is written again |
| `backup.json` | Lists the old numbers |
| The order of cards with equal stage and position (`src/transit/run/select.ts`) | Can change |

A renumbered card keeps its whole history: `history({ cardId })` lists the box's commits (M12).

## 4. What does `nexus transit board restore` need?

Restore only takes a project with no board, and it should stay that way. **Build a separate command,
`nexus transit board merge <dir>`**, that takes the same backup folder.

Each of restore's refusals, and what the merge does instead:

| Restore today | The merge |
|---|---|
| Refuses a project that already has a board (`already has a board (<id>); restore into a project with no board`). M14 shows it still does after a merge | Needs a board, with the same board ID as the backup's |
| Refuses any process or script file that differs from the backup's | Keeps the local process files, which may have moved on. It places a card's script logs only for cards that were out or that the box created, and refuses a log that differs |
| Refuses a card whose workspace is not empty | Brings in work only for cards that were out or that the box created. A card that was out has no local run while it is out |
| Refuses a backup with a newer content schema | Refuses any other content schema: both copies must have the same one |
| Checks that the head and commit count equal the backup's | Checks that the copy's head equals the backup's head, then merges. The local head moves to the merge commit |
| Takes no driver lock | Takes the local driver lock and the content write lock for the whole merge |
| On failure, deletes what it wrote, including the content file | **Never deletes the content file.** The merge rolls back inside the file, and a failure later leaves the merge in place for a second run |

What the merge can reuse from backup and restore:

- Reading and checking the backup folder: `backup.json`, the content file, and the file list
  (`src/transit/backup/manifest.ts`).
- Placing files: written where missing, kept where identical, refused where different.
- Receiving work: each carried clone goes into this host's git-clone shelf, so the card's next run
  rebuilds it from there.
- Copying the content file out of the backup folder first. Opening a doltlite file can change its
  bytes, so the merge reads a copy, never the backup's own file.

## Send

1. Run `nexus transit board backup` on the local board. It holds the driver lock and the content
   write lock while it copies, so the copy is complete.
2. Run `nexus transit board restore` on the box. Both copies now share the board's history, which the
   merge needs.
3. Leave the local board in use. Do not use `--move`: that makes the whole board read only.

## Lock

Each card has one owner at a time.

- The send writes `board/cards-out.json` on the local board, while the backup still holds the write
  lock. It lists the IDs of the cards that are out, the box, and the backup's head. Nothing can
  change those cards between the copy and the marker.
- While a card is in that list, the local board refuses content writes to it and claims on it, and
  the tick skips it, as it skips a card with a chat hold (`board/chat-holds/<card id>.json`). The
  store already refuses writes through its `writeRefusal` hook, checked before each write and again
  inside it. Today that hook refuses the whole board, for `board/moved-out.json`. The new check needs
  the cards a write touched, which `ChangeJournal` (`src/transit/board/history.ts`) already knows.
- The box needs the opposite list: the cards it owns. Without it, the box's first tick runs every
  card on the board. Restore writes that list from the backup. The box refuses writes and claims on
  every card that existed before the send and is not in the list.
- Both sides may create cards. A new card belongs to the side that made it. A clash of numbers is
  fixed at home.

**When the box is lost**, a person takes the cards back with a command on the local board. It removes
them from `cards-out.json` and writes a board log entry naming the cards, the box and the backup.
The work done on the box is lost.

**If that box's copy turns up later**, the merge refuses it with `not-out`, naming the cards that were
taken back. The person then chooses. They can merge the box's other cards and keep the local rows of
the cards that were taken back: the merge puts back each such card's rows from the local head before
it commits. The box's events about those cards stay in the log, because events are never removed.

## Home

The order matters. Each step can fail, and running the whole thing again is always safe.

| Step | Left after a failure here | Why running again is safe |
|---|---|---|
| 1. Stop the box's driver. `board backup` refuses while a driver holds the board | The box, stopped or still running. Nothing changed at home | Nothing was written |
| 2. Run `board backup` on the box, **before any teardown**. A teardown archives every card, and those archived cards would then come home | The box's board, unchanged. A backup that fails removes what it wrote in its folder | `board backup` needs an empty folder, so it starts from the start |
| 3. Copy the backup folder home | Perhaps half a folder at home | The merge must check the folder, as restore does, before it reads it |
| 4. Merge, under the local driver lock and the content write lock | The local board as it was, with the cards still out. The merge is one transaction | Nothing was committed |
| 5. Bring in the cards' git work and script logs | The merged board, with some work not yet in place | A second merge of the same copy is `up-to-date` (M1), so it goes straight to the files. Files are written where missing and kept where identical |
| 6. Remove the cards from `cards-out.json`, and the file when it is empty | The merged board and its work, with the cards still locked | The merge is `up-to-date`, the files are in place, and the marker is removed |

## Renumber and report

- The `board-merged` event holds the shared commit, the box's head, the tables that conflicted, and
  each renumbered card as `{ cardId, from, to }`. It goes in the board log like any event.
- The merge commit's message names each renumbered card: `card 4 from the copy is now 6`.
- The command prints each renumbered card's old and new number, and each card that lost a legacy ID.

## Known gaps

- **Subscribers and `notify` can miss the box's events.** They only read events newer than their
  cursor (`src/transit/subscriptions/feed.ts`, `src/transit/notify.ts`). A merge adds box events that
  can be older than the cursor.
- **A preset that stores card numbers watches the wrong card** after a renumber. `route.sh` in
  `preset-runtime-rust-sdlc` is one. See [question 3](#3-what-breaks-when-a-cards-number-changes).
- **`mcc` must change.** `mcc board send` runs `nexus transit target provision`, which makes a new
  board on the box. That board shares no history with the local one, so it cannot be merged. `mcc`
  must send a backup and restore it. `mcc board home` runs `nexus transit target teardown` first,
  which archives every card. `mcc` must take a backup before the teardown. It also copies card
  workspaces without `.git`, so the git work must come from the backup's `work/` folder.

## The cards that would build it

1. Move the merge from `tests/support/boardMerge.ts` into the board module, behind the board service, and add `board-merged` to the event list with a board log line.
2. Write and honour `board/cards-out.json`: refuse content writes and claims on out cards, and skip them in the tick.
3. Give the box the opposite list at restore, and refuse writes and claims on every other card that existed before the send.
4. Add `nexus transit board merge <dir>`: check the backup, take the locks, merge, bring in work and script logs, remove the marker, and print the renumbering.
5. Add the command that takes cards back from a lost box, and the merge option that keeps the local rows of those cards.
6. Let subscribers and `notify` see events a merge adds below their cursor.
7. Make the presets that store card numbers store card IDs.
8. In `mcc`, send with backup and restore, and home with a backup taken before the teardown, then the merge.

## If a doltlite upgrade breaks the merge

nexus pins doltlite to 0.51.4, and the two test files run in `npm test`. An upgrade that breaks the
merge fails them.

The fallback does not use doltlite's merge. For each card that was out, and each card the box
created, read the box's rows with `dolt_at_<table>('box/main')`, and write them to the local board
card by card through the board service, giving a new number where one is taken. This loses the box's
commit history: the local board gets one ordinary commit, and `history` and `cardAt` show nothing of
what happened on the box.

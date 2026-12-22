# doltlite contract: acknowledged writes beside version control

Does `@dolthub/doltlite` 0.51.4 keep every acknowledged autocommit write while another connection on
the same file runs `dolt_add`, `dolt_commit` or `dolt_gc`? Card 27e5641c (board content on doltlite)
starts only on a yes. The same harness runs on 0.50.12, which lost writes in the 2026-09-24 spike, as
the positive control: if the control does not lose, the pinned result proves nothing.

Recorded 2026-10-29 by card cf9c861f. Harness: `tests/doltlite/`, run by `npm run test:doltlite`.

## Builds

| Build | Package | Upstream tag | `sqlite_version()` | `doltlite_engine()` |
|---|---|---|---|---|
| Pinned | `@dolthub/doltlite` 0.51.4 | `v0.51.4` = `ab0be67c6820c343134d1c4ce2cd3239b04804ca` | 3.54.0 | `prolly` |
| Control | `doltlite-control` = `npm:@dolthub/doltlite@0.50.12` | `v0.50.12` = `83693647b6c7c0e4a898d1b96fbe0f23913b9156` | 3.54.0 | `prolly` |

`dolt_version()` returns `doltlite-amalgamation` on both, so the version comes from the loaded
package's `package.json`; `loadDoltlite` refuses a build whose version is not the pinned one.

## Platform

| | |
|---|---|
| Node | v22.23.2 |
| OS | Ubuntu 24.04.5 LTS |
| Kernel | 7.0.0-28-generic, x86_64 |
| CPU | Intel(R) Core(TM) i7-8565U CPU @ 1.80GHz, 8 logical CPUs |
| Scenario directory | `/tmp` (`os.tmpdir()`): `btrfs` on `/dev/nvme0n1p5` (`stat -f -c %T /tmp`, `df /tmp`) |
| Host load | load average 11–15 from other work during the run |

Linux only: not run on macOS or Windows.

## Commands

```sh
npm install && node scripts/sync-sdk.mjs
DOLTLITE_CONTRACT_REPORT=/tmp/doltlite-contract.jsonl npm run test:doltlite; echo exit=$?
# npm run test:doltlite = tsx --test --test-concurrency=1 tests/doltlite/*.test.ts
```

Default `DOLTLITE_CONTRACT_SECS=60`. Exit 0 after 1335 s; 20 tests, 20 passed; the JSON-lines report
holds 16 objects.

`DOLTLITE_COPY_SECS` (default 30) is how long each of the board-copy suite's live-copy loops runs at
least (`tests/doltlite/boardCopy.test.ts` S2; each loop also runs until it has 100 copies).

## Scenarios

The writer is the only writer of leases row `c1` (`UPDATE leases SET fence=fence+1 WHERE card_id='c1'
RETURNING fence`, 2 ms sleep between writes). The peer, on its own connection, loops `UPDATE cards SET
title='t<k>' WHERE id='x'` followed by the pattern's call. Both use `busy_timeout=30000`. `threads` is
two `worker_threads` workers in one process; `procs` is two forked processes. The writer runs at least
60 s, then on until it has 100 acknowledged writes (cap 300 s), then stops the peer. `final` is read on
a fresh connection after both have exited.

| Build | Shape | Pattern | Secs | Acked | Final | Regressions | First regression | Writer err | Peer ok | Peer err | Verdict |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 0.50.12 | threads | content | 60 | 4275 | 4275 | 0 | — | 0 | 10256 | 0 | clean (pass) |
| 0.50.12 | threads | add | 63 | 220 | 77 | 37 | got 3 after 4 | 0 | 14665 | 39 | lost (control red, pass) |
| 0.50.12 | threads | commit | 60 | 1226 | 384 | 190 | got 1 after 1 | 0 | 15105 | 0 | lost (control red, pass) |
| 0.50.12 | threads | gc | 126 | 100 | 56 | 44 | got 1 after 1 | 0 | 36206 | 0 | lost (control red, pass) |
| 0.50.12 | procs | content | 60 | 3745 | 3745 | 0 | — | 0 | 10980 | 0 | clean (pass) |
| 0.50.12 | procs | add | 60 | 590 | 212 | 53 | got 4 after 4 | 0 | 13462 | 55 | lost (control red, pass) |
| 0.50.12 | procs | commit | 60 | 1151 | 242 | 161 | got 1 after 2 | 0 | 15654 | 0 | lost (control red, pass) |
| 0.50.12 | procs | gc | 183 | 100 | 48 | 50 | got 3 after 3 | 0 | 52480 | 0 | lost (control red, pass) |
| 0.51.4 | threads | content | 60 | 4193 | 4193 | 0 | — | 0 | 15559 | 0 | clean (pass) |
| 0.51.4 | threads | add | 65 | 167 | 167 | 0 | — | 0 | 21623 | 0 | clean (pass) |
| 0.51.4 | threads | commit | 60 | 220 | 220 | 0 | — | 0 | 18951 | 0 | clean (pass) |
| 0.51.4 | threads | gc | 157 | 100 | 100 | 0 | — | 0 | 44126 | 0 | clean (pass) |
| 0.51.4 | procs | content | 60 | 4191 | 4191 | 0 | — | 0 | 15813 | 0 | clean (pass) |
| 0.51.4 | procs | add | 64 | 233 | 233 | 0 | — | 0 | 21471 | 0 | clean (pass) |
| 0.51.4 | procs | commit | 64 | 100 | 100 | 0 | — | 0 | 20374 | 0 | clean (pass) |
| 0.51.4 | procs | gc | 121 | 100 | 100 | 0 | — | 0 | 34406 | 0 | clean (pass) |

The control's peer errors under `add` were `get: database is locked` (first message), returned despite
the 30 s busy timeout; no pinned peer or writer raised an error.

### Busy contract (0.51.4)

In-process: contender at `busy_timeout=250`, holder on a second connection in `BEGIN IMMEDIATE` with an
`UPDATE cards` pending.

| Operation | Elapsed | Busy-class | Message | Retry after `COMMIT` |
|---|---|---|---|---|
| `UPDATE ctr SET n=n+1` | 251 ms | yes | `all: database is locked` | ok, `ctr.n` 2 → 3 |
| `SELECT dolt_commit('-Am','b')` | 251 ms | yes | `all: database is busy: another connection holds the write lock` | ok |
| `SELECT dolt_add('-A')` | 251 ms | yes | `all: database is busy: another connection holds the write lock` | ok |
| `SELECT dolt_gc()` | 251 ms | yes | `all: failed to acquire lock for gc` | ok |

After the holder committed, `ctr.n` was 2: the refused operations took no effect and the refused
commit kept the two autocommit writes before it. After the retried commit `dolt_status` was empty and
`dolt_log` went from 2 to 3 rows; after the retried GC `ctr.n` was still 3.

Cross-process: a forked holder keeps the lock for 1500 ms after it reports `held`.

| Round | Contender | Result |
|---|---|---|
| a | `busy_timeout=250`, `UPDATE ctr SET n=n+1` | busy after 252 ms: `all: database is locked` |
| b | `busy_timeout=250`, `SELECT dolt_commit('-Am','b')` | busy after 252 ms: `all: database is busy: another connection holds the write lock` |
| c | `busy_timeout=5000`, `SELECT dolt_commit('-Am','b')` | succeeded after 1519 ms, waiting for the holder under the busy handler |

## Overall verdict

27e5641c may proceed on @dolthub/doltlite 0.51.4.

## Board copy

Can a board be moved to another host by copying its content file? nexus has no command that moves a
board; these results say what such a copy must do. Recorded 2026-11-08 by card 454b3481 in the full `npm run test:doltlite`
run (exit 0 after 1356 s; 24 tests, 24 passed). Harness: `tests/doltlite/boardCopy.test.ts`, on the
platform above. Host load: load average 3–5 from other work (1-minute averages 3.4, 4.9 and 4.6 as
S1, S2 and S3 ended). Scratch directories are in `os.tmpdir()` = `/tmp`, `btrfs` (`stat -f -c %T` on
the copy's directory).

Merging a copy that ran elsewhere back into the board it came from is tested and designed in
[board-merge.md](board-merge.md).

| Scenario | What it does |
|---|---|
| S1 | Builds a board through the board service, stops it, copies `content.doltlite` alone into a fresh project and opens the copy |
| S2 | Copies the content file over and over while `tests/support/historyTicker.ts` writes it (deferred history, a commit per pass, `dolt_gc` every 10th pass), and judges each copy |
| S3 | The same, with the copier holding the content write lock (`BEGIN IMMEDIATE`) for each copy |
| S4 | Reads `/proc/locks` for an idle open board and for one holding the write lock |

### S1: a stopped board's copy

The source board holds 8 cards and a deleted one: an archived card, two dependencies, fields of every
`FieldType`, unknown keys, renamed and legacy ids, reports, two deliverables of which one is superseded,
stage notes, transitions, a needs-a-person item, a run profile, two `log-entry` events, a
`subscriber-registered` event with its subscriber and one queued delivery, and a lease claimed and released.

| | |
|---|---|
| Commits | 247: 210 writes before GC, 25 after, each in its own commit; `h1` and `h2` taken at the 70th and 140th |
| GC | 646 chunks removed, 860 kept; 1,453,830 → 1,020,734 bytes in 9 ms |
| Uncommitted | one batch under deferred history, never committed |
| Content file | 1,169,682 bytes |
| `fs.copyFileSync` | a reflink: `filefrag -v` flags the copy's extents `shared` |

The copy matched the source on:

- every card and every per-card read (`dumpBoard`);
- every commit, through `history()` and raw `dolt_log`, row for row;
- the board log now and `boardLog({ at: h1 })`;
- `cardChanges(card, h1)`;
- `diffCards(cardAt(card, h1), cardAt(card, h2))`, which is non-empty;
- `history().uncommitted`, true: the uncommitted batch came with the file.

It held no host state: `listLeases()` and `listSubscribers()` were `[]`, while the `subscriber-registered`
event was in its board log. Opening it and reading everything left its sha256 unchanged. A write on
the copy made one new commit whose parent is the copied head; the parent was read with
`SELECT parent_hash FROM dolt_commit_ancestors WHERE commit_hash = ? AND parent_index = 0`. That commit
also took the copied uncommitted batch. The old head still resolved, and the source's sha256 did not change.

### S2: a copy taken while a daemon writes

The ticker runs with busy policy `{ busyTimeoutMs: 1000, retryForMs: 30000 }`. Each loop runs at
least `DOLTLITE_COPY_SECS` (30) seconds and until it has 100 copies. Each copy:

1. reads card 51's `n` on the source (`n0`: every pass acknowledged so far);
2. copies the file;
3. reads `n` again, counting an overlap when it moved;
4. opens the copy with `openBoard({ mustExist: true })` and reads `n`, `history()` and `dumpBoard`.

The copy's `dumpBoard` leaves out the two per-card history scans, `history({ cardId })` and
`cardChanges`. Each cost about 125 ms per card at 550 commits and grows with the commit count, which
rises 17–27 per second. With them, a run made 13 copies in 10 minutes. Each copy is then judged
against the source's final history and `n`:

| Outcome | Rule |
|---|---|
| refused | opening throws |
| consistent | it opens and reads without error, its history is a tail of the source's final history, and `n0 <= n <= final n` |
| silently wrong | anything else |

| Method | Secs | Copies | Overlaps | Refused | Consistent | Silently wrong | First refusal | `n` during the loop |
|---|---|---|---|---|---|---|---|---|
| whole (`fs.copyFileSync`, a reflink here) | 30 | 210 | 7 | 0 | 210 | 0 | — | 5 → 710 |
| chunked (64 KiB `fs.readSync`) | 30 | 137 | 51 | 0 | 137 | 0 | — | 710 → 1065 |

Ticker: `{"passes":1066,"acked":1066,"writeFailures":0,"commits":1066,"nullCommits":0,"commitFailures":0,"gcCollected":106,"gcBusy":0,"gcFailures":0}`. The final history had 1069 commits.

No copy opened wrong in this run. That is a sample, not a guarantee. Two things limit it:

- On btrfs `fs.copyFileSync` made a reflink, which the kernel takes in one call. On another
  filesystem a whole-file copy is a read loop like the chunked one.
- About a third of the chunked copies (51 of 137) overlapped a write, and none of them came out
  wrong. The test cannot show why, and nexus must not depend on it.

### S3: a copy taken under the content write lock

The copier holds `BEGIN IMMEDIATE` on its own doltlite connection for each copy. Under the lock it
reads `n` and the head through the parent's open board (reads take no write lock), then copies
chunked and releases.

| Secs | Copies | Complete (`n` and head equal to the reads under the lock, history a tail of the final) | Ticker |
|---|---|---|---|
| 10 | 229 | 229 | `{"passes":246,"acked":246,"writeFailures":0,"commits":246,"nullCommits":0,"commitFailures":0,"gcCollected":24,"gcBusy":0,"gcFailures":0}` |

The ticker waited for the lock under its busy policy: no write and no commit failed, and `gcBusy` was 0.

### S4: locks on the content file

An open board that is idle holds no POSIX lock on `content.doltlite` or on its sidecar
`.content.doltlite-lock`: `/proc/locks` lists nothing for either inode. Under `BEGIN IMMEDIATE` it lists
these, matched on inode (content file 77239841, sidecar 77239843):

```text
16: POSIX  ADVISORY  WRITE 488781 00:1d:77239841 1073741823 1073741823
17: POSIX  ADVISORY  WRITE 488781 00:1d:77239843 1073741825 1073741825
18: POSIX  ADVISORY  READ 488781 00:1d:77239843 1073741826 1073742335
```

After `ROLLBACK` it lists nothing again. So a copier cannot tell from the content file that another
process has the board open. It can only keep that process from writing while it copies.

### Board copy verdict

A stopped board's copy reopens complete; a copy taken while a daemon writes is refused or consistent; a copy taken under the content write lock is complete.

## What a move copies

Every path nexus writes for a board, sorted by what a copy of the board to another host does with
it. **copy**: the copy takes it. **with the project**: committed with the project, so it reaches the new host with the checkout.
**stays**: host state that must not move. `nexus transit board backup` and `nexus transit board restore`
are the supported move: they follow this table and the checks below.

| Path (under .nexus/transit/ unless absolute) | What it is | Move |
|---|---|---|
| `board/content.doltlite` | The board: cards, fields, reports, deliverable records, transitions, events (the board log), needs-a-person items, run profiles, and its history | copy |
| `board/.content.doltlite-lock` | doltlite's empty sidecar for its write lock; doltlite makes it when it needs it | stays |
| `board/content.doltlite.creating-<pid>-<hex>` and its `-lock` sidecar | A content file being created, before it is moved into place | stays |
| `board/leases.sqlite`, with `leases.sqlite-wal` and `leases.sqlite-shm` while it is open | Leases and fences, subscribers and their delivery queues: tied to this host's daemon ids and loopback doors | stays |
| `board/driver.lock` | The driver lock: pid and start token of a tick, run or daemon on this host | stays |
| `board/chat-holds/` | One file per card a `nexus transit resume` chat of a nexus before 0.6.0 holds open on this host (`<cardId>.json`: pid and start token); the tick claims no held card | stays |
| `board/gc.json` | When this host last collected the content file's garbage; a missing stamp only makes a collection due | stays |
| `board/moved-out.json` | Written by `nexus transit board backup --move` on the copy it moved out: that copy refuses every write until the file is deleted by hand | stays |
| `board/.restore-<pid>-<hex>/` | A restore's content file before it is moved into place | stays |
| `board/daemon.log` | Output of the daemon `nexus transit target provision` starts for a `local` target's board, and of the preset's `start_command` | stays |
| `board/content.sqlite` | The content file of a board from before board history. nexus never reads or writes it: a board folder holding it opens, and `content.doltlite` is made beside it | stays |
| `scripts/crd_*/` | Script stages' output logs | copy: a backup carries them as `scripts/<cardId>/` |
| `murmur.nexus-launch.yaml`, `murmur.nexus-chat.yaml`, `*.nexus-model-*.yaml` | Manifests a nexus before 0.6.0 wrote beside a capsule's at each launch, the copy carrying a preset's `executor.model`, `effort` and `thinking` among them; kept ignored so such files stay out of git | stays |
| `.gitignore` | Written when absent; process | with the project |
| `preset.yaml`, `templates/`, `capsules/`, `cards/`, `docs/`, `operators/`, and `scripts/` apart from `scripts/crd_*/` | The board's process (the preset, briefing templates, capsule manifests with their `murmur.lock`, script stages' own scripts) and cards' documents, committed with the project | with the project |
| `~/.nexus/transit/machine.sqlite` | The machine file: this host's capsule count across boards (`$NEXUS_TRANSIT_MACHINE_FILE` when set) | stays |
| `$TMPDIR/nexus-transit-workspaces/<project>-<hash>/` | Card clones, keyed by this host's real project path | stays: a backup carries each `git-clone` card's commits and uncommitted changes as a bare repo, and a restore shelves them on the new host |

- The board's events and deliverable rows may name the old host's absolute paths (workspaces, script
  output). They are history and stay as written.
- `run_profiles` rows keep the old host's fences and run ids. A new lease file starts fences over, so
  runs on the new host reuse fence numbers. No content row is unique on a fence: `run_profiles` is keyed
  by `profile_id` (content migration 9), and nothing reads a profile's fence to match a lease.
- The copy carries uncommitted changes (S1). A copier should `commitPending()` first, so the copy has a
  clean head.

What a copy must check:

1. Take the board's driver lock (`DriverLockHeldError` while a tick, run or daemon drives it) and hold it to the end.
2. Refuse while any lease is live or any chat hold in `board/chat-holds/` names a live process.
3. Commit pending changes.
4. Copy `content.doltlite` while holding its write lock on a connection of the copier's own (`BEGIN IMMEDIATE`). doltlite holds no file lock between transactions (S4), so nothing shows that another process has the board open. The lock is what keeps one-off commands (`mv`, `log add`, `subscribe`'s event), which the driver lock does not stop, from writing mid-copy. Every copy taken that way was complete (S3). Copies taken without it were never wrong in S2, but that run is a sample, not a guarantee.
5. Open the copy at the target and compare its head hash, its commit count and `dumpBoard`-level content with the source before either copy is used.
6. Never copy `leases.sqlite`. The target starts with no leases and no subscribers, so subscribers re-register on the target.
7. Use only one copy afterwards. Without `--move` both copies open and write like any board. With `--move` the source gets `board/moved-out.json`, written while the content write lock is held, and every later write on the source refuses, including one that opened the board before the marker was written (the store checks again after `BEGIN IMMEDIATE`). The copier's connection never writes a row.

A doltlite file whose first read session closed with statements still cached gets a few bytes written to it once, when that connection is collected and closed for real; no commit and no content change. A byte fingerprint of a board file taken right after a read is therefore not stable until those connections are collected. A "nothing changed" test on a board its own process has opened compares the commits instead (`boardFingerprint` in tests/support/targetLibrary.ts). A copy is compared by heads, commit counts and dumps, never file bytes.

## Notes

- Errors through this binding are a plain `Error` with only `message` and `stack`: no result code. The
  message is the method name (`all: `, `get: `, `prepare: `, …) and then `sqlite3_errmsg` text. A
  busy retry must classify by message (`isDoltliteBusy` and `DOLTLITE_BUSY_MESSAGES` in
  `tests/doltlite/doltlite.mjs`); `isBusyError` in `src/transit/board/busy.ts` knows only
  better-sqlite3's `SqliteError` and returns false for every doltlite error.
- Writer starvation, acknowledged writes per minute (acked × 60 / secs), content-only for comparison:

  | Build | Shape | content | add | commit | gc |
  |---|---|---|---|---|---|
  | 0.50.12 | threads | 4275 | 210 | 1226 | 48 |
  | 0.50.12 | procs | 3745 | 590 | 1151 | 33 |
  | 0.51.4 | threads | 4193 | 154 | 220 | 38 |
  | 0.51.4 | procs | 4191 | 218 | 94 | 50 |

  On 0.51.4 a writer beside a peer that loops version-control calls with no pause gets 1–5 % of its
  unopposed rate, and under `gc` it took 121–157 s to reach 100 writes. These rates vary between runs
  on this loaded host: an earlier run measured 57 (threads) and 122 (procs) per minute under `commit`.
- An earlier full run, identical except that the peer prepared each version-control statement once
  and reused it rather than preparing it on every iteration as the spike did, gave the same verdicts:
  pinned clean 8/8, control red 6/6, exit 0 after 1670 s.
- Licence (`LICENSE.md` at `v0.51.4`): the doltlite extensions are Apache-2.0 and SQLite's sources are
  public domain. Whether nexus ships the binding, and with what notice, is the operator's call.
- The spike's directory `~/doltlite-spike/` no longer exists. The harness is ported from its
  `playground/node/lostupdate.js` and `playground/harness/lostupdate.c` as written in the spike session's
  transcript.
  Differences from the spike's harness: the first returned fence is checked (expected 1); a writer
  statement that throws is counted as not acknowledged instead of ending the run; both sides open
  before either starts, and the writer stops the peer instead of both stopping at a shared deadline;
  the writer runs past 60 s until it has 100 acknowledged writes; the peer counts content-only
  iterations as completed. The SQL, schema, densities and pauses are the spike's.
- The bundled CLI `prebuilds/linux-x64/doltlite` is installed without its executable bit; the suite
  does not use it.
- The root cause of the 0.50.12 loss remains unestablished.

import type { NewEvent } from "./types.js";

// The board's event vocabulary (spec §8.3), the one list of it. The board
// service stores an event only when its kind is here or is `domain`; anything
// else is refused before a row is written.

/** The canonical execution events of spec §8.3. */
export const EXECUTION_EVENT_KINDS = [
  /**
   * A team launched: `{ track, fence, formationId, roster, members, memberSettings, workspace, contextId,
   * launchCopy?, memoryLimit?, startedAt, readyAt, launchMs, sessions }`. `launchCopy` is the launch copy of
   * the roster that ran, when the board raised its lead's memory limit (src/transit/run/launchRoster.ts).
   * `sessions` is the run's `RunSession` list (src/transit/run/launcher.ts): the entry member first, then
   * every other member, each `{ member, entry, sessionId, recordsDir, workdirRoot, capsule, version }`.
   * Events written before sessions were recorded have no `sessions` key.
   */
  "formation-start",
  "formation-stop",
  /**
   * Written under the run's fence just before transit spawns `mur run --roster`:
   * `{ track, fence, visit, roster, members, memberSettings, launchCopy?, memoryLimit? }`. Events written
   * before rosters by a single capsule hold `manifest | capsule, version` in place of `roster`.
   */
  "capsule-starting",
  /**
   * A single capsule launched, before rosters (nothing writes it now; a board's history may hold it):
   * `{ track, fence, sessionId, manifest | capsule, version, startedAt, readyAt, launchMs, sessions }`.
   * `sessions` holds its one `RunSession` (`member` null, `entry` true), whose `recordsDir` is where its
   * `trace.jsonl` is. Events written before sessions were recorded have no `sessions` key.
   */
  "capsule-spawned",
  "capsule-done",
  "script-started",
  "script-done",
  "error",
  "card-created",
  "card-claimed",
  "card-reported",
  "card-advanced",
  "card-awaiting",
  "card-stalled",
  "card-reversed",
  "lease-expired",
] as const;

/** Transit's own card events. */
export const TRANSIT_EVENT_KINDS = [
  "card-updated",
  "card-archived",
  "card-completed",
  "card-held",
  "card-routed",
  "card-joined",
  "card-waiting",
  "needs-human-resolved",
  "needs-human-cleared",
  "card-moved",
  "card-stopped",
  "card-rerun",
  /**
   * `nexus transit restart` sent the card back to an earlier stage and started it
   * over there from the current tip of the workspace's start point, with a
   * `manual` transition: payload { from, to, track, actor, resolves, stopped,
   * reversed, addresses, outputs, removed: { deliverables, workspaces },
   * startPoint, workspace: { path, kind, state }, base: { commit, startPoint,
   * source, from, previousBase } | null, discarded: { commits: [{ commit,
   * subject }], count } }. `base` is null when the workspace was not on this
   * host; `discarded.commits` holds at most `RESTART_COMMITS_RECORDED`, newest
   * first, and `count` all of them. It ends a kept branch, a standing release
   * and a resume from origin. Never raises needs_human.
   */
  "card-restarted",
  "card-deleted",
  /**
   * `parent_reset`, before a run of a card with dependencies: each parent's
   * passage past what the stage waits for (src/transit/run/parentPins.ts):
   * payload { stage, track, visit, fence, parents: [{ cardId, passage, commit }],
   * tookStartPoint? }. `tookStartPoint` is on the first run in a clone after a reset
   * that took the updated start point, or was told to merge it: the clone's path.
   * Never raises needs_human.
   */
  "parent-pinned",
  /**
   * `parent_reset`: a parent moved back, so the card's work from a stage on is
   * stale: payload { from, to, parents: [{ cardId, number, pinned, current }],
   * resets, maxResets, superseded, actor }. `to` is the stage it was sent back
   * to, or null for a finished card, which is not moved and raises needs_human.
   * Else it raises only for a card that keeps an open item (stalled, parked).
   */
  "card-parent-reset",
  /**
   * `merge_dependencies`: a dependency's pushed commit is about to be merged
   * into the card's clone: payload { cardId, number, commit, branch, stage,
   * actor }, `cardId` and `number` the dependency's. Never raises needs_human.
   */
  "dependency-merged",
  /**
   * `merge_dependencies`: a merge that conflicts was left in the clone for the
   * run about to start: payload { commit, number, paths, pending, stage, track,
   * visit, workspace, actor }. `number` is the dependency's, or null for the
   * start point; `pending` the commits still to merge after it. Never raises
   * needs_human.
   */
  "dependency-conflict",
  /**
   * `merge_dependencies`: a merged commit no longer holds the card back from
   * shipping: payload { commit, how, actor }, `how` `landed` (the start point
   * has it) or `gone` (the card's branch no longer holds it). Never raises
   * needs_human.
   */
  "dependency-released",
  /**
   * `on_dropped_dependency: rebuild`: the card held commits of a dependency that
   * can no longer land and was sent back to be built again: payload { from, to,
   * commits, dependencies, rebuilds, maxRebuilds, superseded, actor }. Never
   * raises needs_human; a `card-stalled` beside an over-limit one does.
   */
  "dependency-rebuild",
  /**
   * The card's clone was reset to the start point for a rebuild: payload {
   * stage, workspace, previous, base, actor }. `previous` is the discarded tip,
   * kept in the clone under `refs/remotes/nexus-transit/discarded/`. Never
   * raises needs_human.
   */
  "dependency-rebuilt",
  /**
   * `touch_lock.stack` made the card depend on an overlapping card that was in
   * the merge queue: payload { cardId, number, stage, actor }. Never raises
   * needs_human.
   */
  "touch-stacked",
  /**
   * A card started waiting for the touch lock and no `card-waiting` entry says so:
   * payload { from, to, reason, actor }, `from` equal to `to` for an idle card
   * waiting to start in its stage. Written once per wait; the oldest one goes first
   * when the lock is free. Never raises needs_human.
   */
  "touch-waiting",
  "card-retried",
  "card-parked",
  /** A preset's notify command ran for a card: payload { state, key, reason, ok, exitCode, signal, timedOut, firstError }. */
  "card-notified",
  /**
   * The release pass tore a card's workspace down: payload { stage, path, kind, provisionedBy, provisionedAt, detail, kept, actor,
   * keptBranch?, merged?, ignoredUntracked?, source? }. `keptBranch` { ref, commit, repo }: where `keep_branch` kept the card's
   * branch; the next clone starts from it. `merged` [{ ref, commits, target, source }]: refs no remote-tracking ref reached that
   * the trunk (`start_point`'s tip `target`, read from `source` `origin` or `checkout`) already held. `ignoredUntracked`
   * { count, paths }: untracked paths `ignore_untracked` let go with the clone (the first 20). Also written by the shelve pass
   * for a parked card's workspace that needed no shelf (`fetch: every_run`, or a directory already gone).
   */
  "workspace-released",
  /**
   * The workspace's provider refused the release; raises needs_human: payload { stage, path, kind, refusal, message, paths, actor,
   * during? }. `refusal` `keep-branch`: `keep_branch` could not keep the card's branch in the source checkout. `during`
   * `shelve`: the shelve pass of a parked card was refused (`refusal` `untrusted`, `foreign`, `conflicted`, `stash` or `error`).
   */
  "workspace-kept",
  /**
   * The shelve pass put a parked card's `git-clone` workspace into the provider's shelf and removed it: payload { stage, path,
   * kind, store, name, head, tip, saved, changed, changedPaths, detail, actor }. `store` is the shelf's path, `name` the ref
   * prefix the card's work lives under there, `head` the clone's HEAD, `tip` the card's branch tip (or null), `saved` how many
   * refs the shelf holds for it, `changed` the number of uncommitted paths kept and `changedPaths` the first 20, `detail` the
   * clone's record. The card holds no workspace budget place until the clone is made again. Never raises needs_human.
   */
  "workspace-shelved",
  /**
   * A shelved workspace was made again from its shelf, at the same path with the same work: payload { stage, path, kind, store,
   * name, head, actor, source }. `source` is `dispatch` when the card ran again, else the intervention command that made it
   * again (such as `rerun`, `restart`, `mv` or `retry`).
   */
  "workspace-unshelved",
  /**
   * A visit's first dispatch into a git workspace, before anything ran there:
   * payload { stage, track, visit, workspace, kind, commit, dirty, dirtyPaths, untrusted }.
   * `track` is the run's address, `commit` HEAD's full object name, `dirty` the
   * number of changed and untracked paths (null when the trust check refused),
   * `dirtyPaths` at most the first 20 of them, sorted, and `untrusted` the trust
   * check's refusal or null. A rerun of the stage resets the workspace to `commit`.
   */
  "workspace-entered",
  /**
   * A `git-clone` workspace with `fetch: true` could not fetch its start point
   * from origin, so the card was not dispatched and waits for the next tick:
   * payload { stage, track, reason, actor }. `stage` is the run's address,
   * `track` the branch track or null, `reason` the provider's `fetch-failed`
   * message and `actor` the daemon id. Written once per streak of the same
   * failure (`standingFetchFailure`); never raises needs_human.
   */
  "workspace-fetch-failed",
  /**
   * A `rebase_on_start` stage moved the card's git-clone workspace onto the
   * current tip of its `start_point` before a run: payload { stage, track,
   * path, startPoint, source, from, ref, outcome, previousBase, base,
   * previousHead, head, commits, rewritten, skipped, carried, tracking,
   * actor }. `track` is the run's address; `source` `origin` or `checkout`;
   * `from` the redacted URL or the checkout's path; `outcome` `adopted` (HEAD
   * already held the tip; only the base changed), `moved` (no commits of its
   * own) or `rebased`; `commits` and `skipped` counts; `rewritten` at most 20
   * of the replayed commits { from, commit, subject }, oldest first; `carried`
   * at most 20 uncommitted paths carried across; `tracking` { ref, previous }:
   * the clone's remote-tracking ref for `start_point`'s branch (such as
   * `refs/remotes/origin/main`), now at `base`, and the commit it held before
   * (null when it did not exist), or null when `start_point` names no branch
   * and no ref was moved. Never raises needs_human.
   */
  "workspace-rebased",
  /**
   * The card's work did not rebase onto its start point's tip, so the clone
   * was left exactly as it was, nothing ran and the card stalled: payload {
   * stage, track, path, startPoint, source, from, ref, previousBase, tip, at,
   * paths, actor }. `at` is { commit, subject } of the commit that conflicted,
   * or null for the uncommitted changes; `paths` the conflicting paths. The
   * `card-stalled` beside it raises needs_human.
   */
  "workspace-rebase-conflict",
  /**
   * `board_files` created or changed at least one board file in the card's
   * git-clone before a run: payload { stage, track, path, files, count, actor }.
   * `files` lists at most 20 { to, from, change } in list order, `change`
   * `created` or `updated`; `count` is how many there were in all. A refresh
   * that changed nothing writes no event. Never raises needs_human.
   */
  "board-files-refreshed",
  /**
   * A `git-clone` workspace with `push: stage` pushed the card's branch to
   * origin, after a run or on a retry: payload { stage, branch, url, commit,
   * forced, unchanged, actor }. `stage` is the run's address, `url` redacted,
   * `commit` the branch's tip, `forced` true when it went over the commit this
   * board last pushed (`--force-with-lease`), `unchanged` true when origin
   * already had it. Ends a standing `workspace-push-failed`.
   */
  "workspace-pushed",
  /**
   * A push of the card's branch to origin failed: payload { stage, branch, url,
   * reason, actor }. The card starts no stage and its clone is not released
   * until a push succeeds; every tick tries again. Written once per streak of
   * the same reason (`standingPushFailure`); ended by `workspace-pushed`
   * or `card-archived`, not by moves. Never raises needs_human.
   */
  "workspace-push-failed",
  /**
   * After a run (or before a retried push), the card's commits on its
   * `git-clone` branch that the remote did not hold yet were made again with
   * the board's commit identity (preset `commit_identity`): payload { stage,
   * branch, from, to, rewritten, author, trailer, actor }. `stage` is the
   * run's address, `from`/`to` the branch's old and new tips, `rewritten` how
   * many commits changed name, `author` `Name <email>`, `trailer` the
   * co-author line or null. Trees and dates are kept. Never raises needs_human.
   */
  "commits-rewritten",
  /**
   * The card's commits lack the board's commit identity and were left as
   * made: payload { stage, branch, pending, reason, actor }. `pending` is how
   * many lack it (0 when not counted). Written once per streak of the same
   * reason, a streak ended by `commits-rewritten`. Never raises needs_human.
   */
  "commits-not-rewritten",
  /**
   * Written only on a proving board's card (`nexus transit prove`), when a
   * `[[canary.steer]]` with `commit` committed its files in the card's
   * `git-clone` workspace, or found nothing new to commit: payload { stage,
   * canary, outcome, commit, paths, pathCount, subject, actor }. `stage` is the
   * steered address, `canary` the canary's name (`<canary>` or `<canary>#<k>`),
   * `outcome` `committed` or `unchanged`, `commit` the new revision (null when
   * unchanged), `paths` at most 20 of the paths, sorted, `pathCount` how many
   * there were, `subject` the commit message's first line. The commit itself
   * says nothing of the steer. Never raises needs_human.
   */
  "steer-committed",
  /**
   * A `git-clone` workspace with `push: stage` was made on this host from the
   * card's branch on origin: payload { stage, path, url, ref, commit, actor }.
   * `stage` is the address being dispatched, `url` redacted, `ref`
   * `refs/heads/<branch>`, `commit` where the clone starts.
   */
  "workspace-restored",
  /**
   * Something done outside a board command, recorded with `nexus transit log add`:
   * payload { what, stage? }. `what` is the person's or caller's text; `stage` is
   * the named card's stage when the entry names a card, else absent. Moves
   * nothing and changes no card.
   */
  "log-entry",
  /**
   * `nexus transit board restore` put this board back from a backup folder, here:
   * payload { from, backup, takenAt, head, commits, moved, earlierRestores, actor }.
   * `from` is `{ host, user, dir }` of the project the backup was taken from, `backup`
   * the backup folder's real path, `takenAt` when it was taken, `head` and `commits` the
   * content it carried, `moved` whether it was taken with `--move` (the old copy is read
   * only) rather than as a copy, and `earlierRestores` each `{ host, user, dir, at }` the
   * backup's `restored.json` listed before this one. Cardless; never raises needs_human.
   */
  "board-restored",
  /**
   * `nexus transit subscribe` registered an operator capsule's door with the board, or replaced
   * the door and events of one already registered: payload { name, door, events, replaced, actor }.
   * Cardless. Events stored after it are sent to the door.
   */
  "subscriber-registered",
  /** `nexus transit unsubscribe` removed a subscriber: payload { name, door, dropped, actor }; `dropped` pending deliveries were dropped. Cardless. */
  "subscriber-removed",
  /**
   * A subscriber's door refused, or could not be reached for, the head of its queue, and the
   * driver retries it with backoff: payload { name, door, deliveryId, error, attempts, since }.
   * On the head delivery's card, else cardless. Written once per streak of failures.
   */
  "subscriber-delivery-failed",
  /**
   * The door accepted a delivery again after a logged failure streak: payload { name, door,
   * failedForMs, attempts }. On the delivered head's card, else cardless. Once per streak.
   */
  "subscriber-delivery-recovered",
  /** The daemon reloaded its preset: payload { file, stages, warnings, actor }; `stages` the stage names, `warnings` a count, `actor` the daemon id. Cardless. */
  "preset-reloaded",
  /**
   * An address's readiness on a host changed: its verdict, its capsule, or its list of errors,
   * against the newest record for that host and address. Payload { address, stage, track, host,
   * verdict, capsule, errors, warnings, reason, actor }: `track` the track name or null, `verdict`
   * `ready`, `refused` or `unchecked`, `capsule` the capsule's label, `errors` mur doctor's errors
   * as `ReadinessFinding`s (`{ code, block, subject, message, fix }`, in mur's order), `warnings` a
   * count, `reason` why doctor gave no document (unchecked) or null, `actor` the daemon id.
   * Cardless; never raises needs_human.
   */
  "stage-readiness",
  /**
   * A driver took up a preset whose content digest differs from the newest recorded for its host:
   * payload { host, digest, files, actor }. `digest` is `sha256:<hex>` over the preset file, its
   * templates, and the manifests and roster.yaml files it binds; `files` each `{ path, sha256 }`
   * (`sha256` null when unreadable), sorted by path. Cardless; never raises needs_human.
   */
  "preset-content-recorded",
  /**
   * Admission held the card for host resources (the machine count, memory, CPU or spacing):
   * payload { address, rule: "capacity", ceiling, reason, actor }. `ceiling` is null when the wait
   * named none; `actor` the daemon id. Written once per streak at the address (`standingCapacityHold`).
   */
  "card-capacity-held",
  /**
   * The board's cap (`.nexus/transit/board/cap.json`, src/transit/run/cap.ts) held a card that never
   * started; raises needs_human: payload { limit: "cards" | "tokens", max, used, stage, address, actor }.
   * Written once per card: `resolve` of its item lets the card start, and the cap never holds it
   * again.
   */
  "card-capped",
  /**
   * After a successful run of the stage with `measure_effect`, the card's
   * effect measure (preset `effect:`) exited 0 (`effect-met`), exited 1
   * (`effect-missed`), or could not say (`effect-not-measurable`: exit 2 or
   * more, a signal, a timeout, a command that did not start, an incomplete
   * effect or a measure the preset does not allow). Written in the run's result
   * write, beside its `effect` deliverable: payload { stage, track, fence,
   * visit, reportId, deliverableId, claim, expected, measure, command,
   * measured, result, exitCode, signal, timedOut, why, file, actor }. `track`
   * is the run's address, `result` `met`, `missed` or `not-measurable`,
   * `command` null when nothing ran, `measured` the first non-blank stdout line
   * or null, `why` set only when not measurable, `file` the record file and
   * `actor` the daemon id. `effect-missed` and `effect-not-measurable` raise
   * needs_human; none changes the card's route.
   */
  "effect-met",
  "effect-missed",
  "effect-not-measurable",
  /**
   * The kernel killed a process of a capsule run at its `auto` memory limit, and the board
   * raised the limit and learned it in `.nexus/transit/learned-limits.json`
   * (src/transit/resources/learned.ts), in the run's result write: payload { track, stage,
   * visit, fence, runId, capsule, fromBytes, toBytes, peakBytes, by, oomKills, outcome,
   * rerun, raisesThisVisit }. `track` is the run's address, `capsule` the manifest's `name:`,
   * `fromBytes` the limit the run had and `toBytes` the learned one, `peakBytes` the largest
   * `memory.peak` measured or null, `by` `cgroup`, `trace` or `both` (which signal saw the
   * kill), `oomKills` how many kills it saw, `outcome` the run's. `rerun` true: the card stayed
   * idle at its stage and visit and runs it again at `toBytes`, and `raisesThisVisit` is this
   * raise's number in the visit (1 or 2); false: the card routed as usual, and
   * `raisesThisVisit` is null. Never raises needs_human.
   */
  "memory-raised",
  /**
   * What a session of an ended capsule run reached of its limits was not read: its trace is there
   * and cannot be read, or its `resources_used` is not one. Written before the run is judged, once
   * per such session, and changes nothing of the run: payload { track, stage, visit, fence, runId,
   * member, sessionId, path, why }. `track` is the run's address, `member` the session's roster
   * name or null, `path` the trace and `why` the reason, never text of the trace. Never raises
   * needs_human.
   */
  "limits-not-read",
  /** What a merge_queue stage did with a card: see MERGE_QUEUE_EVENT (run/mergeQueue.ts). Never raises needs_human. */
  "merge-queue",
] as const;

/** Frames of the event stream. They describe the stream, not the board, and are never stored. */
export const STREAM_FRAME_KINDS = ["connection-ack", "state-snapshot"] as const;

/** A preset- or capsule-defined event the board stores without interpreting. */
export const DOMAIN_EVENT_KIND = "domain";
export const DOMAIN_EVENT_NAME = /^[a-z][a-z0-9-]*$/;

export type StoredEventKind = (typeof EXECUTION_EVENT_KINDS)[number] | (typeof TRANSIT_EVENT_KINDS)[number];

const STORED = new Set<string>([...EXECUTION_EVENT_KINDS, ...TRANSIT_EVENT_KINDS]);
const STREAM = new Set<string>(STREAM_FRAME_KINDS);
const CLEARS = new Set<string>(["needs-human-resolved", "needs-human-cleared"]);

export function isStoredEventKind(kind: string): kind is StoredEventKind {
  return STORED.has(kind);
}

function payloadReason(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const reason = (payload as { reason?: unknown }).reason;
  return typeof reason === "string" ? reason : null;
}

/**
 * Refuses an event the board does not store, with TypeError, and otherwise
 * returns the reason to store with it. A `needs_human` raise must carry a
 * reason a person can read: `input.reason`, or `payload.reason` when that is a
 * string and `input.reason` is not given. It is stored verbatim.
 */
export function assertNewEvent(input: NewEvent): { reason: string | null } {
  const kind = input.kind;
  if (typeof kind !== "string") throw new TypeError(`an event kind must be a string, got ${JSON.stringify(kind)}`);
  if (STREAM.has(kind)) {
    throw new TypeError(`"${kind}" is a stream frame: it describes the event stream and is never stored on the board`);
  }
  const name = input.name ?? null;
  if (kind === DOMAIN_EVENT_KIND) {
    if (typeof name !== "string" || !DOMAIN_EVENT_NAME.test(name)) {
      throw new TypeError(`a domain event needs a name matching ${DOMAIN_EVENT_NAME}, got ${JSON.stringify(name)}`);
    }
  } else if (!STORED.has(kind)) {
    throw new TypeError(`"${kind}" is not an event kind the board stores; see src/transit/board/events.ts`);
  } else if (name !== null) {
    throw new TypeError(`only a domain event has a name; "${kind}" was given ${JSON.stringify(name)}`);
  }
  if (input.reason !== undefined && input.reason !== null && typeof input.reason !== "string") {
    throw new TypeError(`an event reason must be a string, got ${JSON.stringify(input.reason)}`);
  }
  if (!input.needsHuman) return { reason: input.reason ?? null };

  if (input.cardId === undefined || input.cardId === null) {
    throw new TypeError(`a "${kind}" event that raises needs_human must name a card`);
  }
  if (CLEARS.has(kind)) throw new TypeError(`"${kind}" clears needs_human and cannot raise it`);
  const reason = input.reason ?? payloadReason(input.payload);
  if (reason === null || reason.trim() === "") {
    throw new TypeError(`a "${kind}" event that raises needs_human must carry a reason a person can read`);
  }
  return { reason };
}

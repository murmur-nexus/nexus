import type { BoardEvent } from "../board/index.js";

// A `git-clone` workspace with `push: stage` pushes the card's branch to
// origin after each run. A push that fails makes the card wait rather than
// stall: the engine writes one `workspace-push-failed` per streak of the same
// reason, starts no further stage and releases no clone of the card until a
// push succeeds, and every tick tries again. `show` prints the standing
// failure as a waiting line. A clone made where none is starts from the card's
// branch on origin (`workspace-restored`), unless the card was cleared and has
// not pushed since.

/** A push of the card's branch went through: `{ stage, branch, url, commit, forced, unchanged, actor }`. */
export const PUSHED_EVENT = "workspace-pushed";
/** A push of the card's branch failed: `{ stage, branch, url, reason, actor }`. */
export const PUSH_FAILED_EVENT = "workspace-push-failed";
/** A clone was made from the card's branch on origin: `{ stage, path, url, ref, commit, actor }`. */
export const RESTORED_EVENT = "workspace-restored";

/** What a push-failure wait reads as on a tick line and in `show`. */
export function pushWaitText(reason: string): string {
  return `${reason}; the next tick tries again`;
}

/** Events after which a push failure no longer stands: the card's work is on origin, or the card leaves the board. */
const PUSH_FAILURE_ENDS: ReadonlySet<string> = new Set([PUSHED_EVENT, "card-archived"]);

/**
 * The card's latest `workspace-push-failed` while it still stands, else null.
 * It stands until a later `workspace-pushed` or `card-archived`; a move,
 * rerun, restart or release does not end it, since the work is still not on
 * origin. Give it the card's events, oldest first. Pure.
 */
export function standingPushFailure(events: readonly BoardEvent[]): BoardEvent | null {
  let standing: BoardEvent | null = null;
  for (const event of events) {
    if (event.kind === PUSH_FAILED_EVENT) standing = event;
    else if (PUSH_FAILURE_ENDS.has(event.kind)) standing = null;
  }
  return standing;
}

/** A `workspace-push-failed` event's `reason`, or null when it has none. */
export function pushFailedReason(event: BoardEvent): string | null {
  const reason = (event.payload as { reason?: unknown } | null)?.reason;
  return typeof reason === "string" ? reason : null;
}

/** A `workspace-push-failed` event's `stage` (the run's address), or null when it has none. */
export function pushFailedAddress(event: BoardEvent): string | null {
  const stage = (event.payload as { stage?: unknown } | null)?.stage;
  return typeof stage === "string" ? stage : null;
}

/** The `commit` of the card's latest `workspace-pushed`, across restarts; null when it never pushed. Pure. */
export function lastPushedCommit(events: readonly BoardEvent[]): string | null {
  let commit: string | null = null;
  for (const event of events) {
    if (event.kind !== PUSHED_EVENT) continue;
    const pushed = (event.payload as { commit?: unknown } | null)?.commit;
    if (typeof pushed === "string") commit = pushed;
  }
  return commit;
}

/**
 * Whether a clone made for the card may start from its branch on origin:
 * false exactly when the card was restarted (`card-restarted`) and has pushed
 * nothing since, as the branch on origin then holds the work `restart` threw
 * away. Pure.
 */
export function resumesFromRemote(events: readonly BoardEvent[]): boolean {
  let resumes = true;
  for (const event of events) {
    if (event.kind === "card-restarted") resumes = false;
    else if (event.kind === PUSHED_EVENT) resumes = true;
  }
  return resumes;
}

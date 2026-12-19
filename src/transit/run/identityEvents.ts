import type { BoardEvent } from "../board/index.js";

// After every run, a git-clone workspace's commits that are not yet on the
// remote are made to carry the board's commit identity (preset
// `commit_identity`, `applyCommitIdentity`). The engine records a rewrite as
// `commits-rewritten`, and a rewrite it could not make as one
// `commits-not-rewritten` per streak of the same reason. Neither changes a
// verdict, a route or the push.

/** Commits were made again with the identity: `{ stage, branch, from, to, rewritten, author, trailer, actor }`. */
export const COMMITS_REWRITTEN_EVENT = "commits-rewritten";
/** Commits lack the identity and were left as made: `{ stage, branch, pending, reason, actor }`. */
export const COMMITS_NOT_REWRITTEN_EVENT = "commits-not-rewritten";

/**
 * The reason of the card's latest `commits-not-rewritten` that is newer than
 * its latest `commits-rewritten`, or null when there is none. Give it the
 * card's events, oldest first. Pure.
 */
export function standingIdentitySkipReason(events: readonly BoardEvent[]): string | null {
  let reason: string | null = null;
  for (const event of events) {
    if (event.kind === COMMITS_REWRITTEN_EVENT) reason = null;
    else if (event.kind === COMMITS_NOT_REWRITTEN_EVENT) {
      const r = (event.payload as { reason?: unknown } | null)?.reason;
      reason = typeof r === "string" ? r : "";
    }
  }
  return reason;
}

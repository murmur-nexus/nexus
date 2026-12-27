import type { BoardEvent } from "../board/index.js";

// A card whose `git-clone` workspace could not fetch its start point from
// origin waits rather than stalls: the engine writes one
// `workspace-fetch-failed` per streak of the same failure, and `show` prints
// the standing one as a waiting line.

export const FETCH_FAILED_EVENT = "workspace-fetch-failed";

/** What a fetch-failure wait reads as on a tick line and in `show`. */
export function fetchWaitText(reason: string): string {
  return `${reason}; the next tick tries again`;
}

/**
 * Events after which a wait the engine logs once per streak no longer stands
 * (a `workspace-fetch-failed`, a `card-capacity-held`): the card moved, ran,
 * finished, or a person stepped in.
 */
export const WAIT_SUPERSEDING_KINDS: ReadonlySet<string> = new Set([
  "workspace-entered",
  "card-claimed",
  "card-advanced",
  "card-routed",
  "card-parent-reset",
  "card-moved",
  "card-reversed",
  "card-rerun",
  "card-restarted",
  "card-retried",
  "memory-raised",
  "card-stalled",
  "card-held",
  "card-awaiting",
  "card-completed",
  "card-parked",
  "card-stopped",
  "card-archived",
]);

/**
 * The card's latest `workspace-fetch-failed` event for `address` while it
 * still stands, else null. It stands until a later event of a move, run or
 * intervention kind (`WAIT_SUPERSEDING_KINDS`), or a fetch failure at another address.
 * Give it the card's events, oldest first. Pure.
 */
export function standingFetchFailure(events: readonly BoardEvent[], address: string): BoardEvent | null {
  let standing: BoardEvent | null = null;
  for (const event of events) {
    if (event.kind === FETCH_FAILED_EVENT) {
      standing = fetchFailedAddress(event) === address ? event : null;
    } else if (WAIT_SUPERSEDING_KINDS.has(event.kind)) {
      standing = null;
    }
  }
  return standing;
}

/** A `workspace-fetch-failed` event's `reason`, or null when it has none. */
export function fetchFailedReason(event: BoardEvent): string | null {
  const reason = (event.payload as { reason?: unknown } | null)?.reason;
  return typeof reason === "string" ? reason : null;
}

function fetchFailedAddress(event: BoardEvent): string | null {
  const stage = (event.payload as { stage?: unknown } | null)?.stage;
  return typeof stage === "string" ? stage : null;
}

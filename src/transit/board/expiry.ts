// What a lapsed lease means for its card (0f3a7491 D-3). Expiry restores; it
// never resets: it never sets a card idle, so it never clears a needs-a-person
// item. Pure: the board service applies it inside its expiry write.

import type { CardStatus, ExpiryEffect } from "./types.js";

/** The card fields expiry reads. */
export interface ExpiryCard {
  stage: string;
  status: CardStatus;
  archivedAt: number | null;
}

/** The lease fields the stall reason names. */
export interface ExpiryLease {
  track: string;
  fence: number;
  sessionId: string | null;
  formationId: string | null;
  scriptId: string | null;
}

/** The stage of a lease track: `Stage` or `Stage.track`. Stage names never contain `.`. */
function stageOf(track: string): string {
  const dot = track.indexOf(".");
  return dot === -1 ? track : track.slice(0, dot);
}

/**
 * True when `lease` lapsed (or is held) on a card that still reads as its run
 * left it: on the board, idle, in the lease's stage. Claims are made only on
 * idle cards and every holder ends by writing a non-idle status, a move or idle
 * in place, so such a card is one whose run never reported an end.
 */
export function leaseLeftCardRunning(card: ExpiryCard, lease: { track: string }): boolean {
  return card.archivedAt === null && card.status === "idle" && card.stage === stageOf(lease.track);
}

/** What expiring `lease` does to `card` (null: not on the board). */
export function expiryEffect(card: ExpiryCard | null, lease: { track: string; seized: boolean }): ExpiryEffect {
  if (card === null) return "gone";
  if (!lease.seized && leaseLeftCardRunning(card, lease)) return "stalled";
  if (card.status === "idle" && card.archivedAt === null) return "freed";
  return "kept";
}

/** The reason a card stalled by its run lease's expiry carries. */
export function expiryStallReason(lease: ExpiryLease): string {
  const head = `the lease on ${lease.track} (fence ${lease.fence}) expired before`;
  const run = lease.sessionId ?? lease.formationId;
  if (run !== null) {
    return `${head} run ${run} reported an end; transit did not stop or resume it. It may still be running: mur ps lists it, and mur stop ${run} ends it.`;
  }
  if (lease.scriptId !== null) {
    return `${head} script ${lease.scriptId} reported an end; transit did not stop or resume it.`;
  }
  return `${head} its run was launched; nothing was resumed.`;
}

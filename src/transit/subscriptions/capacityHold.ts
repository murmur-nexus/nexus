import type { BoardEvent } from "../board/index.js";
import { WAIT_SUPERSEDING_KINDS } from "../run/fetchWait.js";

// A card admission holds for host resources writes one `card-capacity-held` per
// streak, as a fetch failure writes one `workspace-fetch-failed`
// (src/transit/run/fetchWait.ts): the hold is computed every pass, and the event
// is what a subscriber and the board log see.

export const CAPACITY_HELD_EVENT = "card-capacity-held";

function heldAddress(event: BoardEvent): string | null {
  const address = (event.payload as { address?: unknown } | null)?.address;
  return typeof address === "string" ? address : null;
}

/**
 * The card's latest `card-capacity-held` for `address` while it still stands,
 * else null. It stands until a later event of a move, run or intervention kind
 * (WAIT_SUPERSEDING_KINDS), or a hold at another address. Give it the card's
 * events, oldest first. Pure.
 */
export function standingCapacityHold(events: readonly BoardEvent[], address: string): BoardEvent | null {
  let standing: BoardEvent | null = null;
  for (const event of events) {
    if (event.kind === CAPACITY_HELD_EVENT) {
      standing = heldAddress(event) === address ? event : null;
    } else if (WAIT_SUPERSEDING_KINDS.has(event.kind)) {
      standing = null;
    }
  }
  return standing;
}

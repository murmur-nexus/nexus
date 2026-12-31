/**
 * How long a card has waited for the preset's `touch_lock`, read from its events,
 * so the answer is the same after a restart and for every reader of the board.
 */
import type { BoardEvent } from "../board/index.js";
import { WAIT_SUPERSEDING_KINDS } from "./fetchWait.js";

/** Written once per wait when a card starts waiting for the touch lock and no `card-waiting` entry says so. */
export const TOUCH_WAITING_EVENT = "touch-waiting";

function startsLockWait(event: BoardEvent): boolean {
  if (event.kind === TOUCH_WAITING_EVENT) return true;
  return event.kind === "card-waiting" && (event.payload as { rule?: unknown } | null)?.rule === "touch-lock";
}

/**
 * The entry that began the card's wait for the touch lock, or null when it does
 * not wait. `events` are one card's, oldest first. A refusal by another rule
 * does not end the wait; a move, a run, or a person's command does.
 */
export function standingLockWait(events: readonly BoardEvent[]): BoardEvent | null {
  let standing: BoardEvent | null = null;
  for (const event of events) {
    if (startsLockWait(event)) standing ??= event;
    else if (WAIT_SUPERSEDING_KINDS.has(event.kind) || event.kind === "dependency-rebuild") standing = null;
  }
  return standing;
}

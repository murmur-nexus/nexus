import type { BoardEvent, StoredCard } from "./types.js";

// The awaiting rules (ADR 0013), stated once: `BoardService.settleAwaiting`
// settles with them and `nexus transit status` reports with them. Pure.

/**
 * When a card's wait began: its latest `card-awaiting` event (`eventId` is that
 * event's), else its last update (`eventId` null).
 */
export function awaitingSince(card: Pick<StoredCard, "updatedAt">, events: readonly BoardEvent[]): { at: number; eventId: string | null } {
  let anchor: BoardEvent | null = null;
  for (const event of events) if (event.kind === "card-awaiting") anchor = event;
  return anchor === null ? { at: card.updatedAt, eventId: null } : { at: anchor.at, eventId: anchor.eventId };
}

/**
 * The first `domain` event named `confirmedBy` after `afterEventId` (any, when
 * null), in `events`' order; null when there is none.
 */
export function confirmationOf(events: readonly BoardEvent[], confirmedBy: string, afterEventId: string | null): BoardEvent | null {
  return events.find((e) => e.kind === "domain" && e.name === confirmedBy && (afterEventId === null || e.eventId > afterEventId)) ?? null;
}

/** Whether a wait begun at `since` has outlived `timeoutSecs` at `now`; never, with no timeout. */
export function awaitingTimedOut(since: number, timeoutSecs: number | null, now: number): boolean {
  return timeoutSecs !== null && now - since > timeoutSecs * 1000;
}

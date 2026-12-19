import type { BoardEvent, Card } from "./types.js";

// The open needs_human items are a projection of the event log (spec §8.1,
// §8.2): a raise opens or refreshes its card's item, a clear closes it. Pure,
// so the projection the board keeps and a replay of the log are one function.

/** One card's open item. */
export interface NeedsHumanEntry {
  cardId: string;
  /** The latest raise. */
  eventId: string;
  /** The raise that opened the item; later raises refresh it and keep this. */
  sinceEventId: string;
  kind: string;
  name: string | null;
  reason: string;
  /** When the latest raise was written. */
  raisedAt: number;
  /** When the item was opened. */
  since: number;
}

export interface NeedsHumanItem extends NeedsHumanEntry {
  card: Card;
}

/** The event kinds that close an open item. */
export const NEEDS_HUMAN_CLEAR_KINDS = ["needs-human-resolved", "needs-human-cleared"] as const;

const CLEARS = new Set<string>(NEEDS_HUMAN_CLEAR_KINDS);

/** Applies one event to `state`, keyed by card id. */
export function applyNeedsHuman(state: Map<string, NeedsHumanEntry>, e: BoardEvent): void {
  if (e.needsHuman && e.cardId !== null) {
    const open = state.get(e.cardId);
    state.set(e.cardId, {
      cardId: e.cardId,
      eventId: e.eventId,
      sinceEventId: open?.sinceEventId ?? e.eventId,
      kind: e.kind,
      name: e.name,
      reason: e.reason ?? "",
      raisedAt: e.at,
      since: open?.since ?? e.at,
    });
  } else if (CLEARS.has(e.kind) && e.cardId !== null) {
    state.delete(e.cardId);
  }
}

/** Replays `events` in `eventId` order; the open items, oldest first. */
export function foldNeedsHuman(events: readonly BoardEvent[]): NeedsHumanEntry[] {
  const state = new Map<string, NeedsHumanEntry>();
  for (const e of [...events].sort((a, b) => (a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0))) {
    applyNeedsHuman(state, e);
  }
  return [...state.values()].sort((a, b) => (a.sinceEventId < b.sinceEventId ? -1 : a.sinceEventId > b.sinceEventId ? 1 : 0));
}

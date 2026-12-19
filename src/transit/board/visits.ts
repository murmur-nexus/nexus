import type { Transition } from "./types.js";

// How many times a card has entered each stage, worked out from its
// transitions. Visits are never stored: the transitions are the record, and
// this is the one way to read visits from them. Pure.

export interface VisitCounts {
  /** Entries per stage name, the card's creation stage included. */
  byStage: Record<string, number>;
  /** Where the card is now: its stage, the track its latest entry named there, and which visit this is. */
  current: { stage: string; track: string | null; visit: number };
}

/**
 * Whether `t` entered a stage: a move that is not a stall and lands somewhere,
 * and is a `routed` exit (a self-route included), a change of stage, or a
 * change of track within one.
 */
export function isEntry(t: Transition): boolean {
  if (t.outcome === "stalled" || t.toStage === null) return false;
  return t.outcome === "routed" || t.fromStage !== t.toStage || t.fromTrack !== t.toTrack;
}

/**
 * Visits per stage for a card with `transitions` (oldest first). The card's
 * origin, the first transition's `fromStage` (or the card's stage when it has
 * none), counts once; every entry counts once for its `toStage`. No
 * `default_track` is applied to `current.track`.
 */
export function countVisits(card: { stage: string }, transitions: readonly Transition[]): VisitCounts {
  const byStage: Record<string, number> = {};
  const add = (stage: string) => {
    byStage[stage] = (byStage[stage] ?? 0) + 1;
  };
  const origin = transitions.length === 0 ? card.stage : transitions[0].fromStage;
  if (origin !== null) add(origin);
  let latest: Transition | null = null;
  for (const t of transitions) {
    if (!isEntry(t)) continue;
    add(t.toStage!);
    latest = t;
  }
  return {
    byStage,
    current: {
      stage: card.stage,
      track: latest !== null && latest.toStage === card.stage ? latest.toTrack : null,
      visit: Math.max(1, byStage[card.stage] ?? 0),
    },
  };
}

/**
 * The stall reason when a move into `stage` would pass its `max_visits`. The
 * board and the tick engine both word it this way.
 */
export function visitCapReason(stage: string, visits: number, maxVisits: number, summary: string): string {
  return `max_visits: entering "${stage}" again would be visit ${visits + 1}; its max_visits is ${maxVisits}. The run's result: ${summary}`;
}

import type { Card, Lease, VisitCounts } from "../board/index.js";
import type { Preset } from "../preset/index.js";
import { currentTrack } from "../run/index.js";

// Which lease keys an intervention takes before it acts on a card. Pure.

/**
 * The lease addresses of the card's current stage, and the track of every
 * live lease the card holds, whatever stage that lease belongs to. Sorted,
 * without duplicates.
 *
 * - The stage name, for a stage with no tracks, with `work: none`, or not in the preset.
 * - A branch stage: the card's current track, or every track when it has none.
 * - A fan-out stage: every track.
 *
 * A stage that runs nothing (`work: none`, such as Inbox) still gives its key: the
 * seize advances the key's fence whoever holds it, which is what keeps two
 * interventions on one card from both applying, so the lease file keeps a released
 * row for that key too, not only one per run.
 */
export function cardKeys(preset: Preset | null, card: Card, counts: VisitCounts, live: readonly Lease[]): string[] {
  const keys = new Set<string>();
  const stage = preset?.stages.find((s) => s.name === card.stage);
  if (stage === undefined || stage.work.kind !== "tracks") {
    keys.add(card.stage);
  } else if (stage.work.mode === "fan_out") {
    for (const track of stage.work.tracks) keys.add(track.address);
  } else {
    const chosen = currentTrack(stage, counts);
    if ("track" in chosen && chosen.track !== null) keys.add(chosen.track.address);
    else for (const track of stage.work.tracks) keys.add(track.address);
  }
  for (const lease of live) if (lease.cardId === card.cardId) keys.add(lease.track);
  return [...keys].sort();
}

import type { VisitCounts } from "../board/index.js";
import type { Stage, Track } from "../preset/index.js";

// Which track of its stage a card is on. Pure.

/**
 * A stage without tracks, or a fan-out stage (the caller expands it to every
 * track), gives `track: null`. A branch stage gives the track the card's latest
 * entry named, else the stage's `default_track`.
 */
export function currentTrack(stage: Stage, counts: VisitCounts): { track: Track | null } | { problem: string } {
  const work = stage.work;
  if (work.kind !== "tracks" || work.mode === "fan_out") return { track: null };
  const name = counts.current.track ?? work.defaultTrack;
  if (name === null) return { problem: `branch stage "${stage.name}" has no track for this card and no default_track` };
  const track = work.tracks.find((t) => t.name === name);
  if (track === undefined) return { problem: `card is on track "${name}", which stage "${stage.name}" does not have` };
  return { track };
}

/**
 * The track a read command names for a card: the one recorded for its current
 * visit; else, at a branch stage of `preset`, the stage's `default_track`; else
 * null (no preset read, a stage without tracks, a fan-out stage).
 */
export function cardTrack(card: { stage: string }, counts: VisitCounts, preset: { stages: readonly Stage[] } | null): string | null {
  if (counts.current.track !== null) return counts.current.track;
  const stage = preset?.stages.find((s) => s.name === card.stage);
  if (stage === undefined || stage.work.kind !== "tracks" || stage.work.mode !== "branch") return null;
  const chosen = currentTrack(stage, counts);
  return "track" in chosen ? (chosen.track?.name ?? null) : null;
}

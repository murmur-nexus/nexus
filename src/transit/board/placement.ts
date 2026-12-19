import type { ContentReader } from "./contentStore.js";

/** The gap between a placed card and its stage's nearest neighbour. */
const PLACEMENT_STEP = 1024;

/**
 * Where a card entering `stage` goes: `top` is the stage's smallest position
 * minus 1024, `bottom` its largest plus 1024, and an empty stage gives 0.
 * Archived cards count, so a placed card never collides with one.
 */
export function positionFor(tx: ContentReader, stage: string, where: "top" | "bottom"): number {
  const positions = tx.listCards({ stage, includeArchived: true }).map((card) => card.position);
  if (positions.length === 0) return 0;
  return where === "top" ? Math.min(...positions) - PLACEMENT_STEP : Math.max(...positions) + PLACEMENT_STEP;
}

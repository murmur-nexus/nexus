import { isFinished, isTerminalStage } from "../admission/index.js";
import type { BoardEvent, ContentReader, StoredCard, Transition } from "../board/index.js";
import { stacksDependencies } from "../dependencyMerge.js";
import type { Preset, Stage } from "../preset/index.js";

// `parent_reset`: a card's work from a stage on is stale once a card it depends
// on moves back so that it no longer has passed what that stage waited for. A
// stage with `deps_must_reach_terminal` waited for the parent to be finished;
// any other stage for the parent to be past it.
//
// A passage is the parent's latest move that took it past that point. Every run
// is preceded by a `parent-pinned` event naming each parent's passage, so a
// parent moved back and forward again, even while no driver ran, has another
// passage than the one pinned. Pure: reads only what it is handed.

export const PARENT_PIN_EVENT = "parent-pinned";
export const PARENT_RESET_EVENT = "card-parent-reset";

export type PinReader = Pick<ContentReader, "getCard" | "listTransitions" | "listEvents">;

/** One parent's passage as pinned; `commit` is the parent's last pushed commit, for the record. */
export interface ParentPin {
  cardId: string;
  passage: string;
  commit: string | null;
}

export interface StaleParent {
  cardId: string;
  number: number;
  pinned: string;
  /** Null while the parent has not passed again. */
  current: string | null;
}

/** The stage the card's work is stale from, and the parents that made it so. */
export interface Staleness {
  stage: Stage;
  parents: StaleParent[];
}

/**
 * What `staleness` found per card id, so a card many others depend on is judged
 * once. Good for one transaction only: any write can change what it holds.
 */
export type Judged = Map<string, Staleness | null>;

/**
 * The parent's passage past what `stage` waits for, or null when it is not past
 * it. `resetTo` is the stage the parent is itself about to be sent back to.
 */
export function passageOf(
  preset: Preset,
  parent: Pick<StoredCard, "stage" | "status" | "archivedAt">,
  transitions: readonly Transition[],
  stage: Stage,
  resetTo: Stage | null = null,
  pinned: string | null = null,
): string | null {
  const done = stage.depsMustReachTerminal;
  const last = preset.stages.length - 1;
  const past = (name: string): boolean => {
    const index = preset.stages.findIndex((s) => s.name === name);
    if (index < 0) return false;
    if (isTerminalStage(preset, name)) return true;
    if (done) return index === last;
    // A parent in a stacking merge queue has passed what its dependents' runs there wait for.
    return stacksDependencies(stage) ? index >= stage.index : index > stage.index;
  };
  if (resetTo !== null && !past(resetTo.name)) return null;
  const finished = isFinished(preset, parent);
  if (!finished && (done || !past(parent.stage))) return null;
  const origin = transitions[0]?.fromStage ?? parent.stage;
  let passage: string | null = past(origin) ? "origin" : null;
  for (const t of transitions) {
    if (t.outcome === "stalled" || t.toStage === null) continue;
    if (!preset.stages.some((s) => s.name === t.toStage)) {
      // A stage the preset no longer has: the move counts only as the one pinned.
      if (passage === null && t.transitionId === pinned) passage = pinned;
      continue;
    }
    if (!past(t.toStage)) passage = null;
    else passage ??= t.transitionId;
  }
  // Finished without a move past the point: archived, or complete in place.
  return passage ?? "finished";
}

/**
 * The pins that stand, per stage name: those of the stage's latest pinned
 * visit, dropped by a later run at an earlier stage, or a later reset to that
 * stage or an earlier one.
 */
export function standingPins(preset: Preset, events: readonly Pick<BoardEvent, "kind" | "payload">[]): Map<string, ParentPin[]> {
  const found = new Map<string, { visit: unknown; pins: ParentPin[] }>();
  const indexOf = (name: unknown) => preset.stages.findIndex((s) => s.name === name);
  for (const event of events) {
    const p = (event.payload ?? {}) as { stage?: unknown; visit?: unknown; parents?: unknown; to?: unknown };
    if (event.kind === PARENT_RESET_EVENT) {
      // A finished card is not moved (`to` null): it is raised once, so all its pins go.
      const from = p.to === null ? 0 : indexOf(p.to);
      if (from < 0) continue;
      for (const name of [...found.keys()]) if (indexOf(name) >= from) found.delete(name);
    } else if (event.kind === PARENT_PIN_EVENT && typeof p.stage === "string" && Array.isArray(p.parents)) {
      // A stage the preset no longer has pins nothing, and says nothing about the other stages.
      if (indexOf(p.stage) < 0) continue;
      const pins = p.parents as ParentPin[];
      // A run at this stage means later stages are redone, so what they pinned no longer stands.
      for (const name of [...found.keys()]) if (indexOf(name) > indexOf(p.stage)) found.delete(name);
      const held = found.get(p.stage);
      if (held !== undefined && held.visit === p.visit) held.pins.push(...pins);
      else found.set(p.stage, { visit: p.visit, pins: [...pins] });
    }
  }
  return new Map([...found].map(([stage, held]) => [stage, held.pins]));
}

/**
 * The parent's passage for `stage` as the board now holds it. A parent that is
 * itself stale counts as already back at the stage it will be reset to, so a
 * chain of cards is judged alike in any order.
 */
function passageNow(preset: Preset, reader: PinReader, parentId: string, stage: Stage, judged: Judged, pinned: string | null = null): string | null {
  const parent = reader.getCard(parentId);
  if (parent === null) return null;
  const pending = isFinished(preset, parent) ? null : staleness(preset, reader, parent, judged);
  return passageOf(preset, parent, reader.listTransitions(parentId), stage, pending?.stage ?? null, pinned);
}

/**
 * The earliest stage, up to the one the card is in, whose standing pins no
 * longer match its parents; null when the card's work is current.
 */
export function staleness(preset: Preset, reader: PinReader, card: StoredCard, judged: Judged = new Map()): Staleness | null {
  const known = judged.get(card.cardId);
  if (known !== undefined) return known;
  // Set before the parents are judged, so a dependency cycle ends.
  judged.set(card.cardId, null);
  const found = judge(preset, reader, card, judged);
  judged.set(card.cardId, found);
  return found;
}

function judge(preset: Preset, reader: PinReader, card: StoredCard, judged: Judged): Staleness | null {
  if (card.dependsOn.length === 0) return null;
  const at = preset.stages.find((s) => s.name === card.stage);
  if (at === undefined) return null;
  const pins = standingPins(preset, reader.listEvents({ cardId: card.cardId, kinds: [PARENT_PIN_EVENT, PARENT_RESET_EVENT] }));
  if (pins.size === 0) return null;
  for (const stage of preset.stages.slice(0, at.index + 1)) {
    const now = new Map<string, string | null>();
    const parents = new Map<string, StaleParent>();
    for (const pin of pins.get(stage.name) ?? []) {
      // A dependency removed since holds nothing back.
      if (!card.dependsOn.includes(pin.cardId)) continue;
      const key = `${pin.cardId} ${pin.passage}`;
      if (!now.has(key)) now.set(key, passageNow(preset, reader, pin.cardId, stage, judged, pin.passage));
      const current = now.get(key)!;
      if (current === pin.passage) continue;
      const number = reader.getCard(pin.cardId)?.number ?? 0;
      parents.set(pin.cardId, { cardId: pin.cardId, number, pinned: pin.passage, current });
    }
    if (parents.size > 0) return { stage, parents: [...parents.values()] };
  }
  return null;
}

/**
 * What to pin before a run of `card` at `stage`; null when it may not run: its
 * work is stale, or a parent has not passed what the stage waits for.
 */
export function pinsFor(preset: Preset, reader: PinReader, card: StoredCard, stage: Stage): Omit<ParentPin, "commit">[] | null {
  const judged: Judged = new Map();
  if (staleness(preset, reader, card, judged) !== null) return null;
  const pins: Omit<ParentPin, "commit">[] = [];
  for (const cardId of card.dependsOn) {
    const passage = passageNow(preset, reader, cardId, stage, judged);
    if (passage === null) return null;
    pins.push({ cardId, passage });
  }
  return pins;
}

/**
 * True from a card's reset until a run in the clone at `workspace` took the
 * updated start point, or was told to merge it: a `parent-pinned` event whose
 * `tookStartPoint` is that path. A stage or track with a provider of its own
 * can give a card several clones, and each takes the start point itself.
 */
export function owesStartPoint(events: readonly Pick<BoardEvent, "kind" | "payload">[], workspace: string): boolean {
  let owes = false;
  for (const event of events) {
    if (event.kind === PARENT_RESET_EVENT) owes = true;
    else if (event.kind === PARENT_PIN_EVENT && (event.payload as { tookStartPoint?: unknown } | null)?.tookStartPoint === workspace) owes = false;
  }
  return owes;
}

export function parentResetReason(card: { number: number }, stale: Staleness, to: string | null): string {
  const parents = stale.parents.map((p) => `card ${p.number}`).join(", ");
  const moved = `${parents} moved back after card ${card.number} built on it, so its work from "${stale.stage.name}" on is stale`;
  return to === null ? `${moved}; card ${card.number} is already finished and was not moved` : `${moved}; it goes back to "${to}"`;
}

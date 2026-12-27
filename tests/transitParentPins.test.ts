// The pure half of `parent_reset` (src/transit/run/parentPins.ts): each card is judged once
// however many paths lead to it, and when a reset card still owes the updated start point.
import { test } from "node:test";
import assert from "node:assert/strict";

import type { BoardEvent, StoredCard, Transition } from "../src/transit/board/index.js";
import type { Preset } from "../src/transit/preset/index.js";
import { owesStartPoint, PARENT_PIN_EVENT, PARENT_RESET_EVENT, staleness, type Judged, type PinReader } from "../src/transit/run/parentPins.js";

const STAGES = 12;
const preset = {
  stages: Array.from({ length: STAGES }, (_, index) => ({
    name: `S${index}`,
    index,
    depsMustReachTerminal: false,
    work: { kind: index === STAGES - 1 ? "none" : "script" },
  })),
} as unknown as Preset;

/** Two cards per stage, each depending on both cards of the next stage and pinned to where they are. */
function graph(): { cards: Map<string, StoredCard>; reader: PinReader; reads: Map<string, number> } {
  const cards = new Map<string, StoredCard>();
  const reads = new Map<string, number>();
  const parentsAt = (index: number) => (index + 1 < STAGES ? [`c${index + 1}a`, `c${index + 1}b`] : []);
  for (let index = 0; index < STAGES; index++) {
    for (const side of ["a", "b"]) {
      const cardId = `c${index}${side}`;
      cards.set(cardId, { cardId, number: cards.size + 1, stage: `S${index}`, status: "idle", archivedAt: null, dependsOn: parentsAt(index) } as unknown as StoredCard);
    }
  }
  const reader: PinReader = {
    getCard: (cardId) => cards.get(cardId) ?? null,
    listTransitions: () => [] as Transition[],
    listEvents: (filter) => {
      const cardId = filter!.cardId!;
      reads.set(cardId, (reads.get(cardId) ?? 0) + 1);
      const card = cards.get(cardId)!;
      const parents = card.dependsOn.map((id) => ({ cardId: id, passage: "origin", commit: null }));
      return [{ kind: PARENT_PIN_EVENT, payload: { stage: card.stage, visit: 1, parents } }] as unknown as BoardEvent[];
    },
  };
  return { cards, reader, reads };
}

test("a card reached by many paths is read once", () => {
  const { cards, reader, reads } = graph();
  assert.equal(staleness(preset, reader, cards.get("c0a")!), null);
  // Every unfinished card below was judged, and none twice.
  assert.ok(reads.size > STAGES, `${reads.size} cards read`);
  assert.deepEqual([...reads].filter(([, n]) => n > 1), []);
});

test("a card that moves back makes the cards that relied on it stale, and no card further down", () => {
  const { cards, reader, reads } = graph();
  cards.set("c10a", { ...cards.get("c10a")!, stage: "S0" });
  const judged: Judged = new Map();
  for (const id of ["c9a", "c9b"]) {
    const stale = staleness(preset, reader, cards.get(id)!, judged);
    assert.equal(stale?.stage.name, "S9");
    assert.deepEqual(stale.parents, [{ cardId: "c10a", number: cards.get("c10a")!.number, pinned: "origin", current: null }]);
  }
  // c9a and c9b go back to S9, which is still past S8, what c8a waited for.
  assert.equal(staleness(preset, reader, cards.get("c0a")!, judged), null);
  assert.deepEqual([...reads].filter(([, n]) => n > 1), []);
});

test("a dependency cycle ends", () => {
  const { cards, reader } = graph();
  cards.set("c10a", { ...cards.get("c10a")!, dependsOn: ["c0a"] });
  assert.doesNotThrow(() => staleness(preset, reader, cards.get("c0a")!));
});

test("the updated start point is owed from a reset until a run in the same clone took it", () => {
  const reset = { kind: PARENT_RESET_EVENT, payload: { to: "S0" } };
  const pin = { kind: PARENT_PIN_EVENT, payload: { stage: "S0" } };
  const took = { kind: PARENT_PIN_EVENT, payload: { stage: "S0", tookStartPoint: "/a" } };
  assert.equal(owesStartPoint([], "/a"), false);
  assert.equal(owesStartPoint([pin], "/a"), false);
  assert.equal(owesStartPoint([pin, reset], "/a"), true);
  assert.equal(owesStartPoint([pin, reset, pin], "/a"), true);
  assert.equal(owesStartPoint([pin, reset, pin, took], "/a"), false);
  assert.equal(owesStartPoint([pin, reset, pin, took, pin], "/a"), false);
  assert.equal(owesStartPoint([pin, reset, took, reset], "/a"), true);
  // Another clone of the card still owes it.
  assert.equal(owesStartPoint([pin, reset, took], "/b"), true);
  assert.equal(owesStartPoint([pin, reset, took, { ...took, payload: { stage: "S1", tookStartPoint: "/b" } }], "/b"), false);
});

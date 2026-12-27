import test from "node:test";
import assert from "node:assert/strict";
import { chainBelow } from "../src/transit/run/queueOrder.js";
import type { Card } from "../src/transit/board/types.js";

const card = (cardId: string, ...dependsOn: string[]) => ({ cardId, dependsOn }) as unknown as Card;

test("a card's depth is the longest line of unfinished cards waiting on it", () => {
  // a <- b <- c <- d, a <- e, f alone
  const cards = [card("a"), card("b", "a"), card("c", "b"), card("d", "c"), card("e", "a"), card("f")];
  const depth = chainBelow(cards, () => false);
  assert.deepEqual(cards.map((c) => depth.get(c.cardId)), [3, 2, 1, 0, 0, 0]);
  const done = chainBelow(cards, (c) => c.cardId === "c");
  assert.equal(done.get("a"), 1);
});

test("a dependency cycle ends", () => {
  const depth = chainBelow([card("a", "b"), card("b", "a")], () => false);
  assert.equal(depth.size, 2);
});

test("the length is the depth of the line, not the number of dependents", () => {
  const cards = [
    card("wide"), card("w1", "wide"), card("w2", "wide"), card("w3", "wide"),
    card("deep"), card("d1", "deep"), card("d2", "d1"),
  ];
  const depth = chainBelow(cards, () => false);
  assert.equal(depth.get("wide"), 1);
  assert.equal(depth.get("deep"), 2);
});

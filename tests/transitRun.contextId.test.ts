// The context id a single-capsule run goes under: one per board, card and address.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { transitContextId } from "../src/transit/run/index.js";

const BOARD = "brd_0193e0b0c0d07a1b8c2d3e4f5a6b7c8d";
const OTHER = "brd_0193e0b0c0d07a1b8c2d3e4f5a6b7c8e";
const CARD = "crd_0193e0b1a2b37c4d8e5f60718293a4b5";
const CARD2 = "crd_0193e0b1a2b37c4d8e5f60718293a4b6";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

test("the golden value follows the formula", () => {
  const expected = "ctx_" + sha(`nexus-transit-context/2\n${BOARD}\n${CARD}\nBuild`).slice(0, 32);
  assert.equal(transitContextId(BOARD, CARD, "Build"), expected);
});

test("stable, and distinct by board, by card and by address", () => {
  assert.equal(transitContextId(BOARD, CARD, "Build"), transitContextId(BOARD, CARD, "Build"));
  assert.notEqual(transitContextId(BOARD, CARD, "Build"), transitContextId(OTHER, CARD, "Build"));
  assert.notEqual(transitContextId(BOARD, CARD, "Build"), transitContextId(BOARD, CARD2, "Build"));
  assert.notEqual(transitContextId(BOARD, CARD, "Build"), transitContextId(BOARD, CARD, "Check"));
  assert.notEqual(transitContextId(BOARD, CARD, "Build"), transitContextId(BOARD, CARD, "Build.frontend"));
});

test("every id is one path segment mur accepts as --context, a track address included", () => {
  for (const address of ["Build", "Check", "Build.frontend", "Review.a b", ".hidden"]) {
    assert.match(transitContextId(BOARD, CARD, address), /^ctx_[0-9a-f]{32}$/);
  }
});

test("no card's id is the one every card at a stage once shared", () => {
  // The old per-board-and-address formula, kept here only as a control: src/ no longer has it.
  const shared = (board: string, address: string) => "ctx_" + sha(`nexus-transit-context/1\n${board}\n${address}`).slice(0, 32);
  for (const card of [CARD, CARD2]) {
    for (const address of ["Build", "Check", "Build.frontend"]) {
      assert.notEqual(transitContextId(BOARD, card, address), shared(BOARD, address));
    }
  }
});

// When a card's wait for the touch lock began, read from its events.
import { test } from "node:test";
import assert from "node:assert/strict";

import type { BoardEvent } from "../src/transit/board/index.js";
import { TOUCH_WAITING_EVENT, standingLockWait } from "../src/transit/run/lockWait.js";

function log(...entries: [kind: string, payload?: Record<string, unknown>][]): BoardEvent[] {
  return entries.map(([kind, payload], i) => ({ eventId: `evt_${i}`, cardId: "crd_1", kind, payload: payload ?? {} }) as unknown as BoardEvent);
}
const LOCK = { rule: "touch-lock" };

test("the first entry of a wait stands: a refused move or a touch-waiting", () => {
  assert.equal(standingLockWait(log(["card-created"])), null);
  assert.equal(standingLockWait(log(["card-waiting", LOCK], ["card-waiting", LOCK], [TOUCH_WAITING_EVENT]))?.eventId, "evt_0");
  assert.equal(standingLockWait(log(["card-waiting", { rule: "stage-slots" }], [TOUCH_WAITING_EVENT]))?.eventId, "evt_1");
  assert.equal(standingLockWait(log(["card-waiting", LOCK], ["card-waiting", { rule: "dependencies" }]))?.eventId, "evt_0", "another rule does not end it");
});

test("a move, a run or a person's command ends the wait, and the next one starts afresh", () => {
  for (const kind of ["card-claimed", "card-advanced", "card-moved", "card-retried", "card-parked", "dependency-rebuild"]) {
    assert.equal(standingLockWait(log(["card-waiting", LOCK], [kind])), null, kind);
  }
  assert.equal(standingLockWait(log(["card-waiting", LOCK], ["card-moved"], ["card-waiting", LOCK]))?.eventId, "evt_2");
});

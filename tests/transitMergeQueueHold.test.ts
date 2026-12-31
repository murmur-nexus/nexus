// What the board's events say of a merge queue's trunk: a card's standing hold
// and the kept result of a commit's check, from hand-made events.
import { test } from "node:test";
import assert from "node:assert/strict";

import type { BoardEvent } from "../src/transit/board/index.js";
import { queueCheckKey, standingHold, trunkPassed } from "../src/transit/run/mergeQueue.js";

const RED = "0123456789abcdef";
let n = 0;

function ev(kind: string, payload: unknown = {}, cardId = "crd_1"): BoardEvent {
  return { eventId: `evt_${++n}`, boardId: "brd_1", cardId, kind, name: null, payload, needsHuman: false, reason: null, at: n, actor: null, actorReason: null };
}
const queue = (state: string, more: Record<string, unknown> = {}, cardId = "crd_1") => ev("merge-queue", { state, check: "k", ...more }, cardId);
const held = (cardId = "crd_1") => queue("held", { trunk: RED, reason: "r" }, cardId);
const checked = (passed: boolean) => queue("trunk-checked", { trunk: RED, passed });

test("a hold stands until a later queue event, move or retry, and only for its check", () => {
  assert.deepEqual(standingHold([held()], "k"), { trunk: RED, reason: "r" });
  for (const later of [queue("entered"), ev("card-moved"), ev("card-retried")]) assert.equal(standingHold([held(), later], "k"), null, later.kind);
  assert.equal(standingHold([held()], "other"), null);
});

test("a commit's result is kept per check, and asking again drops a failure", () => {
  assert.equal(trunkPassed([], RED, "k"), null);
  assert.equal(trunkPassed([checked(true)], "fedcba", "k"), null);
  assert.equal(trunkPassed([checked(true)], RED, "other"), null);
  assert.equal(trunkPassed([checked(false)], RED, "k"), false);
  assert.equal(trunkPassed([checked(true)], RED, "k"), true);
  assert.equal(trunkPassed([queue("landed", { commit: RED })], RED, "k"), true);
  for (const kind of ["card-retried", "card-rerun"]) assert.equal(trunkPassed([checked(false), held(), ev(kind)], RED, "k"), null, kind);
  assert.equal(trunkPassed([checked(false), held(), ev("card-retried", {}, "crd_2")], RED, "k"), false);
});

test("the check's key names the command and its time limit", () => {
  const key = queueCheckKey({ check: "make test", timeoutSecs: 60 });
  assert.equal(queueCheckKey({ check: "make test", timeoutSecs: 60 }), key);
  assert.notEqual(queueCheckKey({ check: "make check", timeoutSecs: 60 }), key);
  assert.notEqual(queueCheckKey({ check: "make test", timeoutSecs: 61 }), key);
});

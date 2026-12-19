// How a stage's `skip_if` reads: `formatSkipRule` and `skipRulePayload` on the
// rule, the `skip_if <rule>` part of a `card-advanced` and a `card-waiting`
// log line, and nothing added to either line without a `skipRule`. A rule that
// names a track ends its text with `enters track "<t>"` and its payload has `track`.
import { test } from "node:test";
import assert from "node:assert/strict";

import type { BoardEvent } from "../src/transit/board/index.js";
import { formatEventBody } from "../src/transit/intervene/eventLine.js";
import { formatSkipRule, skipRulePayload, type SkipRule } from "../src/transit/preset/index.js";

function ev(kind: string, payload: Record<string, unknown>): BoardEvent {
  return {
    eventId: "evt_1",
    boardId: "brd_1",
    cardId: "crd_1",
    kind,
    name: null,
    payload,
    needsHuman: false,
    reason: null,
    at: 0,
    actor: null,
    actorReason: null,
  };
}

const ONE: SkipRule = { fields: [{ name: "change", values: ["proofs"] }], has: [], lacks: [], track: null };
const MULTI: SkipRule = { fields: [{ name: "change", values: ["proofs", "docs", "chore"] }], has: [], lacks: [], track: null };
const MIXED: SkipRule = {
  fields: [
    { name: "change", values: ["proofs", "docs"] },
    { name: "size", values: ["3"] },
  ],
  has: ["proof-plan", "spec"],
  lacks: ["code-plan"],
  track: null,
};

test("formatSkipRule: one field, several values, and a mixed rule", () => {
  assert.equal(formatSkipRule(ONE), 'change is "proofs"');
  assert.equal(formatSkipRule(MULTI), 'change is "proofs" or "docs" or "chore"');
  assert.equal(formatSkipRule(MIXED), 'change is "proofs" or "docs"; size is "3"; has "proof-plan" and "spec"; lacks "code-plan"');
  assert.equal(formatSkipRule({ fields: [], has: [], lacks: ["code-plan", "x"], track: null }), 'lacks "code-plan" and "x"');
  assert.equal(formatSkipRule({ fields: [{ name: "t", values: ['a "b"'] }], has: [], lacks: [], track: null }), 't is "a \\"b\\""');
});

test("skipRulePayload: fields keyed by name, has and lacks as written, copies", () => {
  const payload = skipRulePayload(MIXED);
  assert.deepEqual(payload, { fields: { change: ["proofs", "docs"], size: ["3"] }, has: ["proof-plan", "spec"], lacks: ["code-plan"] });
  payload.has.push("x");
  assert.deepEqual(MIXED.has, ["proof-plan", "spec"]);
});

test("card-advanced: skip_if <rule> follows the arrow when the payload has a skipRule, and nothing otherwise", () => {
  assert.equal(
    formatEventBody(ev("card-advanced", { from: "Build", to: "Test", skipRule: 'change is "proofs"', skipIf: skipRulePayload(ONE) })),
    'card-advanced  Build → Test · skip_if change is "proofs"',
  );
  assert.equal(formatEventBody(ev("card-advanced", { from: "Build", to: "Test" })), "card-advanced  Build → Test");
});

test("card-waiting: skip_if <rule> follows the rule when the payload has a skipRule, and nothing otherwise", () => {
  const base = { from: "Build", to: "Test", rule: "requires", reason: "Test requires a deliverable kind the card does not hold" };
  assert.equal(
    formatEventBody(ev("card-waiting", { ...base, skipRule: formatSkipRule(MULTI), skipIf: skipRulePayload(MULTI) })),
    'card-waiting  Build → Test · rule requires · skip_if change is "proofs" or "docs" or "chore" · Test requires a deliverable kind the card does not hold',
  );
  assert.equal(
    formatEventBody(ev("card-waiting", base)),
    "card-waiting  Build → Test · rule requires · Test requires a deliverable kind the card does not hold",
  );
});

test("S6: a rule's track is the last part of its text, a track key of its payload only when set, and reaches the log line", () => {
  const careful: SkipRule = { ...ONE, track: "careful" };
  assert.equal(formatSkipRule(careful), 'change is "proofs"; enters track "careful"');
  assert.equal(
    formatSkipRule({ ...MIXED, track: "careful" }),
    'change is "proofs" or "docs"; size is "3"; has "proof-plan" and "spec"; lacks "code-plan"; enters track "careful"',
  );
  const payload = skipRulePayload(careful);
  assert.deepEqual(payload, { fields: { change: ["proofs"] }, has: [], lacks: [], track: "careful" });
  assert.ok(!("track" in skipRulePayload(ONE)));
  const body = formatEventBody(ev("card-advanced", { from: "Build", to: "Test.careful", skipRule: formatSkipRule(careful), skipIf: payload }));
  assert.ok(body.includes('skip_if change is "proofs"; enters track "careful"'), body);
});

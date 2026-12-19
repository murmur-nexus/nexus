// e7ecae34: the pure parts of a card's expected effect — what a card's three
// effect_* fields state, the exit-code rule a measure follows (a confirm
// check's: 0 met, 1 missed, anything else not measurable), the record file's
// Markdown and path, and the one-line reason a missed or unmeasurable effect
// raises a person with.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import path from "node:path";

import {
  cardEffect,
  EFFECT_MEASURED_MAX,
  effectRaiseReason,
  effectRecordPath,
  formatEffectRecord,
  isEffectRaiseKind,
  judgeMeasure,
  type EffectRecord,
} from "../src/transit/run/index.js";
import type { ConfirmCheckEnd } from "../src/transit/run/index.js";

const f = (name: string, value: string | null) => ({ name, value });

// ── cardEffect ──────────────────────────────────────────────────────────────

test("cardEffect: no effect field at all, or all blank, is none", () => {
  assert.deepEqual(cardEffect([]), { state: "none" });
  assert.deepEqual(cardEffect([f("other", "x")]), { state: "none" });
  assert.deepEqual(cardEffect([f("effect_claim", "  "), f("effect_expected", ""), f("effect_measure", null)]), { state: "none" });
});

test("cardEffect: all three set is stated, values as stored", () => {
  assert.deepEqual(cardEffect([f("effect_measure", "launch-p50"), f("effect_claim", "launch is faster"), f("effect_expected", " below 900 ms ")]), {
    state: "stated",
    claim: "launch is faster",
    expected: " below 900 ms ",
    measure: "launch-p50",
  });
});

test("cardEffect: some but not all is incomplete, missing names in the order claim, expected, measure; a blank counts as missing", () => {
  assert.deepEqual(cardEffect([f("effect_claim", "faster")]), {
    state: "incomplete",
    claim: "faster",
    expected: null,
    measure: null,
    missing: ["effect_expected", "effect_measure"],
  });
  assert.deepEqual(cardEffect([f("effect_measure", "m"), f("effect_claim", " "), f("effect_expected", "1")]), {
    state: "incomplete",
    claim: null,
    expected: "1",
    measure: "m",
    missing: ["effect_claim"],
  });
});

// ── judgeMeasure ────────────────────────────────────────────────────────────

function end(over: Partial<ConfirmCheckEnd>): ConfirmCheckEnd {
  return { exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "", ...over };
}

test("judgeMeasure: exit 0 is met, exit 1 missed, both with the first non-blank stdout line trimmed and no why", () => {
  assert.deepEqual(judgeMeasure(end({ stdout: "\n  812 ms  \nsecond\n" }), 30), { result: "met", measured: "812 ms", why: null });
  assert.deepEqual(judgeMeasure(end({ exitCode: 1, stdout: "912 ms\n" }), 30), { result: "missed", measured: "912 ms", why: null });
});

test("judgeMeasure: blank stdout measures nothing", () => {
  assert.deepEqual(judgeMeasure(end({ stdout: "  \n\n" }), 30), { result: "met", measured: null, why: null });
});

test("judgeMeasure: exit 2 is not measurable, with the first stderr line when there is one", () => {
  assert.deepEqual(judgeMeasure(end({ exitCode: 2, stderr: "\nno timeline found\nmore\n" }), 30), {
    result: "not-measurable",
    measured: null,
    why: "exit 2: no timeline found",
  });
  assert.deepEqual(judgeMeasure(end({ exitCode: 2, stdout: "half\n" }), 30), { result: "not-measurable", measured: "half", why: "exit 2" });
});

test("judgeMeasure: exit 127 (a command that did not start) is not measurable", () => {
  assert.deepEqual(judgeMeasure(end({ exitCode: 127, stderr: "spawn /bin/sh ENOENT" }), 30), {
    result: "not-measurable",
    measured: null,
    why: "exit 127: spawn /bin/sh ENOENT",
  });
});

test("judgeMeasure: a signal, and neither exit nor signal, are not measurable", () => {
  assert.deepEqual(judgeMeasure(end({ exitCode: null, signal: "SIGKILL" }), 30), { result: "not-measurable", measured: null, why: "by SIGKILL" });
  assert.deepEqual(judgeMeasure(end({ exitCode: null }), 30), {
    result: "not-measurable",
    measured: null,
    why: "ended with neither an exit status nor a signal",
  });
});

test("judgeMeasure: a timeout is checked first", () => {
  assert.deepEqual(judgeMeasure(end({ exitCode: 0, timedOut: true, stdout: "late" }), 45), {
    result: "not-measurable",
    measured: "late",
    why: "timed out after 45s",
  });
});

test("judgeMeasure: a line over EFFECT_MEASURED_MAX characters is cut to 499 and …", () => {
  assert.equal(EFFECT_MEASURED_MAX, 500);
  const long = "x".repeat(600);
  const measured = judgeMeasure(end({ stdout: long }), 30).measured!;
  assert.equal([...measured].length, 500);
  assert.equal(measured, `${"x".repeat(499)}…`);
  const exact = "y".repeat(500);
  assert.equal(judgeMeasure(end({ stdout: exact }), 30).measured, exact);
});

// ── formatEffectRecord ──────────────────────────────────────────────────────

const AT = Date.UTC(2026, 11, 5, 14, 3, 9);

function record(over: Partial<EffectRecord>): EffectRecord {
  return {
    number: 2,
    title: "Faster launch",
    claim: "launch is faster",
    expected: "below 900 ms",
    measure: "launch-p50",
    command: "scripts/measure-launch.sh",
    measured: "812 ms",
    result: "met",
    exitCode: 0,
    signal: null,
    timedOut: false,
    timeoutSecs: 300,
    why: null,
    address: "Observe",
    visit: 1,
    fence: 4,
    at: AT,
    ...over,
  };
}

test("formatEffectRecord: met", () => {
  assert.equal(
    formatEffectRecord(record({})),
    [
      "# Effect of card 2: Faster launch",
      "",
      "- Claim: launch is faster",
      "- Expected: below 900 ms",
      "- Measure: launch-p50",
      "- Command: scripts/measure-launch.sh",
      "- Measured: 812 ms",
      "- Result: met",
      "- Exit: 0",
      "- Stage: Observe, visit 1, fence 4",
      "- Measured at: 2026-12-05 14:03:09 UTC",
      "",
    ].join("\n"),
  );
});

test("formatEffectRecord: missed", () => {
  const text = formatEffectRecord(record({ result: "missed", exitCode: 1, measured: "912 ms" }));
  assert.match(text, /^- Measured: 912 ms$/m);
  assert.match(text, /^- Result: missed$/m);
  assert.match(text, /^- Exit: 1$/m);
  assert.doesNotMatch(text, /^- Why:/m);
});

test("formatEffectRecord: not measurable, by exit, signal, timeout and when nothing ran", () => {
  const byExit = formatEffectRecord(record({ result: "not-measurable", exitCode: 2, measured: null, why: "exit 2: boom" }));
  assert.match(byExit, /^- Measured: nothing printed$/m);
  assert.match(byExit, /^- Result: not measurable$/m);
  assert.match(byExit, /^- Exit: 2$/m);
  assert.match(byExit, /^- Why: exit 2: boom\n- Stage: Observe, visit 1, fence 4$/m);
  const bySignal = formatEffectRecord(record({ result: "not-measurable", exitCode: null, signal: "SIGTERM", why: "by SIGTERM" }));
  assert.match(bySignal, /^- Exit: signal SIGTERM$/m);
  const byTimeout = formatEffectRecord(record({ result: "not-measurable", exitCode: null, signal: "SIGKILL", timedOut: true, timeoutSecs: 30, why: "timed out after 30s" }));
  assert.match(byTimeout, /^- Exit: timed out after 30s$/m);
  const notRun = formatEffectRecord(
    record({ result: "not-measurable", command: null, measure: null, measured: null, exitCode: null, why: "the card's effect has no effect_measure" }),
  );
  assert.match(notRun, /^- Measure: not stated$/m);
  assert.match(notRun, /^- Command: not run$/m);
  assert.match(notRun, /^- Exit: not run$/m);
  assert.match(notRun, /^- Why: the card's effect has no effect_measure$/m);
  const unstated = formatEffectRecord(record({ result: "not-measurable", claim: null, expected: null, command: null, exitCode: null, why: "x" }));
  assert.match(unstated, /^- Claim: not stated$/m);
  assert.match(unstated, /^- Expected: not stated$/m);
});

test("formatEffectRecord: every value is cleaned onto one line", () => {
  const text = formatEffectRecord(
    record({ title: "Bad\ntitle\x1b[31m", claim: "a\nb", expected: "\x07below\t900", measured: "8\r\n12" }),
  );
  assert.match(text, /^# Effect of card 2: Bad title$/m);
  assert.match(text, /^- Claim: a b$/m);
  assert.match(text, /^- Expected: below 900$/m);
  assert.match(text, /^- Measured: 8 12$/m);
  assert.equal(text.split("\n").length, 12);
  assert.doesNotMatch(text, /[\x00-\x09\x0b-\x1f\x7f]/);
});

// ── effectRaiseReason, effectRecordPath, isEffectRaiseKind ─────────────────

test("effectRaiseReason: missed and not measurable are one line; met raises nothing", () => {
  assert.equal(effectRaiseReason(record({})), null);
  assert.equal(
    effectRaiseReason(record({ result: "missed", measured: "912 ms", exitCode: 1 })),
    "card 2's effect was missed at Observe: expected below 900 ms, measured 912 ms (measure launch-p50, exit 1); the card went on as its stage decided, and a person decides what follows",
  );
  assert.equal(
    effectRaiseReason(record({ result: "missed", measured: null, exitCode: 1 })),
    "card 2's effect was missed at Observe: expected below 900 ms, measured nothing (measure launch-p50, exit 1); the card went on as its stage decided, and a person decides what follows",
  );
  assert.equal(
    effectRaiseReason(record({ result: "not-measurable", why: "exit 2: no timeline found", exitCode: 2 })),
    "card 2's effect could not be measured at Observe: exit 2: no timeline found (measure launch-p50); the card went on as its stage decided, and a person decides what follows",
  );
  assert.equal(
    effectRaiseReason(record({ result: "not-measurable", measure: null, why: "the card's effect has no effect_measure" })),
    "card 2's effect could not be measured at Observe: the card's effect has no effect_measure (measure none); the card went on as its stage decided, and a person decides what follows",
  );
  const multi = effectRaiseReason(record({ result: "missed", expected: "a\nb", measured: "c\nd" }))!;
  assert.doesNotMatch(multi, /\n/);
});

test("effectRecordPath: beside a script run's output, named by the address hash and the fence", () => {
  const sha8 = createHash("sha256").update("Observe").digest("hex").slice(0, 8);
  assert.equal(effectRecordPath("/p", "crd_1", "Observe", 7), path.join("/p", ".nexus", "transit", "scripts", "crd_1", `${sha8}-7.effect.md`));
});

test("isEffectRaiseKind: only effect-missed and effect-not-measurable", () => {
  assert.equal(isEffectRaiseKind("effect-missed"), true);
  assert.equal(isEffectRaiseKind("effect-not-measurable"), true);
  assert.equal(isEffectRaiseKind("effect-met"), false);
  assert.equal(isEffectRaiseKind("card-held"), false);
});

// A running card's progress, as its capsule asserted it in its report file:
// the age format, and what a running line says for each kind of file.
import { test } from "node:test";
import assert from "node:assert/strict";

import { DISPATCHED_BEFORE_REPORTS, formatAge, readRunProgress, runningLine } from "../src/transit/run/index.js";
import { makeReportStore } from "./support/reportStore.js";

const NOW = Date.parse("2026-10-24T12:00:00Z");
const ID = "ses_00000000000000000000000000000001";

test("formatAge: seconds, minutes, hours with two-digit minutes, days with hours", () => {
  const cases: [number, string][] = [
    [0, "0s"],
    [59_000, "59s"],
    [60_000, "1m"],
    [3_599_000, "59m"],
    [3_600_000, "1h00m"],
    [90_061_000, "1d1h"],
    [14 * 60_000 + 999, "14m"],
    [-5_000, "0s"],
  ];
  for (const [ms, text] of cases) assert.equal(formatAge(ms), text, `${ms} ms`);
});

test("readRunProgress: the last note and its age; none; a verdict; or why it cannot be read", async () => {
  const store = makeReportStore();
  const where = { sessionId: ID, stateDir: store.stateDir, problem: null };
  assert.equal(await readRunProgress(where, NOW), "no progress reported");

  store.write(ID, {
    progress: [
      { at: new Date(NOW - 120_000).toISOString(), note: "cloning" },
      { at: new Date(NOW - 20_000).toISOString(), note: "running integration tests\nsuite 3 of 5" },
    ],
  });
  assert.equal(await readRunProgress(where, NOW), "last progress 20s ago: running integration tests");

  store.write(ID, { outcome: "success", summary: "Done.", reported_at: new Date(NOW - 5 * 60_000).toISOString() });
  assert.equal(await readRunProgress(where, NOW), "reported success 5m ago");

  store.writeRaw(ID, "not json");
  assert.match(await readRunProgress(where, NOW), /^progress not readable: Refused the report .*\(malformed\)/);

  assert.equal(
    await readRunProgress({ sessionId: ID, stateDir: null, problem: "No report store for /m.yaml" }, NOW),
    "progress not readable: No report store for /m.yaml",
  );
  assert.equal(await readRunProgress(undefined, NOW), `progress not readable: ${DISPATCHED_BEFORE_REPORTS}`);
  assert.equal(DISPATCHED_BEFORE_REPORTS, "the run was dispatched before transit recorded where its report is");
});

test("runningLine: card, address, age since the claim, progress", () => {
  assert.equal(
    runningLine({ number: 1, address: "Build", ageMs: 14 * 60_000, progress: "last progress 20s ago: running integration tests" }),
    "card 1  Build  running 14m  last progress 20s ago: running integration tests",
  );
});

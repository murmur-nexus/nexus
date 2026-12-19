// The subscription's rate limit windows on one line above the input: each window
// labelled by its length, its reset in local time, a later report replacing only
// the windows it names, and nothing for a window that was never reported.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { formatQuotaLine, formatResetTime, mergeQuotaReport, windowLabel, type QuotaWindow } from "../src/quotaWindows.js";
import { stripAnsi, visibleWidth } from "../src/tui/index.js";

// UTC+9 with no daylight saving; src/quotaWindows.ts builds no Date at load.
process.env.TZ = "Asia/Tokyo";

// The window lengths the claude-code driver sends, per murmur's streaming-protocol reference.
const FIVE_HOUR_MINUTES = 300;
const SEVEN_DAY_MINUTES = 10080;

const now = Date.parse("2026-11-02T01:00:00Z"); // Mon 2 Nov 10:00 local
const fiveReset = Date.parse("2026-11-02T05:00:00Z"); // 14:00 local
const sevenReset = Date.parse("2026-11-03T00:00:00Z"); // Tue 09:00 local

const five = (used: number, extra: Partial<QuotaWindow> = {}): QuotaWindow =>
  ({ name: "five-hour", used, windowMinutes: FIVE_HOUR_MINUTES, resetsAtMs: fiveReset, ...extra });
const seven = (used: number, extra: Partial<QuotaWindow> = {}): QuotaWindow =>
  ({ name: "seven-day", used, windowMinutes: SEVEN_DAY_MINUTES, resetsAtMs: sevenReset, ...extra });

const line = (windows: QuotaWindow[], width = 120) => formatQuotaLine(windows, now, width)!;

describe("formatting", () => {
  test("S1: both windows with local reset times", () => {
    assert.equal(stripAnsi(line([five(0.28), seven(0.02)])), "  5h 28% (resets 14:00) · 7d 2% (resets Tue 09:00)");
  });

  test("S1: reset times by local calendar date", () => {
    assert.equal(formatResetTime(now + 7 * 86_400_000, now), "9 Nov 10:00");
    assert.equal(formatResetTime(Date.parse("2026-11-01T15:30:00Z"), now), "00:30");
    assert.equal(formatResetTime(fiveReset, now), "14:00");
    assert.equal(formatResetTime(sevenReset, now), "Tue 09:00");
    assert.equal(formatResetTime(Date.parse("2026-11-01T14:00:00Z"), now), "1 Nov 23:00");
  });

  test("S1: labels from the window length, else the name without control characters", () => {
    assert.equal(windowLabel({ name: "over\x1b[31mage" }), "over[31mage");
    assert.equal(windowLabel({ name: "\x07" }), "window");
    assert.equal(windowLabel({ name: "x", windowMinutes: 90 }), "90m");
    assert.equal(windowLabel({ name: "overage", windowMinutes: 0 }), "overage");
    assert.equal(windowLabel(five(0)), "5h");
    assert.equal(windowLabel(seven(0)), "7d");
  });

  test("S1: the line fits a narrow width", () => {
    assert.ok(visibleWidth(line([five(0.28), seven(0.02)], 20)) <= 20);
  });
});

describe("merging reports", () => {
  test("S2: a later report replaces only its own window", () => {
    const current = [five(0.28), seven(0.02)];
    const report = [five(0.31)];
    const currentCopy = structuredClone(current);
    const reportCopy = structuredClone(report);
    assert.deepEqual(mergeQuotaReport(current, report), [five(0.31), seven(0.02)]);
    assert.deepEqual(current, currentCopy);
    assert.deepEqual(report, reportCopy);
  });

  test("S2: a new name is appended, and the later of two in one report wins", () => {
    const overage: QuotaWindow = { name: "overage", used: 0.1 };
    assert.deepEqual(mergeQuotaReport([five(0.28)], [overage, seven(0.02)]), [five(0.28), overage, seven(0.02)]);
    assert.deepEqual(mergeQuotaReport([], [five(0.1), five(0.2)]), [five(0.2)]);
  });

  test("S2: a window is replaced whole, so a field the report leaves out is gone", () => {
    const merged = mergeQuotaReport([five(0.28)], [{ name: "five-hour", used: 0.3, windowMinutes: FIVE_HOUR_MINUTES }]);
    assert.equal(merged.length, 1);
    assert.equal("resetsAtMs" in merged[0], false);
  });
});

describe("only reported windows", () => {
  test("S3: no windows, no line", () => {
    assert.equal(formatQuotaLine([], now, 80), null);
  });

  test("S3: a report naming only the five-hour window shows no seven-day one", () => {
    const text = stripAnsi(line(mergeQuotaReport([], [five(0.28)])));
    assert.doesNotMatch(text, /7d/);
    assert.doesNotMatch(text, /\b0%/);
    assert.match(text, /5h 28%/);
  });

  test("S3: a window with nothing but a name is its label alone", () => {
    assert.equal(stripAnsi(line([{ name: "overage" }])), "  overage");
  });
});

describe("states", () => {
  test("S4: warning is bold amber behind a ⚠", () => {
    const raw = line([five(0.92, { state: "warning" })]);
    assert.equal(stripAnsi(raw), "  ⚠ 5h 92% (resets 14:00)");
    assert.ok(raw.includes("\x1b[1;38;5;214m⚠"));
  });

  test("S4: exhausted reads exhausted in bold red with its reset", () => {
    const raw = line([seven(1, { state: "exhausted" })]);
    assert.equal(stripAnsi(raw), "  7d exhausted (resets Tue 09:00)");
    assert.ok(raw.includes("\x1b[1;31m7d"));
    assert.ok(!raw.includes("100%"));
    const noReset: QuotaWindow = { name: "seven-day", used: 1, windowMinutes: SEVEN_DAY_MINUTES, state: "exhausted" };
    assert.equal(stripAnsi(line([noReset])), "  7d exhausted");
  });

  test("S4: ok and unknown states render dim, like no state", () => {
    for (const state of ["ok", "throttled", undefined]) {
      const raw = line([five(0.28, state === undefined ? {} : { state })]);
      assert.ok(raw.startsWith("  \x1b[2m5h 28%"), `state ${state}`);
    }
  });
});

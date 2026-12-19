// A frame reads only the history rows it shows, and the wheel step depends on
// how far apart the ticks are.

import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { composeFrame, wheelStep, WHEEL_FAST_LINES, WHEEL_SPARSE_MS } from "../src/tui/screen.js";

// An array whose numeric index reads are recorded.
function recordingRows(count: number): { rows: string[]; reads: number[] } {
  const reads: number[] = [];
  const target = Array.from({ length: count }, (_, i) => `row ${i}`);
  const rows = new Proxy(target, {
    get(t, prop, receiver) {
      if (typeof prop === "string" && /^\d+$/.test(prop)) reads.push(Number(prop));
      return Reflect.get(t, prop, receiver);
    },
  });
  return { rows, reads };
}

describe("composeFrame reads only the visible rows (S4)", () => {
  test("scrolled back, only the window at scrollTop is read", () => {
    const { rows, reads } = recordingRows(20_000);
    const frame = composeFrame(rows, ["live"], 40, 10_000);
    assert.equal(frame.length, 40);
    assert.equal(frame[0], "row 10000");
    assert.ok(reads.length > 0);
    for (const i of reads) assert.ok(i >= 10_000 && i < 10_040, `read row ${i}`);
  });

  test("following the live end, only the history rows above the live rows are read", () => {
    const { rows, reads } = recordingRows(20_000);
    const live = ["l1", "l2", "l3", "l4", "l5"];
    const frame = composeFrame(rows, live, 40);
    const expected = [...Array.from({ length: 35 }, (_, i) => `row ${19_965 + i}`), ...live];
    assert.deepEqual(frame, expected);
    assert.ok(reads.length > 0);
    for (const i of reads) assert.ok(i >= 19_965 && i < 20_000, `read row ${i}`);
  });

  test("more live rows than the screen holds reads no history at all", () => {
    const { rows, reads } = recordingRows(100);
    const live = Array.from({ length: 12 }, (_, i) => `l${i}`);
    assert.deepEqual(composeFrame(rows, live, 10), live.slice(2));
    assert.deepEqual(reads, []);
  });
});

describe("wheelStep (S5)", () => {
  test("the first tick of a scroll, and ticks WHEEL_SPARSE_MS or more apart, move one row", () => {
    assert.equal(wheelStep(null), 1);
    assert.equal(wheelStep(WHEEL_SPARSE_MS), 1);
    assert.equal(wheelStep(WHEEL_SPARSE_MS * 4), 1);
  });

  test("ticks closer than WHEEL_SPARSE_MS move WHEEL_FAST_LINES", () => {
    assert.equal(wheelStep(WHEEL_SPARSE_MS - 1), WHEEL_FAST_LINES);
    assert.equal(wheelStep(0), WHEEL_FAST_LINES);
  });
});

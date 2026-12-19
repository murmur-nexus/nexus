import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  computeDiff,
  composeFrame,
  buildPatchSequence,
  trimHistory,
  clampScrollTop,
  scrollPageUp,
  scrollPageDown,
  scrollIndicator,
  mapRowBetweenLayouts,
} from "../src/tui/screen.js";

describe("computeDiff", () => {
  test("no changes returns empty array", () => {
    assert.deepStrictEqual(computeDiff(["a", "b", "c"], ["a", "b", "c"]), []);
  });

  test("one changed row returns its index", () => {
    assert.deepStrictEqual(computeDiff(["a", "b", "c"], ["a", "X", "c"]), [1]);
  });

  test("several scattered changes returned in ascending order", () => {
    assert.deepStrictEqual(
      computeDiff(["a", "b", "c", "d", "e"], ["A", "b", "C", "d", "E"]),
      [0, 2, 4],
    );
  });
});

describe("composeFrame", () => {
  test("returns exactly `height` rows", () => {
    const frame = composeFrame(["h1", "h2"], ["l1"], 5);
    assert.equal(frame.length, 5);
  });

  test("blank-pads at the top when combined input is shorter than height", () => {
    const frame = composeFrame(["h1"], ["l1"], 4);
    assert.deepStrictEqual(frame, ["", "", "h1", "l1"]);
  });

  test("tail-clamps to the last `height` entries when combined input overflows", () => {
    const frame = composeFrame(["h1", "h2", "h3"], ["l1", "l2"], 3);
    assert.deepStrictEqual(frame, ["h2", "h3", "l1", "l2"].slice(-3));
    assert.deepStrictEqual(frame, ["h3", "l1", "l2"]);
  });

  test("exact fit returns history followed by live unchanged", () => {
    const frame = composeFrame(["h1", "h2"], ["l1", "l2"], 4);
    assert.deepStrictEqual(frame, ["h1", "h2", "l1", "l2"]);
  });

  test("scrolled window returns a slice of history, ignoring live", () => {
    const history = ["h1", "h2", "h3", "h4", "h5"];
    const frame = composeFrame(history, ["l1", "l2"], 3, 1);
    assert.deepStrictEqual(frame, ["h2", "h3", "h4"]);
  });

  test("scrolled window pads at the bottom when the slice is short", () => {
    const history = ["h1", "h2", "h3"];
    const frame = composeFrame(history, ["l1"], 5, 0);
    assert.deepStrictEqual(frame, ["h1", "h2", "h3", "", ""]);
  });

  test("null scrollTop is byte-identical to omitting it", () => {
    const withNull = composeFrame(["h1", "h2"], ["l1"], 4, null);
    const omitted = composeFrame(["h1", "h2"], ["l1"], 4);
    assert.deepStrictEqual(withNull, omitted);
  });
});

describe("trimHistory", () => {
  test("caps at maxRows, keeping the most recent entries", () => {
    const history = ["a", "b", "c", "d", "e"];
    assert.deepStrictEqual(trimHistory(history, 3), ["c", "d", "e"]);
  });

  test("no-op when under the cap", () => {
    const history = ["a", "b"];
    assert.strictEqual(trimHistory(history, 5), history);
  });

  test("no-op when exactly at the cap", () => {
    const history = ["a", "b", "c"];
    assert.strictEqual(trimHistory(history, 3), history);
  });
});

describe("clampScrollTop", () => {
  test("clamps below zero up to zero", () => {
    assert.equal(clampScrollTop(-5, 100, 10), 0);
  });

  test("clamps above the max down to historyLength - height", () => {
    assert.equal(clampScrollTop(1000, 100, 10), 90);
  });

  test("passes through values already in range", () => {
    assert.equal(clampScrollTop(20, 100, 10), 20);
  });

  test("clamps to 0 when history is shorter than height", () => {
    assert.equal(clampScrollTop(5, 3, 10), 0);
  });
});

describe("scrollPageUp", () => {
  test("from null, anchors at the bottom then pages up", () => {
    // historyLength 100, height 10 -> bottom anchor 90, page 20 -> 70
    assert.equal(scrollPageUp(null, 100, 10, 20), 70);
  });

  test("from a number, subtracts pageSize", () => {
    assert.equal(scrollPageUp(50, 100, 10, 20), 30);
  });

  test("clamps at 0 when paging up past the top", () => {
    assert.equal(scrollPageUp(10, 100, 10, 20), 0);
  });
});

describe("scrollPageDown", () => {
  test("from null stays null", () => {
    assert.equal(scrollPageDown(null, 100, 10, 20), null);
  });

  test("from a number, adds pageSize when still above the bottom", () => {
    assert.equal(scrollPageDown(10, 100, 10, 20), 30);
  });

  test("returns null once paging down would reach or pass the bottom", () => {
    // bottom = 90; scrollTop 80 + pageSize 20 = 100 >= 90 -> null
    assert.equal(scrollPageDown(80, 100, 10, 20), null);
  });

  test("returns null when landing exactly on the bottom", () => {
    assert.equal(scrollPageDown(70, 100, 10, 20), null);
  });
});

describe("scrollIndicator", () => {
  test("says nothing while the view is live", () => {
    assert.equal(scrollIndicator(null, 100, 3, 10), null);
  });

  test("reports the hidden-row count, padded to width", () => {
    // historyLength 100, scrollTop 10, contentHeight 3 -> hidden = 100 - 13 = 87
    const line = scrollIndicator(10, 100, 3, 80);
    assert.ok(line);
    assert.ok(line.includes("87"));
    assert.match(line, /Page Down/i);
    assert.equal(line.length, 80);
  });

  test("counts nothing hidden once the last row is on screen", () => {
    const line = scrollIndicator(97, 100, 3, 80);
    assert.ok(line?.includes("0 lines hidden"));
  });
});

describe("buildPatchSequence", () => {
  test("returns empty string when rows is empty", () => {
    assert.equal(buildPatchSequence([], ["a", "b"]), "");
  });

  test("builds a literal patch sequence for the given rows", () => {
    const next = ["row0", "row1", "row2"];
    const result = buildPatchSequence([0, 2], next);
    assert.equal(
      result,
      "\x1b[?2026h" +
        "\x1b[1;1H\x1b[2Krow0" +
        "\x1b[3;1H\x1b[2Krow2" +
        "\x1b[?2026l",
    );
  });

  test("single row patch", () => {
    const next = ["a", "b"];
    const result = buildPatchSequence([1], next);
    assert.equal(result, "\x1b[?2026h\x1b[2;1H\x1b[2Kb\x1b[?2026l");
  });
});

describe("mapRowBetweenLayouts", () => {
  // Three blocks: 0–9, 10–29, 30–39 (total 40), laid out again as 0–4, 5–14, 15–19 (total 20).
  const oldStarts = [0, 10, 30];
  const newStarts = [0, 5, 15];
  const map = (row: number) => mapRowBetweenLayouts(oldStarts, 40, newStarts, 20, row);

  test("a block's first row maps to the same block's first row", () => {
    assert.equal(map(0), 0);
    assert.equal(map(10), 5);
    assert.equal(map(30), 15);
  });

  test("an offset into a block scales with the block's length", () => {
    assert.equal(map(20), 10); // halfway through 10–29 → halfway through 5–14
    assert.equal(map(29), 14); // its last row → the new block's last row
    assert.equal(mapRowBetweenLayouts([0, 4], 8, [0, 12], 24, 2), 6); // growing
  });

  test("a block that shrinks to one row takes every row of it to that row", () => {
    for (let row = 10; row < 30; row++) {
      assert.equal(mapRowBetweenLayouts([0, 10, 30], 40, [0, 10, 11], 21, row), 10);
    }
  });

  test("a row before every block maps to 0", () => {
    assert.equal(mapRowBetweenLayouts([3, 10], 20, [6, 12], 22, 2), 0);
  });

  test("a row at or past the old total maps to the new total", () => {
    assert.equal(map(40), 20);
    assert.equal(map(55), 20);
  });

  test("with no blocks a row keeps its number, up to the new total", () => {
    assert.equal(mapRowBetweenLayouts([], 10, [], 30, 7), 7);
    assert.equal(mapRowBetweenLayouts([], 30, [], 10, 25), 10);
  });

  test("an empty block maps to its start", () => {
    assert.equal(mapRowBetweenLayouts([0, 5, 5], 10, [0, 3, 4], 8, 5), 4);
  });
});

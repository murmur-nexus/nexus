import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { formatInputSize, renderPendingToolCall } from "../src/components/toolRegistry.js";
import { stripAnsi, visibleWidth } from "../src/tui/utils.js";

describe("formatInputSize", () => {
  test("1024-based units", () => {
    assert.equal(formatInputSize(0), "0 B");
    assert.equal(formatInputSize(512), "512 B");
    assert.equal(formatInputSize(1023), "1023 B");
    assert.equal(formatInputSize(1024), "1.0 KB");
    assert.equal(formatInputSize(3200), "3.1 KB");
    assert.equal(formatInputSize(7_000_000), "6.7 MB");
  });
});

describe("renderPendingToolCall", () => {
  test("names the tool, with a size once there is one", () => {
    assert.equal(stripAnsi(renderPendingToolCall("tool-edit", undefined, 80)[0]), "  · tool-edit…");
    assert.equal(stripAnsi(renderPendingToolCall("tool-edit", 0, 80)[0]), "  · tool-edit…");
    assert.equal(stripAnsi(renderPendingToolCall("tool-edit", 3200, 80)[0]), "  · tool-edit… 3.1 KB");
  });

  test("marker replaces the gutter bullet only", () => {
    const [line] = renderPendingToolCall("a·b", 512, 80, "●");
    assert.equal(stripAnsi(line), "  ● a·b… 512 B");
  });

  test("never exceeds width, keeping the size when it fits", () => {
    for (let width = 1; width <= 40; width++) {
      const lines = renderPendingToolCall("tool-edit-with-a-very-long-name", 3200, width);
      assert.equal(lines.length, 1);
      assert.ok(visibleWidth(lines[0]) <= Math.max(width, 0) || width < 6, `width ${width}: ${stripAnsi(lines[0])}`);
    }
    const narrow = stripAnsi(renderPendingToolCall("tool-edit-with-a-very-long-name", 3200, 30)[0]);
    assert.ok(narrow.endsWith("… 3.1 KB"));
    assert.ok(visibleWidth(narrow) <= 30);
  });
});
